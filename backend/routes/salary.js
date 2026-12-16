// Salary Calculator — monthly pay worked out from a person's approved leave,
// work-from-home and extra-working records.
//
// Only the user ids in viewerIds (SALARY_VIEWER_IDS in server.js) reach any of
// this, and the server checks that on every request: the hidden sidebar entry
// is a convenience, not the rule.
//
// The monthly salary is NOT stored. It is typed in on the page and sent with
// the request, which is deliberate: the database has no salary column for
// employees, and adding one would put everybody's pay at rest behind whatever
// the next permission change does. Nothing here writes anything.
//
// Every number the policy can change lives in CONFIG, so a rule change is an
// edit there and not a hunt through the arithmetic.

const CONFIG = {
  wfhFreePerMonth: 1,                // WFH days allowed with no deduction
  wfhDeductionRate: 0.5,             // each further WFH day costs half a day's pay
  paidLeavesPerMonth: 1,             // full-day leaves that cost nothing
  unpaidLeaveRate: 1,                // each further leave costs a full day's pay
  halfDayRate: 0.5,                  // each half day costs half a day's pay, from the first
  unusedPaidLeaveBonus: true,        // taking no leave pays one extra day
  // Extra working, in bands (set by the user on 2026-12-08): under 3 hours on
  // a date earns nothing at all, 3 to 6 hours is half a day, and ABOVE 6 hours
  // is a full day. Six hours exactly is still a half day -- the rule is "6 se
  // uppar", above six.
  // ⚠️ This replaced a single 5-hour threshold with no lower bound, and it
  // changes the policy document's own Test 2: that case has a 150-minute entry
  // which used to earn half a day and now earns nothing, taking its answer
  // from 38,500 to 37,800.
  extraWorkingMinMinutes: 180,       // below this, nothing is earned
  extraWorkingHalfUptoMinutes: 360,  // up to and including this, half a day
  extraWorkingHalfDayValue: 0.5,
};

// The calculator's own names. The database spells them differently
// (leave_requests.leave_type), and dbTypeToRecordType below is the only place
// the two meet.
const TYPES = {
  EXTRA: 'EXTRA_WORKING',
  WFH: 'WFH',
  LEAVE: 'FULL_DAY_LEAVE',
  HALF: 'HALF_DAY_LEAVE',
};

const DB_TYPE_TO_RECORD_TYPE = {
  extra_working: TYPES.EXTRA,
  work_from_home: TYPES.WFH,
  full_day: TYPES.LEAVE,
  half_day: TYPES.HALF,
};

const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const daysInMonth = (year, month) => new Date(year, month, 0).getDate();   // month is 1-12
const pad = n => String(n).padStart(2, '0');
const minToHours = m => `${Math.floor(m / 60)}h ${pad(m % 60)}m`;

// A date belongs to the month only if it reads as one. "2026-11-31" does not.
function inMonth(dateStr, year, month) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y !== year || mo !== month) return false;
  return d >= 1 && d <= daysInMonth(y, mo);
}

/**
 * Nothing is guessed. A record that cannot be read -- no minutes on an extra
 * working day, an unknown type, a date that is not a date -- is neither
 * silently dropped nor counted: it comes back in `ignored` with the reason, so
 * a person can look at it. Half pay for a day nobody can explain is worse
 * than a question.
 *
 * Half-day leave costs half a day's pay from the first one -- there is no free
 * half day the way there is a free full-day leave.
 *
 * @param {number} monthlySalary
 * @param {number} year            e.g. 2026
 * @param {number} month           1-12
 * @param {Array} records          { type, status, dates: [...], minutes? }
 *                                 `dates` may be ['2026-11-05'] or
 *                                 [{ date, minutes }] for extra working.
 * @param {object} [config]        overrides for CONFIG
 */
function calculateSalary(monthlySalary, year, month, records = [], config = {}) {
  const C = { ...CONFIG, ...config };
  const totalDays = daysInMonth(year, month);
  const perDayRate = monthlySalary / totalDays;

  const ignored = [];
  // Each date counted once per type: two approved WFH requests naming the same
  // day are one day off, not two deductions.
  const seen = {
    [TYPES.EXTRA]: new Map(),
    [TYPES.WFH]: new Set(),
    [TYPES.LEAVE]: new Set(),
    [TYPES.HALF]: new Set(),
  };

  for (const rec of records) {
    const type = String(rec.type || '').toUpperCase();
    const status = String(rec.status || '').toUpperCase();

    if (!Object.values(TYPES).includes(type)) {
      ignored.push({ record: rec, reason: `unknown type "${rec.type}"`, needsAnswer: true });
      continue;
    }
    if (status !== 'APPROVED') {
      ignored.push({ record: rec, reason: `status is ${status || 'missing'}, not approved` });
      continue;
    }

    const list = Array.isArray(rec.dates) ? rec.dates : (rec.date ? [rec.date] : []);
    if (!list.length) {
      ignored.push({ record: rec, reason: 'no dates on the record', needsAnswer: true });
      continue;
    }

    for (const entry of list) {
      const dateStr = typeof entry === 'string' ? entry : (entry && entry.date);
      if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) {
        ignored.push({ record: rec, date: dateStr, reason: 'unreadable date', needsAnswer: true });
        continue;
      }
      if (!inMonth(dateStr, year, month)) {
        ignored.push({ record: rec, date: dateStr, reason: 'falls outside the month being paid' });
        continue;
      }

      if (type === TYPES.EXTRA) {
        // Minutes may sit on the date or on the record; several entries on one
        // date add up, which is why this is a running total per date.
        const raw = (typeof entry === 'object' && entry.minutes != null) ? entry.minutes : rec.minutes;
        const mins = Number(raw);
        if (!Number.isFinite(mins) || mins <= 0) {
          ignored.push({ record: rec, date: dateStr, reason: 'extra working with no usable minutes', needsAnswer: true });
          continue;
        }
        seen[TYPES.EXTRA].set(dateStr, (seen[TYPES.EXTRA].get(dateStr) || 0) + Math.round(mins));
      } else {
        seen[type].add(dateStr);
      }
    }
  }

  // ── Extra working ──────────────────────────────────────────────────────
  const extraDays = [...seen[TYPES.EXTRA].entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, minutes]) => {
      // A date below the lower band is still listed, with a day value of 0:
      // somebody who worked two hours and got nothing should be able to see
      // that it was counted and why it paid nothing.
      const kind = minutes > C.extraWorkingHalfUptoMinutes ? 'full'
        : minutes >= C.extraWorkingMinMinutes ? 'half' : 'none';
      const dayValue = kind === 'full' ? 1 : kind === 'half' ? C.extraWorkingHalfDayValue : 0;
      return { date, minutes, hours: minToHours(minutes), kind,
               dayValue, amount: round2(dayValue * perDayRate) };
    });
  const extraDayValue = extraDays.reduce((s, d) => s + d.dayValue, 0);
  const extraWorkingAmount = round2(extraDayValue * perDayRate);

  // ── Work from home ─────────────────────────────────────────────────────
  const wfhDates = [...seen[TYPES.WFH]].sort();
  const wfhExcess = Math.max(0, wfhDates.length - C.wfhFreePerMonth);
  const wfhDeduction = round2(wfhExcess * C.wfhDeductionRate * perDayRate);

  // ── Full day leave ─────────────────────────────────────────────────────
  const leaveDates = [...seen[TYPES.LEAVE]].sort();
  const paidLeaveUsed = Math.min(leaveDates.length, C.paidLeavesPerMonth);
  const unpaidLeaves = Math.max(0, leaveDates.length - C.paidLeavesPerMonth);
  const unpaidLeaveDeduction = round2(unpaidLeaves * C.unpaidLeaveRate * perDayRate);
  const unusedPaidLeaves = Math.max(0, C.paidLeavesPerMonth - leaveDates.length);
  const unusedLeaveBonus = C.unusedPaidLeaveBonus ? round2(unusedPaidLeaves * perDayRate) : 0;

  // ── Half day leave ─────────────────────────────────────────────────────
  // Half a day's pay each, from the first one: there is no free half day the
  // way there is a free full-day leave. The user settled this on 2026-12-08
  // ("1 halfday par din ka aadha cut hoga"); until then these were counted and
  // flagged but never priced.
  const halfDayDates = [...seen[TYPES.HALF]].sort();
  const halfDayDeduction = round2(halfDayDates.length * C.halfDayRate * perDayRate);

  // ── The sum ────────────────────────────────────────────────────────────
  // Rounded once, at the end, from the unrounded parts: rounding each line
  // first and adding those makes the total drift by a paisa or two.
  const netExact = monthlySalary
    + (extraDayValue * perDayRate)
    + (unusedPaidLeaves * (C.unusedPaidLeaveBonus ? 1 : 0) * perDayRate)
    - (wfhExcess * C.wfhDeductionRate * perDayRate)
    - (unpaidLeaves * C.unpaidLeaveRate * perDayRate)
    - (halfDayDates.length * C.halfDayRate * perDayRate);

  return {
    month: `${year}-${pad(month)}`, totalDays,
    monthlySalary, perDayRate: round2(perDayRate),
    extraWorking: { days: extraDays, totalDayValue: extraDayValue, amount: extraWorkingAmount },
    wfh: { dates: wfhDates, total: wfhDates.length, allowed: C.wfhFreePerMonth,
           excess: wfhExcess, deduction: wfhDeduction },
    leave: { dates: leaveDates, total: leaveDates.length, paid: paidLeaveUsed,
             unpaid: unpaidLeaves, deduction: unpaidLeaveDeduction,
             unusedPaidLeaves, bonus: unusedLeaveBonus },
    halfDay: { dates: halfDayDates, total: halfDayDates.length,
               rate: C.halfDayRate, deduction: halfDayDeduction },
    ignored,
    netSalary: round2(netExact),
  };
}

// A leave_requests row as the calculator wants it. dates_json is the real
// source -- it holds the scattered dates a single request can cover, and for
// extra working the minutes already summed per date. from_date..to_date is the
// fallback for a row whose dates_json cannot be read.
function rowToRecord(row) {
  const type = DB_TYPE_TO_RECORD_TYPE[row.leave_type] || row.leave_type;
  const ymd = d => {
    if (!d) return null;
    if (typeof d === 'string') return d.slice(0, 10);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  let dates = [];
  let parsed = null;
  try { parsed = JSON.parse(row.dates_json || 'null'); } catch { parsed = null; }

  if (Array.isArray(parsed) && parsed.length) {
    dates = parsed.map(d => {
      if (typeof d === 'string') return { date: d.slice(0, 10) };
      const date = ymd(d && d.date);
      // The day object carries its own minutes (the sum of its entries); fall
      // back to adding the entries up when it does not.
      let minutes = d && d.minutes != null ? Number(d.minutes)
        : (d && d.hours != null ? Math.round(Number(d.hours) * 60) : null);
      if (!Number.isFinite(minutes) && d && Array.isArray(d.entries)) {
        const sum = d.entries.reduce((s, e) => {
          const m = e.minutes != null ? Number(e.minutes)
            : (e.hours != null ? Number(e.hours) * 60 : 0);
          return s + (Number.isFinite(m) ? m : 0);
        }, 0);
        minutes = sum > 0 ? Math.round(sum) : null;
      }
      return minutes != null ? { date, minutes } : { date };
    });
  } else {
    // Every day from from_date to to_date, inclusive.
    const from = ymd(row.from_date), to = ymd(row.to_date) || ymd(row.from_date);
    if (from) {
      for (let d = new Date(from + 'T00:00:00'); ymd(d) <= to; d.setDate(d.getDate() + 1)) {
        dates.push({ date: ymd(d) });
      }
    }
  }

  return { id: row.id, type, status: String(row.status || '').toUpperCase(), dates };
}

// Week off = every Sunday, plus the LAST Saturday of the month. Confirmed
// against the accountant's own sheet: Nov-2025 has five Sundays and its last
// Saturday is the 29th, which is the 6 that sheet shows. A month with four
// Sundays therefore gives 5, not 6 -- the count is not a constant.
function weekOffsFor(year, month) {
  const days = daysInMonth(year, month);
  const sundays = [], saturdays = [];
  for (let d = 1; d <= days; d++) {
    const w = new Date(year, month - 1, d).getDay();
    if (w === 0) sundays.push(d);
    else if (w === 6) saturdays.push(d);
  }
  const lastSaturday = saturdays[saturdays.length - 1] || null;
  const dates = sundays.slice();
  if (lastSaturday) dates.push(lastSaturday);
  dates.sort((a, b) => a - b);
  const iso = d => `${year}-${pad(month)}-${pad(d)}`;
  return { total: dates.length, dates: dates.map(iso),
           sundays: sundays.map(iso), lastSaturday: lastSaturday ? iso(lastSaturday) : null };
}

module.exports = function registerSalaryRoutes(app, deps) {
  const { db, requireAuth, canSeeSalary, canSeeSalaryFor, ensureBasicSalaryColumn } = deps;

  // canSeeSalary (server.js) covers Naman's hardcoded id and an Access
  // Control grant; while impersonating (the Dashboard switcher makes
  // req.session.userId the viewed employee's), it checks THAT person's
  // grant, same parity "View as Employee" already gives everywhere else.
  // Used by the employees list and Payroll/Attendance Register — pages that
  // show EVERYONE, so there is no "it's just my own row" exception to make.
  const guard = async (req, res) => {
    if (await canSeeSalary(req.session)) return false;
    res.status(403).json({ error: 'Not available for your account' });
    return true;
  };

  // The dropdown: who a salary can be worked out for.
  //
  // `role <> 'client' AND client_id IS NULL` is the house test for "a person
  // who works here" (the company-directory query in server.js uses the same
  // pair): client-portal logins live in this table too, and without both halves
  // the dropdown lists clients -- "Allcor Panel", "Ambraee" -- next to staff.
  // No active/inactive test is needed: Deactivate archives the row and DELETES
  // it, so anybody still in `users` is current.
  app.get('/api/salary/employees', requireAuth, async (req, res) => {
    if (await guard(req, res)) return;
    try {
      const [rows] = await db.query(
        `SELECT id, name, role, department FROM users
          WHERE role <> 'client' AND client_id IS NULL
          ORDER BY name`);
      res.set('Cache-Control', 'no-store');
      res.json({ employees: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // The payroll register: one row per employee for a month, in the shape the
  // accountant's sheet uses. Reads only.
  //
  // PL / A / HL / WFH / CW come out of the SAME calculateSalary() the Salary
  // Calculator page uses, so the two screens can never disagree about a
  // person's month. P is not here: the biometric punches are not mapped to
  // ERP users (0 of 40 emp_codes), and seven people work from home and never
  // punch at all, so the server has nothing honest to put in it.
  app.get('/api/salary/register', requireAuth, async (req, res) => {
    if (await guard(req, res)) return;

    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 ||
        !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Pick a month' });
    }

    try {
      const [employees] = await db.query(
        `SELECT id, name, department FROM users
          WHERE role <> 'client' AND client_id IS NULL
          ORDER BY name`);

      const days = daysInMonth(year, month);
      const first = `${year}-${pad(month)}-01`;
      const last = `${year}-${pad(month)}-${pad(days)}`;

      // One query for everyone. Forty-five separate round trips would be silly,
      // and the month window is widened by one on each side for the same reason
      // the single-person route does it -- a request can straddle two months.
      const [all] = await db.query(
        `SELECT id, user_id, leave_type, from_date, to_date, dates_json, status
           FROM leave_requests
          WHERE status = 'approved'
            AND from_date <= DATE_ADD(?, INTERVAL 1 MONTH)
            AND (to_date IS NULL OR to_date >= DATE_SUB(?, INTERVAL 1 MONTH))`,
        [last, first]);
      const byUser = new Map();
      for (const r of all) {
        if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
        byUser.get(r.user_id).push(r);
      }

      const weekOff = weekOffsFor(year, month);
      const [holidays] = await db.query(
        `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS date, name
           FROM holidays WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date`,
        [first, last]);

      const rows = employees.map(e => {
        // Run the calculator with the month's own length as the salary. That
        // makes the per-day rate exactly 1, so `netSalary` comes back as the
        // PAYABLE DAYS -- the register's figure is the Salary Calculator's
        // answer expressed in days, not a second implementation of it. The two
        // screens cannot drift apart, and there is a test holding them equal.
        const r = calculateSalary(days, year, month, (byUser.get(e.id) || []).map(rowToRecord));
        return {
          id: e.id, name: e.name, department: e.department || '',
          pl: r.leave.paid,                    // the paid leave, taken
          a: r.leave.unpaid,                   // full-day leave beyond it
          hl: r.halfDay.total,                 // half day -- policy still silent
          wfh: r.wfh.total,
          cw: r.extraWorking.totalDayValue,    // extra working, in days
          wfhFree: r.wfh.allowed, wfhExcess: r.wfh.excess,
          // An extra day for a paid leave not taken, and half a day off for
          // each WFH beyond the free one. The register has to carry both or it
          // disagrees with the Salary Calculator about the same person.
          bonusDays: r.leave.unusedPaidLeaves,
          wfhCutDays: r.wfh.excess * 0.5,
          halfDayCutDays: r.halfDay.total * 0.5,
          // The whole month as the calculator sees it, in days. The page lays
          // its working out column by column and must land back on this: there
          // is a test holding the two equal for every person.
          netDays: r.netSalary,
          needsAnswer: (r.ignored || []).filter(i => i.needsAnswer).length,
        };
      });

      res.set('Cache-Control', 'no-store');
      res.json({ month: `${year}-${pad(month)}`, daysInMonth: days, weekOff, holidays, rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // The attendance register: one calendar per employee for a month, built
  // from the SAME calculateSalary() the register and calculator use -- the
  // per-day grid and the money page can never disagree about which dates were
  // what. View only: no in/out times here, because the biometric punches are
  // not mapped to ERP user ids (see the note on the register route above), so
  // the server has nothing honest to put in a time column yet. Status per day
  // comes only from approved leave_requests, in this priority order: Holiday,
  // Week off, Half day leave, Full day leave (paid vs unpaid), WFH (paid vs
  // chargeable), else Present -- a working day with nothing on record, not a
  // verified punch. Extra working (CW) is an overlay on top of whatever the
  // day already is, since a person can work extra on a Sunday or a holiday.
  app.get('/api/salary/attendance-register', requireAuth, async (req, res) => {
    if (await guard(req, res)) return;

    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 ||
        !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Pick a month' });
    }

    try {
      const [employees] = await db.query(
        `SELECT id, name, department FROM users
          WHERE role <> 'client' AND client_id IS NULL
          ORDER BY name`);

      const days = daysInMonth(year, month);
      const first = `${year}-${pad(month)}-01`;
      const last = `${year}-${pad(month)}-${pad(days)}`;

      const [all] = await db.query(
        `SELECT id, user_id, leave_type, from_date, to_date, dates_json, status
           FROM leave_requests
          WHERE status = 'approved'
            AND from_date <= DATE_ADD(?, INTERVAL 1 MONTH)
            AND (to_date IS NULL OR to_date >= DATE_SUB(?, INTERVAL 1 MONTH))`,
        [last, first]);
      const byUser = new Map();
      for (const r of all) {
        if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
        byUser.get(r.user_id).push(r);
      }

      const weekOff = weekOffsFor(year, month);
      const weekOffSet = new Set(weekOff.dates);
      const [holidays] = await db.query(
        `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS date, name
           FROM holidays WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date`,
        [first, last]);
      const holidayMap = new Map(holidays.map(h => [h.date, h.name]));

      const employeesOut = employees.map(e => {
        const r = calculateSalary(days, year, month, (byUser.get(e.id) || []).map(rowToRecord));

        // First N (the free quota) are the paid/free ones; the dates arrays
        // come back sorted, so this is the same split calculateSalary itself
        // made when it counted paid vs unpaid, pl vs wfh-excess.
        const plDates = r.leave.dates.slice(0, r.leave.paid);
        const aDates = r.leave.dates.slice(r.leave.paid);
        const pwfhDates = r.wfh.dates.slice(0, r.wfh.allowed);
        const wfhDates = r.wfh.dates.slice(r.wfh.allowed);
        const hlDates = r.halfDay.dates;
        const cwByDate = new Map(r.extraWorking.days.map(d => [d.date, d]));

        const dayOf = iso => {
          if (holidayMap.has(iso)) return { status: 'H', label: holidayMap.get(iso) };
          if (weekOffSet.has(iso)) return { status: 'WO' };
          if (hlDates.includes(iso)) return { status: 'HL' };
          if (plDates.includes(iso)) return { status: 'PL' };
          if (aDates.includes(iso)) return { status: 'A' };
          if (pwfhDates.includes(iso)) return { status: 'PWFH' };
          if (wfhDates.includes(iso)) return { status: 'WFH' };
          return { status: 'P' };
        };

        const daysOut = {};
        for (let d = 1; d <= days; d++) {
          const iso = `${year}-${pad(month)}-${pad(d)}`;
          const base = dayOf(iso);
          const cw = cwByDate.get(iso);
          daysOut[iso] = cw ? { ...base, cw: { minutes: cw.minutes, kind: cw.kind } } : base;
        }

        return {
          id: e.id, name: e.name, department: e.department || '',
          days: daysOut,
          summary: {
            p: days - r.leave.dates.length - r.halfDay.dates.length - r.wfh.dates.length
                 - weekOff.total - holidays.length,
            pl: plDates.length, a: aDates.length, hl: hlDates.length,
            pwfh: pwfhDates.length, wfh: wfhDates.length,
            wo: weekOff.total, h: holidays.length,
            cw: r.extraWorking.totalDayValue,
          },
          needsAnswer: (r.ignored || []).filter(i => i.needsAnswer).length,
        };
      });

      res.set('Cache-Control', 'no-store');
      res.json({ month: `${year}-${pad(month)}`, daysInMonth: days, weekOff, holidays, employees: employeesOut });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // The calculation. Reads only; the salary comes in with the request.
  // Serves BOTH My Salary (userId is always the caller's own) and Team Salary
  // (userId can be anyone) — canSeeSalaryFor allows your own row unconditionally
  // and falls back to the full canSeeSalary() grant for anyone else's.
  app.get('/api/salary/calculate', requireAuth, async (req, res) => {
    const userId = Number(req.query.userId);
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    const monthlySalary = Number(req.query.salary);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Pick an employee' });
    }
    if (!(await canSeeSalaryFor(req.session, userId))) {
      return res.status(403).json({ error: 'Not available for your account' });
    }
    if (!Number.isInteger(year) || year < 2000 || year > 2100 ||
        !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Pick a month' });
    }
    if (!Number.isFinite(monthlySalary) || monthlySalary <= 0) {
      return res.status(400).json({ error: 'Enter the monthly salary' });
    }

    try {
      // Same test as the dropdown, so a client-portal id typed into the query
      // string cannot be "paid" either.
      const [[emp]] = await db.query(
        `SELECT id, name, department, DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date
           FROM users WHERE id = ? AND role <> 'client' AND client_id IS NULL`,
        [userId]);
      if (!emp) return res.status(404).json({ error: 'No such employee' });

      // A request can start in one month and end in the next, so the window is
      // widened by a month on each side; calculateSalary throws out every date
      // that does not belong to the month being paid.
      const first = `${year}-${pad(month)}-01`;
      const last = `${year}-${pad(month)}-${pad(daysInMonth(year, month))}`;
      const [rows] = await db.query(
        `SELECT id, leave_type, from_date, to_date, dates_json, status
           FROM leave_requests
          WHERE user_id = ? AND status = 'approved'
            AND from_date <= DATE_ADD(?, INTERVAL 1 MONTH)
            AND (to_date IS NULL OR to_date >= DATE_SUB(?, INTERVAL 1 MONTH))
          ORDER BY from_date`,
        [userId, last, first]);

      const result = calculateSalary(monthlySalary, year, month, rows.map(rowToRecord));
      res.set('Cache-Control', 'no-store');
      res.json({
        // department and joining_date are for the salary slip's header only
        // (there is no job-title/"designation" column anywhere in the ERP, so
        // the slip does not show one rather than inventing a value).
        employee: { id: emp.id, name: emp.name, department: emp.department || null, joiningDate: emp.joining_date || null },
        recordsRead: rows.length, ...result,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Basic Salary (2026-12-16) — used to be each browser's own localStorage,
  // never sent here at all; now one row per person on `users`, so whoever
  // typed it and whoever is looking (an admin via "View as", a Team Leader,
  // the person themselves on My Salary) see the identical figure. Shaped as
  // { [userId]: amount }, same shape `payrollBasicSalaries` always was, so
  // payroll.js's own cache/read-through keeps working unchanged.
  //
  // Full directory for anyone with the Team Salary grant (Payroll Register
  // needs everyone's row); otherwise just the caller's own — enough for My
  // Salary, and canSeeSalaryFor() already treats "my own row" as always
  // allowed regardless of the grant.
  app.get('/api/salary/basic-salaries', requireAuth, async (req, res) => {
    try {
      if (!(await ensureBasicSalaryColumn())) return res.json({});
      const hasTeamGrant = await canSeeSalary(req.session);
      const [rows] = hasTeamGrant
        ? await db.query(`SELECT id, basic_salary FROM users WHERE role<>'client' AND basic_salary IS NOT NULL`)
        : await db.query(`SELECT id, basic_salary FROM users WHERE id=? AND basic_salary IS NOT NULL`, [req.session.userId]);
      const map = {};
      for (const r of rows) map[r.id] = Number(r.basic_salary);
      res.set('Cache-Control', 'no-store');
      res.json(map);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Bulk-fill's own save — only ever the Team Salary grant (Payroll Register
  // is a team-only page to begin with), and only the rows actually touched:
  // a stale local cache re-sending everyone's figures on every save would
  // silently race another open tab's more recent edit.
  app.put('/api/salary/basic-salaries', requireAuth, async (req, res) => {
    try {
      if (!(await canSeeSalary(req.session))) return res.status(403).json({ error: 'Not available for your account' });
      if (!(await ensureBasicSalaryColumn())) return res.status(500).json({ error: 'Could not save. Please try again.' });
      const entries = Object.entries(req.body || {})
        .map(([id, amt]) => [parseInt(id, 10), Number(amt)])
        .filter(([id, amt]) => id > 0 && Number.isFinite(amt) && amt >= 0);
      for (const [id, amt] of entries) {
        await db.query('UPDATE users SET basic_salary=? WHERE id=?', [amt, id]);
      }
      res.json({ success: true, applied: entries.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // "Forget every saved basic salary" — used to mean "in this browser"; now
  // genuinely clears everyone's, so it stays behind the same Team Salary
  // grant as the write above.
  app.delete('/api/salary/basic-salaries', requireAuth, async (req, res) => {
    try {
      if (!(await canSeeSalary(req.session))) return res.status(403).json({ error: 'Not available for your account' });
      if (!(await ensureBasicSalaryColumn())) return res.status(500).json({ error: 'Could not clear. Please try again.' });
      await db.query(`UPDATE users SET basic_salary=NULL WHERE role<>'client'`);
      res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
};

// Exported so the arithmetic can be tested on its own, without a database.
module.exports.calculateSalary = calculateSalary;
module.exports.rowToRecord = rowToRecord;
module.exports.CONFIG = CONFIG;
module.exports.TYPES = TYPES;
