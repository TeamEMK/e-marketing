// Salary slip download — gated behind Simran Gurnani's approval for everyone
// except an admin. An admin downloads a salary slip straight off the Salary
// Calculator, same as always; anyone else who can reach that employee's row
// (their own, always; anyone else's needs Naman's hardcoded id or an Access
// Control grant — see canSeeSalaryFor in server.js) has to ask first. The
// user's own words, 2026-12-14: "request jayegi Simran Gurnani ko, jab wo
// allow karegi tab print/download ka option ayega."
//
// Scoped to (employee_id, month), not to who asked: once Simran approves a
// slip for Abhishek Jain / November 2026, that combination stays downloadable
// for anyone who can reach that employee's row — there is no "my own
// requests only" angle to this, matching how Payroll Register/Attendance
// Register already let any Team Salary viewer see any employee's month.
//
// Surfaced in the Approvals page's own "Salary Slip" tab, the same place
// Simran already checks for Extra Working — not a new place to look.
module.exports = function registerSalarySlipRequestRoutes(app, deps) {
  const { db, requireAuth, canSeeSalaryFor, approverId, sendMail, waTextToEmailHtml } = deps;

  let _tableReady = null;
  function ensureTable() {
    if (!_tableReady) _tableReady = (async () => {
      try {
        await db.query(`CREATE TABLE IF NOT EXISTS salary_slip_requests (
          id INT AUTO_INCREMENT PRIMARY KEY,
          requested_by INT NOT NULL,
          employee_id INT NOT NULL,
          month CHAR(7) NOT NULL,
          status ENUM('pending','approved','rejected') DEFAULT 'pending',
          decided_by INT DEFAULT NULL,
          decided_at TIMESTAMP NULL DEFAULT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_emp_month (employee_id, month),
          INDEX idx_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        return true;
      } catch (e) {
        console.error('salary_slip_requests:', e.message);
        _tableReady = null;
        return false;
      }
    })();
    return _tableReady;
  }

  const monthRe = /^\d{4}-(0[1-9]|1[0-2])$/;

  // Only Simran (approverId) or an admin decides a request — same shape as
  // the Extra Working "this now waits for Simran Gurnani" rule.
  const approverGuard = (req, res) => {
    if (req.session.role === 'admin' || Number(req.session.userId) === approverId) return false;
    res.status(403).json({ error: 'Only Simran Gurnani (or an admin) can decide this' });
    return true;
  };

  // Status for the Salary Calculator's own button: none | pending | approved | rejected.
  app.get('/api/salary/slip-request-status', requireAuth, async (req, res) => {
    const employeeId = Number(req.query.employeeId);
    const month = String(req.query.month || '');
    if (!Number.isInteger(employeeId) || employeeId <= 0 || !monthRe.test(month)) {
      return res.status(400).json({ error: 'Pick an employee and a month' });
    }
    if (!(await canSeeSalaryFor(req.session, employeeId))) {
      return res.status(403).json({ error: 'Not available for your account' });
    }
    try {
      if (!(await ensureTable())) return res.json({ status: 'none' });
      // Approved wins outright if it is ever present, even alongside an older
      // rejected row (a re-request after rejection does not erase the first).
      const [rows] = await db.query(
        `SELECT status FROM salary_slip_requests WHERE employee_id=? AND month=? ORDER BY FIELD(status,'approved','pending','rejected'), created_at DESC LIMIT 1`,
        [employeeId, month]
      );
      res.json({ status: rows[0] ? rows[0].status : 'none' });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // File a request. A pending or already-approved one for the same
  // employee+month is not duplicated — the caller just gets told what is
  // already true.
  app.post('/api/salary/slip-request', requireAuth, async (req, res) => {
    const employeeId = Number(req.body.employeeId);
    const month = String(req.body.month || '');
    if (!Number.isInteger(employeeId) || employeeId <= 0 || !monthRe.test(month)) {
      return res.status(400).json({ error: 'Pick an employee and a month' });
    }
    if (!(await canSeeSalaryFor(req.session, employeeId))) {
      return res.status(403).json({ error: 'Not available for your account' });
    }
    try {
      if (!(await ensureTable())) return res.status(500).json({ error: 'Could not file the request. Please try again.' });
      const [existing] = await db.query(
        `SELECT status FROM salary_slip_requests WHERE employee_id=? AND month=? AND status IN ('pending','approved') LIMIT 1`,
        [employeeId, month]
      );
      if (existing[0]) return res.json({ status: existing[0].status });

      await db.query(
        `INSERT INTO salary_slip_requests (requested_by, employee_id, month) VALUES (?,?,?)`,
        [req.session.userId, employeeId, month]
      );

      // Best-effort email to Simran, same plain style as an Extra Working
      // request — she also sees it next time she opens Approvals → Salary Slip.
      try {
        const [[requester]] = await db.query('SELECT name FROM users WHERE id=?', [req.session.userId]);
        const [[employee]] = await db.query('SELECT name FROM users WHERE id=?', [employeeId]);
        const [[sim]] = await db.query('SELECT email, notification_email, name FROM users WHERE id=?', [approverId]);
        const simEmail = sim && (sim.notification_email || sim.email);
        if (simEmail && sendMail) {
          const [y, m] = month.split('-');
          const monthName = new Date(Number(y), Number(m) - 1, 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' });
          const msg = `Hello ${sim.name || ''},\n\n💰 *New Salary Slip Request*\n\n` +
            `*Requested by:* ${requester?.name || ''}\n` +
            `*For employee:* ${employee?.name || ''}\n` +
            `*Month:* ${monthName}\n\n` +
            `Please approve / reject from Approvals → Salary Slip.\n\n— E-Marketing Task Manager`;
          sendMail(simEmail, `New Salary Slip Request — ${employee?.name || ''}`, waTextToEmailHtml ? waTextToEmailHtml(msg) : msg)
            .catch(e => console.error('salary slip request email err:', e.message));
        }
      } catch (e) { console.error('salary slip request email lookup err:', e.message); }

      res.json({ status: 'pending' });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Simran's (or admin's) queue.
  app.get('/api/salary/slip-requests', requireAuth, async (req, res) => {
    if (approverGuard(req, res)) return;
    try {
      if (!(await ensureTable())) return res.json([]);
      const [rows] = await db.query(
        `SELECT r.*, COALESCE(u1.name,'(deleted)') AS requestedByName,
                COALESCE(u2.name,'(deleted)') AS employeeName,
                COALESCE(u2.department,'') AS employeeDepartment
           FROM salary_slip_requests r
           LEFT JOIN users u1 ON r.requested_by=u1.id
           LEFT JOIN users u2 ON r.employee_id=u2.id
          WHERE r.status='pending'
          ORDER BY r.created_at DESC`
      );
      res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.put('/api/salary/slip-requests/:id', requireAuth, async (req, res) => {
    if (approverGuard(req, res)) return;
    const { action } = req.body;
    if (!['approved', 'rejected'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    try {
      const [upd] = await db.query(
        `UPDATE salary_slip_requests SET status=?, decided_by=?, decided_at=NOW() WHERE id=? AND status='pending'`,
        [action, req.session.userId, req.params.id]
      );
      if (!upd.affectedRows) return res.status(409).json({ error: 'Already decided' });
      res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
};
