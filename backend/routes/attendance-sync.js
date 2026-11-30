// ══════════════════════════════════════════════════════
// BIOMETRIC SYNC — the office PC pushes Mantra PayTime punches here
// ══════════════════════════════════════════════════════
// Mantra PayTime runs on a Windows PC on the office LAN (192.168.1.69) against
// a local SQL Server. Vercel cannot reach that network, so the direction is
// reversed: a script on that PC PUSHES new punches to this route every five
// minutes, and does the first backfill (~26,000 punches, 40 employees) in
// batches of 500.
//
// Dependencies are passed in rather than re-required: these must be the SAME
// instances server.js uses, not fresh copies. In particular `db` is the pool
// wrapper that retries on max_user_connections.
//
// What the office-PC script relies on, and must not be broken:
//   • a duplicate punch comes back counted in `skipped`, never as an error —
//     the script retries on 5xx and resends overlapping rows on purpose;
//   • 400 / 401 / 413 mean "stop, do not retry", so they are used ONLY for a
//     malformed request, a bad key, or an oversized batch — never for one bad
//     row inside an otherwise good batch;
//   • one bad row never costs the other 499.
module.exports = function registerAttendanceSync(app, deps) {
  const { db, requireAuth, requireAdmin } = deps;
  const crypto = require('crypto');

  // The script sends 500. The cap is the point at which a batch stops fitting
  // comfortably inside Vercel's 60 s function limit.
  const MAX_BATCH = 1000;
  // Rows per multi-row INSERT. 200 × 9 columns = 1800 placeholders, well under
  // any statement limit, and small enough that a fallback re-run is cheap.
  const INSERT_CHUNK = 200;

  // ── Auth ──────────────────────────────────────────────
  // X-Sync-Key against ATTENDANCE_SYNC_KEY, compared in constant time. There is
  // deliberately NO fallback key: with the env var unset the route is closed.
  // The same reasoning as /api/wa-bot/task — a default key in the source is a
  // key in git history, and anyone who had seen the code could post punches.
  function keyOk(req) {
    const expected = Buffer.from(process.env.ATTENDANCE_SYNC_KEY || '');
    const given = Buffer.from(String(req.headers['x-sync-key'] || ''));
    if (!expected.length || given.length !== expected.length) return false;
    return crypto.timingSafeEqual(given, expected);
  }

  // "2026-10-30 09:34:00" / "2026-10-30T09:34:00" → the same IST wall clock.
  //
  // A trailing Z or a +05:30 offset is REFUSED rather than converted. Every
  // date in this app is a naive IST string (see istParts() in server.js), and
  // the one thing worse than refusing a punch is silently moving it: a 00:30
  // IST punch sent as UTC lands on the previous day, and the month-end report
  // would read an absent day with no sign that anything went wrong.
  function istStamp(v) {
    const s = String(v == null ? '' : v).trim();
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (!m) return null;
    const [, date, hh, mm, ss] = m;
    if (+hh > 23 || +mm > 59 || +(ss || 0) > 59) return null;
    // Reject a date that does not exist (2026-02-31), which the regex allows.
    const d = new Date(`${date}T00:00:00Z`);
    if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return null;
    return { date, at: `${date} ${hh}:${mm}:${ss || '00'}` };
  }

  app.post('/api/attendance/sync', async (req, res) => {
    // 401, not 403: the script treats both as "stop", and 401 is what the
    // existing bot route answers for the same mistake.
    if (!keyOk(req)) return res.status(401).json({ error: 'Invalid sync key' });

    const body = req.body || {};
    const punches = Array.isArray(body.punches) ? body.punches : null;
    if (!punches) return res.status(400).json({ error: 'punches must be an array' });
    if (punches.length > MAX_BATCH) {
      return res.status(413).json({ error: `Send at most ${MAX_BATCH} punches per request` });
    }

    const started = Date.now();
    let inserted = 0, skipped = 0, unmapped = 0;
    const errors = [];

    // ── 1. Validate every row first ──────────────────────
    // Nothing is written until the whole batch has been read, so a bad row is
    // reported next to the rows that went in rather than aborting them.
    const rows = [];
    const seenInBatch = new Set();   // same punch twice inside one body
    const codes = new Map();         // emp_code → {emp_id, emp_name} for the roster

    for (let i = 0; i < punches.length; i++) {
      const p = punches[i] || {};
      const empCode = Number(p.emp_code);
      const stamp = istStamp(p.punch_time);
      const mode = String(p.mode == null ? '' : p.mode).trim().toLowerCase();

      if (!Number.isInteger(empCode) || empCode <= 0) {
        errors.push({ index: i, error: 'emp_code must be a positive integer' });
        continue;
      }
      if (!stamp) {
        errors.push({
          index: i, emp_code: empCode,
          error: 'punch_time must be IST "YYYY-MM-DD HH:MM:SS" with no timezone'
        });
        continue;
      }
      if (mode !== 'in' && mode !== 'out') {
        errors.push({ index: i, emp_code: empCode, error: 'mode must be IN or OUT' });
        continue;
      }

      // device_code is optional and may be null. Checked for null BEFORE the
      // cast, because Number(null) is 0 and Number.isInteger(0) is true — the
      // naive version silently turned "no device" into "device 0".
      const dev = (p.device_code === null || p.device_code === undefined || p.device_code === '')
        ? null : Number(p.device_code);
      const deviceCode = (dev !== null && Number.isInteger(dev)) ? dev : null;

      const key = `${empCode}|${stamp.at}|${mode}`;
      if (seenInBatch.has(key)) { skipped++; continue; }
      seenInBatch.add(key);

      // emp_id may be an empty string; emp_name carries Unicode (the table is
      // utf8mb4, so Hindi names store as sent).
      if (!codes.has(empCode)) {
        codes.set(empCode, {
          emp_id: String(p.emp_id == null ? '' : p.emp_id).slice(0, 50),
          emp_name: String(p.emp_name == null ? '' : p.emp_name).slice(0, 255)
        });
      }

      rows.push({ empCode, date: stamp.date, at: stamp.at, mode, deviceCode, index: i, key });
    }

    try {
      // ── 2. Keep the roster current ─────────────────────
      // One statement for the whole batch (≤ 40 codes in practice). An EmpCode
      // nobody has mapped yet has to be VISIBLE to an admin — otherwise it
      // stays invisible until the month-end report comes up short a person.
      // A blank emp_id / emp_name never overwrites one already on record.
      if (codes.size) {
        const list = [...codes.entries()];
        await db.query(
          `INSERT INTO biometric_employees (emp_code, emp_id, emp_name, last_seen)
           VALUES ${list.map(() => '(?,?,?,NOW())').join(',')}
           ON DUPLICATE KEY UPDATE
             emp_id    = IF(VALUES(emp_id) = '', emp_id, VALUES(emp_id)),
             emp_name  = IF(VALUES(emp_name) = '', emp_name, VALUES(emp_name)),
             last_seen = NOW()`,
          list.flatMap(([code, v]) => [code, v.emp_id, v.emp_name]));
      }

      // ── 3. Mapping, read once ──────────────────────────
      const userFor = new Map();
      if (codes.size) {
        const [mapRows] = await db.query(
          `SELECT emp_code, user_id FROM biometric_employees WHERE emp_code IN (?)`,
          [[...codes.keys()]]);
        for (const r of mapRows) if (r.user_id != null) userFor.set(Number(r.emp_code), r.user_id);
      }

      // ── 4. Which of these punches are already on record ─
      // Asking first, rather than letting 500 inserts collide, is what makes
      // `inserted` and `skipped` exact: with a multi-row upsert MySQL reports
      // one affectedRows total, and an insert cannot be told from an update.
      const already = new Set();
      if (rows.length) {
        const [dupes] = await db.query(
          `SELECT emp_code, DATE_FORMAT(punch_at,'%Y-%m-%d %H:%i:%s') AS at, direction
             FROM attendance_punches
            WHERE emp_code IN (?) AND punch_at IN (?)`,
          [[...codes.keys()], [...new Set(rows.map(r => r.at))]]);
        for (const d of dupes) already.add(`${Number(d.emp_code)}|${d.at}|${d.direction}`);
      }

      const fresh = [];
      for (const r of rows) {
        if (already.has(r.key)) { skipped++; continue; }
        if (!userFor.has(r.empCode)) unmapped++;
        fresh.push(r);
      }

      // ── 5. Insert ──────────────────────────────────────
      // Multi-row, chunked. 500 single-row round trips against a remote MySQL
      // with connectionLimit 1 would spend most of a 60 s Vercel function on
      // latency alone; this spends three or four round trips.
      //
      // ON DUPLICATE KEY UPDATE stays as the race guard: two overlapping
      // retries can both pass step 4 and only one can win the unique key.
      // Nothing is counted from its affectedRows — the count came from step 4.
      const valuesFor = r => [
        userFor.has(r.empCode) ? userFor.get(r.empCode) : null,
        r.empCode, r.date, r.at, r.mode, r.deviceCode
      ];
      const SQL_HEAD =
        `INSERT INTO attendance_punches
           (user_id, emp_code, punch_date, punch_at, direction, source,
            device_label, device_code, synced_at)
         VALUES `;
      const SQL_ROW = `(?,?,?,?,?,'device','biometric',?,NOW())`;
      const SQL_TAIL = ` ON DUPLICATE KEY UPDATE synced_at = NOW()`;

      for (let i = 0; i < fresh.length; i += INSERT_CHUNK) {
        const chunk = fresh.slice(i, i + INSERT_CHUNK);
        try {
          await db.query(
            SQL_HEAD + chunk.map(() => SQL_ROW).join(',') + SQL_TAIL,
            chunk.flatMap(valuesFor));
          inserted += chunk.length;
        } catch (chunkErr) {
          // Row by row, so one bad row costs itself and not its chunk. This is
          // the path a column-level surprise takes — a value the batch rejects
          // as a whole still lets its 199 neighbours through.
          for (const r of chunk) {
            try {
              await db.query(SQL_HEAD + SQL_ROW + SQL_TAIL, valuesFor(r));
              inserted++;
            } catch (rowErr) {
              errors.push({ index: r.index, emp_code: r.empCode, error: rowErr.message });
            }
          }
        }
      }

      res.json({
        inserted, skipped, unmapped, errors,
        received: punches.length,
        batch_id: body.batch_id || null,
        ms: Date.now() - started
      });
    } catch (err) {
      // 500 so the script retries — and resending is safe, because the unique
      // key turns every row that did land into a `skipped` next time.
      console.error('attendance sync:', err.message);
      res.status(500).json({ error: err.message, inserted, skipped, unmapped, errors });
    }
  });

  // ══════════════════════════════════════════════════════
  // ONE DAY'S ATTENDANCE, EVERYONE (admin only)
  // ══════════════════════════════════════════════════════
  // What an admin opens to answer "who came in today, and when". It reports
  // FACTS ONLY — first in, last out, every punch — and deliberately does not
  // say late / half day / absent. Those need leave_requests, holidays and
  // users.week_off to mean anything, and that is the month-end report, a
  // separate job. A half-built verdict here would be trusted and wrong.
  //
  // For the same reason it lists who DID punch, not who did not: "missing"
  // only means something once leave and week-offs are in the picture.
  app.get('/api/attendance/admin/day', requireAuth, requireAdmin, async (req, res) => {
    try {
      const date = String((req.query || {}).date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }

      // One query; grouping happens here rather than in SQL so an unmapped
      // punch (user_id NULL) can still be grouped by its emp_code instead of
      // collapsing every unmapped person into a single NULL bucket.
      const [rows] = await db.query(
        `SELECT p.id, p.user_id, p.emp_code, p.direction, p.source,
                DATE_FORMAT(p.punch_at,'%H:%i') AS time,
                u.name AS user_name, COALESCE(u.department,'') AS department,
                b.emp_name AS biometric_name
           FROM attendance_punches p
           LEFT JOIN users u ON u.id = p.user_id
           LEFT JOIN biometric_employees b ON b.emp_code = p.emp_code
          WHERE p.punch_date = ?
          ORDER BY p.punch_at ASC, p.id ASC`,
        [date]);

      const byPerson = new Map();
      for (const r of rows) {
        // A mapped person keys on the user; an unmapped code keys on itself,
        // so two unmapped machines never merge into one row.
        const key = r.user_id != null ? `u${r.user_id}` : `e${r.emp_code}`;
        if (!byPerson.has(key)) {
          byPerson.set(key, {
            key,
            user_id: r.user_id,
            emp_code: r.emp_code,
            name: r.user_name || r.biometric_name || (r.emp_code != null ? `Code #${r.emp_code}` : 'Unknown'),
            department: r.department || '',
            mapped: r.user_id != null,
            punches: [], first_in: null, last_out: null, sources: {}
          });
        }
        const p = byPerson.get(key);
        p.punches.push({ time: r.time, direction: r.direction, source: r.source });
        if (r.direction === 'in' && !p.first_in) p.first_in = r.time;   // rows are time-ordered
        if (r.direction === 'out') p.last_out = r.time;                 // so the last one wins
        p.sources[r.source] = (p.sources[r.source] || 0) + 1;
      }

      const people = [...byPerson.values()].sort((a, b) => {
        // Unmapped first: they are the only rows that need someone to act.
        if (a.mapped !== b.mapped) return a.mapped ? 1 : -1;
        return a.name.localeCompare(b.name);
      });

      res.json({
        date,
        total_punches: rows.length,
        people_count: people.length,
        unmapped_count: people.filter(p => !p.mapped).length,
        people
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // ══════════════════════════════════════════════════════
  // MAPPING — biometric EmpCode → app user (admin only)
  // ══════════════════════════════════════════════════════
  app.get('/api/attendance/biometric-employees', requireAuth, requireAdmin, async (req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT b.emp_code, b.emp_id, b.emp_name, b.user_id, b.active,
                u.name AS user_name, COALESCE(u.department,'') AS department,
                DATE_FORMAT(b.first_seen,'%Y-%m-%d %H:%i') AS first_seen,
                DATE_FORMAT(b.last_seen,'%Y-%m-%d %H:%i') AS last_seen,
                (SELECT COUNT(*) FROM attendance_punches p WHERE p.emp_code = b.emp_code) AS punches
           FROM biometric_employees b
           LEFT JOIN users u ON u.id = b.user_id
          ORDER BY (b.user_id IS NULL) DESC, b.emp_code ASC`);
      res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.put('/api/attendance/biometric-employees/:emp_code', requireAuth, requireAdmin, async (req, res) => {
    try {
      const empCode = Number(req.params.emp_code);
      if (!Number.isInteger(empCode) || empCode <= 0) {
        return res.status(400).json({ error: 'emp_code must be a positive integer' });
      }
      const raw = (req.body || {}).user_id;
      // null / '' clears the mapping — a code mapped to the wrong person has to
      // be un-mappable without deleting the punches it already owns.
      const userId = (raw === null || raw === '' || raw === undefined) ? null : Number(raw);
      if (userId !== null && (!Number.isInteger(userId) || userId <= 0)) {
        return res.status(400).json({ error: 'user_id must be a positive integer or null' });
      }

      const [[row]] = await db.query('SELECT emp_code FROM biometric_employees WHERE emp_code=?', [empCode]);
      if (!row) return res.status(404).json({ error: 'No biometric employee with that emp_code' });

      if (userId !== null) {
        const [[user]] = await db.query('SELECT id FROM users WHERE id=?', [userId]);
        if (!user) return res.status(400).json({ error: 'No such user' });
      }

      await db.query('UPDATE biometric_employees SET user_id=? WHERE emp_code=?', [userId, empCode]);

      // Claim the punches this code already pushed. Only the ones with no owner:
      // a punch already attributed to someone is left alone, so re-mapping a
      // code never silently rewrites history that a report has been built on.
      let claimed = 0;
      if (userId !== null) {
        const [upd] = await db.query(
          'UPDATE attendance_punches SET user_id=? WHERE emp_code=? AND user_id IS NULL',
          [userId, empCode]);
        claimed = upd.affectedRows || 0;
      }

      res.json({ ok: true, emp_code: empCode, user_id: userId, claimed });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
};
