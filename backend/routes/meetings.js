// ══════════════════════════════════════════════════════
// MEETINGS / SCHEDULER ROUTES
// ══════════════════════════════════════════════════════
// Lifted out of server.js unchanged — the route bodies below are byte-for-byte
// what lived there, so this file versus that block is an empty diff.
//
// Everything the block reached for at module scope is passed in rather than
// re-required, because these must be the SAME instances server.js uses: db
// carries the max_user_connections retry wrapper, and sendMeetingNotification
// is also called by the 10-minute pre-meeting reminder cron.
//
// generateRecurrenceDates and RECURRENCE_MAX_OCCURRENCES moved with the routes;
// grep confirmed every reference to either was inside this block.
module.exports = function registerMeetingRoutes(app, deps) {
  const {
    db,
    requireAuth,
    userCanDo,
    buildMeetingSlots,
    createGoogleMeetLink,
    createZoomMeetingLink,
    sendMeetingNotification,
    loadHolidaysSet,
    isLastSaturdayOfMonth,
  } = deps;

  // Zoom's meeting id and passcode, kept so "Copy link" can give the whole
  // Zoom invitation. Added on first use, like the app's other late columns.
  let _zoomCols = null;
  function ensureZoomColumns() {
    if (!_zoomCols) _zoomCols = (async () => {
      const [have] = await db.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings' AND COLUMN_NAME IN ('zoom_meeting_id','zoom_passcode')`);
      const names = have.map(r => r.COLUMN_NAME);
      if (!names.includes('zoom_meeting_id')) await db.query('ALTER TABLE meetings ADD COLUMN zoom_meeting_id VARCHAR(20) DEFAULT NULL');
      if (!names.includes('zoom_passcode')) await db.query('ALTER TABLE meetings ADD COLUMN zoom_passcode VARCHAR(20) DEFAULT NULL');
    })().catch(e => { _zoomCols = null; throw e; });
    return _zoomCols;
  }

// List meetings (filter by date range / status / organizer).
// Every user is scoped to meetings they organize or are invited to — nobody
// sees someone else's private meetings here.
app.get('/api/meetings', requireAuth, async (req, res) => {
  try {
    await ensureZoomColumns();
    const uid = req.session.userId;
    const { from, to, status, organizer } = req.query;
    let where = `(m.organizer_id = ? OR EXISTS
      (SELECT 1 FROM meeting_attendees ma WHERE ma.meeting_id = m.id AND ma.user_id = ?))`;
    const params = [uid, uid];
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { where += ' AND m.meeting_date >= ?'; params.push(from); }
    if (to   && /^\d{4}-\d{2}-\d{2}$/.test(to))   { where += ' AND m.meeting_date <= ?'; params.push(to); }
    if (status) { where += ' AND m.status = ?'; params.push(status); }
    if (organizer && organizer !== 'all') { where += ' AND m.organizer_id = ?'; params.push(organizer); }
    const [rows] = await db.query(
      `SELECT m.id, m.title, m.agenda, m.client_id, m.organizer_id,
              DATE_FORMAT(m.meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
              TIME_FORMAT(m.end_time,'%H:%i')   AS end_time,
              m.meet_link, m.status, m.created_at, m.zoom_meeting_id, m.zoom_passcode,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name, u.name AS organizer_name
       FROM meetings m
       LEFT JOIN clients c ON m.client_id = c.id
       LEFT JOIN users   u ON m.organizer_id = u.id
       WHERE ${where}
       ORDER BY m.meeting_date ASC, m.start_time ASC
       LIMIT 500`, params);
    if (rows.length) {
      const ids = rows.map(r => r.id);
      const [atts] = await db.query(
        `SELECT ma.meeting_id, ma.user_id, u.name
         FROM meeting_attendees ma JOIN users u ON ma.user_id = u.id
         WHERE ma.meeting_id IN (${ids.map(()=>'?').join(',')})`, ids);
      const byMtg = {};
      for (const a of atts) (byMtg[a.meeting_id] = byMtg[a.meeting_id] || []).push({ id: a.user_id, name: a.name });
      for (const r of rows) r.attendees = byMtg[r.id] || [];
    }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Slot map for a given date — used by the scheduler UI.
app.get('/api/meetings/slots', requireAuth, async (req, res) => {
  try {
    const date = req.query.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
    const userIds = String(req.query.userIds || '')
      .split(',').map(s => parseInt(s, 10)).filter(n => Number.isFinite(n) && n > 0);
    // Off-day check (Sunday + holidays) — return empty slots with a reason.
    const off = await (async () => {
      try {
        const holidays = await loadHolidaysSet();
        const d = new Date(date + 'T00:00:00');
        if (d.getDay() === 0) return { off: true, reason: 'Sunday' };
        if (isLastSaturdayOfMonth(date)) return { off: true, reason: 'Last Saturday (off)' };
        if (holidays.has(date)) return { off: true, reason: 'Holiday' };
        return { off: false };
      } catch { return { off: false }; }
    })();
    if (off.off) return res.json({ date, off: true, reason: off.reason, slots: [], busyRanges: {} });
    const { slots, busyRanges } = await buildMeetingSlots(date, userIds, req.session.userId);
    res.json({ date, off: false, slots, busyRanges });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Single meeting detail.
app.get('/api/meetings/:id', requireAuth, async (req, res) => {
  try {
    await ensureZoomColumns();
    const [[m]] = await db.query(
      `SELECT m.id, m.title, m.agenda, m.client_id, m.organizer_id,
              DATE_FORMAT(m.meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
              TIME_FORMAT(m.end_time,'%H:%i')   AS end_time,
              m.meet_link, m.status, m.recurrence_group_id, m.zoom_meeting_id, m.zoom_passcode,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name, u.name AS organizer_name
       FROM meetings m
       LEFT JOIN clients c ON m.client_id = c.id
       LEFT JOIN users   u ON m.organizer_id = u.id
       WHERE m.id = ?`, [req.params.id]);
    if (!m) return res.status(404).json({ error: 'not found' });
    const [atts] = await db.query(
      `SELECT u.id, u.name, u.email FROM meeting_attendees ma
       JOIN users u ON ma.user_id = u.id WHERE ma.meeting_id = ?`, [req.params.id]);
    m.attendees = atts;
    // How many occurrences of this series are still standing from this date on.
    // The cancel prompt needs it to offer taking the whole tail down at once —
    // without it a mis-set recurrence costs up to 120 individual cancellations.
    m.series_remaining = 0;
    if (m.recurrence_group_id) {
      const [[c]] = await db.query(
        `SELECT COUNT(*) AS n FROM meetings
         WHERE recurrence_group_id = ? AND meeting_date >= ? AND status = 'scheduled'`,
        [m.recurrence_group_id, m.meeting_date]);
      m.series_remaining = c.n;
    }
    res.json(m);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Create meeting + notify.
// Expands a recurrence rule into the list of meeting_date strings it covers.
// Capped so a mistyped "repeat until 2099" can't spawn thousands of rows.
const RECURRENCE_MAX_OCCURRENCES = 120;
function generateRecurrenceDates(startDateStr, frequency, untilStr, customDays) {
  const start = new Date(startDateStr + 'T00:00:00Z');
  const until = new Date(untilStr + 'T00:00:00Z');
  const dates = [];
  if (until < start) return dates;
  if (frequency === 'monthly') {
    const cur = new Date(start);
    while (cur <= until && dates.length < RECURRENCE_MAX_OCCURRENCES) {
      dates.push(cur.toISOString().split('T')[0]);
      cur.setUTCMonth(cur.getUTCMonth() + 1);
    }
    return dates;
  }
  const customSet = new Set((customDays || []).map(d => parseInt(d, 10)));
  const startDow = start.getUTCDay();
  const cur = new Date(start);
  while (cur <= until && dates.length < RECURRENCE_MAX_OCCURRENCES) {
    const dow = cur.getUTCDay(); // 0=Sun..6=Sat
    let include = false;
    if (frequency === 'daily') include = true;
    else if (frequency === 'weekday') include = dow !== 0; // Mon–Sat
    else if (frequency === 'weekly') include = dow === startDow;
    else if (frequency === 'custom') include = customSet.has(dow);
    if (include) dates.push(cur.toISOString().split('T')[0]);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

// True when the meeting's date + start time (IST) is already in the past.
function meetingStarted(dateStr, startTime) {
  const d = String(dateStr || '').slice(0, 10), t = String(startTime || '00:00').slice(0, 5);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const nowIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 16).replace('T', ' ');
  return `${d} ${t}` < nowIst;
}

app.post('/api/meetings', requireAuth, async (req, res) => {
  try {
    const { title, agenda, client_id, meeting_date, start_time, end_time, meet_link, attendee_ids,
            frequency, repeat_until, repeat_days } = req.body;
    if (!title || !meeting_date || !start_time || !end_time) {
      return res.status(400).json({ error: 'title, meeting_date, start_time, end_time required' });
    }
    const organizerId = req.session.userId;

    const freq = ['daily','weekday','weekly','monthly','custom'].includes(frequency) ? frequency : null;
    let occurrenceDates = [meeting_date];
    if (freq) {
      if (!repeat_until) return res.status(400).json({ error: 'Pick a "repeat until" date for a recurring meeting' });
      if (freq === 'custom' && !(Array.isArray(repeat_days) && repeat_days.length)) {
        return res.status(400).json({ error: 'Select at least one day to repeat on' });
      }
      occurrenceDates = generateRecurrenceDates(meeting_date, freq, repeat_until, repeat_days);
      if (!occurrenceDates.length) return res.status(400).json({ error: 'No occurrences fall in the selected range' });
    }

    // No link pasted: a real Zoom meeting when Zoom is set up, else a Google
    // Meet link if that is. Either one is reused across every occurrence.
    let finalLink = meet_link || null;
    let zoom = null;   // { join_url, id, password } — kept for the copied invitation
    // "Create a meeting link" unticked: no Zoom / Meet link is made.
    const wantLink = req.body.create_link !== false;
    // A meeting whose start has already passed is a record, not news: no email.
    const started = meetingStarted(meeting_date, start_time);
    if (!finalLink && wantLink) {
      // The person scheduling it should be its host, so Zoom is given their
      // own address. Matching is by email, so it only works while their ERP
      // address is the one they use on Zoom; when it is not, the helper falls
      // back to the app's own account rather than failing.
      const [[organizer]] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [organizerId]);
      zoom = await createZoomMeetingLink({
        title, agenda, dateStr: meeting_date, startTime: start_time, endTime: end_time,
        recurring: occurrenceDates.length > 1,
        hostEmail: (organizer && organizer.email) || null,
      });
      if (zoom) finalLink = zoom.join_url;
    }
    await ensureZoomColumns();
    if (!finalLink && wantLink) {
      const attEmails = [];
      const attIdArr = Array.isArray(attendee_ids) ? attendee_ids : [];
      if (attIdArr.length) {
        const [emails] = await db.query(
          `SELECT email FROM users WHERE id IN (${attIdArr.map(()=>'?').join(',')})`, attIdArr);
        for (const r of emails) if (r.email) attEmails.push(r.email);
      }
      finalLink = await createGoogleMeetLink({
        title, dateStr: meeting_date, startTime: start_time, endTime: end_time,
        attendeeEmails: attEmails
      });
    }

    const recurrenceGroupId = freq ? `rg_${Date.now()}_${organizerId}` : null;
    const newIds = [];
    for (const d of occurrenceDates) {
      const [result] = await db.query(
        `INSERT INTO meetings (title, agenda, client_id, organizer_id, meeting_date, start_time, end_time, meet_link, recurrence_group_id, zoom_meeting_id, zoom_passcode)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [title, agenda || null, client_id || null, organizerId, d, start_time, end_time, finalLink, recurrenceGroupId,
         zoom ? zoom.id : null, zoom ? zoom.password : null]);
      const newId = result.insertId;
      newIds.push(newId);
      if (Array.isArray(attendee_ids) && attendee_ids.length) {
        const values = attendee_ids.filter(n => Number.isFinite(parseInt(n))).map(uid => [newId, parseInt(uid)]);
        if (values.length) {
          await db.query(
            `INSERT IGNORE INTO meeting_attendees (meeting_id, user_id) VALUES ${values.map(()=>'(?,?)').join(',')}`,
            values.flat());
        }
      }
    }
    // One WhatsApp ping for the series (not one per occurrence) — the existing
    // 10-min pre-meeting reminder cron still fires individually for each date.
    if (!started) sendMeetingNotification(newIds[0], 'created').catch(e => console.error('notify err:', e.message));
    res.json({ ok: true, id: newIds[0], meet_link: finalLink, count: newIds.length, notified: !started });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reschedule / edit meeting + notify.
app.put('/api/meetings/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const { title, agenda, client_id, meeting_date, start_time, end_time, meet_link, attendee_ids } = req.body;
    // Formatted in SQL: the driver returns meeting_date as a JS Date, and
    // String(Date).slice(0,10) ("Wed Sep 23") never equalled the form's
    // "2026-09-23" — so every edit counted as a reschedule, reset the
    // reminder and emailed everyone "Meeting Rescheduled".
    const [[existing]] = await db.query(
      `SELECT organizer_id, DATE_FORMAT(meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(start_time,'%H:%i') AS start_time, TIME_FORMAT(end_time,'%H:%i') AS end_time
         FROM meetings WHERE id=?`, [id]);
    if (!existing) return res.status(404).json({ error: 'not found' });
    // Only the organizer, or an admin — the role, or Scheduler at the "Admin"
    // level in Access Control (admin_meetings); userCanDo says yes to every admin.
    if (existing.organizer_id !== req.session.userId && !(await userCanDo(req.session, 'admin_meetings'))) {
      return res.status(403).json({ error: 'only organizer or admin can edit' });
    }
    const rescheduled = (meeting_date && String(meeting_date).slice(0,10) !== existing.meeting_date)
                    || (start_time && String(start_time).slice(0,5) !== existing.start_time)
                    || (end_time   && String(end_time).slice(0,5)   !== existing.end_time);
    await db.query(
      `UPDATE meetings SET
         title=COALESCE(?,title), agenda=?, client_id=?,
         meeting_date=COALESCE(?,meeting_date),
         start_time=COALESCE(?,start_time), end_time=COALESCE(?,end_time),
         meet_link=COALESCE(?,meet_link)${rescheduled ? ', reminder_sent=0' : ''}
       WHERE id=?`,
      [title, agenda || null, client_id || null, meeting_date || null, start_time || null, end_time || null, meet_link || null, id]);
    if (Array.isArray(attendee_ids)) {
      await db.query('DELETE FROM meeting_attendees WHERE meeting_id=?', [id]);
      const values = attendee_ids.filter(n => Number.isFinite(parseInt(n))).map(uid => [id, parseInt(uid)]);
      if (values.length) {
        await db.query(
          `INSERT IGNORE INTO meeting_attendees (meeting_id, user_id) VALUES ${values.map(()=>'(?,?)').join(',')}`,
          values.flat());
      }
    }
    // An edit that keeps the date and time is an update, not a new meeting.
    // Editing a meeting that has already started (or moving it into the past)
    // tells nobody.
    const started = meetingStarted(meeting_date || existing.meeting_date, start_time || existing.start_time);
    if (!started) sendMeetingNotification(id, rescheduled ? 'rescheduled' : 'updated').catch(e => console.error('notify err:', e.message));
    res.json({ ok: true, rescheduled, notified: !started });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Change meeting status — mark done / reopen. Organizer or admin only.
app.put('/api/meetings/:id/status', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const status = String(req.body.status || '');
    if (!['scheduled', 'done', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const [[existing]] = await db.query('SELECT organizer_id FROM meetings WHERE id=?', [id]);
    if (!existing) return res.status(404).json({ error: 'not found' });
    if (existing.organizer_id !== req.session.userId && !(await userCanDo(req.session, 'admin_meetings'))) {
      return res.status(403).json({ error: 'only organizer or admin can change status' });
    }
    await db.query('UPDATE meetings SET status=? WHERE id=?', [status, id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Cancel (soft) — status flips to cancelled, notification fires.
// scope=following cancels every later occurrence of the same recurring series
// too. A recurrence is stored as one independent row per date, so without this
// a series set up by mistake takes one cancellation per row to undo.
app.delete('/api/meetings/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const [[existing]] = await db.query(
      `SELECT organizer_id, recurrence_group_id,
              DATE_FORMAT(meeting_date,'%Y-%m-%d') AS meeting_date
       FROM meetings WHERE id=?`, [id]);
    if (!existing) return res.status(404).json({ error: 'not found' });
    if (existing.organizer_id !== req.session.userId && !(await userCanDo(req.session, 'admin_meetings'))) {
      return res.status(403).json({ error: 'only organizer or admin can cancel' });
    }
    let cancelled = 1;
    if (req.query.scope === 'following' && existing.recurrence_group_id) {
      const [r] = await db.query(
        `UPDATE meetings SET status='cancelled'
         WHERE recurrence_group_id = ? AND meeting_date >= ? AND status = 'scheduled'`,
        [existing.recurrence_group_id, existing.meeting_date]);
      cancelled = r.affectedRows;
    } else {
      await db.query("UPDATE meetings SET status='cancelled' WHERE id=?", [id]);
    }
    // One notification for the whole batch — cancelling 90 rows should not mean
    // 90 emails landing on every attendee.
    sendMeetingNotification(id, 'cancelled').catch(e => console.error('notify err:', e.message));
    res.json({ ok: true, cancelled });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
};
