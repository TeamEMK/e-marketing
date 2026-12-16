// ══════════════════════════════════════════════════════
// E-Marketing Task Manager — Server
// Vercel-ready (serverless + local dev support)
// ══════════════════════════════════════════════════════
require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const path = require('path');
const nodemailer = require('nodemailer');
const multer = require('multer');
const XLSX = require('xlsx');

const app = express();
const PORT = process.env.PORT || 3000;
// Signs every login token, so it must never be a value written in this file:
// anyone who has seen the code could forge an admin token with it. Live (Vercel
// or NODE_ENV=production) without SESSION_SECRET, the server refuses to start.
// Locally it gets a random secret per run (logins end when the server restarts).
const JWT_SECRET = (() => {
  const s = process.env.SESSION_SECRET;
  if (s) return s;
  if (process.env.VERCEL || process.env.NOW_REGION || process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET is not set — refusing to start rather than sign tokens with a known value');
  }
  console.warn('  ⚠️ SESSION_SECRET not set — using a random secret for this local run');
  return require('crypto').randomBytes(48).toString('hex');
})();

const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const { passwordProblem } = require('./backend/password-rule');
// ══════════════════════════════════════════════════════
// SECURITY HEADERS
// ══════════════════════════════════════════════════════
// Placed before express.static so the static files carry the headers too.
//
// Two of helmet's defaults are switched OFF deliberately, because leaving them
// on would break this app outright rather than protect it:
//
//   contentSecurityPolicy — app.html carries ~2,250 inline style="" attributes,
//     inline onclick handlers throughout, one inline <script>, plus three
//     <style> blocks, and it loads Chart.js and jsPDF from cdnjs and Inter from
//     Google Fonts. A default CSP blocks every one of those, so the page would
//     render unstyled and no button would work. A real CSP here is not a config
//     change, it is a refactor: the inline handlers have to become addEventListener
//     calls first. Worth doing, but not as a one-line "hardening" step.
//
//   crossOriginEmbedderPolicy — helmet's default (require-corp) blocks the cdnjs
//     and Google Fonts loads, which are exactly what this page needs.
//
// What stays on is the part that pays here: X-Frame-Options (helmet's default
// SAMEORIGIN), which stops the clickjacking case — another site framing this app
// and tricking a logged-in admin into clicking through it — plus nosniff, HSTS,
// Referrer-Policy: no-referrer, and removal of the X-Powered-By: Express banner.
//
// SAMEORIGIN rather than DENY on purpose. DENY was checked against the three
// offer-letter iframes first; all three are filled with srcdoc, never a
// same-origin src, so DENY would not break them today. It is left at SAMEORIGIN
// anyway because the threat DENY additionally covers requires an attacker to
// already be serving content from this origin, and SAMEORIGIN cannot break a
// legitimate same-origin iframe that someone adds later.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));

// ── Content-Security-Policy, REPORT-ONLY for now (2026-11-18) ─────────────
// The baseline the app can live with today. It lists every outside origin the
// pages use: cdnjs for Chart.js/jsPDF, Google Fonts, Apps Script (bill and card
// uploads; it answers from script.googleusercontent.com), and Drive/Docs in the
// offer-letter previews. Anything else would be refused: a script from an unknown
// host, <object>/<embed>, a changed <base>, a form posting off-site, or another
// site framing this one.
// Report-Only: the browser blocks nothing yet, it only posts what it WOULD have
// blocked to /api/csp-report. Once a few days of reports come back clean (see
// GET /api/admin/csp-reports), the header name changes to Content-Security-Policy.
// 'unsafe-inline' stays in script-src because app.html is built on inline
// onclick handlers; taking it out is the refactor described above helmet.
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://script.google.com https://script.googleusercontent.com",
  "frame-src 'self' blob: data: https://drive.google.com https://docs.google.com",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  'report-uri /api/csp-report',
].join('; ');
app.use((req, res, next) => { res.setHeader('Content-Security-Policy-Report-Only', CSP_POLICY); next(); });

// Where browsers post what the policy above would have blocked. No login: the
// browser sends these on its own. Each server instance writes a distinct report
// (directive + what was blocked + where) once — `hits` counts the instances that
// saw it, not every page view — and stops after 500 distinct ones, so a page that trips the policy on every
// click cannot turn into a stream of database writes. Query strings are cut off
// URLs before they are kept, so no token in a link ends up in this table.
const _cspSeen = new Set();
let _cspTableReady = null;
const cspUrl = u => String(u || '').split(/[?#]/)[0].slice(0, 500);
app.post('/api/csp-report',
  express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }),
  async (req, res) => {
    res.status(204).end();
    try {
      const list = Array.isArray(req.body) ? req.body.map(r => r && r.body).filter(Boolean) : [req.body && req.body['csp-report']].filter(Boolean);
      for (const r of list.slice(0, 20)) {
        const directive = String(r['effective-directive'] || r.effectiveDirective || r['violated-directive'] || '').slice(0, 100);
        const blocked = cspUrl(r['blocked-uri'] || r.blockedURL);
        const source = cspUrl(r['source-file'] || r.sourceFile);
        const line = parseInt(r['line-number'] || r.lineNumber, 10) || null;
        const page = cspUrl(r['document-uri'] || r.documentURL);
        const sample = String(r['script-sample'] || r.sample || '').slice(0, 200);
        const key = require('crypto').createHash('sha1').update([directive, blocked, source, line].join('|')).digest('hex');
        if (_cspSeen.has(key) || _cspSeen.size >= 500) continue;
        _cspSeen.add(key);
        if (!_cspTableReady) _cspTableReady = db.query(`CREATE TABLE IF NOT EXISTS csp_reports (
            id INT AUTO_INCREMENT PRIMARY KEY, report_key CHAR(40) NOT NULL UNIQUE,
            directive VARCHAR(100), blocked VARCHAR(500), source_file VARCHAR(500), line_no INT,
            page VARCHAR(500), sample VARCHAR(200), hits INT NOT NULL DEFAULT 1,
            first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(e => { _cspTableReady = null; throw e; });
        await _cspTableReady;
        await db.query(
          `INSERT INTO csp_reports (report_key, directive, blocked, source_file, line_no, page, sample)
           VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE hits = hits + 1, page = VALUES(page)`,
          [key, directive, blocked, source, line, page, sample]);
      }
    } catch (e) { console.error('csp-report:', e.message); }
  });

app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// What the Report-Only CSP (above) would have blocked, most frequent first (admins).
// Registered after cookieParser: requireAuth reads the session cookie.
app.get('/api/admin/csp-reports', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT directive, blocked, source_file, line_no, page, sample, hits,
              DATE_FORMAT(first_seen, '%Y-%m-%d %H:%i') AS first_seen, DATE_FORMAT(last_seen, '%Y-%m-%d %H:%i') AS last_seen
         FROM csp_reports ORDER BY hits DESC, last_seen DESC LIMIT 300`);
    res.json({ policy: CSP_POLICY, reports: rows });
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return res.json({ policy: CSP_POLICY, reports: [] });
    res.status(500).json({ error: err.message });
  }
});

// Per-IP limits on the routes anyone can reach without logging in. Each
// request that gets through costs database work, and the production database
// has a hard connection cap, so a flood here could take the whole app down.
// `countOnly` makes a limiter count only responses with those statuses: the
// office shares one public IP, so login counts failures alone and a morning
// rush of correct logins can never trip it.
// Memory is per server instance (serverless instances do not share it), so
// this blunts bursts rather than enforcing an exact global number.
// The caller's address. Anyone can send their own X-Forwarded-For, so a limiter
// keyed on it could be dodged by changing the header on every try. On Vercel the
// platform sets X-Vercel-Forwarded-For / X-Real-IP (and overwrites
// X-Forwarded-For), so those are read; off Vercel there is no proxy in front and
// only the socket's own address counts.
function clientIp(req) {
  const h = req.headers;
  const v = process.env.VERCEL ? (h['x-vercel-forwarded-for'] || h['x-real-ip'] || h['x-forwarded-for']) : '';
  return String(v || req.socket.remoteAddress || '').split(',')[0].trim();
}
function ipLimit({ windowMs, max, countOnly, message }) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = clientIp(req);
    const now = Date.now();
    let e = hits.get(ip);
    if (!e || now - e.start > windowMs) { e = { start: now, n: 0 }; hits.set(ip, e); }
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    if (e.n >= max) {
      const mins = Math.max(1, Math.ceil((e.start + windowMs - now) / 60000));
      return res.status(429).json({ error: `${message} Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
    }
    if (!countOnly) e.n++;
    else res.on('finish', () => { if (countOnly.includes(res.statusCode)) e.n++; });
    next();
  };
}
app.post('/api/login', ipLimit({ windowMs: 15 * 60 * 1000, max: 30, countOnly: [401],
  message: 'Too many failed logins from this network.' }));
app.post('/api/forgot-password', ipLimit({ windowMs: 15 * 60 * 1000, max: 10,
  message: 'Too many password reset requests from this network.' }));
app.post('/api/reset-password', ipLimit({ windowMs: 15 * 60 * 1000, max: 20, countOnly: [400, 401, 403],
  message: 'Too many reset attempts from this network.' }));
app.use(express.static(path.join(__dirname, 'public')));

// ══════════════════════════════════════════════════════
// MIGRATION GATE — every /api request awaits in-flight schema migrations.
// On Vercel cold starts, fire-and-forget migration IIFEs may not complete
// before requests arrive. Without this, queries that reference newly-added
// columns (e.g. client_id) fail with "Unknown column" errors.
// On warm starts the promises are already resolved → near-zero overhead.
// ══════════════════════════════════════════════════════
// API responses must never be cached. Express sends an ETag by default, so the
// browser (and Vercel's edge) were serving GETs like /api/clients/:id/stats
// from cache via 304 — a value saved a moment earlier (e.g. whatsapp_group_id)
// then appeared to vanish on refresh because the stale cached body was shown.
// no-store forces every read to come fresh from the server.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  next();
});

// What build is actually running, for the reload toast (public/js/version-check.js).
// VERCEL_GIT_COMMIT_SHA is set by Vercel on every deploy — preview (TM_branch) and
// production (main) alike — so an open tab notices either kind of push. No auth:
// a logged-out tab on the login page needs this exactly as much as a logged-in one.
const APP_VERSION = process.env.VERCEL_GIT_COMMIT_SHA || String(Date.now());
app.get('/api/version', (req, res) => res.json({ version: APP_VERSION }));

// Most routes answer a failure with { error: err.message }, which for a 500
// means raw MySQL / Google / driver text — table and column names, SQL, the
// database user — shown to whoever triggered it, clients included. For a 5xx
// only, anyone but an admin now gets a plain message and the real one goes
// to the server log; admins keep seeing it so they can diagnose. 4xx
// messages ("Already decided", "Invalid date"…) are the app talking to the
// user and pass through untouched. req.session is read when the response is
// sent, i.e. after requireAuth has run.
app.use('/api', (req, res, next) => {
  const json = res.json.bind(res);
  res.json = body => {
    if (res.statusCode >= 500 && body && typeof body === 'object' && req.session?.role !== 'admin') {
      console.error(`${res.statusCode} ${req.method} ${req.originalUrl}:`, body.error || body);
      body = { ok: false, error: 'Something went wrong — please try again' };
    }
    return json(body);
  };
  next();
});

app.use('/api', async (req, res, next) => {
  try {
    await _startupMigrationsPromise;
    await _clientsTableMigrationsPromise;
  } catch (e) { /* migration failures are logged elsewhere — keep serving */ }
  next();
});

// Lazy meeting-reminder check — fires at most once every 5 min on any API hit.
// Works as long as someone is using the app during business hours.
let _lastReminderCheck = 0;
app.use('/api', (req, res, next) => {
  const now = Date.now();
  if (now - _lastReminderCheck > 5 * 60 * 1000) {
    _lastReminderCheck = now;
    sendMeetingReminders().catch(e => console.error('lazy reminder err:', e.message));
  }
  next();
});

// ══════════════════════════════════════════════════════
// MYSQL CONNECTION
// ══════════════════════════════════════════════════════
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'emarketing_task_manager',
  port: Number(process.env.DB_PORT) || 3306,
  waitForConnections: true,
  // ⚠️ Shared hosting's max_user_connections is usually 5-10.
  // Vercel serverless spins up multiple function instances that all connect at
  // once, and every deployment (production + each preview) adds its own set. To
  // stay under the shared-host cap, each instance is capped at a single
  // connection; concurrent queries within one request just queue briefly.
  connectionLimit: Number(process.env.DB_POOL_SIZE) || 1,
  queueLimit: 0,
  connectTimeout: 30000,
  // Release idle connections quickly (mysql default is 8hrs, 30s is ideal here)
  idleTimeout: 30000,
  enableKeepAlive: false,
  // SSL support for cloud MySQL providers (Aiven, PlanetScale, Railway, etc.)
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
};

const _rawPool = mysql.createPool(dbConfig);

// Wrap pool with retry logic for "max_user_connections" errors
// Shared hosting keeps throwing this error when Vercel fires concurrent requests.
// Auto-retry helps recover gracefully without showing errors to users.
//
// Six attempts, not three. Every deployment — production AND each preview,
// which reads the same DB_* variables — wakes instances that each hold a
// connection, and the shared host caps them at around ten. On 2026-08-15 a
// run of deploys crossed that line and the whole app stopped: three attempts
// over roughly a second gave up while the connections were still clearing.
// The backoff below spans about eleven seconds, which is long enough for
// idle connections to be released (idleTimeout is 30s, but instances shed
// them sooner under pressure) and still short enough that a request does not
// appear to hang forever.
const DB_MAX_RETRIES = 6;

function _isConnLimitError(err) {
  return !!err && (
    (err.message && (err.message.includes('max_user_connections') ||
                     err.message.includes('Too many connections'))) ||
    err.code === 'ER_USER_LIMIT_REACHED' ||
    err.code === 'ER_CON_COUNT_ERROR'
  );
}

const db = {
  async query(sql, params) {
    const maxRetries = DB_MAX_RETRIES;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await _rawPool.query(sql, params);
      } catch (err) {
        const isConnLimit = _isConnLimitError(err);
        if (isConnLimit && attempt >= maxRetries) {
          // Out of retries. Replace the driver's text before it reaches a
          // route, because most routes answer with err.message and this one
          // names the database user — "User lpcliimp_eMarketing already has
          // more than 'max_user_connections' active connections" was shown on
          // the login screen to anyone who tried to sign in that afternoon.
          const clean = new Error('Server is busy right now — please try again in a moment.');
          clean.code = err.code;
          clean.cause = err;          // the real error stays available for logs
          clean.isConnLimit = true;
          console.error('  ⚠️ DB connection limit — gave up after', maxRetries, 'attempts:', err.message);
          throw clean;
        }
        if (isConnLimit && attempt < maxRetries) {
          // Roughly 0.4s, 0.8s, 1.6s, 3.2s, 6.4s — doubling rather than the
          // old linear step, so the early retries stay quick for a brief
          // spike while the later ones wait long enough to outlast a real
          // one. The random part spreads out simultaneous requests instead of
          // having them all come back at the same instant and collide again.
          const wait = Math.min(200 * Math.pow(2, attempt), 6400) + Math.random() * 300;
          console.warn(`  ⚠️ DB conn limit hit, retry ${attempt}/${maxRetries} after ${Math.round(wait)}ms`);
          await new Promise(r => setTimeout(r, wait));
          continue;
        }
        throw err;
      }
    }
  },
  // Pass-through for other methods (getConnection used by transactions)
  getConnection: (...args) => _rawPool.getConnection(...args),
  end: (...args) => _rawPool.end(...args),
};

// ══════════════════════════════════════════════════════
// COLD-START MIGRATION GUARD
// ══════════════════════════════════════════════════════
// The two migration blocks below issue ~155 statements one at a time, and the
// /api middleware awaits both before serving ANY request. On Vercel that toll
// was paid in full on every cold start — which is why a plain refresh stayed
// slow long after the deploy had finished, not just right after it.
//
// The marker is a HASH OF THIS FILE, not a hand-bumped version number and not
// a deployment id. Every migration statement lives in this file, so the hash
// changes precisely when the schema can have changed: edit server.js and the
// migrations replay once, then every later cold start skips them. There is
// nothing to remember when adding a table or a column — which is the whole
// point of not using a version constant. A Vercel deployment id was the other
// candidate and was rejected: it needs "expose System Environment Variables"
// switched on to exist at all, and any env var that turned out to be stable
// across deploys would skip a real migration. The file hash cannot be stale.
//
// It fails OPEN wherever it is unsure — file unreadable, no marker row, a
// marker that does not match, or any error whatsoever — and then behaves
// exactly as it did before. The worst case is the old speed, never a migration
// that quietly did not run.
//
// To force a full replay (e.g. after changing the schema by hand):
//   DELETE FROM app_settings WHERE key_name='schema_deploy_marker';
//
// Narrowed on 2026-10-02 from the whole file to just the two migration blocks
// below (_startupMigrationsPromise and _clientsTableMigrationsPromise). Hashing
// all of server.js meant every push — even a one-line route fix — replayed
// ~185 statements on one connection while every /api request waited, which
// left the app on "Loading…" for 2-3 minutes after each deploy. Now only a
// change inside a migration block replays them. If either block cannot be
// found (renamed, moved), the id is empty and migrations run every cold start,
// exactly as before — slower, never wrong.
const _DEPLOY_ID = (() => {
  try {
    const src = require('fs').readFileSync(__filename, 'utf8').replace(/\r\n?/g, '\n');
    const block = start => {
      const i = src.indexOf('\n' + start); // line start only, not this code's own copy
      if (i < 0) return null;
      const j = src.indexOf('\n})();', i);
      return j < 0 ? null : src.slice(i, j);
    };
    const a = block('const _startupMigrationsPromise = (async () => {');
    const b = block('const _clientsTableMigrationsPromise = (async () => {');
    if (!a || !b) return ''; // cannot find them → never skip, migrate as before
    return require('crypto').createHash('sha1').update(a + '\n\u0000\n' + b).digest('hex');
  } catch (e) {
    return ''; // cannot read own source → never skip, migrate as before
  }
})();

// Byte-identical to the app_settings table created in the clients migration
// block, so this is a no-op once that has ever run. It has to be repeated here
// because the marker must be readable BEFORE either block may skip itself.
const _APP_SETTINGS_DDL = `CREATE TABLE IF NOT EXISTS app_settings (
    key_name  VARCHAR(100) PRIMARY KEY,
    value     TEXT,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

let _migrationsSkipped = false;
let _migrationGuardPromise = null;

// Memoised: both migration blocks ask, but this costs 2 queries per cold start,
// not 2 per caller.
function _migrationsAlreadyApplied() {
  if (!_migrationGuardPromise) _migrationGuardPromise = (async () => {
    if (!_DEPLOY_ID) return false;
    try {
      await db.query(_APP_SETTINGS_DDL);
      const [rows] = await db.query(
        `SELECT value FROM app_settings WHERE key_name='schema_deploy_marker'`);
      const applied = rows.length > 0 && rows[0].value === _DEPLOY_ID;
      if (applied) {
        _migrationsSkipped = true;
        console.log('  ⏩ Schema already migrated for this deploy — skipping ~155 statements');
      }
      return applied;
    } catch (e) {
      return false; // any doubt at all → migrate, exactly as before
    }
  })();
  return _migrationGuardPromise;
}

(async () => {
  try {
    await db.query('SELECT 1');
    console.log('  ✅ MySQL Connected Successfully!');
  } catch (err) {
    console.error('  ❌ MySQL Connection Failed:', err.message);
  }
})();

// ══════════════════════════════════════════════════════
// AUTO DB MIGRATIONS — runs on every server start
// Creates all tables + columns. Safe to re-run (uses IF NOT EXISTS / silent ALTER).
// On a fresh empty database, this gives you a fully working schema.
// ══════════════════════════════════════════════════════
// We capture the migration IIFE's promise so the request middleware can
// AWAIT it before serving any /api request. Vercel serverless cold starts
// otherwise begin handling requests while ALTERs are still in flight — which
// causes "Unknown column" errors for newly-added columns.
const _startupMigrationsPromise = (async () => {
  if (await _migrationsAlreadyApplied()) return;
  const sa = async (sql) => { try { await db.query(sql); } catch(e) { /* silent — column/table may already exist */ } };

  // ── Base tables (CREATE IF NOT EXISTS) ────────────────
  await sa(`CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    password VARCHAR(255) NOT NULL,
    role ENUM('admin','hod','pc','user') DEFAULT 'user',
    phone VARCHAR(50) DEFAULT NULL,
    profile_image LONGTEXT DEFAULT NULL,
    exclude_from_reminder TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Failed-login counter, keyed by the email that was TRIED — including
  // addresses that belong to nobody. Counting those too is deliberate: locking
  // only real accounts would tell an attacker which emails exist.
  //
  // It lives in the database rather than in memory because this app runs
  // serverless. Each request can land on a different Vercel instance and
  // instances are torn down freely, so an in-process counter would reset
  // constantly and an attacker could simply keep trying until they hit a cold
  // one. The password-reset OTP already counts attempts this way.
  await sa(`CREATE TABLE IF NOT EXISTS login_attempts (
    email VARCHAR(255) NOT NULL PRIMARY KEY,
    attempts INT NOT NULL DEFAULT 0,
    locked_until DATETIME NULL DEFAULT NULL,
    last_attempt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS delegation_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    description TEXT NOT NULL,
    assigned_to INT NOT NULL,
    assigned_by INT NOT NULL,
    due_date DATE,
    status ENUM('pending','completed','revised') DEFAULT 'pending',
    priority ENUM('low','medium','high') DEFAULT 'low',
    approval ENUM('yes','no') DEFAULT 'no',
    waiting_approval TINYINT(1) DEFAULT 0,
    remarks TEXT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_assigned_to (assigned_to),
    INDEX idx_status (status),
    INDEX idx_due_date (due_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS checklist_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    description TEXT NOT NULL,
    assigned_to INT NOT NULL,
    assigned_by INT NOT NULL,
    due_date DATE,
    status ENUM('pending','completed') DEFAULT 'pending',
    priority ENUM('low','medium','high') DEFAULT 'low',
    remarks TEXT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_assigned_to (assigned_to),
    INDEX idx_status (status),
    INDEX idx_due_date (due_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS task_approvals (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    task_type VARCHAR(20) NOT NULL,
    requested_by INT NOT NULL,
    requested_to INT NOT NULL,
    action_type VARCHAR(50) DEFAULT NULL,
    new_date DATE DEFAULT NULL,
    status ENUM('pending','approved','rejected') DEFAULT 'pending',
    note TEXT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_task (task_id, task_type),
    INDEX idx_requested_to (requested_to)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS task_comments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    task_type VARCHAR(20) NOT NULL,
    user_id INT NOT NULL,
    comment TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_task (task_id, task_type)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Every status change on a task, with who did it and from where. Until this
  // existed, a task that went back to pending left no trace at all — reopening
  // clears completed_at — so "I marked it done and it came back" could not be
  // answered from the data. Append-only; nothing reads it during normal use.
  await sa(`CREATE TABLE IF NOT EXISTS task_activity (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    task_type VARCHAR(20) NOT NULL,
    old_status VARCHAR(20) DEFAULT NULL,
    new_status VARCHAR(20) DEFAULT NULL,
    -- field/old_value/new_value carry the non-status changes: who the task is
    -- assigned to, and when it is due. The default is 'status' so the rows
    -- written before these columns existed stay correctly labelled — every one
    -- of them was a status change.
    field VARCHAR(20) NOT NULL DEFAULT 'status',
    old_value VARCHAR(120) DEFAULT NULL,
    new_value VARCHAR(120) DEFAULT NULL,
    changed_by INT DEFAULT NULL,
    source VARCHAR(40) DEFAULT NULL,
    note TEXT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_task (task_id, task_type),
    INDEX idx_changed_by (changed_by),
    INDEX idx_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // The table already exists in production from d6f1a98, so CREATE IF NOT
  // EXISTS above will not add these three to it.
  await sa(`ALTER TABLE task_activity ADD COLUMN field VARCHAR(20) NOT NULL DEFAULT 'status' AFTER new_status`);
  await sa(`ALTER TABLE task_activity ADD COLUMN old_value VARCHAR(120) DEFAULT NULL AFTER field`);
  await sa(`ALTER TABLE task_activity ADD COLUMN new_value VARCHAR(120) DEFAULT NULL AFTER old_value`);

  await sa(`CREATE TABLE IF NOT EXISTS task_transfers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    task_type VARCHAR(20) NOT NULL,
    from_user INT NOT NULL,
    to_user INT NOT NULL,
    requested_by INT NOT NULL,
    status ENUM('pending','approved','rejected') DEFAULT 'pending',
    note TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS fms_sheets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    sheet_name VARCHAR(255) NOT NULL,
    sheet_id VARCHAR(255) NOT NULL,
    header_row INT DEFAULT 1,
    total_steps INT DEFAULT 0,
    created_by INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS fms_steps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    fms_id INT NOT NULL,
    step_order INT NOT NULL,
    step_name VARCHAR(255) NOT NULL,
    plan_col VARCHAR(10) DEFAULT '',
    actual_col VARCHAR(10) DEFAULT '',
    extra_input VARCHAR(10) DEFAULT 'no',
    extra_col VARCHAR(10) DEFAULT '',
    INDEX idx_fms (fms_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS fms_step_doers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    step_id INT NOT NULL,
    user_id INT NOT NULL,
    INDEX idx_step (step_id),
    INDEX idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS fms_extra_rows (
    id INT AUTO_INCREMENT PRIMARY KEY,
    step_id INT NOT NULL,
    row_label VARCHAR(255) DEFAULT '',
    INDEX idx_step (step_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS week_plans (
    id INT AUTO_INCREMENT PRIMARY KEY,
    employee_id INT NOT NULL,
    hod_id INT,
    start_date DATE NOT NULL,
    target_count INT DEFAULT 0,
    improvement_pct DECIMAL(5,2) DEFAULT 0,
    user_committed_score DECIMAL(5,1) DEFAULT NULL,
    user_committed_at TIMESTAMP NULL DEFAULT NULL,
    checkin_skipped_until DATE DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_emp_week (employee_id, start_date),
    INDEX idx_employee (employee_id),
    INDEX idx_start (start_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Migrate older deploys that lack these columns
  try { await sa(`ALTER TABLE week_plans ADD COLUMN user_committed_score DECIMAL(5,1) DEFAULT NULL`); } catch {}
  try { await sa(`ALTER TABLE week_plans ADD COLUMN user_committed_at TIMESTAMP NULL DEFAULT NULL`); } catch {}
  try { await sa(`ALTER TABLE week_plans ADD COLUMN checkin_skipped_until DATE DEFAULT NULL`); } catch {}

  await sa(`CREATE TABLE IF NOT EXISTS holidays (
    id INT AUTO_INCREMENT PRIMARY KEY,
    holiday_date DATE NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_date (holiday_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS leave_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    leave_type ENUM('full_day','half_day','work_from_home','extra_working') NOT NULL,
    from_date DATE NOT NULL,
    to_date DATE NOT NULL,
    dates_json TEXT DEFAULT NULL,
    reason TEXT NOT NULL,
    status ENUM('pending','approved','rejected') DEFAULT 'pending',
    approver_id INT DEFAULT NULL,
    approver_note TEXT DEFAULT NULL,
    decided_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user (user_id),
    INDEX idx_status (status),
    INDEX idx_approver (approver_id),
    INDEX idx_from (from_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await sa(`ALTER TABLE leave_requests ADD COLUMN dates_json TEXT DEFAULT NULL AFTER to_date`);

  // ── Phone attendance (WebAuthn punch in / punch out) ──────────
  //
  // A credential is bound to ONE phone: the fingerprint never leaves the
  // handset and never reaches us. What we store is the phone's public key, so
  // a punch proves "the phone this employee registered, unlocked by whoever
  // the phone trusts" — not whose finger it was. The approval flow below is
  // what keeps that honest: a second phone cannot start punching until an
  // admin says so, otherwise two people could register on one handset.
  await sa(`CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    credential_id VARCHAR(255) NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    sign_count BIGINT UNSIGNED DEFAULT 0,
    transports VARCHAR(120) DEFAULT '',
    device_label VARCHAR(120) DEFAULT '',
    status ENUM('pending','active','revoked') DEFAULT 'pending',
    approved_by INT DEFAULT NULL,
    approved_at DATETIME NULL DEFAULT NULL,
    last_used_at DATETIME NULL DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user (user_id),
    INDEX idx_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // A WebAuthn challenge is issued by one request and verified by the next.
  // On Vercel those are two different instances, so it cannot live in memory.
  // purpose keeps a registration challenge from being spent on a punch.
  await sa(`CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    challenge VARCHAR(255) NOT NULL,
    purpose ENUM('register','punch') NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_purpose (user_id, purpose),
    INDEX idx_expires (expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // One row per punch, append-only — a correction is a new row with
  // source='manual', never an edit, so the month-end report can always show
  // what the phone actually recorded next to what an admin changed it to.
  //
  // punch_date / punch_at are IST wall-clock, written by the app rather than
  // by MySQL: every other date in this system is an IST 'YYYY-MM-DD' string
  // and the report has to join on it. source leaves room for the biometric
  // machine later without a second table.
  await sa(`CREATE TABLE IF NOT EXISTS attendance_punches (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    punch_date DATE NOT NULL,
    punch_at DATETIME NOT NULL,
    direction ENUM('in','out') NOT NULL,
    source ENUM('phone','device','manual') DEFAULT 'phone',
    credential_id VARCHAR(255) DEFAULT NULL,
    device_label VARCHAR(120) DEFAULT '',
    lat DECIMAL(10,7) DEFAULT NULL,
    lng DECIMAL(10,7) DEFAULT NULL,
    accuracy_m INT DEFAULT NULL,
    within_geofence TINYINT(1) DEFAULT NULL,
    ip VARCHAR(64) DEFAULT '',
    user_agent VARCHAR(255) DEFAULT '',
    note TEXT DEFAULT NULL,
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_date (user_id, punch_date),
    INDEX idx_date (punch_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── Biometric sync (Mantra PayTime on the office PC) ──────────
  // The machine's punches live in the SAME table as the phone's, which is what
  // `source = 'device'` was reserved for: the month-end report then reads one
  // timeline per person instead of stitching two together.
  await sa(`ALTER TABLE attendance_punches ADD COLUMN emp_code INT DEFAULT NULL AFTER user_id`);
  await sa(`ALTER TABLE attendance_punches ADD COLUMN device_code INT DEFAULT NULL AFTER device_label`);
  await sa(`ALTER TABLE attendance_punches ADD COLUMN synced_at TIMESTAMP NULL DEFAULT NULL AFTER created_at`);
  // user_id becomes nullable so a punch whose EmpCode is not mapped to an app
  // user YET is still stored. Dropping it instead would lose punches during the
  // backfill, when the 40 mappings are not all in place — and a punch that was
  // never recorded cannot be recovered from the office PC a month later.
  // Checked before changing it: every read of this table filters on a real
  // user_id (`nextDirection`, /api/attendance/today) or joins on credential_id
  // (admin devices), and NULL matches neither, so no existing query changes.
  await sa(`ALTER TABLE attendance_punches MODIFY user_id INT DEFAULT NULL`);
  // The sync's whole duplicate defence: (EmpCode, In_Out_Time, Mode) is the
  // punch's identity in PayTime. Phone and manual rows keep emp_code NULL, and
  // MySQL allows any number of NULLs in a unique index, so they are untouched
  // by this key — two phone punches in the same second stay legal.
  await sa(`ALTER TABLE attendance_punches ADD UNIQUE KEY uk_device_punch (emp_code, punch_at, direction)`);
  await sa(`ALTER TABLE attendance_punches ADD INDEX idx_emp_code (emp_code)`);

  // One row per biometric EmpCode. A separate table rather than a column on
  // `users` because the same person can pick up a second EmpCode (re-enrolled
  // finger, replaced device), and because an unmapped code has to be visible
  // to an admin before it has any app user at all.
  await sa(`CREATE TABLE IF NOT EXISTS biometric_employees (
    emp_code INT NOT NULL PRIMARY KEY,
    emp_id VARCHAR(50) DEFAULT '',
    emp_name VARCHAR(255) DEFAULT '',
    user_id INT DEFAULT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_seen TIMESTAMP NULL DEFAULT NULL,
    INDEX idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── Column additions (safe ALTERs from previous versions) ─────
  await sa(`ALTER TABLE fms_sheets ADD COLUMN fms_name VARCHAR(255) DEFAULT '' AFTER id`);
  await sa(`ALTER TABLE fms_steps ADD COLUMN show_cols TEXT AFTER extra_col`);
  await sa(`ALTER TABLE fms_steps ADD COLUMN delay_reason_col VARCHAR(10) DEFAULT '' AFTER show_cols`);
  await sa(`ALTER TABLE fms_steps ADD COLUMN doer_name_col VARCHAR(10) DEFAULT '' AFTER delay_reason_col`);
  await sa(`ALTER TABLE users ADD COLUMN department VARCHAR(255) DEFAULT '' AFTER phone`);
  await sa(`ALTER TABLE users ADD COLUMN week_off VARCHAR(50) DEFAULT '' AFTER department`);
  await sa(`ALTER TABLE users ADD COLUMN extra_off TEXT AFTER week_off`);
  await sa(`ALTER TABLE users ADD COLUMN notification_email VARCHAR(255) DEFAULT '' AFTER email`);
  await sa(`ALTER TABLE users ADD COLUMN exclude_from_reminder TINYINT(1) DEFAULT 0 AFTER extra_off`);
  await sa(`ALTER TABLE users ADD COLUMN extra_access TEXT DEFAULT NULL AFTER exclude_from_reminder`);
  // user_role — separate from app `role`. Decides leave-approval hierarchy
  // (e.g. an IT person may have app role 'admin' but user role 'user',
  // so their leave still goes to their HOD).
  await sa(`ALTER TABLE users ADD COLUMN user_role ENUM('admin','hod','pc','user') DEFAULT NULL AFTER role`);
  await sa(`UPDATE users SET user_role=role WHERE user_role IS NULL`);
  // Optional client tagging on tasks (uses clients table created later in this file)
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_id INT DEFAULT NULL AFTER remarks`);
  await sa(`ALTER TABLE delegation_tasks ADD INDEX idx_client (client_id)`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN url VARCHAR(2048) DEFAULT NULL AFTER client_id`);
  // Delegation where the doer sets their own due date (assigner doesn't know occupancy).
  // due_date stays NULL until the doer (or assigner) picks one; then this flips to 0.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN awaiting_due_date TINYINT(1) DEFAULT 0 AFTER waiting_approval`);
  // Why this task still has no due date. The doer either picks a date or says
  // why they cannot yet — the Set Due Date modal asks for one or the other, and
  // the answer rides on the task row so it is visible to anyone who can see it.
  // A reason never substitutes for a date: completion still requires one.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN no_due_date_reason TEXT DEFAULT NULL AFTER awaiting_due_date`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN no_due_date_reason_at TIMESTAMP NULL DEFAULT NULL AFTER no_due_date_reason`);
  // Optional clock time on the deadline. Only the handler→client flow sets it
  // (they commit the client to a date AND time); every internal task leaves it
  // NULL and keeps behaving as a date-only deadline.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN due_time TIME DEFAULT NULL AFTER due_date`);
  // When the task was marked done. Needed to answer "what was closed today";
  // status alone cannot say when. Set on completion and cleared whenever the
  // task leaves 'completed', so a reopened task stops counting. Rows completed
  // before this column existed stay NULL and never appear in a daily digest.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN completed_at DATETIME DEFAULT NULL AFTER status`);
  // What the handler still needs FROM the client to finish this task, and by
  // when. Kept apart from `remarks` on purpose: on a client-delegated task that
  // column already holds the CLIENT's own note from the portal form, and
  // overwriting it would destroy what they asked for.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_ask TEXT DEFAULT NULL AFTER remarks`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_ask_by DATETIME DEFAULT NULL AFTER client_ask`);
  // Client portal delegation form offers an 'urgent' priority tier above 'high'.
  await sa(`ALTER TABLE delegation_tasks MODIFY COLUMN priority ENUM('low','medium','high','urgent') DEFAULT 'low'`);
  // When the doer was shown this task in the new-task popup. NULL means they
  // have not seen it yet, which is the whole query behind that popup.
  //
  // Tracked per task rather than as one "last seen" stamp on the user: two
  // tasks can arrive while the app is open, and a single dismissal must not
  // silently bury the one that was never read. Only the doer's own view sets
  // it, so an assigner opening the task leaves it unseen for the doer.
  //
  // Rows that predate this column stay NULL, so the first run after deploy
  // would otherwise announce every open task ever assigned. The unseen query
  // is bounded by created_at for exactly that reason — see /api/tasks/unseen.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN seen_at DATETIME DEFAULT NULL AFTER created_at`);
  await sa(`ALTER TABLE delegation_tasks ADD INDEX idx_unseen (assigned_to, seen_at)`);
  // A task whose client has called the work off. It cannot be marked completed
  // -- it was never done -- and it cannot be deleted, because the record has to
  // stay. 'hold' is a fourth status rather than a flag so that every query
  // testing status has to account for it instead of silently counting it as
  // pending, which is what dragged the doer's score down.
  //
  // Held work is left out of the performance score completely: out of pending,
  // out of overdue, AND out of the total. Leaving it in the total would make
  // the score rise as more work is parked, which is the opposite of fair.
  //
  // A hold has no end date by design. Coming off hold means setting a new due
  // date, which is the existing Revise path.
  await sa(`ALTER TABLE delegation_tasks MODIFY COLUMN status ENUM('pending','completed','revised','hold') DEFAULT 'pending'`);
  // Who parked it, when, and why -- kept on the task itself so the record reads
  // without joining the approval row it came from.
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN held_by INT DEFAULT NULL AFTER completed_at`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN held_at DATETIME DEFAULT NULL AFTER held_by`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN hold_reason TEXT DEFAULT NULL AFTER held_at`);
  // Sub-tasks — follow-up asks nested under a delegation task (e.g. client says
  // "make a dashboard" then later "change its color") instead of a brand-new task.
  await sa(`CREATE TABLE IF NOT EXISTS task_subtasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    description TEXT NOT NULL,
    status ENUM('pending','completed') DEFAULT 'pending',
    priority ENUM('low','medium','high','urgent') DEFAULT 'low',
    created_by INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP NULL,
    INDEX idx_task (task_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Handler's note on why a sub-task is stuck — almost always something the
  // client still owes. Surfaced in the client's pending digest so the delay is
  // recorded where the client can see it, instead of the handler explaining it.
  await sa(`ALTER TABLE task_subtasks ADD COLUMN remarks TEXT DEFAULT NULL AFTER description`);
  await sa(`ALTER TABLE task_subtasks ADD COLUMN priority ENUM('low','medium','high','urgent') DEFAULT 'low' AFTER description`);
  // Revise approval holds the requested new due-date here until the assigner approves.
  await sa(`ALTER TABLE task_approvals ADD COLUMN new_date DATE DEFAULT NULL AFTER action_type`);
  await sa(`ALTER TABLE checklist_tasks ADD COLUMN client_id INT DEFAULT NULL AFTER remarks`);
  await sa(`ALTER TABLE checklist_tasks ADD INDEX idx_client (client_id)`);
  await sa(`ALTER TABLE fms_extra_rows ADD COLUMN col_letter VARCHAR(10) DEFAULT '' AFTER row_label`);
  await sa(`ALTER TABLE fms_extra_rows ADD COLUMN field_type VARCHAR(20) DEFAULT 'text' AFTER col_letter`);
  await sa(`ALTER TABLE fms_extra_rows ADD COLUMN dropdown_options TEXT AFTER field_type`);
  // Required flag — default 1 so existing rows continue to be mandatory (backward compat)
  await sa(`ALTER TABLE fms_extra_rows ADD COLUMN required TINYINT(1) DEFAULT 1 AFTER dropdown_options`);
  // Add new handlers to Pre-Order FMS "Handle by Doer Name" dropdown
  await sa(`UPDATE fms_extra_rows SET dropdown_options = CONCAT(dropdown_options, ',Taran Jain,Rahul,Ashish Jha') WHERE row_label = 'Handle by Doer Name' AND dropdown_options NOT LIKE '%Taran Jain%'`);

  // ── Inventory tables ──────────────────────────────────
  await sa(`CREATE TABLE IF NOT EXISTS inventory_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    type ENUM('laptop','keyboard','mouse','mobile','sim','charger','other') NOT NULL,
    brand VARCHAR(255) DEFAULT '',
    model VARCHAR(255) DEFAULT '',
    serial_number VARCHAR(255) DEFAULT '',
    photo LONGTEXT DEFAULT NULL,
    item_condition ENUM('new','good','fair','poor') DEFAULT 'good',
    status ENUM('available','assigned','damaged','retired') DEFAULT 'available',
    notes TEXT,
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_status (status),
    INDEX idx_type (type)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS inventory_assignments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    item_id INT NOT NULL,
    user_id INT NOT NULL,
    assigned_by INT NOT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    returned_at TIMESTAMP NULL DEFAULT NULL,
    handover_status ENUM('active','pending_handover','returned') DEFAULT 'active',
    handover_notes TEXT,
    INDEX idx_item (item_id),
    INDEX idx_user (user_id),
    INDEX idx_handover (handover_status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Why an assignment ended. Drives the item's post-return status, so it is an
  // ENUM rather than free text: 'damaged'/'retired' take the item out of
  // circulation, 'offboarding' sends it back to available stock.
  await sa(`ALTER TABLE inventory_assignments
    ADD COLUMN return_reason ENUM('damaged','retired','offboarding') DEFAULT NULL AFTER handover_notes`);

  // A fault the holder reports on their equipment. It only counts once an
  // admin approves it on the Approvals page; 'resolved' is the admin marking
  // the item repaired.
  await sa(`CREATE TABLE IF NOT EXISTS inventory_issues (
    id INT AUTO_INCREMENT PRIMARY KEY,
    item_id INT NOT NULL,
    reported_by INT NOT NULL,
    issue_date DATE NOT NULL,
    remark TEXT NOT NULL,
    status ENUM('pending','approved','rejected','resolved') DEFAULT 'pending',
    decided_by INT DEFAULT NULL,
    decided_at TIMESTAMP NULL DEFAULT NULL,
    decision_note TEXT,
    resolved_by INT DEFAULT NULL,
    resolved_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_item (item_id),
    INDEX idx_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── Deleted-records archive ───────────────────────────
  // Every user-facing delete snapshots the row here before the hard DELETE,
  // so nothing ever leaves the database unrecoverably. Generic by design:
  // record_data holds the whole row as JSON, since each source table has its
  // own columns.
  await sa(`CREATE TABLE IF NOT EXISTS deleted_records (
    id INT AUTO_INCREMENT PRIMARY KEY,
    source_table VARCHAR(64) NOT NULL,
    record_id INT DEFAULT NULL,
    record_data LONGTEXT NOT NULL,
    summary VARCHAR(255) DEFAULT '',
    deleted_by INT DEFAULT NULL,
    deleted_by_name VARCHAR(255) DEFAULT '',
    deleted_by_role VARCHAR(20) DEFAULT '',
    deleted_via VARCHAR(120) DEFAULT '',
    delete_reason TEXT,
    restored_at TIMESTAMP NULL DEFAULT NULL,
    restored_by INT DEFAULT NULL,
    deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_source (source_table, record_id),
    INDEX idx_deleted_by (deleted_by),
    INDEX idx_deleted_at (deleted_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── HRM tables ────────────────────────────────────────
  await sa(`CREATE TABLE IF NOT EXISTS hrm_candidates (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    phone VARCHAR(50) NOT NULL,
    profile_position VARCHAR(255) DEFAULT '',
    interview_date DATE DEFAULT NULL,
    interview_time VARCHAR(20) DEFAULT '',
    status ENUM('Scheduled','Rescheduled','Selected','Rejected','Offer Sent') DEFAULT 'Scheduled',
    reschedule_date DATE DEFAULT NULL,
    reschedule_time VARCHAR(20) DEFAULT '',
    reschedule_reason TEXT,
    joining_date DATE DEFAULT NULL,
    offer_sent TINYINT(1) DEFAULT 0,
    salary VARCHAR(100) DEFAULT '',
    notes TEXT,
    meeting_link VARCHAR(1024) DEFAULT '',
    interviewer_phone VARCHAR(50) DEFAULT '',
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_status (status),
    INDEX idx_interview_date (interview_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS hrm_message_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    candidate_id INT DEFAULT NULL,
    candidate_name VARCHAR(255) DEFAULT '',
    phone VARCHAR(50) DEFAULT '',
    action VARCHAR(255) DEFAULT '',
    type ENUM('text','image','file') DEFAULT 'text',
    status ENUM('Sent','Failed') DEFAULT 'Failed',
    error_detail TEXT,
    payload_json LONGTEXT,
    retry_count INT DEFAULT 0,
    last_retry_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_candidate (candidate_id),
    INDEX idx_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Add columns to existing installs (no "IF NOT EXISTS" — invalid syntax on
  // MySQL 5.7, which silently no-ops the whole ALTER via sa()'s catch-all;
  // sa() already makes these idempotent, so plain ADD COLUMN is correct here)
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN reschedule_reason TEXT`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN offer_drive_id VARCHAR(500) DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN offer_token VARCHAR(64) DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN offer_html MEDIUMTEXT DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_message_log ADD COLUMN deleted_at TIMESTAMP NULL DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN department VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_candidates MODIFY COLUMN status ENUM('Scheduled','Rescheduled','Selected','Rejected','Offer Sent','Offer Letter Sent') DEFAULT 'Scheduled'`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN final_offer_drive_id VARCHAR(500) DEFAULT NULL`);
  // Live-preview final offer: token addresses the public PDF endpoint; data is a
  // JSON snapshot of the HR-approved letter fields so the PDF renders statelessly.
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN final_offer_token VARCHAR(64) DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN final_offer_data MEDIUMTEXT DEFAULT NULL`);
  // Preliminary offer: its own token/snapshot (separate from final_offer_* so a
  // later final send can't overwrite the still-live preliminary PDF link).
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN prelim_offer_token VARCHAR(64) DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN prelim_offer_data MEDIUMTEXT DEFAULT NULL`);
  // Interviewer's email — the department HOD chosen on the Schedule Interview
  // form. The interview-scheduled notification email goes here.
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN interviewer_email VARCHAR(255) DEFAULT ''`);
  // Candidate email — captured on the Schedule Interview form, used to email
  // the offer letter PDF (optional; WhatsApp remains the default channel).
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN email VARCHAR(255) DEFAULT ''`);
  // Joining-details form: the token is what the candidate's form link carries,
  // and is how the Apps Script submission is mapped back to the candidate.
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN joining_form_token VARCHAR(64) DEFAULT NULL`);
  await sa(`ALTER TABLE hrm_candidates ADD COLUMN joining_form_sent_at TIMESTAMP NULL DEFAULT NULL`);

  // One row per candidate — the basic details the candidate submits before any
  // offer letter goes out. Filled by the public Apps Script webhook, never by
  // hand. UNIQUE(candidate_id) makes the webhook an idempotent upsert, so a
  // re-submission corrects the row instead of duplicating it.
  await sa(`CREATE TABLE IF NOT EXISTS hrm_joining_details (
    id INT AUTO_INCREMENT PRIMARY KEY,
    candidate_id INT NOT NULL,
    full_name VARCHAR(255) DEFAULT '',
    emp_mobile VARCHAR(20) DEFAULT '',
    email VARCHAR(255) DEFAULT '',
    guardian1_name VARCHAR(255) DEFAULT '',
    guardian1_relation VARCHAR(100) DEFAULT '',
    guardian1_mobile VARCHAR(20) DEFAULT '',
    guardian2_name VARCHAR(255) DEFAULT '',
    guardian2_relation VARCHAR(100) DEFAULT '',
    guardian2_mobile VARCHAR(20) DEFAULT '',
    dob DATE DEFAULT NULL,
    street VARCHAR(500) DEFAULT '',
    city VARCHAR(255) DEFAULT '',
    state VARCHAR(255) DEFAULT '',
    pincode VARCHAR(20) DEFAULT '',
    aadhaar_no VARCHAR(20) DEFAULT '',
    pan_no VARCHAR(20) DEFAULT '',
    resume_file_url VARCHAR(1024) DEFAULT '',
    -- One PDF, or two images (front + back) — hence a second URL per document.
    aadhaar_file_url VARCHAR(1024) DEFAULT '',
    aadhaar_file_url_2 VARCHAR(1024) DEFAULT '',
    pan_file_url VARCHAR(1024) DEFAULT '',
    pan_file_url_2 VARCHAR(1024) DEFAULT '',
    raw_payload LONGTEXT DEFAULT NULL,
    submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_candidate (candidate_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // The table above shipped before these columns existed, and CREATE TABLE IF
  // NOT EXISTS no-ops once the table is there — so every column added after the
  // first deploy needs its own ALTER, or the webhook 500s with "Unknown column".
  // sa() swallows the duplicate-column error, so re-running is harmless.
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN emp_mobile VARCHAR(20) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN email VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian1_name VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian1_relation VARCHAR(100) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian1_mobile VARCHAR(20) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian2_name VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian2_relation VARCHAR(100) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN guardian2_mobile VARCHAR(20) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN street VARCHAR(500) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN city VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN state VARCHAR(255) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN pincode VARCHAR(20) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN resume_file_url VARCHAR(1024) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN aadhaar_file_url_2 VARCHAR(1024) DEFAULT ''`);
  await sa(`ALTER TABLE hrm_joining_details ADD COLUMN pan_file_url_2 VARCHAR(1024) DEFAULT ''`);

  // Per-user permissions column (replaces role_permissions)
  await sa(`ALTER TABLE users ADD COLUMN user_permissions TEXT DEFAULT NULL AFTER extra_access`);
  // Department whose clients Client Master lists first for this user; set from
  // the Access Control panel. NULL keeps the plain A-Z list.
  await sa(`ALTER TABLE users ADD COLUMN cm_priority_dept VARCHAR(100) DEFAULT NULL`);
  await sa(`ALTER TABLE users ADD COLUMN birthday DATE DEFAULT NULL`);
  await sa(`ALTER TABLE users ADD COLUMN joining_date DATE DEFAULT NULL`);

  // WhatsApp bot delegation — approval queue before tasks reach the main table
  // CREATE TABLE safely; if user already created it with different columns, ALTER statements below will fill the gaps
  await sa(`CREATE TABLE IF NOT EXISTS tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    description TEXT NOT NULL,
    status ENUM('pending','approved','denied') DEFAULT 'pending',
    approval_token VARCHAR(64) DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Ensure all required columns exist — no IF NOT EXISTS (MySQL 5.7 compat)
  // sa() silently swallows "Duplicate column name" if column already exists
  await sa(`ALTER TABLE tasks ADD COLUMN description TEXT DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN assigned_to INT DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN assigned_by INT DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN sender_phone VARCHAR(20) DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN sender_name VARCHAR(255) DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN due_date DATE DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN priority ENUM('low','medium','high') DEFAULT 'low'`);
  await sa(`ALTER TABLE tasks ADD COLUMN remarks TEXT`);
  await sa(`ALTER TABLE tasks ADD COLUMN client_id INT DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN url VARCHAR(2048) DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD COLUMN approved_task_id INT DEFAULT NULL`);
  await sa(`ALTER TABLE tasks ADD INDEX idx_status (status)`);
  await sa(`ALTER TABLE tasks ADD UNIQUE INDEX idx_token (approval_token)`);

  console.log('  ✅ DB migrations checked');

  // ── Auto-seed default admin if no users exist ─────────
  try {
    const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM users');
    if (cnt === 0) {
      const hash = bcrypt.hashSync('test@123', 10);
      await db.query(
        'INSERT INTO users (name, email, password, role, department) VALUES (?,?,?,?,?)',
        ['Naman Admin', 'naman@local.com', hash, 'admin', 'Management']
      );
      console.log('  🌱 Default admin seeded → naman@local.com / test@123');
    }
  } catch (e) {
    console.error('  ⚠️ Admin seed skipped:', e.message);
  }
})();

// ══════════════════════════════════════════════════════
// EMAIL CONFIGURATION (Gmail SMTP via Nodemailer)
// ══════════════════════════════════════════════════════
// SMTP_TEST_HOST is for local testing only: mail goes to a sink on that host
// (port SMTP_TEST_PORT, no TLS) instead of Gmail, so what is sent can be
// read back. Never set in production, where it is always Gmail.
const mailTransporter = nodemailer.createTransport(process.env.SMTP_TEST_HOST
  ? {
      host: process.env.SMTP_TEST_HOST, port: Number(process.env.SMTP_TEST_PORT) || 2525,
      secure: false, ignoreTLS: true,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    }
  : {
      service: 'gmail',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

(async () => {
  try {
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      await mailTransporter.verify();
      console.log('  ✅ Gmail SMTP Ready');
    } else {
      console.log('  ⚠️  SMTP credentials missing — emails disabled');
    }
  } catch (err) {
    console.error('  ❌ SMTP verification failed:', err.message);
  }
})();

// The display name on every email the app sends ("E-Marketing HR" in
// production); Compose Email shows it under its editor.
const MAIL_FROM_NAME = process.env.SMTP_FROM_NAME || 'E-Marketing Task Manager';

// Reusable email sender — never throws (failures are logged only)
// opts.attachments (optional) is passed straight to nodemailer, e.g.
// [{ filename: 'x.pdf', content: <Buffer>, contentType: 'application/pdf' }].
// Returns true on success so callers that care (e.g. the offer-email endpoint)
// can report/throw; existing fire-and-forget callers can ignore it.
// opts.replyTo sends replies elsewhere (Compose Email: to the admin who wrote it).
async function sendMail(to, subject, html, opts = {}) {
  if (!to || !process.env.SMTP_USER) return false;
  try {
    await mailTransporter.sendMail({
      from: `"${MAIL_FROM_NAME}" <${process.env.SMTP_USER}>`,
      to, subject, html,
      ...(opts.cc ? { cc: opts.cc } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts.attachments ? { attachments: opts.attachments } : {})
    });
    console.log(`  📧 Email sent to ${to} — ${subject}`);
    return true;
  } catch (err) {
    console.error(`  ❌ Email failed (${to}):`, err.message);
    return false;
  }
}

// Helper: get user's notification email + name. Falls back to the login email
// when no separate notification_email is set — otherwise users without one
// silently got no delegation/leave emails at all.
async function getNotifyTarget(userId) {
  try {
    const [rows] = await db.query(
      'SELECT name, email, notification_email FROM users WHERE id=? LIMIT 1',
      [userId]
    );
    const u = rows[0];
    const email = u && (u.notification_email || u.email);
    if (!email) return null;
    return { name: u.name, email };
  } catch { return null; }
}

// ── WhatsApp → Email migration helpers ───────────────────────────────
// The team asked for every personal-number notification to arrive by email
// instead of WhatsApp (only the HR onboarding email-ID notice and the client/
// team GROUP messages stay on WhatsApp). Rather than hand-write an HTML
// template per message, these turn the existing WhatsApp text into a simple
// email so the wording stays identical.
function waTextToEmailHtml(text) {
  const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c]));
  const body = esc(text)
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')  // *bold* → <strong>
    .replace(/\n/g, '<br>');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.6">${body}</div>`;
}
// Email a WhatsApp-style message to a user resolved by id. Best-effort; returns
// true if it went out. Safe to call fire-and-forget.
async function emailUserWaText(userId, subject, text) {
  const t = await getNotifyTarget(userId);
  if (!t?.email) return false;
  return sendMail(t.email, subject, waTextToEmailHtml(text));
}
// Resolve a notification email from a phone number (bot senders are known only
// by phone). Tries the number as stored and without a leading 91. Null if no
// matching user — the caller then falls back to WhatsApp.
async function emailForPhone(phone) {
  if (!phone) return null;
  const p = String(phone).trim();
  const alt = p.replace(/^\+?91/, '');
  try {
    const [rows] = await db.query(
      'SELECT email, notification_email FROM users WHERE phone=? OR phone=? OR phone=? LIMIT 1',
      [p, alt, '91' + alt]);
    const u = rows[0];
    return u ? (u.notification_email || u.email) : null;
  } catch { return null; }
}
// Notify a WhatsApp-bot sender on BOTH channels: always WhatsApp, plus email if
// their phone matches a registered user (a truly external sender has no email).
async function notifyBotSender(phone, subject, text) {
  if (!phone) return;
  await sendWhatsApp(phone, text).catch(() => {});
  const email = await emailForPhone(phone);
  if (email) await sendMail(email, subject, waTextToEmailHtml(text)).catch(() => {});
}

// (delegationEmailHtml removed — the delegation email now uses the plain
// WhatsApp-style text via waTextToEmailHtml, with no "Open Task Manager" button.)

// ══════════════════════════════════════════════════════
// MIDDLEWARE
// ══════════════════════════════════════════════════════
// ── Live role, not the one baked into the token ─────────────────────────
// The JWT is signed at login with `role` inside it and is good for 7 days, and
// this middleware used to read that copy. So an Access Control role change did
// nothing at all until the person logged out and back in — they kept every tab
// and every route their old role allowed, for up to a week, while the panel
// showed the new one. A deleted user's token kept working just the same.
//
// The role is read from the DB instead. That would put a query on every single
// authenticated request, so a short cache collapses a burst into one: with the
// TTL at 30s the worst case per user is two queries a minute, and a role change
// takes effect within that window even without the invalidation below.
const ROLE_CACHE_TTL_MS = 30 * 1000;
const roleCache = new Map(); // userId -> { role, exp }

// Call after anything that writes users.role (or deletes the row) so the change
// lands on the next request rather than up to TTL later.
function invalidateRoleCache(userId) {
  roleCache.delete(Number(userId));
}

async function liveRole(userId, tokenRole) {
  const hit = roleCache.get(userId);
  if (hit && hit.exp > Date.now()) return hit.role;
  let row;
  try {
    [[row]] = await db.query('SELECT role FROM users WHERE id=? LIMIT 1', [userId]);
  } catch (e) {
    // DB blip. Fall back to the token's role — that is exactly what this
    // middleware did before, so a bad minute on the database degrades to the
    // old behaviour instead of logging the whole company out at once.
    return tokenRole;
  }
  // The query succeeded and there is no such user: the row was deleted. Only
  // reachable on a successful read, so it cannot be confused with the case above.
  if (!row) return null;
  roleCache.set(userId, { role: row.role, exp: Date.now() + ROLE_CACHE_TTL_MS });
  return row.role;
}

async function requireAuth(req, res, next) {
  const token = req.cookies?.token || req.headers['authorization']?.replace('Bearer ','');
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch(e) { return res.status(401).json({ error: 'Invalid token' }); }
  // While an admin is viewing as an employee the token already carries the
  // TARGET's userId, so this resolves the employee's own current role — which
  // is what "view as" is supposed to show.
  let role = await liveRole(decoded.userId, decoded.role);
  if (role === null) {
    res.clearCookie('token');
    return res.status(401).json({ error: 'Invalid token' });
  }
  // A Team Leader's "View as" is scoped to their own team (checked at
  // impersonate-time, below), but a team member can themselves be an admin —
  // and unlike a real admin's "View as", which renders exactly what that
  // person sees including admin powers, a TL must never come away from the
  // switcher holding admin powers just because one of their reports has them.
  // decoded.impersonatorIsAdmin is set once, at impersonate-time, to whether
  // the REAL actor behind the wheel was an admin or a TL; every route in this
  // file reads req.session.role, so capping it here — the one place every
  // request resolves it — is enough everywhere, with no per-route changes.
  if (decoded.impersonatedBy && decoded.impersonatorIsAdmin === false && role === 'admin') role = 'user';
  req.session = {
    userId: decoded.userId, role, name: decoded.name,
    // Set only while an admin or Team Leader is viewing the app AS another user.
    impersonatedBy: decoded.impersonatedBy || null,
    impersonatorName: decoded.impersonatorName || null,
    impersonatorIsAdmin: decoded.impersonatedBy ? !!decoded.impersonatorIsAdmin : null
  };
  // A client login is an outsider. It may use only what the client portal
  // (client.html) calls; every staff API — the staff directory, the client
  // list, meetings, HR, cards — is refused, including routes added later.
  if (role === 'client' && !CLIENT_ALLOWED_API.test(req.originalUrl.split('?')[0])) {
    return res.status(403).json({ error: 'Not available for client logins' });
  }
  next();
}
// Everything client.html calls: /api/me, /api/tasks and /api/tasks/:id/…,
// /api/client-portal/…, /api/logout. Keep in step with client.html.
const CLIENT_ALLOWED_API = /^\/api\/(me|logout|tasks(\/.*)?|client-portal(\/.*)?)$/;
function requireAdmin(req, res, next) {
  if (req.session.role === 'admin') return next();
  res.status(403).json({ error: 'Admin only' });
}
function requireAdminOrHod(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'hod' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or HOD only' });
}
function requireAdminOrHodOnly(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'hod') return next();
  res.status(403).json({ error: 'Admin or HOD (App Role) only' });
}
// Named so Compliance's three read routes carry their gate in the signature
// rather than three copies of the same check. There is no matching editor
// guard because Compliance has no write routes at all — see the readOnly flag
// on its PERM_TREE entry.
// MIS is narrow-only ON PURPOSE: it keeps the admin/hod floor and ANDs the page
// key onto it, so an admin's revoke finally reaches the API while a grant can
// never widen the audience. Three hazards make the bare canSee() form wrong
// here, and all three are closed by keeping the floor:
//   - a stale extra_access 'mis' tick would go live the moment the key alone
//     decided access;
//   - department scoping keys on ROLE, not permission — misHodMaySee returns
//     true for any non-hod and the list routes filter only when role==='hod' —
//     so the first pc or user ever granted 'mis' would see EVERY department,
//     strictly wider than any hod;
//   - /api/dashboard/activity feeds the same section and stays admin/hod, so a
//     matching audience keeps the dashboard coherent.
// Whether Race Tracker / MIS should become grantable at all is a product
// decision that has not been taken; this shape leaves it open either way.
async function requireMisViewer(req, res, next) {
  const role = req.session.role;
  if ((role === 'admin' || role === 'hod') && await userCanSee(req.session, 'mis')) return next();
  res.status(403).json({ error: 'No access to MIS Report' });
}
async function requireComplianceViewer(req, res, next) {
  if (await userCanSee(req.session, 'compliance')) return next();
  res.status(403).json({ error: 'No access to Compliance' });
}
// Middleware form of userCanDo('edit_clients'), so the Client Master write
// routes read the same as the ones that still use requireAdmin — a name in the
// signature rather than a check buried three lines into the body.
async function requireClientsEditor(req, res, next) {
  if (await userCanDo(req.session, 'edit_clients')) return next();
  res.status(403).json({ error: 'You do not have edit access to Client Master' });
}
function requireAdminOrPC(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or PC only' });
}
// Allows a manager (admin/hod/pc) OR a handler of the client named in :id to
// act on that client's operational data (portal links, WhatsApp group, DMS).
// Structural client edits (name/handler) stay manager-only — see PUT.
async function requireClientEditor(req, res, next) {
  try {
    if (['admin', 'hod', 'pc'].includes(req.session.role)) return next();
    const [[c]] = await db.query('SELECT id, handler_id FROM clients WHERE id=?', [req.params.id]);
    if (c && await isHandlerOf(req.session.userId, c)) return next();
    return res.status(403).json({ error: 'Forbidden' });
  } catch (err) { return res.status(500).json({ error: err.message }); }
}
function getTable(type) {
  return type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
}

// The same task, for the same doer, from the same assigner, for the same client
// and the same date, created seconds ago is never a second delegation — it is a
// double tap or a retried request. Production held groups of four identical
// tasks written within one second, and the doer had to close every copy before
// the task left their list. Returns the existing row's id so the caller can
// answer with it instead of inserting another.
//
// Client and date are part of the match on purpose: the same wording for two
// different clients, or two different dates, is real work. `<=>` rather than `=`
// so a NULL client or a task still awaiting its due date matches as well.
//
// Lives here, outside POST /api/tasks, because that route branches on task type
// and the guard was written inside the delegation arm — leaving checklist
// creation unprotected against exactly the same double tap.
async function findRecentDuplicateTask(table, { desc, assignedTo, assignedBy, clientId, dueDate }) {
  const [[row]] = await db.query(
    `SELECT id FROM ${table}
      WHERE description=? AND assigned_to=? AND assigned_by=?
        AND client_id <=> ? AND due_date <=> ?
        AND created_at >= DATE_SUB(NOW(), INTERVAL 2 MINUTE)
      ORDER BY id DESC LIMIT 1`,
    [desc, assignedTo, assignedBy, clientId, dueDate]);
  return row ? row.id : null;
}

// Append a row to task_activity. Never throws and never blocks the caller —
// an audit write failing must not stop a user from marking their task done.
function logTaskActivity({ taskId, taskType, field, oldStatus, newStatus, oldValue, newValue, changedBy, source, note }) {
  const f = field || 'status';
  // A status row fills old_value/new_value too, so one query can read the whole
  // history of a task without caring which kind of change each row is.
  const ov = oldValue !== undefined ? oldValue : (f === 'status' ? oldStatus : null);
  const nv = newValue !== undefined ? newValue : (f === 'status' ? newStatus : null);
  db.query(
    `INSERT INTO task_activity (task_id, task_type, old_status, new_status, field, old_value, new_value, changed_by, source, note)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [taskId, taskType || 'delegation', oldStatus || null, newStatus || null,
     f, ov == null ? null : String(ov), nv == null ? null : String(nv),
     changedBy || null, source || null, note || null]
  ).catch(e => console.error('task_activity log err:', e.message));
}

// ══════════════════════════════════════════════════════
// DELETE ARCHIVE
// ══════════════════════════════════════════════════════
// Snapshot rows into deleted_records before a hard DELETE removes them.
//
// Call this BEFORE the DELETE and let it throw: if the archive write fails we
// must NOT go on to delete the rows, or the data is gone with no copy. A
// silently-failing safety net is worse than none, so callers should leave this
// un-caught and let their route's own catch turn it into a 500.
//
// `rows` = the full row object(s) about to be deleted (SELECT them first).
// `opts.summary` = string, or fn(row) -> string, for a readable one-liner.
// Rows whose user was deleted come back from a LEFT JOIN with no name. The
// user's row is kept in deleted_records (archiveDeleted), so the name is read
// from there and shown as "Name (removed)". pairs: [idKey, nameKey] per column.
async function fillDeletedUserNames(rows, pairs) {
  const missing = new Set();
  const isGone = v => v == null || v === '' || v === '—' || String(v).includes('deleted user');
  for (const r of rows || []) for (const [idKey, nameKey] of pairs) {
    if (r[idKey] != null && isGone(r[nameKey])) missing.add(Number(r[idKey]));
  }
  if (!missing.size) return rows;
  let names = {};
  try {
    const [found] = await db.query(
      `SELECT record_id, record_data FROM deleted_records WHERE source_table='users' AND record_id IN (?) ORDER BY id`, [[...missing]]);
    for (const f of found) {
      try { const n = String(JSON.parse(f.record_data).name || '').trim(); if (n) names[f.record_id] = n; } catch {}
    }
  } catch (e) { return rows; }
  for (const r of rows) for (const [idKey, nameKey] of pairs) {
    const n = r[idKey] != null && isGone(r[nameKey]) && names[Number(r[idKey])];
    if (n) r[nameKey] = `${n} (removed)`;
  }
  return rows;
}

async function archiveDeleted(sourceTable, rows, req, opts = {}) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
  if (!list.length) return;

  const via = (opts.via || `${req?.method || ''} ${req?.originalUrl || ''}`).trim().slice(0, 120);
  const actorId   = req?.session?.userId ?? null;
  const actorName = String(req?.session?.name || '').slice(0, 255);
  const actorRole = String(req?.session?.role || '').slice(0, 20);

  const values = list.map(row => {
    let summary = '';
    try {
      summary = typeof opts.summary === 'function' ? opts.summary(row) : (opts.summary || '');
    } catch (e) { summary = ''; }
    return [
      sourceTable,
      row?.id ?? null,
      JSON.stringify(row),
      String(summary || '').slice(0, 255),
      actorId, actorName, actorRole, via,
      opts.reason || null,
    ];
  });

  await db.query(
    `INSERT INTO deleted_records
       (source_table, record_id, record_data, summary,
        deleted_by, deleted_by_name, deleted_by_role, deleted_via, delete_reason)
     VALUES ?`,
    [values]);
}

// ══════════════════════════════════════════════════════
// GOOGLE SHEETS HELPERS
// ══════════════════════════════════════════════════════
let _sheetsReadClient = null;
let _sheetsWriteClient = null;

async function getSheetsClient(scopes) {
  const { google } = require('googleapis');
  let creds;
  if (process.env.GOOGLE_CREDENTIALS) {
    creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  } else {
    // Local-dev fallback — credentials.json file (gitignored, never committed)
    try {
      creds = require('./credentials.json');
    } catch (e) {
      throw new Error('Google credentials missing — set GOOGLE_CREDENTIALS env var (or place credentials.json locally for dev)');
    }
  }
  const isWrite = scopes.some(s => !s.includes('readonly'));
  if (isWrite) {
    if (_sheetsWriteClient) return _sheetsWriteClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    _sheetsWriteClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsWriteClient;
  } else {
    if (_sheetsReadClient) return _sheetsReadClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
    _sheetsReadClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsReadClient;
  }
}

// Pre-warm Google auth on startup (reduces cold start time)
(async () => {
  try {
    await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    console.log('  ✅ Google Auth pre-warmed');
  } catch(e) { console.log('  ⚠️ Google Auth pre-warm failed:', e.message); }
})();

// ══════════════════════════════════════════════════════
// GOOGLE DRIVE HELPERS (DMS) — same service account as Sheets/Calendar
// (GOOGLE_CREDENTIALS). The root DMS folder must be shared with that
// service account's client_email (Editor) so it can create/read files
// inside it — no separate OAuth consent flow needed.
// ══════════════════════════════════════════════════════
let _driveClient = null;

function _dmsCreds() {
  if (process.env.GOOGLE_CREDENTIALS) return JSON.parse(process.env.GOOGLE_CREDENTIALS);
  // Local-dev fallback — credentials.json file (gitignored, never committed)
  try { return require('./credentials.json'); }
  catch (e) { throw new Error('Google credentials missing — set GOOGLE_CREDENTIALS env var (or place credentials.json locally for dev)'); }
}

async function getDriveClient() {
  if (_driveClient) return _driveClient;
  const { google } = require('googleapis');
  const auth = new google.auth.GoogleAuth({ credentials: _dmsCreds(), scopes: ['https://www.googleapis.com/auth/drive'] });
  _driveClient = google.drive({ version: 'v3', auth: await auth.getClient() });
  return _driveClient;
}

// Vercel serverless functions cap request bodies at ~4.5MB, well under what
// people actually want to upload here. A resumable-upload session lets the
// BROWSER send the file bytes straight to Google — our server only ever
// handles the small JSON init/complete calls, never the file itself.
// `extra` adds Drive metadata to the new file (e.g. appProperties); DMS passes none.
async function dmsInitiateResumableUpload(name, mimeType, size, parentId, extra = {}) {
  const { google } = require('googleapis');
  const auth = new google.auth.GoogleAuth({ credentials: _dmsCreds(), scopes: ['https://www.googleapis.com/auth/drive'] });
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  const fetchFn = global.fetch || (await import('node-fetch')).default;
  const initUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink,mimeType,modifiedTime,size';
  const r = await fetchFn(initUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType || 'application/octet-stream',
      'X-Upload-Content-Length': String(size),
    },
    body: JSON.stringify({ ...extra, name, parents: [parentId] }),
  });
  if (!r.ok) throw new Error(`Drive resumable-init failed: ${r.status} ${await r.text()}`);
  const uploadUrl = r.headers.get('location');
  if (!uploadUrl) throw new Error('Drive did not return an upload URL');
  return uploadUrl;
}

function _dmsServiceAccountEmail() {
  return _dmsCreds().client_email;
}

// External-link pseudo-files get opened via window.open() and rendered as a
// clickable row, so only allow http/https to block javascript:/data: URI XSS.
function _dmsIsSafeUrl(u) {
  try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:'; } catch { return false; }
}

// Records who did what through the app (Drive itself only ever sees our
// single shared service account, so this is the only per-user attribution
// available for app-driven creates/renames/deletes).
async function _dmsLogActivity(fileId, action, fileName, req, clientId) {
  try {
    await db.query(
      'INSERT INTO dms_file_activity (file_id, client_id, action, file_name, user_id, user_name) VALUES (?,?,?,?,?,?)',
      [fileId, clientId || null, action, fileName || null, req.session.userId, req.session.name || '']
    );
  } catch (e) { console.error('DMS activity log failed:', e.message); }
}

async function dmsCreateFolder(name, parentId) {
  const drive = await getDriveClient();
  const res = await drive.files.create({
    requestBody: {
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  return res.data; // { id, webViewLink }
}

async function dmsShareFolder(folderId, email, role = 'writer') {
  const drive = await getDriveClient();
  await drive.permissions.create({
    fileId: folderId,
    requestBody: { type: 'user', role, emailAddress: email },
    sendNotificationEmail: false,
    supportsAllDrives: true,
  });
}

async function dmsListFiles(folderId) {
  const drive = await getDriveClient();
  // Drive caps a single list() response at 1000 items and won't paginate on
  // its own — loop through nextPageToken so folders with 100+ children (like
  // the DMS root, one per client) don't silently drop the tail alphabetically.
  const files = [];
  let pageToken;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,thumbnailLink,iconLink,size,lastModifyingUser(displayName,emailAddress,permissionId))',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      orderBy: 'folder,name',
      pageSize: 1000,
      pageToken,
    });
    files.push(...(res.data.files || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  if (!files.length) return files;

  // Drive withholds emailAddress on lastModifyingUser for accounts outside
  // our service account's own domain (privacy visibility rules) — only
  // displayName ("mis2") comes through. The folder's own permissions list
  // isn't subject to that restriction, so look up the full email there by
  // matching permissionId, for any modifier missing one.
  const needsEmailLookup = files.some(f => f.lastModifyingUser && !f.lastModifyingUser.emailAddress && f.lastModifyingUser.permissionId);
  if (needsEmailLookup) {
    try {
      const perms = await drive.permissions.list({
        fileId: folderId, supportsAllDrives: true, fields: 'permissions(id,emailAddress)',
      });
      const emailByPermId = Object.fromEntries(
        (perms.data.permissions || []).filter(p => p.emailAddress).map(p => [p.id, p.emailAddress])
      );
      for (const f of files) {
        if (f.lastModifyingUser && !f.lastModifyingUser.emailAddress) {
          const email = emailByPermId[f.lastModifyingUser.permissionId];
          if (email) f.lastModifyingUser.emailAddress = email;
        }
      }
    } catch (e) { console.error('DMS permissions lookup failed:', e.message); }
  }

  // For files whose last change came through the app (Drive reports our
  // shared service account as the editor), resolve the real app user from
  // our own activity log instead of showing the generic service-account name.
  const svcEmail = _dmsServiceAccountEmail();
  const appEditedIds = files
    .filter(f => f.lastModifyingUser?.emailAddress === svcEmail)
    .map(f => f.id);
  let latestByFile = {};
  if (appEditedIds.length) {
    const [rows] = await db.query(
      `SELECT file_id, action, user_name, created_at FROM dms_file_activity
       WHERE file_id IN (${appEditedIds.map(()=>'?').join(',')})
       ORDER BY created_at DESC`,
      appEditedIds
    ).catch(() => [[]]);
    for (const r of rows) { if (!latestByFile[r.file_id]) latestByFile[r.file_id] = r; }
  }
  for (const f of files) {
    const log = latestByFile[f.id];
    if (log) {
      f.modified_by = log.user_name;
      f.modified_via = 'app';
    } else if (f.lastModifyingUser) {
      const email = f.lastModifyingUser.emailAddress || f.lastModifyingUser.displayName;
      // Our own service account with no matching activity-log entry (e.g. a
      // folder created before per-user attribution existed) — we genuinely
      // don't know which staff member did this, so leave it blank instead
      // of showing the internal bot's technical email.
      f.modified_by = email === svcEmail ? null : email; // Full email (not the short Drive display name) for direct-Drive edits
      f.modified_via = f.lastModifyingUser.emailAddress === svcEmail ? 'app' : 'drive';
    }
    delete f.lastModifyingUser;
  }
  return files;
}

const DMS_MIME_TYPES = {
  doc: 'application/vnd.google-apps.document',
  sheet: 'application/vnd.google-apps.spreadsheet',
  slide: 'application/vnd.google-apps.presentation',
};

async function dmsCreateFile(name, kind, parentId) {
  const mimeType = DMS_MIME_TYPES[kind];
  if (!mimeType) throw new Error('Invalid kind — use doc, sheet, or slide');
  const drive = await getDriveClient();
  const res = await drive.files.create({
    requestBody: { name, mimeType, parents: [parentId] },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  return res.data; // { id, webViewLink }
}

async function dmsUploadFile(name, mimeType, buffer, parentId) {
  const { Readable } = require('stream');
  const drive = await getDriveClient();
  const res = await drive.files.create({
    requestBody: { name, parents: [parentId] },
    media: { mimeType: mimeType || 'application/octet-stream', body: Readable.from(buffer) },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  return res.data;
}

function extractSpreadsheetId(raw) {
  const s = (raw || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : s;
}

function colToIdx(col) {
  if (!col) return -1;
  col = col.toUpperCase().trim();
  let idx = 0;
  for (let i = 0; i < col.length; i++) idx = idx * 26 + (col.charCodeAt(i) - 64);
  return idx - 1;
}

function idxToCol(idx) {
  let s = '', n = idx + 1;
  while (n > 0) { const r = (n-1) % 26; s = String.fromCharCode(65+r) + s; n = Math.floor((n-1)/26); }
  return s;
}

// ══════════════════════════════════════════════════════
// AUTH
// ══════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════
// 🛠️ SETUP ENDPOINT — Forces migrations + admin seed on demand
// Visit: /api/setup in browser to manually trigger
// Useful when auto-migrations on startup fail silently
// ══════════════════════════════════════════════════════
app.get('/api/setup', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || req.query.secret !== secret) return res.status(403).json({ error: 'Forbidden — set SETUP_SECRET env and pass ?secret=...' });
  const log = [];
  const sa = async (sql, label) => {
    try { await db.query(sql); log.push(`✅ ${label}`); }
    catch(e) { log.push(`⚠️ ${label} — ${e.code || e.message}`); }
  };

  try {
    // Test connection first
    await db.query('SELECT 1');
    log.push('✅ DB connection OK');

    // ── Create base tables ────────────────────────────
    await sa(`CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE, notification_email VARCHAR(255) DEFAULT '',
      password VARCHAR(255) NOT NULL, role ENUM('admin','hod','pc','user') DEFAULT 'user',
      user_role ENUM('admin','hod','pc','user') DEFAULT NULL,
      phone VARCHAR(50) DEFAULT NULL, department VARCHAR(255) DEFAULT '',
      week_off VARCHAR(50) DEFAULT '', extra_off TEXT,
      exclude_from_reminder TINYINT(1) DEFAULT 0,
      profile_image LONGTEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'users table');
    await sa(`ALTER TABLE users ADD COLUMN user_role ENUM('admin','hod','pc','user') DEFAULT NULL AFTER role`, 'users.user_role');
    await sa(`ALTER TABLE users ADD COLUMN extra_off TEXT AFTER week_off`, 'users.extra_off');
    await sa(`ALTER TABLE users ADD COLUMN exclude_from_reminder TINYINT(1) DEFAULT 0 AFTER extra_off`, 'users.exclude_from_reminder');
    await sa(`ALTER TABLE users ADD COLUMN extra_access TEXT DEFAULT NULL AFTER exclude_from_reminder`, 'users.extra_access');
    // Forgot-password OTP (team members only). Hash of the 6-digit code, its
    // expiry, and a failed-attempt counter so a code can't be brute-forced.
    await sa(`ALTER TABLE users ADD COLUMN reset_otp_hash VARCHAR(255) DEFAULT NULL`, 'users.reset_otp_hash');
    await sa(`ALTER TABLE users ADD COLUMN reset_otp_expires DATETIME DEFAULT NULL`, 'users.reset_otp_expires');
    await sa(`ALTER TABLE users ADD COLUMN reset_otp_attempts INT DEFAULT 0`, 'users.reset_otp_attempts');
    await sa(`UPDATE users SET user_role=role WHERE user_role IS NULL`, 'backfill user_role from role');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_id INT DEFAULT NULL AFTER remarks`, 'delegation_tasks.client_id');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN url VARCHAR(2048) DEFAULT NULL AFTER client_id`, 'delegation_tasks.url');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN awaiting_due_date TINYINT(1) DEFAULT 0 AFTER waiting_approval`, 'delegation_tasks.awaiting_due_date');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN no_due_date_reason TEXT DEFAULT NULL AFTER awaiting_due_date`, 'delegation_tasks.no_due_date_reason');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN no_due_date_reason_at TIMESTAMP NULL DEFAULT NULL AFTER no_due_date_reason`, 'delegation_tasks.no_due_date_reason_at');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN due_time TIME DEFAULT NULL AFTER due_date`, 'delegation_tasks.due_time');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN completed_at DATETIME DEFAULT NULL AFTER status`, 'delegation_tasks.completed_at');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_ask TEXT DEFAULT NULL AFTER remarks`, 'delegation_tasks.client_ask');
    await sa(`ALTER TABLE delegation_tasks ADD COLUMN client_ask_by DATETIME DEFAULT NULL AFTER client_ask`, 'delegation_tasks.client_ask_by');
    await sa(`ALTER TABLE checklist_tasks ADD COLUMN client_id INT DEFAULT NULL AFTER remarks`, 'checklist_tasks.client_id');

    await sa(`CREATE TABLE IF NOT EXISTS delegation_tasks (
      id INT AUTO_INCREMENT PRIMARY KEY, description TEXT NOT NULL,
      assigned_to INT NOT NULL, assigned_by INT NOT NULL, due_date DATE,
      status ENUM('pending','completed','revised') DEFAULT 'pending',
      priority ENUM('low','medium','high') DEFAULT 'low',
      approval ENUM('yes','no') DEFAULT 'no', waiting_approval TINYINT(1) DEFAULT 0,
      remarks TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_assigned_to (assigned_to), INDEX idx_status (status), INDEX idx_due_date (due_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'delegation_tasks table');

    await sa(`CREATE TABLE IF NOT EXISTS checklist_tasks (
      id INT AUTO_INCREMENT PRIMARY KEY, description TEXT NOT NULL,
      assigned_to INT NOT NULL, assigned_by INT NOT NULL, due_date DATE,
      status ENUM('pending','completed') DEFAULT 'pending',
      priority ENUM('low','medium','high') DEFAULT 'low', remarks TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_assigned_to (assigned_to), INDEX idx_status (status), INDEX idx_due_date (due_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'checklist_tasks table');

    await sa(`CREATE TABLE IF NOT EXISTS task_approvals (
      id INT AUTO_INCREMENT PRIMARY KEY, task_id INT NOT NULL, task_type VARCHAR(20) NOT NULL,
      requested_by INT NOT NULL, requested_to INT NOT NULL, action_type VARCHAR(50),
      new_date DATE DEFAULT NULL,
      status ENUM('pending','approved','rejected') DEFAULT 'pending', note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_task (task_id, task_type), INDEX idx_requested_to (requested_to)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'task_approvals table');

    await sa(`CREATE TABLE IF NOT EXISTS task_comments (
      id INT AUTO_INCREMENT PRIMARY KEY, task_id INT NOT NULL, task_type VARCHAR(20) NOT NULL,
      user_id INT NOT NULL, comment TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_task (task_id, task_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'task_comments table');

    await sa(`CREATE TABLE IF NOT EXISTS task_transfers (
      id INT AUTO_INCREMENT PRIMARY KEY, task_id INT NOT NULL, task_type VARCHAR(20) NOT NULL,
      from_user INT NOT NULL, to_user INT NOT NULL, requested_by INT NOT NULL,
      status ENUM('pending','approved','rejected') DEFAULT 'pending', note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'task_transfers table');

    await sa(`CREATE TABLE IF NOT EXISTS fms_sheets (
      id INT AUTO_INCREMENT PRIMARY KEY, fms_name VARCHAR(255) DEFAULT '',
      sheet_name VARCHAR(255) NOT NULL, sheet_id VARCHAR(255) NOT NULL,
      header_row INT DEFAULT 1, total_steps INT DEFAULT 0, created_by INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'fms_sheets table');

    await sa(`CREATE TABLE IF NOT EXISTS fms_steps (
      id INT AUTO_INCREMENT PRIMARY KEY, fms_id INT NOT NULL, step_order INT NOT NULL,
      step_name VARCHAR(255) NOT NULL, plan_col VARCHAR(10) DEFAULT '',
      actual_col VARCHAR(10) DEFAULT '', extra_input VARCHAR(10) DEFAULT 'no',
      extra_col VARCHAR(10) DEFAULT '', show_cols TEXT,
      delay_reason_col VARCHAR(10) DEFAULT '', doer_name_col VARCHAR(10) DEFAULT '',
      INDEX idx_fms (fms_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'fms_steps table');

    await sa(`CREATE TABLE IF NOT EXISTS fms_step_doers (
      id INT AUTO_INCREMENT PRIMARY KEY, step_id INT NOT NULL, user_id INT NOT NULL,
      INDEX idx_step (step_id), INDEX idx_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'fms_step_doers table');

    await sa(`CREATE TABLE IF NOT EXISTS fms_extra_rows (
      id INT AUTO_INCREMENT PRIMARY KEY, step_id INT NOT NULL,
      row_label VARCHAR(255) DEFAULT '', col_letter VARCHAR(10) DEFAULT '',
      field_type VARCHAR(20) DEFAULT 'text', dropdown_options TEXT,
      required TINYINT(1) DEFAULT 1,
      INDEX idx_step (step_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'fms_extra_rows table');
    await sa(`ALTER TABLE fms_extra_rows ADD COLUMN required TINYINT(1) DEFAULT 1 AFTER dropdown_options`, 'fms_extra_rows.required');

    await sa(`CREATE TABLE IF NOT EXISTS week_plans (
      id INT AUTO_INCREMENT PRIMARY KEY, employee_id INT NOT NULL, hod_id INT,
      start_date DATE NOT NULL, target_count INT DEFAULT 0,
      improvement_pct DECIMAL(5,2) DEFAULT 0,
      user_committed_score DECIMAL(5,1) DEFAULT NULL,
      user_committed_at TIMESTAMP NULL DEFAULT NULL,
      checkin_skipped_until DATE DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_emp_week (employee_id, start_date),
      INDEX idx_employee (employee_id), INDEX idx_start (start_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'week_plans table');
    await sa(`ALTER TABLE week_plans ADD COLUMN user_committed_score DECIMAL(5,1) DEFAULT NULL`, 'week_plans.user_committed_score');
    await sa(`ALTER TABLE week_plans ADD COLUMN user_committed_at TIMESTAMP NULL DEFAULT NULL`, 'week_plans.user_committed_at');
    await sa(`ALTER TABLE week_plans ADD COLUMN checkin_skipped_until DATE DEFAULT NULL`, 'week_plans.checkin_skipped_until');

    await sa(`CREATE TABLE IF NOT EXISTS holidays (
      id INT AUTO_INCREMENT PRIMARY KEY, holiday_date DATE NOT NULL UNIQUE,
      name VARCHAR(255) NOT NULL, created_by INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_date (holiday_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'holidays table');

    await sa(`CREATE TABLE IF NOT EXISTS leave_requests (
      id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
      leave_type ENUM('full_day','half_day','work_from_home','extra_working') NOT NULL,
      from_date DATE NOT NULL, to_date DATE NOT NULL, dates_json TEXT DEFAULT NULL,
      reason TEXT NOT NULL,
      status ENUM('pending','approved','rejected') DEFAULT 'pending',
      approver_id INT DEFAULT NULL, approver_note TEXT DEFAULT NULL,
      decided_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user (user_id), INDEX idx_status (status),
      INDEX idx_approver (approver_id), INDEX idx_from (from_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 'leave_requests table');
    await sa(`ALTER TABLE leave_requests ADD COLUMN dates_json TEXT DEFAULT NULL AFTER to_date`, 'leave_requests.dates_json');

    // ── Seed admin user ────────────────────────────────
    try {
      const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM users WHERE email=?', ['naman@local.com']);
      if (cnt === 0) {
        const hash = bcrypt.hashSync('test@123', 10);
        await db.query(
          'INSERT INTO users (name, email, password, role, department) VALUES (?,?,?,?,?)',
          ['Naman Admin', 'naman@local.com', hash, 'admin', 'Management']
        );
        log.push('🌱 Admin user seeded: naman@local.com / test@123');
      } else {
        log.push('ℹ️ Admin user already exists');
      }
    } catch(e) {
      log.push(`❌ Admin seed failed: ${e.message}`);
    }

    res.send(`
      <html><head><title>Setup Complete</title>
      <style>body{font-family:monospace;background:#1a1a1a;color:#0f0;padding:30px;line-height:1.6;}
      h2{color:#F39C12;}a{color:#F39C12;}</style></head>
      <body>
      <h2>🎯 E-Marketing Task Manager — Setup</h2>
      <pre>${log.join('\n')}</pre>
      <hr>
      <p>✅ Setup done! Now <a href="/">click here to login</a></p>
      <p style="color:#aaa;font-size:12px;">Login: naman@local.com / test@123</p>
      </body></html>
    `);
  } catch (err) {
    res.status(500).send(`
      <html><body style="font-family:monospace;background:#1a1a1a;color:#f55;padding:30px;">
      <h2 style="color:#f55;">❌ Setup Failed</h2>
      <pre>${err.message}\n\nLogs so far:\n${log.join('\n')}</pre>
      </body></html>
    `);
  }
});

// ── Failed-login throttle ────────────────────────────────────────────────
// Ten wrong passwords for one email buys a fifteen-minute pause. Deliberately
// lenient: someone fat-fingering their own password a few times, or a shared
// machine where two people try the wrong account, must never be locked out —
// this is here to stop a script trying thousands, not to punish typing.
//
// Everything below FAILS OPEN. If any of these queries throws, login proceeds
// as if the throttle did not exist. A database hiccup must not lock the whole
// company out of their own task manager; the worst case of failing open is
// that a brute-force window stays open a little longer.
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_LOCK_MINUTES = 15;
// Attempts older than the lock window are stale and start again from zero, so
// one wrong password a week never accumulates into a lockout.
const LOGIN_ATTEMPT_WINDOW_MINUTES = 15;

const loginKey = email => String(email || '').trim().toLowerCase();

// Returns minutes remaining if this email is currently locked, else 0.
async function loginLockRemaining(email) {
  const key = loginKey(email);
  if (!key) return 0;
  try {
    const [[row]] = await db.query(
      `SELECT locked_until, TIMESTAMPDIFF(MINUTE, NOW(), locked_until) AS mins
         FROM login_attempts WHERE email=?`, [key]);
    if (!row || !row.locked_until) return 0;
    return row.mins > 0 ? row.mins : 0;
  } catch (e) { return 0; }
}

async function noteLoginFailure(email) {
  const key = loginKey(email);
  if (!key) return;
  try {
    // One statement, so two simultaneous attempts cannot both read "9" and both
    // write "10". The first CASE restarts the count when the previous attempt
    // has aged out of the window.
    //
    // ⚠️ The second assignment reads `attempts`, NOT `attempts + 1`. MySQL
    // evaluates ON DUPLICATE KEY UPDATE assignments left to right, so by the
    // time locked_until is computed, attempts already holds the value just
    // written. Writing `attempts + 1` here counts the same failure twice and
    // trips the lock one attempt early — which is exactly what the test caught.
    await db.query(
      `INSERT INTO login_attempts (email, attempts, last_attempt)
       VALUES (?, 1, NOW())
       ON DUPLICATE KEY UPDATE
         attempts = CASE WHEN last_attempt < NOW() - INTERVAL ? MINUTE
                         THEN 1 ELSE attempts + 1 END,
         locked_until = CASE WHEN attempts >= ?
                             THEN NOW() + INTERVAL ? MINUTE ELSE locked_until END,
         last_attempt = NOW()`,
      [key, LOGIN_ATTEMPT_WINDOW_MINUTES, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MINUTES]);
  } catch (e) { /* fail open — see the note above */ }
}

async function clearLoginFailures(email) {
  const key = loginKey(email);
  if (!key) return;
  try { await db.query('DELETE FROM login_attempts WHERE email=?', [key]); }
  catch (e) { /* fail open */ }
}

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    const lockedFor = await loginLockRemaining(email);
    if (lockedFor > 0) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${lockedFor} minute${lockedFor === 1 ? '' : 's'}.`,
      });
    }

    const [rows] = await db.query('SELECT * FROM users WHERE email = ?', [email]);
    const user = rows[0];
    if (!user || !bcrypt.compareSync(password, user.password)) {
      await noteLoginFailure(email);
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    await clearLoginFailures(email);

    // Issue JWT token
    const token = jwt.sign(
      { userId: user.id, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie('token', token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    // The token travels only in the httpOnly cookie above. It used to be in this
    // body too, where any script on the page (or a logged response) could read it;
    // nothing reads it from here (index.html keeps no copy).
    res.json({ id: user.id, name: user.name, email: user.email, role: user.role });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ success: true });
});

// ── Forgot password (team members only) ──────────────────────────────
// A user who forgets their password gets a 6-digit code emailed to their login
// address, then sets a new password with it. Client logins (role='client') are
// deliberately excluded — this is for internal team accounts only.
//
// Security posture: the response is always the same generic success whether or
// not the email exists, so the endpoint can't be used to discover which emails
// are registered. The code is stored only as a bcrypt hash, expires in 10
// minutes, is single-use, and is locked after 5 wrong tries.
const RESET_OTP_TTL_MIN = 10;
const RESET_OTP_MAX_ATTEMPTS = 5;

// The reset columns are also added by the cold-start migration, but a request
// can hit a fresh serverless instance (or a DB the migration never reached)
// before that runs — which surfaced as "Unknown column 'reset_otp_hash'".
// Ensure them lazily on first use: one ALTER per process, then a no-op. Same
// self-heal pattern the client-credentials table uses.
let _resetColsReady = null;
function ensureResetColumns() {
  if (!_resetColsReady) {
    _resetColsReady = (async () => {
      const add = async sql => { try { await db.query(sql); } catch (e) { /* duplicate column — already there */ } };
      await add('ALTER TABLE users ADD COLUMN reset_otp_hash VARCHAR(255) DEFAULT NULL');
      await add('ALTER TABLE users ADD COLUMN reset_otp_expires DATETIME DEFAULT NULL');
      await add('ALTER TABLE users ADD COLUMN reset_otp_attempts INT DEFAULT 0');
    })().catch(e => { _resetColsReady = null; throw e; });
  }
  return _resetColsReady;
}

app.post('/api/forgot-password', async (req, res) => {
  try {
    await ensureResetColumns();
    const email = String(req.body.email || '').trim().toLowerCase();
    const generic = { ok: true, message: 'If that email belongs to a team account, a code has been sent to it.' };
    if (!email) return res.status(400).json({ error: 'Email is required' });
    // Team members only — never client logins.
    const [rows] = await db.query(
      `SELECT id, name, email FROM users WHERE LOWER(email)=? AND role<>'client' LIMIT 1`, [email]);
    const user = rows[0];
    if (!user) return res.json(generic);  // same response — don't reveal existence

    const otp = String(require('crypto').randomInt(0, 1000000)).padStart(6, '0');
    const hash = bcrypt.hashSync(otp, 10);
    const expires = new Date(Date.now() + RESET_OTP_TTL_MIN * 60 * 1000);
    await db.query(
      'UPDATE users SET reset_otp_hash=?, reset_otp_expires=?, reset_otp_attempts=0 WHERE id=?',
      [hash, expires, user.id]);

    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.6">
      <p>Hi ${user.name || 'there'},</p>
      <p>Use this code to reset your E-Marketing Task Manager password:</p>
      <p style="font-size:26px;font-weight:800;letter-spacing:4px;color:#4f46e5;margin:16px 0">${otp}</p>
      <p>This code expires in ${RESET_OTP_TTL_MIN} minutes and can be used once. If you didn't request this, you can ignore this email — your password stays unchanged.</p>
      <p style="color:#777;font-size:12px;margin-top:20px">E-Marketing Task Manager</p>
    </div>`;
    await sendMail(user.email, 'Your password reset code', html);
    res.json(generic);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    await ensureResetColumns();
    const email = String(req.body.email || '').trim().toLowerCase();
    const otp = String(req.body.otp || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (!email || !otp || !newPassword) return res.status(400).json({ error: 'Email, code and new password are all required' });
    if (passwordProblem(newPassword)) return res.status(400).json({ error: passwordProblem(newPassword) });

    const [rows] = await db.query(
      `SELECT id, reset_otp_hash, reset_otp_expires, reset_otp_attempts FROM users WHERE LOWER(email)=? AND role<>'client' LIMIT 1`, [email]);
    const user = rows[0];
    if (!user || !user.reset_otp_hash) return res.status(400).json({ error: 'No reset in progress — request a new code' });
    if (new Date(user.reset_otp_expires).getTime() < Date.now()) {
      await db.query('UPDATE users SET reset_otp_hash=NULL, reset_otp_expires=NULL, reset_otp_attempts=0 WHERE id=?', [user.id]);
      return res.status(400).json({ error: 'That code has expired — request a new one' });
    }
    if ((user.reset_otp_attempts || 0) >= RESET_OTP_MAX_ATTEMPTS) {
      await db.query('UPDATE users SET reset_otp_hash=NULL, reset_otp_expires=NULL, reset_otp_attempts=0 WHERE id=?', [user.id]);
      return res.status(400).json({ error: 'Too many wrong attempts — request a new code' });
    }
    if (!bcrypt.compareSync(otp, user.reset_otp_hash)) {
      await db.query('UPDATE users SET reset_otp_attempts=reset_otp_attempts+1 WHERE id=?', [user.id]);
      return res.status(400).json({ error: 'Incorrect code' });
    }
    // Success — set the new password and clear the OTP so it can't be reused.
    await db.query(
      'UPDATE users SET password=?, reset_otp_hash=NULL, reset_otp_expires=NULL, reset_otp_attempts=0 WHERE id=?',
      [bcrypt.hashSync(newPassword, 10), user.id]);
    res.json({ ok: true, message: 'Password updated — you can now sign in with your new password.' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Leave-report viewing is now driven by per-user extra_access (granted via the
// admin Users UI), so anyone with 'leaves_all' ticked gets the full team view.
function isLeaveReportViewer(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const access = Array.isArray(user.extra_access)
    ? user.extra_access
    : parseExtraAccess(user.extra_access);
  return access.includes('leaves_all');
}

// POST /api/batch { paths: ['/api/…', …] } — several GETs in one request.
// Opening the app fired some twenty small GETs within two seconds, up to
// thirteen at once; on Vercel each wakes its own function with its own
// database connection, against a shared cap of about ten, and the overflow
// waits out retries ("Loading…"). The page's badge counts now come through
// here as one call. Each path runs through the app itself (app.handle) as a
// GET with this request's cookies and headers, so every route keeps its own
// requireAuth, access checks and answer; nothing is reimplemented. Answers
// come back in order as { status, body }.
const BATCH_MAX = 20;
function runInternalGet(req, headers, url) {
  return new Promise(resolve => {
    let done = false;
    const res = Object.create(app.response);
    const finish = body => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ status: res.statusCode, body: body === undefined ? null : body });
    };
    // A route that never answers must not hold the whole batch.
    const timer = setTimeout(() => { res.statusCode = 504; finish({ error: 'Timed out' }); }, 25000);
    const sub = Object.create(app.request);
    // _body: the JSON parser must not wait for a body this request never has.
    Object.assign(sub, { method: 'GET', url, originalUrl: url, headers, cookies: req.cookies, signedCookies: req.signedCookies,
      socket: req.socket, connection: req.connection, httpVersion: req.httpVersion, _body: true, body: {} });
    // Captures the answer instead of writing it to the socket.
    // headersSent is a getter on http's OutgoingMessage, so it is defined, not assigned.
    Object.defineProperty(res, 'headersSent', { value: false, writable: true, configurable: true });
    Object.assign(res, {
      statusCode: 200, locals: {},
      setHeader() {}, getHeader() {}, getHeaders() { return {}; }, hasHeader() { return false; }, removeHeader() {},
      writeHead() { return res; }, write() { return true; },
      status(c) { res.statusCode = c; return res; },
      json(b) { finish(b); return res; },
      send(b) {
        if (typeof b === 'string' || Buffer.isBuffer(b)) { const s = String(b); try { finish(JSON.parse(s)); } catch { finish({ error: s.slice(0, 200) }); } }
        else finish(b);
        return res;
      },
      sendStatus(c) { res.statusCode = c; finish({}); return res; },
      end(b) { if (b) return res.send(b); finish(null); return res; },
      redirect() { res.statusCode = 302; finish({ error: 'Redirected' }); return res; },
    });
    app.handle(sub, res, err => {
      res.statusCode = err ? (err.status || 500) : 404;
      finish({ error: err ? (err.message || 'Error') : 'Not found' });
    });
  });
}
app.post('/api/batch', requireAuth, async (req, res) => {
  const paths = Array.isArray(req.body && req.body.paths) ? req.body.paths : null;
  if (!paths || !paths.length || paths.length > BATCH_MAX) return res.status(400).json({ error: `Send 1 to ${BATCH_MAX} paths` });
  if (paths.some(p => typeof p !== 'string' || !p.startsWith('/api/') || p.startsWith('/api/batch'))) return res.status(400).json({ error: 'Only /api/ GET paths' });
  const headers = { ...req.headers };
  delete headers['content-type']; delete headers['content-length']; delete headers['transfer-encoding'];
  try {
    const results = await Promise.all(paths.map(url => runInternalGet(req, headers, url)));
    res.json({ results });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id,name,email,notification_email,role,
              COALESCE(user_role, role) AS user_role,
              phone,profile_image,department,week_off,extra_access
       FROM users WHERE id=?`, [req.session.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    // req.session.role is already the EFFECTIVE role (requireAuth's middleware
    // caps it to 'user' when a Team Leader, not a real admin, is viewing as
    // an admin team member) — the raw column above would show "admin" and
    // the UI would render admin nav/badges that every actual route then
    //403s, which is not "looks like a normal user", it's just broken-looking.
    rows[0].role = req.session.role;
    // extra_off + user_permissions fetched separately — safe if columns not yet added
    try {
      const [ex] = await db.query('SELECT extra_off FROM users WHERE id=?', [req.session.userId]);
      rows[0].extra_off = ex[0]?.extra_off || '';
    } catch(e) { rows[0].extra_off = ''; }
    try {
      const [up] = await db.query('SELECT user_permissions FROM users WHERE id=?', [req.session.userId]);
      const raw = up[0]?.user_permissions;
      rows[0].user_permissions = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;
    } catch(e) { rows[0].user_permissions = null; }
    // The resolved answer to "what can this person reach", worked out once, here.
    // canSee() / canDo() in app.html used to re-run the whole cascade in the
    // browser off a second copy of the role defaults — two implementations of
    // one rule, in two files, kept in step by hand. Every drift between them
    // surfaced as the UI offering something the API then refused, which is the
    // shape of most of the bugs found on 2026-08-11. The client no longer
    // decides; it asks.
    //
    // `all` is admin, kept as a flag rather than an expanded list so it keeps
    // meaning "everything, including pages nobody has enumerated yet" — exactly
    // what the old `role === 'admin'` short-circuit meant. Clients never reach
    // getEffectivePerms (no role defaults exist for them), so their one page is
    // named here; without it the client portal would resolve to an empty set.
    try {
      if (rows[0].role === 'client') {
        rows[0].can = { all: false, pages: ['client-portal'], actions: [] };
      } else {
        const eff = await getEffectivePerms(req.session);
        rows[0].can = eff === 'all'
          ? { all: true,  pages: [], actions: [] }
          : { all: false, pages: eff.pages || [], actions: eff.actions || [] };
      }
    } catch (e) {
      // Fail closed. A missing `can` leaves canSee()/canDo() returning false
      // rather than falling back to a guess the server never made.
      rows[0].can = null;
    }
    try {
      // As 'YYYY-MM-DD' strings. Read raw, a DATE comes back as a Date at
      // midnight IST, which JSON turns into the previous day's 18:30Z — the
      // Profile page showed and re-saved every date a day early.
      const [bd] = await db.query(
        `SELECT DATE_FORMAT(birthday, '%Y-%m-%d') AS birthday, DATE_FORMAT(joining_date, '%Y-%m-%d') AS joining_date
         FROM users WHERE id=?`, [req.session.userId]);
      rows[0].birthday = bd[0]?.birthday || null;
      rows[0].joining_date = bd[0]?.joining_date || null;
    } catch(e) { rows[0].birthday = null; rows[0].joining_date = null; }
    rows[0].extra_access = parseExtraAccess(rows[0].extra_access);
    rows[0].canViewAllLeaves = isLeaveReportViewer(rows[0]);
    // The UI used to decide these by comparing ME.name against a copy of the
    // approver list. It now asks the server, so the names live in one place.
    try {
      // List membership only — NOT isPaymentApprover(), which lets any admin
      // through. That admin bypass is right for the routes, because the old
      // name check sat behind `role !== 'admin' &&` and admins always passed.
      // It is wrong here: the tab was gated on the name list alone, so an admin
      // outside that list never saw it. Sending the bypassed value put the
      // Payment Approvals tab in front of every admin in the company.
      rows[0].canApprovePayments = (await readIdSetting(PR_APPROVER_KEY)).includes(Number(req.session.userId));
      // canSettlePayments used to be sent from here. Nothing in the client ever
      // read it, and the route it described was never called — see the note on
      // the removed settler machinery near PEOPLE_SETTINGS.
      // Same reasoning as above: this replaces a UI check that read
      // ME.name === 'Purvi Saini', so admins did not see the MDO tab either.
      // Note the /api/mdo-tasks routes are admin-only, so a reviewer who is not
      // an admin gets a tab whose every request 403s — true before this change
      // too, and not something to fix by widening access on a guess.
      rows[0].canReviewMdoTasks  = (await readIdSetting('mdo_reviewer_ids')).includes(Number(req.session.userId));
      rows[0].canViewCreditCards = await canViewCreditCards(req.session);
      rows[0].canEditCreditCards = await canEditCreditCards(req.session);
      rows[0].canAdminCreditCards = await canAdminCreditCards(req.session);
      rows[0].canViewBillingName = await canViewBillingName(req.session);
      rows[0].canManageInvoices  = await canManageInvoices(req.session);
      // The Dashboard's Business Automation Credentials button, which opens the
      // EMK Credentials page: for the people on the list, also when an admin
      // opens one of their dashboards with the Dashboard switcher (view as).
      rows[0].canSeeEmkCredentials = BA_CREDENTIALS_VIEWER_IDS.includes(Number(req.session.userId));
      // The Salary Calculator page itself — My Salary needs no grant at all
      // (2026-12-15), so this is just "reachable, always" — including while
      // "viewing as" someone (2026-12-15, reversed again: "switcher se koi
      // bhi admin dekh paaye"), same reason the route behind it
      // (canSeeSalaryFor) allows your own row regardless.
      rows[0].canSeeSalary = true;
      // Team Salary / Payroll Register / Attendance Register — the bundle
      // that DOES still need Naman's hardcoded id or an Access Control grant
      // — the viewed person's, while impersonating, same parity as above.
      // The route behind each page makes the same check (canSeeSalary), so
      // this only hides a page/tab that would refuse to load anyway.
      rows[0].canSeeTeamSalary = await canSeeSalary(req.session);
      // Approvals → Salary Slip tab: Simran Gurnani (the fixed approver, same
      // id Extra Working escalates to) or an admin — nobody else files a
      // decision an admin's own download never needed in the first place.
      rows[0].canReviewSalarySlipRequests = req.session.role === 'admin' || Number(req.session.userId) === LEAVE_OVERSEER_ID;
    } catch (e) {
      rows[0].canApprovePayments = false;
      rows[0].canReviewMdoTasks  = false; rows[0].canViewCreditCards = false;
      rows[0].canEditCreditCards = false; rows[0].canAdminCreditCards = false;
      // Fail closed — an error here must hide the field, never reveal it.
      rows[0].canViewBillingName = false;
      rows[0].canManageInvoices  = false;
      rows[0].canSeeEmkCredentials = false;
      rows[0].canReviewSalarySlipRequests = false;
      rows[0].canSeeSalary = false;
      rows[0].canSeeTeamSalary = false;
    }
    try {
      const [[pd]] = await db.query('SELECT cm_priority_dept FROM users WHERE id=?', [req.session.userId]);
      rows[0].cm_priority_dept = pd?.cm_priority_dept || null;
    } catch (e) { rows[0].cm_priority_dept = null; }
    // Team Leader (2026-12-15): whether THIS account has a team at all — the
    // Dashboard switcher checks it the same way it checks role==='admin'.
    try {
      if (await ensureTeamLeaderColumns()) {
        const [[tl]] = await db.query('SELECT is_team_leader FROM users WHERE id=?', [req.session.userId]);
        rows[0].isTeamLeader = !!tl?.is_team_leader;
      } else rows[0].isTeamLeader = false;
    } catch (e) { rows[0].isTeamLeader = false; }
    // When an admin is "viewing as" this user, expose who's really behind the wheel
    // so the UI can show an exit-impersonation banner.
    rows[0].impersonatedBy = req.session.impersonatedBy || null;
    rows[0].impersonatorName = req.session.impersonatorName || null;
    // Whether the REAL person behind the wheel (impersonatedBy above) is an
    // actual admin or a Team Leader — decides whether the switcher, while
    // already viewing as someone, offers every employee or just this TL's own
    // team. null when not impersonating at all.
    rows[0].impersonatorIsAdmin = req.session.impersonatedBy ? !!req.session.impersonatorIsAdmin : null;
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── View as Employee (impersonation) ──────────────────────────────
// Admin picks a user and gets a fresh token scoped to THAT user, so the whole
// app renders exactly what the employee sees. The token carries impersonatedBy
// so we can revert and so the UI can show a banner.
function setAuthCookie(res, token) {
  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

app.post('/api/admin/impersonate', requireAuth, async (req, res) => {
  try {
    // The true person behind the wheel — stays constant across hops so "exit"
    // always returns to them, never a previously-viewed user. Looked up fresh
    // from the DB (not trusted off req.session.role, which this same route's
    // middleware may have already capped to 'user' for a Team Leader viewing
    // an admin — that capping must never leak into what the REAL actor is
    // allowed to do next).
    const realId = req.session.impersonatedBy || req.session.userId;
    const hasTlCols = await ensureTeamLeaderColumns();
    const [[realUser]] = await db.query(
      `SELECT id, name, role${hasTlCols ? ', is_team_leader' : ''} FROM users WHERE id=?`, [realId]);
    if (!realUser) return res.status(403).json({ error: 'Admin only' });
    const isRealAdmin = realUser.role === 'admin';
    const isRealTeamLeader = hasTlCols && !!realUser.is_team_leader;
    if (!isRealAdmin && !isRealTeamLeader) {
      return res.status(403).json({ error: 'Admin only' });
    }
    const targetId = parseInt(req.body.userId, 10);
    if (!targetId) return res.status(400).json({ error: 'userId required' });
    const [rows] = await db.query(
      `SELECT id, name, role${hasTlCols ? ', tl_id' : ''} FROM users WHERE id=?`, [targetId]);
    const target = rows[0];
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'client') return res.status(400).json({ error: 'Cannot view as a client login' });
    // A Team Leader (not a real admin) may only view as their own team —
    // whoever has tl_id pointing at them, nobody else.
    if (!isRealAdmin && Number(target.tl_id) !== Number(realId)) {
      return res.status(403).json({ error: 'You can only view as your own team members' });
    }
    const token = jwt.sign(
      { userId: target.id, role: target.role, name: target.name,
        impersonatedBy: realId, impersonatorName: realUser.name, impersonatorIsAdmin: isRealAdmin },
      JWT_SECRET,
      { expiresIn: '1d' }
    );
    setAuthCookie(res, token);
    res.json({ ok: true, name: target.name, role: target.role });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Stop impersonation — only auth required (the effective role is the employee's,
// so requireAdmin would block it). Guarded by the impersonatedBy marker.
app.post('/api/admin/stop-impersonate', requireAuth, async (req, res) => {
  try {
    const adminId = req.session.impersonatedBy;
    if (!adminId) return res.status(400).json({ error: 'Not impersonating' });
    const [rows] = await db.query('SELECT id, name, role FROM users WHERE id=?', [adminId]);
    const admin = rows[0];
    if (!admin) return res.status(404).json({ error: 'Original user not found' });
    const token = jwt.sign(
      { userId: admin.id, role: admin.role, name: admin.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    setAuthCookie(res, token);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The Dashboard switcher's own list for a Team Leader (not a real admin) —
// just their team, never the whole directory /api/users already hands out.
// The real security boundary is /api/admin/impersonate's own tl_id check
// below; this only feeds the dropdown so a TL isn't offered someone they
// can't actually switch to. Uses the SAME "real actor" id the impersonate
// route does (impersonatedBy while already viewing as a team member, so
// hopping between teammates still lists the whole team, not just the one
// being viewed), so it works identically whether this is the first switch or
// a hop from one teammate to another.
app.get('/api/users/my-team', requireAuth, async (req, res) => {
  try {
    const realId = req.session.impersonatedBy || req.session.userId;
    if (!(await ensureTeamLeaderColumns())) return res.json([]);
    const [[realUser]] = await db.query('SELECT is_team_leader FROM users WHERE id=?', [realId]);
    if (!realUser?.is_team_leader) return res.json([]);
    const [rows] = await db.query(
      `SELECT id, name, department FROM users WHERE tl_id=? AND role<>'client' ORDER BY name`, [realId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// DASHBOARD
// ══════════════════════════════════════════════════════
// Whose tasks the dashboard counts, as a SQL fragment on `t.assigned_to` plus
// its params. Shared by /api/dashboard and /api/dashboard/trend so the cards and
// their "vs last month" figures always count the same people.
async function dashboardUserFilter(req) {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin' || role === 'pc';
    const isHod = role === 'hod';
    const filterEmployee = req.query.employee;
    let userFilter, params;

    if (isAdmin && filterEmployee && filterEmployee !== 'all') {
      userFilter = 'AND t.assigned_to = ?'; params = [filterEmployee];
    } else if (isAdmin) {
      userFilter = ''; params = [];
    } else if (isHod) {
      // HOD cannot drill into a single employee — they always see their whole
      // department's aggregate. Only admin (and PC) may switch the view, so the
      // `employee` query param is intentionally ignored here.
      // The department always comes from the HOD's own users row. The ?hodDept
      // param the dashboard sends is the same value, but trusting it let an HOD
      // read any department just by editing the URL.
      const [meRow] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const resolvedDept = meRow[0]?.department || '';
      if (!resolvedDept) {
        // No department set — fall back to just their own tasks
        userFilter = 'AND t.assigned_to = ?'; params = [uid];
      } else {
        const [deptUsers] = await db.query('SELECT id FROM users WHERE department=? AND role NOT IN (?,?)', [resolvedDept, 'admin','hod']);
        if (!deptUsers.length) {
          // No users in this department — fall back to just their own tasks
          userFilter = 'AND t.assigned_to = ?'; params = [uid];
        } else {
          const ids = deptUsers.map(u=>u.id);
          // Include the HOD themselves too
          if (!ids.includes(uid)) ids.push(uid);
          userFilter = `AND t.assigned_to IN (${ids.map(()=>'?').join(',')})`;
          params = ids;
        }
      }
    } else {
      userFilter = 'AND t.assigned_to = ?'; params = [uid];
    }
    return { userFilter, params };
}

// Each KPI card's "vs last month" figure and its 14-day sparkline. This month
// so far is compared with the same days of last month. Checklist rows have no
// completed_at, so a checklist counts on its due date (as the dashboard does).
//   total     — tasks given: delegation by created_at, checklist by due_date
//   completed — delegation by completed_at, checklist by due_date when done
//   pending   — of those given in the period, the ones still open now
//   upcoming  — tasks scheduled (due) in the period
app.get('/api/dashboard/trend', requireAuth, async (req, res) => {
  try {
    const { userFilter, params } = await dashboardUserFilter(req);
    const ist = new Date(Date.now() + 330 * 60000);
    const ymd = d => d.toISOString().slice(0, 10);
    const today = ymd(ist);
    const day = ist.getUTCDate();
    const thisStart = ymd(new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1)));
    const lastStart = ymd(new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1)));
    const lastMonthDays = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 0)).getUTCDate();
    const lastEnd = ymd(new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, Math.min(day, lastMonthDays))));
    const sparkStart = ymd(new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), day - 13)));
    const from = sparkStart < lastStart ? sparkStart : lastStart;

    // One grouped query per metric and table: day -> count, from `from` to today.
    const perDay = async (sql) => {
      const [rows] = await db.query(sql, [from, today, ...params]);
      const m = new Map();
      for (const r of rows) m.set(r.d, (m.get(r.d) || 0) + Number(r.n || 0));
      return m;
    };
    const q = (tbl, dateExpr, extra = '') =>
      `SELECT DATE_FORMAT(${dateExpr},'%Y-%m-%d') AS d, COUNT(*) AS n FROM ${tbl} t
        WHERE DATE(${dateExpr}) BETWEEN ? AND ? ${extra} ${userFilter} GROUP BY d`;
    const merge = (...maps) => { const m = new Map(); for (const x of maps) for (const [k, v] of x) m.set(k, (m.get(k) || 0) + v); return m; };
    const series = {
      total: merge(await perDay(q('delegation_tasks', 't.created_at')), await perDay(q('checklist_tasks', 't.due_date'))),
      completed: merge(await perDay(q('delegation_tasks', 't.completed_at', "AND t.status='completed'")),
                       await perDay(q('checklist_tasks', 't.due_date', "AND t.status='completed'"))),
      pending: merge(await perDay(q('delegation_tasks', 't.created_at', "AND t.status IN ('pending','revised')")),
                     await perDay(q('checklist_tasks', 't.due_date', "AND t.status='pending'"))),
      upcoming: merge(await perDay(q('delegation_tasks', 't.due_date')), await perDay(q('checklist_tasks', 't.due_date'))),
    };
    const sum = (m, a, b) => { let s = 0; for (const [k, v] of m) if (k >= a && k <= b) s += v; return s; };
    const days = [];
    for (let i = 13; i >= 0; i--) days.push(ymd(new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), day - i))));
    const out = {};
    for (const [key, m] of Object.entries(series)) {
      const now = sum(m, thisStart, today), before = sum(m, lastStart, lastEnd);
      out[key] = {
        thisPeriod: now, lastPeriod: before,
        // No figure when last month had nothing to compare with.
        change: before ? Math.round((now - before) / before * 100) : null,
        spark: days.map(d => m.get(d) || 0),
      };
    }
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const role = req.session.role;
    const isPC = role === 'pc';
    // PC date range filter — default to today if not provided
    const dateFrom = req.query.dateFrom || '';
    const dateTo   = req.query.dateTo   || '';
    const { userFilter, params } = await dashboardUserFilter(req);

    // Stats + Table:
    //   Delegation: ALL dates (matches FMS — no date cap, show all pending)
    //   Checklist : today + next 10 days (upcoming visibility for recurring tasks)
    // PC: if a date range was provided, use it (overrides both)
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const validDates = dateFrom && dateTo && dateRe.test(dateFrom) && dateRe.test(dateTo);
    const usingPCRange = isPC && validDates;
    const delDateClause = usingPCRange ? 'AND t.due_date BETWEEN ? AND ?' : '';
    const chlDateClause = usingPCRange ? 'AND t.due_date BETWEEN ? AND ?' : 'AND t.due_date <= LAST_DAY(CURDATE())';
    const delParams = usingPCRange ? [...params, dateFrom, dateTo] : params;
    const chlParams = usingPCRange ? [...params, dateFrom, dateTo] : params;

    const taskType = req.query.taskType || 'both';
    // status filter for the returned task rows. Default 'pending' for backward compat.
    // Counts (pending/revised/completed) are always computed so the stat cards stay in sync.
    const reqStatus = (req.query.status || 'pending').toLowerCase();
    const rowStatus = ['pending','completed','revised','all'].includes(reqStatus) ? reqStatus : 'pending';
    const rowStatusClause = rowStatus === 'all' ? '' : `AND t.status='${rowStatus}'`;
    const skipStats = req.query.skipStats === '1';
    let pending = 0, revised = 0, completed = 0;

    let upcoming = 0;
    if (!skipStats && (taskType === 'delegation' || taskType === 'both')) {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' AND (due_date IS NULL OR due_date <= CURDATE()) THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' AND (due_date IS NULL OR due_date <= CURDATE()) THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM delegation_tasks t WHERE 1=1 ${userFilter} ${delDateClause}`, delParams);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
    }
    if (!skipStats && (taskType === 'checklist' || taskType === 'both')) {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' AND (due_date IS NULL OR due_date <= CURDATE()) THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' AND (due_date IS NULL OR due_date <= CURDATE()) THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM checklist_tasks t WHERE 1=1 ${userFilter} ${chlDateClause}`, chlParams);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
    }
    if (!skipStats && (taskType === 'delegation' || taskType === 'both')) {
      const [[u1]] = await db.query(`SELECT COUNT(*) AS cnt FROM delegation_tasks t WHERE status IN ('pending','revised') AND due_date > CURDATE() AND YEAR(due_date)=YEAR(CURDATE()) AND MONTH(due_date)=MONTH(CURDATE()) ${userFilter}`, params);
      upcoming += parseInt(u1.cnt)||0;
    }
    if (!skipStats && (taskType === 'checklist' || taskType === 'both')) {
      const [[u2]] = await db.query(`SELECT COUNT(*) AS cnt FROM checklist_tasks t WHERE status IN ('pending','revised') AND due_date > CURDATE() AND YEAR(due_date)=YEAR(CURDATE()) AND MONTH(due_date)=MONTH(CURDATE()) ${userFilter}`, params);
      upcoming += parseInt(u2.cnt)||0;
    }

    let delegationRows = [], checklistRows = [];
    // Completed rows come newest first. The list is capped at 500, and in
    // due-date order it held the oldest 500 completions, with the undated ones
    // on top, so recent work never appeared on the dashboard. Delegation goes
    // by when the task was done (completed_at), checklist by its due date (it
    // keeps no completion time). Every other view stays oldest-due first.
    const delOrder = rowStatus === 'completed'
      ? 'ORDER BY COALESCE(t.completed_at, t.due_date) IS NULL, COALESCE(t.completed_at, t.due_date) DESC, t.id DESC'
      : 'ORDER BY t.due_date ASC';
    const chlOrder = rowStatus === 'completed'
      ? 'ORDER BY t.due_date IS NULL, t.due_date DESC, t.id DESC'
      : 'ORDER BY t.due_date ASC';
    // The row queries, by status clause and order, so the revised rows below run the same ones.
    // transferred_from_name: a deactivated user's task, moved on (added on first use).
    await ensureTransferredFromCols();
    const delRows = (statusClause, order) => db.query(`SELECT t.id,'delegation' AS type,t.description,${transferredFromSql()} AS transferred_from_name,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,COALESCE(t.approval,'no') AS approval,COALESCE(t.waiting_approval,0) AS waiting_approval,COALESCE(t.awaiting_due_date,0) AS awaiting_due_date,t.no_due_date_reason,t.remarks,t.url,t.client_id,COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name,DATE_FORMAT(t.created_at,'%Y-%m-%d') AS delegated_on,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.completed_at,'%Y-%m-%d') AS completed_on,COALESCE(u1.name,'— deleted user —') AS assignedToName,COALESCE(u2.name,'—') AS assignedByName FROM delegation_tasks t LEFT JOIN users u1 ON t.assigned_to=u1.id LEFT JOIN users u2 ON t.assigned_by=u2.id LEFT JOIN clients c ON t.client_id=c.id WHERE 1=1 ${statusClause} ${delDateClause} ${userFilter} ${order} LIMIT 500`, delParams).then(r => r[0]);
    const chlRows = (statusClause, order) => db.query(`SELECT t.id,'checklist' AS type,t.description,${transferredFromSql()} AS transferred_from_name,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,'no' AS approval,0 AS waiting_approval,0 AS awaiting_due_date,t.remarks,t.client_id,COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name,DATE_FORMAT(t.created_at,'%Y-%m-%d') AS delegated_on,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,NULL AS completed_on,COALESCE(u1.name,'— deleted user —') AS assignedToName,COALESCE(u2.name,'—') AS assignedByName FROM checklist_tasks t LEFT JOIN users u1 ON t.assigned_to=u1.id LEFT JOIN users u2 ON t.assigned_by=u2.id LEFT JOIN clients c ON t.client_id=c.id WHERE 1=1 ${statusClause} ${chlDateClause} ${userFilter} ${order} LIMIT 500`, chlParams).then(r => r[0]);
    if (taskType === 'delegation' || taskType === 'both') delegationRows = await delRows(rowStatusClause, delOrder);
    if (taskType === 'checklist' || taskType === 'both') checklistRows = await chlRows(rowStatusClause, chlOrder);
    // withRevised=1 on the pending load: the revised rows come in the same
    // answer, as the separate status=revised call would have returned them.
    // The dashboard used to make that call per type, two more requests (and
    // two more function wake-ups) on every open.
    let revisedRows = null;
    if (req.query.withRevised === '1' && rowStatus === 'pending') {
      revisedRows = [];
      if (taskType === 'delegation' || taskType === 'both') revisedRows.push(...await delRows(`AND t.status='revised'`, 'ORDER BY t.due_date ASC'));
      if (taskType === 'checklist' || taskType === 'both') revisedRows.push(...await chlRows(`AND t.status='revised'`, 'ORDER BY t.due_date ASC'));
    }
    await fillDeletedUserNames([...delegationRows, ...checklistRows, ...(revisedRows || [])], [['assigned_to', 'assignedToName'], ['assigned_by', 'assignedByName']]);
    // `todayPending` kept for backwards compatibility (regular pending load still uses it).
    // `tasks` is the generic field for any status filter.
    res.json({ pending, revised, completed, upcoming, todayPending: [...delegationRows, ...checklistRows], tasks: [...delegationRows, ...checklistRows], status: rowStatus,
      ...(revisedRows ? { revisedTasks: revisedRows } : {}) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Task routes now live in routes/tasks.js. canSeeTask and canTouchSubtasks
// stay here on purpose — the task-comments routes below call canSeeTask —
// and are injected back into the module.
require('./backend/routes/tasks')(app, {
  db,
  fillDeletedUserNames,
  requireAuth,
  requireAdmin,
  archiveDeleted,
  userCanDo,
  isHandlerOf,
  getTable,
  logTaskActivity,
  findRecentDuplicateTask,
  getNotifyTarget,
  isUserOffOn,
  loadHolidaysSet,
  nextWorkingDay,
  fmtClock,
  sendMail,
  sendWhatsAppRaw,
  emailUserWaText,
  waTextToEmailHtml,
  canTouchSubtasks,
  canSeeTask,
  ensureTransferredFromCols,
  transferredFromSql,
  resolveHoldApprover,
});

// ── Sub-tasks: follow-up asks nested under a delegation task (e.g. client says
// "make a dashboard" then later "change its color") instead of a brand-new task.
async function canTouchSubtasks(req, task) {
  if (!task) return false;
  const role = req.session.role;
  if (role === 'client') {
    const [[me]] = await db.query('SELECT client_id FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return !!me?.client_id && Number(me.client_id) === Number(task.client_id);
  }
  return role === 'admin' || role === 'hod' || role === 'pc'
    || Number(task.assigned_to) === Number(req.session.userId)
    || Number(task.assigned_by) === Number(req.session.userId);
}

// May this session read one task's side data — its comments, its activity log?
// Same rule sub-tasks already use: managers, the doer, the assigner, or the
// client the task belongs to. Both routes below took an id off the URL and
// answered, so changing the number in it read somebody else's task.
async function canSeeTask(req, taskId, taskType) {
  const tt = taskType === 'checklist' ? 'checklist' : 'delegation';
  const id = parseInt(taskId, 10);
  if (!Number.isFinite(id)) return false;
  const [[task]] = await db.query(
    `SELECT id, assigned_to, assigned_by, client_id FROM ${getTable(tt)} WHERE id=?`, [id]);
  return canTouchSubtasks(req, task);
}


// ══════════════════════════════════════════════════════
// APPROVALS
// ══════════════════════════════════════════════════════
// Admin or PC by role, or Approvals at the "Admin" level in Access Control
// (admin_approvals). The role test stays: PC holds these powers today and does
// not hold the key, so dropping it would take them away.
async function seesAllApprovals(session) {
  return session.role === 'admin' || session.role === 'pc' || await userCanDo(session, 'admin_approvals');
}

app.get('/api/approvals', requireAuth, async (req, res) => {
  try {
    const isAdminOrPC = await seesAllApprovals(req.session);
    // Everyone sees the approvals routed to THEM (the task's assigner). Admin/PC
    // see ALL pending approvals so nothing is ever stuck — e.g. requests routed to
    // a client (no approvals screen) or to a missing/invalid assigner.
    let whereClause, params;
    if (isAdminOrPC) { whereClause = `WHERE ta.status='pending'`; params = []; }
    else { whereClause = `WHERE ta.requested_to=? AND ta.status='pending'`; params = [req.session.userId]; }
    // requested_to on this row IS the task's own assigned_by — see the two
    // INSERT INTO task_approvals sites in backend/routes/tasks.js, both of
    // which set it to `task.assigned_by`. So requestedToName already answers
    // "who delegated this", it just was not being rendered on the page yet.
    // client_id lives on whichever of delegation_tasks/checklist_tasks this
    // row is for, same COALESCE pattern the rest of the query already uses.
    const [rows] = await db.query(`SELECT ta.*,DATE_FORMAT(ta.new_date,'%Y-%m-%d') AS reviseToDate,COALESCE(u1.name,'(deleted)') AS requestedByName,COALESCE(u2.name,'(deleted)') AS requestedToName,COALESCE(dt.description,ct.description) AS description,dt.approval AS taskApproval,DATE_FORMAT(COALESCE(dt.due_date,ct.due_date),'%Y-%m-%d') AS currentDue,COALESCE(NULLIF(TRIM(cl.brand_name),''), cl.name) AS clientName FROM task_approvals ta LEFT JOIN users u1 ON ta.requested_by=u1.id LEFT JOIN users u2 ON ta.requested_to=u2.id LEFT JOIN delegation_tasks dt ON ta.task_id=dt.id AND ta.task_type='delegation' LEFT JOIN checklist_tasks ct ON ta.task_id=ct.id AND ta.task_type='checklist' LEFT JOIN clients cl ON cl.id=COALESCE(dt.client_id,ct.client_id) ${whereClause} ORDER BY ta.created_at DESC`, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/approvals/count', requireAuth, async (req, res) => {
  try {
    // Count approvals waiting on THIS user; admin/PC count ALL pending so orphaned
    // ones (client-routed or missing assigner) surface instead of getting stuck.
    const isAdminOrPC = await seesAllApprovals(req.session);
    const sql = isAdminOrPC
      ? `SELECT COUNT(*) AS count FROM task_approvals WHERE status='pending'`
      : `SELECT COUNT(*) AS count FROM task_approvals WHERE requested_to=? AND status='pending'`;
    const [rows] = await db.query(sql, isAdminOrPC ? [] : [req.session.userId]);
    res.json({ count: rows[0].count });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/approvals/:id', requireAuth, async (req, res) => {
  try {
    const { action, note } = req.body;
    // Anything else used to be written into task_approvals.status as-is, and the
    // "rejected" branch below then cleared the task's waiting flag — so a bad
    // value made the request silently vanish.
    if (action !== 'approved' && action !== 'rejected') return res.status(400).json({ error: 'Invalid action' });
    const [rows] = await db.query(`SELECT *, DATE_FORMAT(new_date,'%Y-%m-%d') AS new_date_fmt FROM task_approvals WHERE id=?`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Approval not found' });
    const appr = rows[0];
    // PC and admin (or admin_approvals) can approve any; others only their own
    const canApprove = appr.requested_to === req.session.userId || await seesAllApprovals(req.session);
    if (!canApprove) return res.status(403).json({ error: 'Not allowed' });
    // Same sub-task rule as PUT /api/tasks/:id/status — re-checked here because
    // the client can add a sub-task after completion was requested, and
    // approving would otherwise close the task over it.
    if (action === 'approved' && appr.action_type === 'completed' && appr.task_type === 'delegation') {
      const [[open]] = await db.query(
        `SELECT COUNT(*) AS n FROM task_subtasks WHERE task_id=? AND status<>'completed'`, [appr.task_id]);
      if (open?.n > 0) {
        return res.status(409).json({
          error: `${open.n} sub-task${open.n === 1 ? '' : 's'} still pending on this task — it cannot be approved as done yet.`
        });
      }
    }
    // Claim the request first, and only while it is still pending: a double
    // click, a second approver, or a rejected revise approved later from a stale
    // screen must not touch the task (that last one would push the due date).
    const [claim] = await db.query(
      `UPDATE task_approvals SET status=?,note=? WHERE id=? AND status='pending'`, [action, note||'', req.params.id]);
    if (!claim.affectedRows) return res.status(409).json({ error: 'This request has already been decided' });
    const table = getTable(appr.task_type);
    try {
      if (action === 'approved') {
        // Revise approved → push the held new date now. Other actions just set status.
        if (appr.action_type === 'revised' && appr.new_date_fmt) {
          await db.query(`UPDATE ${table} SET status='pending',waiting_approval=0,due_date=? WHERE id=?`, [appr.new_date_fmt, appr.task_id]);
        } else if (appr.action_type === 'revised') {
          await db.query(`UPDATE ${table} SET status='pending',waiting_approval=0 WHERE id=?`, [appr.task_id]);
        } else if (appr.action_type === 'hold') {
          // Hold approved → park the task and stamp who asked, when, and why.
          // held_by is the REQUESTER, not the approver: the record is meant to
          // say who wanted the work stopped. The reason is read from `appr`,
          // which was loaded before the claim UPDATE above overwrote note with
          // the approver's own.
          await db.query(
            `UPDATE delegation_tasks SET status='hold',waiting_approval=0,held_by=?,held_at=NOW(),hold_reason=? WHERE id=?`,
            [appr.requested_by, appr.note || '', appr.task_id]);
        } else if (appr.task_type === 'delegation') {
          // Stamp completed_at here too — approving a completion is the moment
          // the task actually closes.
          await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,completed_at=IF(?='completed',NOW(),NULL) WHERE id=?`,
            [appr.action_type, appr.action_type, appr.task_id]);
        } else {
          await db.query(`UPDATE ${table} SET status=?,waiting_approval=0 WHERE id=?`, [appr.action_type, appr.task_id]);
        }
      } else {
        // Rejected → drop the waiting flag; due_date and status stay unchanged.
        await db.query(`UPDATE ${table} SET waiting_approval=0 WHERE id=?`, [appr.task_id]);
      }
    } catch (taskErr) {
      // The task write failed after the claim — put the request back to pending
      // so it can be decided again, rather than leave it decided on paper only.
      await db.query(`UPDATE task_approvals SET status='pending',note=? WHERE id=?`, [appr.note || '', req.params.id]).catch(() => {});
      throw taskErr;
    }
    logTaskActivity({
      taskId: appr.task_id, taskType: appr.task_type,
      newStatus: action === 'approved' ? (appr.action_type === 'revised' ? 'pending' : appr.action_type) : null,
      changedBy: req.session.userId, source: `approval-${action}`,
      note: `${appr.action_type} request${appr.new_date_fmt ? ` (due -> ${appr.new_date_fmt})` : ''}`
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk-approve ALL pending revise requests (admin/PC). Applies each held new date
// to its task and clears the waiting flag — clears orphaned/stuck revises in one go.
app.post('/api/approvals/approve-all-revises', requireAuth, async (req, res) => {
  if (!(await seesAllApprovals(req.session))) return res.status(403).json({ error: 'Admin or PC only' });
  try {
    const [pending] = await db.query(
      `SELECT id, task_id, task_type, DATE_FORMAT(new_date,'%Y-%m-%d') AS nd
         FROM task_approvals WHERE status='pending' AND action_type='revised'`);
    let approved = 0;
    for (const a of pending) {
      const table = getTable(a.task_type);
      // A task that was completed after its revise was filed must not be dragged
      // back to pending by this bulk sweep — that would look exactly like "my
      // finished task came back". Clear the stale request and leave the task alone.
      const [[cur]] = await db.query(`SELECT status FROM ${table} WHERE id=?`, [a.task_id]);
      // Every write below is conditional on the request still being pending, so
      // a single approve/reject landing during the sweep is never overridden.
      if (!cur) { await db.query(`UPDATE task_approvals SET status='approved' WHERE id=? AND status='pending'`, [a.id]); continue; }
      if (cur.status === 'completed') {
        const [skip] = await db.query(`UPDATE task_approvals SET status='approved', note=CONCAT(COALESCE(note,''),' [skipped — task already completed]') WHERE id=? AND status='pending'`, [a.id]);
        if (skip.affectedRows) logTaskActivity({ taskId: a.task_id, taskType: a.task_type, oldStatus: 'completed', newStatus: 'completed',
          changedBy: req.session.userId, source: 'bulk-revise-skipped', note: 'stale revise cleared, task left completed' });
        continue;
      }
      const [claim] = await db.query(`UPDATE task_approvals SET status='approved' WHERE id=? AND status='pending'`, [a.id]);
      if (!claim.affectedRows) continue;
      try {
        if (a.nd) await db.query(`UPDATE ${table} SET status='pending', waiting_approval=0, due_date=? WHERE id=?`, [a.nd, a.task_id]);
        else      await db.query(`UPDATE ${table} SET status='pending', waiting_approval=0 WHERE id=?`, [a.task_id]);
      } catch (taskErr) {
        await db.query(`UPDATE task_approvals SET status='pending' WHERE id=?`, [a.id]).catch(() => {});
        throw taskErr;
      }
      logTaskActivity({ taskId: a.task_id, taskType: a.task_type, oldStatus: cur.status, newStatus: 'pending',
        changedBy: req.session.userId, source: 'bulk-revise-approve', note: a.nd ? `due -> ${a.nd}` : null });
      approved++;
    }
    res.json({ ok: true, approved });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// MIS
// ══════════════════════════════════════════════════════

// May this session pull MIS figures for one named employee? A hod's MIS is
// scoped to their own department; admin sees everyone. The list routes below
// enforce that with an `AND u.department=?` on their aggregate query, but the
// two drill-down routes take a userId off the query string and had no check of
// their own, so this exists to give them the same answer. Deliberately fails
// closed: a hod with no department on their own row matches nobody.
async function misHodMaySee(session, targetUserId) {
  if (session.role !== 'hod') return true;
  const id = parseInt(targetUserId, 10);
  if (!Number.isFinite(id)) return false;
  const [[me]]     = await db.query('SELECT department FROM users WHERE id=?', [session.userId]);
  const [[target]] = await db.query('SELECT department FROM users WHERE id=?', [id]);
  if (!me || !target) return false;
  const dept = (me.department || '').trim();
  if (!dept) return false;
  return (target.department || '').trim() === dept;
}

app.get('/api/mis', requireAuth, requireMisViewer, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    // Shape-checked, not just present: the weekly loop below walks Mondays up
    // to `end` by string comparison and would never stop on a malformed one.
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!isDate(start) || !isDate(end)) return res.status(400).json({ error: 'Dates must be YYYY-MM-DD' });
    const isHod = req.session.role === 'hod';
    // Department filter for HOD
    let deptFilter = '';
    let deptParams = [start, end];
    if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      const dept = me[0]?.department || '';
      deptFilter = 'AND u.department=?';
      deptParams = [start, end, dept];
    }

    // Held tasks are excluded in SQL, not here — they leave `total` as well as
    // `pending` and `overdue`. Dropping them from `pending` alone would make
    // the score RISE as more work is parked, which is the opposite of fair:
    // the client called the work off, so it is neither credit nor a debt.
    const calc = rows => rows.map(r => {
      const total=parseInt(r.total)||0, pending=parseInt(r.pending)||0, overdue=parseInt(r.overdue)||0, revised=parseInt(r.revised)||0;
      let score = total > 0 ? Math.max(-100, Math.round((0-(pending/total)*100-(overdue/total)*50-(revised/total)*25)*10)/10) : 0;
      return { ...r, delayed: overdue, score };
    });
    const [delRows] = await db.query(`SELECT u.id AS userId,u.name,COUNT(*) AS total,SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN t.status='pending' AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id WHERE t.due_date BETWEEN ? AND ? AND u.role <> 'client' AND u.client_id IS NULL AND t.status<>'hold' ${deptFilter} GROUP BY u.id,u.name ORDER BY u.name`, deptParams);
    const [chlRows] = await db.query(`SELECT u.id AS userId,u.name,COUNT(*) AS total,SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,0 AS revised,SUM(CASE WHEN t.status='pending' AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id WHERE t.due_date BETWEEN ? AND ? AND u.role <> 'client' AND u.client_id IS NULL ${deptFilter} GROUP BY u.id,u.name ORDER BY u.name`, deptParams);
    // Weekly planned vs actual next to each row: the same per-week figures
    // Employee 360 shows, averaged over every week the range touches, so a
    // one-week range reads exactly as that week does on Employee 360. Both
    // cover delegation + checklist together — the pledge is one number for
    // all of a person's work — so they are the same on either tab.
    const ids = [...new Set([...delRows, ...chlRows].map(r => r.userId))];
    const mondays = [];
    for (let m = istMondayOf(new Date(start + 'T00:00:00Z')); m <= end; m = addDays(m, 7)) mondays.push(m);
    const istToday = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];
    const weeks = await weeklyPlanVsActual(ids, mondays, addDays(istToday, -1), istToday);
    // Weeks with nothing to average (no pledge, no task due yet) are skipped,
    // not counted as 0 — 0 is a perfect score here, not an absent one.
    const avg = xs => {
      const v = xs.filter(x => x != null);
      return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : null;
    };
    const planOf = {};
    for (const u of ids) {
      const ws = mondays.map(m => weeks[u][m]);
      planOf[u] = { planned: avg(ws.map(w => w.committed)), actual: avg(ws.map(w => w.achieved)) };
    }
    const withPlan = rows => rows.map(r => ({ ...r, ...planOf[r.userId] }));
    res.json({ delegation: withPlan(calc(delRows)), checklist: withPlan(calc(chlRows)) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// FMS BATCH LOADERS
// ══════════════════════════════════════════════════════
// The three FMS reports below (/api/fms-dashboard, /api/mis/all, /api/mis/fms)
// each used to walk sheet-by-sheet and then step-by-step, issuing one query per
// sheet for its steps and one per step for its doers. With connectionLimit: 1
// those run strictly one after another, so a report over S sheets averaging M
// steps cost 1 + S + S×M serialized round trips — 141 of them at S=20, M=6.
// These two helpers fetch the same rows in one query each; the callers group in
// memory and map the result into whatever shape they used before.
//
// Both take an id list and return a Map, and both short-circuit on an empty
// list: `IN ()` is a MySQL syntax error, not an empty result set.

// ── FMS rows on hold ──
// An FMS sheet can carry a column headed "Hold" (FMS Admin → Check Columns
// finds it and saves it as fms_sheets.hold_col). A row whose Hold cell says
// Pause (or Paused / Hold / On hold) is not pending anywhere: the dashboard,
// FMS Tasks, MIS, the pending summary and the reminders all leave its open
// steps out. A step it had already done still counts as done.
let _fmsHoldColumn = null;
function ensureFmsHoldColumn() {
  if (!_fmsHoldColumn) _fmsHoldColumn = db.query("ALTER TABLE fms_sheets ADD COLUMN hold_col VARCHAR(10) DEFAULT ''")
    .catch(e => { if (e.code !== 'ER_DUP_FIELDNAME') { _fmsHoldColumn = null; throw e; } });
  return _fmsHoldColumn;
}
function fmsHoldIdx(sheet) { return sheet && sheet.hold_col ? colToIdx(sheet.hold_col) : -1; }
function fmsRowOnHold(row, holdIdx) {
  return holdIdx >= 0 && /^(pause|paused|hold|on hold)$/i.test(String((row || [])[holdIdx] || '').trim());
}

// fms_id -> steps[]. ORDER BY mirrors the per-sheet query's `step_order ASC`
// exactly; ties stay as arbitrary as they already were.
async function fmsStepsBySheet(sheetIds) {
  const out = new Map();
  if (!sheetIds.length) return out;
  const [rows] = await db.query(
    `SELECT * FROM fms_steps WHERE fms_id IN (${sheetIds.map(() => '?').join(',')})
     ORDER BY fms_id ASC, step_order ASC`, sheetIds);
  for (const r of rows) {
    if (!out.has(r.fms_id)) out.set(r.fms_id, []);
    out.get(r.fms_id).push(r);
  }
  return out;
}

// Same, for the doer-filtered variant /api/fms-dashboard uses for non-admins.
async function fmsStepsBySheetForUsers(sheetIds, userIds) {
  const out = new Map();
  if (!sheetIds.length || !userIds.length) return out;
  const [rows] = await db.query(
    `SELECT DISTINCT fst.* FROM fms_steps fst
     JOIN fms_step_doers fsd ON fsd.step_id=fst.id
     WHERE fst.fms_id IN (${sheetIds.map(() => '?').join(',')})
       AND fsd.user_id IN (${userIds.map(() => '?').join(',')})
     ORDER BY fst.fms_id ASC, fst.step_order ASC`, [...sheetIds, ...userIds]);
  for (const r of rows) {
    if (!out.has(r.fms_id)) out.set(r.fms_id, []);
    out.get(r.fms_id).push(r);
  }
  return out;
}

// step_id -> doer rows, with `cols` naming the same user columns the caller
// asked for before. The per-step queries carried no ORDER BY and read through
// idx_step, so rows arrived ordered by (step_id, fsd.id); that is stated
// explicitly here so the batched read cannot reorder anyone — /api/fms-dashboard
// joins these names into a display string.
//
// step_id is selected only to group by, then deleted: the callers' own queries
// never returned that column, and one of them hands these rows straight to the
// client.
async function fmsDoersByStep(stepIds, cols) {
  const out = new Map();
  if (!stepIds.length) return out;
  const [rows] = await db.query(
    `SELECT fsd.step_id, ${cols} FROM fms_step_doers fsd
     JOIN users u ON fsd.user_id=u.id
     WHERE fsd.step_id IN (${stepIds.map(() => '?').join(',')})
     ORDER BY fsd.step_id ASC, fsd.id ASC`, stepIds);
  for (const r of rows) {
    const k = r.step_id;
    delete r.step_id;
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
}

// Fetch one Google Sheets range per FMS sheet, a few at a time.
//
// These used to be awaited one after another inside the per-sheet loop, so a
// report over four sheets paid four sequential round trips to Google before it
// could render — which is what made the Dashboard's Performance & Activity
// panel arrive late. Only the network part is parallel; the callers still walk
// the results in their original order, so the numbers they accumulate cannot
// shift.
//
// The cap exists so this stays true if the sheet count grows. Four concurrent
// reads is nothing to Google's quota, forty would not be — and nobody adding an
// FMS sheet is going to think about read limits.
//
// A sheet that fails resolves to null rather than rejecting, which preserves
// the old per-sheet `catch { /* skip this sheet */ }`: one unreadable or
// unshared spreadsheet must not blank the whole report.
const FMS_SHEET_FETCH_CONCURRENCY = 5;

async function fmsFetchRanges(sheetsApi, requests) {
  const out = new Array(requests.length).fill(null);
  for (let i = 0; i < requests.length; i += FMS_SHEET_FETCH_CONCURRENCY) {
    const batch = requests.slice(i, i + FMS_SHEET_FETCH_CONCURRENCY);
    await Promise.all(batch.map(async (r, j) => {
      if (!r) return;
      try {
        const resp = await sheetsApi.spreadsheets.values.get({
          spreadsheetId: r.spreadsheetId, range: r.range });
        out[i + j] = resp.data.values || [];
      } catch (e) { out[i + j] = null; }
    }));
  }
  return out;
}

// step_id -> user ids. Deliberately does NOT join users, because the caller it
// replaces (/api/mis/all) did not either: a doer row whose user has since been
// deleted still counts there, and a join would silently drop it.
async function fmsDoerIdsByStep(stepIds) {
  const out = new Map();
  if (!stepIds.length) return out;
  const [rows] = await db.query(
    `SELECT step_id, user_id FROM fms_step_doers
     WHERE step_id IN (${stepIds.map(() => '?').join(',')})
     ORDER BY step_id ASC, id ASC`, stepIds);
  for (const r of rows) {
    if (!out.has(r.step_id)) out.set(r.step_id, []);
    out.get(r.step_id).push(r.user_id);
  }
  return out;
}

// ── FMS Dashboard — row-level pending tasks (like delegation/checklist) ──
app.get('/api/fms-dashboard', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin' || role === 'pc';
    const isHod = role === 'hod';
    const filterEmployee = req.query.employee;

    // IST, not the server's UTC — between 00:00 and 05:30 IST the UTC date is
    // still yesterday, so yesterday's plan dates were not flagged late.
    const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Determine which user IDs to show
    let targetUserIds = null; // null = all (admin)
    if (isAdmin && filterEmployee && filterEmployee !== 'all') {
      targetUserIds = [parseInt(filterEmployee)];
    } else if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      if (filterEmployee && filterEmployee !== 'all') {
        // An HOD may pick one person, but only from their own department (or themselves).
        const empId = parseInt(filterEmployee);
        const [[emp]] = await db.query('SELECT department FROM users WHERE id=?', [empId]);
        if (empId !== Number(uid) && !(dept && emp && emp.department === dept)) {
          return res.status(403).json({ error: 'You can only view your own department' });
        }
        targetUserIds = [empId];
      } else {
        const [deptUsers] = await db.query('SELECT id FROM users WHERE department=? AND role NOT IN (?,?)', [dept, 'admin', 'hod']);
        targetUserIds = deptUsers.map(u => u.id);
        if (!targetUserIds.length) return res.json({ rows: [], pendingCount: 0 });
      }
    } else {
      // Regular employee — only their own steps
      targetUserIds = [uid];
    }

    // Get FMS sheets
    let fmsList;
    if (isAdmin && !filterEmployee || (isAdmin && filterEmployee === 'all')) {
      [fmsList] = await db.query('SELECT * FROM fms_sheets ORDER BY fms_name ASC');
    } else {
      // Get FMS where targetUserIds are doers
      [fmsList] = await db.query(
        `SELECT DISTINCT fs.* FROM fms_sheets fs
         JOIN fms_steps fst ON fst.fms_id=fs.id
         JOIN fms_step_doers fsd ON fsd.step_id=fst.id
         WHERE fsd.user_id IN (${targetUserIds.map(()=>'?').join(',')})
         ORDER BY fs.fms_name ASC`, targetUserIds);
    }

    if (!fmsList.length) return res.json({ rows: [], pendingCount: 0 });

    const allRows = [];

    // Steps for every sheet, then doers for every step — two queries, hoisted
    // out of the loop below. The admin/non-admin split is the same one the
    // per-sheet query made; it just gets decided once now.
    const stepsBySheet = (isAdmin && (!filterEmployee || filterEmployee === 'all'))
      ? await fmsStepsBySheet(fmsList.map(s => s.id))
      : await fmsStepsBySheetForUsers(fmsList.map(s => s.id), targetUserIds);
    const doersByStep = await fmsDoersByStep(
      [...stepsBySheet.values()].flat().map(s => s.id), 'u.id, u.name');
    // The people this list is for, by name: when a step has a doer column (a
    // CRM column, say), their list keeps only the rows carrying their name, the
    // same case-insensitive match the FMS Tasks page makes. null = everyone,
    // as for an admin looking at all employees.
    let targetNames = null;
    const everyone = isAdmin && (!filterEmployee || filterEmployee === 'all');
    if (targetUserIds && !everyone) {
      const [nm] = await db.query(`SELECT id, name FROM users WHERE id IN (${targetUserIds.map(() => '?').join(',')})`, targetUserIds);
      targetNames = new Map(nm.map(u => [Number(u.id), String(u.name || '').trim().toLowerCase()]));
    }

    for (const sheet of fmsList) {
      const fmsName = sheet.fms_name || sheet.sheet_name;

      const steps = stepsBySheet.get(sheet.id) || [];
      if (!steps.length) continue;

      for (const step of steps) {
        const doers = doersByStep.get(step.id) || [];
        step.doerNames = doers.map(d => d.name).join(', ');
        step.doerIds = doers.map(d => d.id);
      }

      try {
        const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
        const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
        const tabName = sheet.sheet_name || 'Sheet1';
        const headerRowIdx = (sheet.header_row || 1) - 1;

        const filteredSteps = steps; // fix: was undefined, use steps array
        // Include show_cols indices so we can return their values for the All Tasks "Details" column.
        const showColsByStep = filteredSteps.map(s => {
          try { return JSON.parse(s.show_cols || '[]').filter(n => Number.isInteger(n) && n >= 0); }
          catch { return []; }
        });
        const allCols = filteredSteps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col), s.doer_name_col ? colToIdx(s.doer_name_col) : -1])
          .concat(showColsByStep.flat(), [fmsHoldIdx(sheet)])
          .filter(x => x >= 0);
        if (!allCols.length) continue;
        const maxCol = Math.max(...allCols);
        const lastCol = idxToCol(maxCol);
        const range = `${tabName}!A:${lastCol}`;

        const response = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range });
        const sheetData = response.data.values || [];
        const headers = sheetData[headerRowIdx] || [];
        const dataRows = sheetData.slice(headerRowIdx + 1);
        const holdIdx = fmsHoldIdx(sheet);

        for (let si = 0; si < steps.length; si++) {
          const step = steps[si];
          const showCols = showColsByStep[si];
          const planIdx = colToIdx(step.plan_col);
          const actualIdx = colToIdx(step.actual_col);
          if (planIdx < 0 || actualIdx < 0) continue;
          const doerIdx = step.doer_name_col ? colToIdx(step.doer_name_col) : -1;
          // Names of this step's doers among the people the list is for.
          const ownNames = targetNames && doerIdx >= 0
            ? new Set(step.doerIds.map(Number).filter(id => targetNames.has(id)).map(id => targetNames.get(id)))
            : null;

          // Strip every flavour of whitespace (regular, NBSP, zero-width, BOM) so cells
          // that only contain invisible chars don't slip past as "non-blank".
          const blankClean = v => (v || '').toString().replace(/[\s ​-‍﻿]+/g, '');
          dataRows.forEach((row, i) => {
            const planVal = (row[planIdx] || '').trim();
            const actualVal = (row[actualIdx] || '').trim();
            if (!blankClean(planVal) || blankClean(actualVal)) return; // skip if no plan or already done
            const rowDoer = doerIdx >= 0 ? (row[doerIdx] || '').toString().trim() : '';
            if (ownNames && !ownNames.has(rowDoer.toLowerCase())) return; // someone else's row
            if (fmsRowOnHold(row, holdIdx)) return; // on hold

            // Parse plan date — try to extract date from value
            // planVal might be a date string like "2026-04-07" or "07/04/2026" or just text,
            // optionally followed by a time like " 14:30" or " 14:30:00".
            let planDate = '';
            let planTime = '';
            const dateMatch = planVal.match(/(\d{4}-\d{2}-\d{2})|(\d{2}[\/\-]\d{2}[\/\-]\d{4})/);
            if (dateMatch) {
              const raw = dateMatch[0];
              if (raw.includes('-') && raw.length === 10 && raw[4] === '-') {
                planDate = raw; // already YYYY-MM-DD
              } else {
                // DD/MM/YYYY → YYYY-MM-DD
                const parts = raw.split(/[\/\-]/);
                if (parts.length === 3) planDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
              }
              // Time tail (HH:MM or HH:MM:SS) anywhere after the date.
              const after = planVal.slice(dateMatch.index + raw.length);
              const timeMatch = after.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
              if (timeMatch) {
                const hh = timeMatch[1].padStart(2,'0');
                const mm = timeMatch[2];
                const ss = timeMatch[3];
                planTime = ss ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
              }
            }

            // isLate: plan date is in the past and still pending
            const isLate = planDate && planDate < today;

            // Build "details" — first 5 configured show_cols with their headers + values.
            const details = [];
            const colsToShow = (showCols && showCols.length ? showCols : []).slice(0, 5);
            for (const ci of colsToShow) {
              const header = headers[ci] || `Col ${idxToCol(ci)}`;
              const value = (row[ci] || '').toString().trim();
              details.push({ header, value });
            }

            allRows.push({
              fmsName,
              fmsId: sheet.id,
              stepName: step.step_name,
              stepId: step.id,
              doer: rowDoer || step.doerNames || '—',
              planValue: planVal,
              planDate: planDate || '',
              planTime: planTime || '',
              isLate,
              rowNumber: headerRowIdx + 1 + i + 1,
              details
            });
          });
        }
      } catch(e) {
        // Skip sheet on error, don't fail whole request
      }
    }

    res.json({ rows: allRows, pendingCount: allRows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/mis/detail', requireAuth, requireMisViewer, async (req, res) => {
  try {
    const { userId, type, start, end } = req.query;
    if (!userId || !start || !end) return res.status(400).json({ error: 'Missing params' });
    // A hod's MIS is scoped to their own department — but that scoping lived in
    // /api/mis and /api/mis/all, the two routes that build the LIST. This is the
    // drill-down, and it took userId straight off the query string, so editing
    // that number handed back another department's task detail. The list never
    // offers those rows, which is why nothing surfaced; the endpoint had no lock
    // of its own. Admins are unaffected and still see everyone.
    if (!(await misHodMaySee(req.session, userId))) {
      return res.status(403).json({ error: 'That employee is not in your department' });
    }
    const table = type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
    const [tasks] = await db.query(`SELECT t.id,t.description,t.status,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,u2.name AS assigned_by_name FROM ${table} t JOIN users u2 ON t.assigned_by=u2.id WHERE t.assigned_to=? AND t.due_date BETWEEN ? AND ? ORDER BY t.due_date ASC`, [userId, start, end]);
    res.json({ tasks });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── All MIS — per employee combined score ──
// The caller's department when they are a hod, else null (everyone). The MIS
// and activity routes scope a hod to their own department with it.
async function hodDeptOf(session) {
  if (session.role !== 'hod') return null;
  const [me] = await db.query('SELECT department FROM users WHERE id=?', [session.userId]);
  return me[0]?.department || '';
}

// Per-employee combined score. dept = null covers everyone; a string limits it
// to that department. Shared by /api/mis/all and the dashboard leaderboard.
async function computeMisAll(start, end, dept, { images = true } = {}) {
    // Same deptFilter logic as /api/mis — tasks JOIN users se filter
    let deptFilter = '';
    let deptParams = [start, end];
    if (dept !== null) {
      deptFilter = 'AND u.department=?';
      deptParams = [start, end, dept];
    }

    const calc = (total, pending, overdue, revised) => {
      total = parseInt(total)||0; pending = parseInt(pending)||0;
      overdue = parseInt(overdue)||0; revised = parseInt(revised)||0;
      const score = total > 0 ? Math.max(-100, Math.round((0-(pending/total)*100-(overdue/total)*50-(revised/total)*25)*10)/10) : 0;
      return { total, pending, overdue, revised, score };
    };

    // Fetch delegation + checklist stats per user (same style as /api/mis)
    const [delRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,
        SUM(CASE WHEN t.status='pending' AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? AND u.role <> 'client' AND u.client_id IS NULL
         AND t.status<>'hold' ${deptFilter}
       GROUP BY u.id, u.name, u.department ORDER BY u.name`, deptParams);

    const [chlRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        0 AS revised,
        SUM(CASE WHEN t.status='pending' AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? AND u.role <> 'client' AND u.client_id IS NULL ${deptFilter}
       GROUP BY u.id, u.name, u.department ORDER BY u.name`, deptParams);

    // Merge by userId
    const userMap = {};
    for (const r of delRows) {
      userMap[r.userId] = { userId: r.userId, name: r.name, department: r.department||'',
        delegation: calc(r.total, r.pending, r.overdue, r.revised),
        delegationCompleted: parseInt(r.completed)||0,
        checklist: calc(0,0,0,0), checklistCompleted: 0 };
      userMap[r.userId].delegation.completed = parseInt(r.completed)||0;
    }
    for (const r of chlRows) {
      if (!userMap[r.userId]) {
        userMap[r.userId] = { userId: r.userId, name: r.name, department: r.department||'',
          delegation: calc(0,0,0,0), delegationCompleted: 0,
          checklist: calc(0,0,0,0), checklistCompleted: 0 };
        userMap[r.userId].delegation.completed = 0;
      }
      userMap[r.userId].checklist = calc(r.total, r.pending, r.overdue, 0);
      userMap[r.userId].checklist.completed = parseInt(r.completed)||0;
      userMap[r.userId].checklistCompleted = parseInt(r.completed)||0;
    }

    // Fetch week plan for each user — DATE_FORMAT so the frontend gets a clean YYYY-MM-DD (not an ISO timestamp)
    let planMap = {};
    try {
      const [plans] = await db.query(
        `SELECT employee_id, target_count, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, improvement_pct FROM week_plans WHERE start_date BETWEEN ? AND ? ORDER BY start_date DESC`, [start, end]);
      for (const p of plans) {
        if (!planMap[p.employee_id]) planMap[p.employee_id] = p;
      }
    } catch(e) { /* week_plans table may not exist yet */ }

    // ── FMS contribution per user ─────────────────────────────────────
    // For each user, work out the pending/done count on the steps where they're a doer.
    // FMS is applicable to admin only (HOD will also get counts for their dept's users).
    const fmsUserMap = {};   // userId -> { total, pending, done }
    try {
      const [allSheets] = await db.query('SELECT * FROM fms_sheets');
      if (allSheets.length) {
        const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']).catch(()=>null);
        if (sheetsApi) {
          const stepsBySheet = await fmsStepsBySheet(allSheets.map(s => s.id));
          const doerIdsByStep = await fmsDoerIdsByStep(
            [...stepsBySheet.values()].flat().map(s => s.id));

          // Work out every sheet's range first, then fetch them together. The
          // accumulation below still runs one sheet at a time, in the original
          // order — only the waiting is shared.
          const plans = allSheets.map(sheet => {
            const steps = stepsBySheet.get(sheet.id) || [];
            if (!steps.length) return null;
            for (const step of steps) step.doerIds = doerIdsByStep.get(step.id) || [];
            const allCols = steps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)]).concat([fmsHoldIdx(sheet)]).filter(x => x >= 0);
            if (!allCols.length) return null;
            return {
              sheet, steps,
              headerRowIdx: (sheet.header_row || 1) - 1,
              spreadsheetId: extractSpreadsheetId(sheet.sheet_id),
              range: `${sheet.sheet_name || 'Sheet1'}!A:${idxToCol(Math.max(...allCols))}`,
            };
          });
          const fetched = await fmsFetchRanges(sheetsApi, plans);

          for (let si = 0; si < plans.length; si++) {
            const plan = plans[si];
            if (!plan || !fetched[si]) continue;   // no steps, no columns, or the fetch failed
            const { steps, headerRowIdx } = plan;
            const holdIdx = fmsHoldIdx(plan.sheet);
            try {
              const dataRows = fetched[si].slice(headerRowIdx + 1);
              for (const step of steps) {
                if (!step.doerIds.length) continue;
                const planIdx = colToIdx(step.plan_col);
                const actualIdx = colToIdx(step.actual_col);
                if (planIdx < 0 || actualIdx < 0) continue;
                let stepPending = 0, stepDone = 0;
                dataRows.forEach(row => {
                  const planVal = (row[planIdx]||'').toString().trim();
                  const actualVal = (row[actualIdx]||'').toString().trim();
                  if (!planVal) return;
                  // Date-range filter — only count FMS rows whose plan-date falls in [start, end].
                  // Mirrors what /api/mis/fms-detail returns so counts and detail stay in sync.
                  const planDate = parseFmsPlanDate(planVal);
                  if (!planDate || planDate < start || planDate > end) return;
                  if (!actualVal) { if (!fmsRowOnHold(row, holdIdx)) stepPending++; }
                  else stepDone++;
                });
                // Distribute counts to each doer (each doer gets the full count attributed — shared work)
                step.doerIds.forEach(uid => {
                  if (!fmsUserMap[uid]) fmsUserMap[uid] = { total: 0, pending: 0, done: 0 };
                  fmsUserMap[uid].pending += stepPending;
                  fmsUserMap[uid].done    += stepDone;
                  fmsUserMap[uid].total   += stepPending + stepDone;
                });
              }
            } catch(e) { /* skip this sheet on error */ }
          }
        }
      }
    } catch(e) { /* ignore — FMS optional */ }

    // If a user only works in FMS (0 tasks in del/chl), add them to userMap too,
    // so their FMS contribution shows up in the All MIS view.
    if (Object.keys(fmsUserMap).length) {
      const fmsUserIds = Object.keys(fmsUserMap).map(x => parseInt(x)).filter(x => !userMap[x]);
      if (fmsUserIds.length) {
        let userQ = `SELECT id, name, department FROM users WHERE id IN (${fmsUserIds.map(()=>'?').join(',')})`;
        const userQParams = [...fmsUserIds];
        if (dept !== null) {
          userQ += ' AND department=?';
          userQParams.push(dept);
        }
        const [extraUsers] = await db.query(userQ, userQParams);
        for (const u of extraUsers) {
          userMap[u.id] = { userId: u.id, name: u.name, department: u.department||'',
            delegation: calc(0,0,0,0), delegationCompleted: 0,
            checklist: calc(0,0,0,0), checklistCompleted: 0 };
          userMap[u.id].delegation.completed = 0;
        }
      }
    }

    const result = Object.values(userMap).map(u => {
      const d = u.delegation, c = u.checklist;
      const fms = fmsUserMap[u.userId] || { total: 0, pending: 0, done: 0 };
      const totalAll = d.total + c.total + fms.total;
      const pendingAll = d.pending + c.pending + fms.pending;
      const overdueAll = d.overdue + c.overdue;
      const revisedAll = d.revised;
      const completedAll = (d.completed||0) + (c.completed||0) + fms.done;
      const overallScore = totalAll > 0
        ? Math.max(-100, Math.round((0-(pendingAll/totalAll)*100-(overdueAll/totalAll)*50-(revisedAll/totalAll)*25)*10)/10)
        : null;
      const plan = planMap[u.userId] || null;
      // FMS score: jitne pending utna negative, jitne done utna acha
      const fmsScore = fms.total > 0
        ? Math.round((fms.done/fms.total)*100*10)/10  // 0-100% completion
        : null;
      return { ...u, fms: { ...fms, score: fmsScore }, totalAll, pendingAll, overdueAll, revisedAll, completedAll, overallScore, plan };
    }).filter(u => u.totalAll > 0).sort((a,b) => a.name.localeCompare(b.name));

    // Attach profile photos (used as the race-tracker runner avatars).
    const ids = result.map(u => u.userId);
    if (images && ids.length) {
      const [imgs] = await db.query(`SELECT id, profile_image FROM users WHERE id IN (${ids.map(()=>'?').join(',')})`, ids);
      const imgBy = {};
      for (const r of imgs) imgBy[r.id] = r.profile_image || null;
      for (const u of result) u.profileImage = imgBy[u.userId] || null;
    }

    return result;
}

app.get('/api/mis/all', requireAuth, requireMisViewer, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    res.json(await computeMisAll(start, end, await hodDeptOf(req.session)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Composite "Most Active" ranking for the Dashboard. Aggregates per-user signals
// of engagement in a date range: tasks they own, tasks they delegated to OTHERS,
// revises they triggered on others' work, and leaves they filed.
async function computeActivity(start, end, dept, { images = true } = {}) {
    let deptFilter = '';
    let deptParams = [];
    if (dept !== null) {
      deptFilter = ' AND u.department=?';
      deptParams = [dept];
    }
    const [rows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department, ${images ? 'u.profile_image' : 'NULL'} AS profileImage,
         COALESCE((SELECT COUNT(*) FROM delegation_tasks dt
                   WHERE dt.assigned_to=u.id AND dt.due_date BETWEEN ? AND ?), 0)
         + COALESCE((SELECT COUNT(*) FROM checklist_tasks ct
                     WHERE ct.assigned_to=u.id AND ct.due_date BETWEEN ? AND ?), 0) AS active_tasks,
         COALESCE((SELECT COUNT(*) FROM delegation_tasks dt
                   WHERE dt.assigned_by=u.id AND dt.assigned_to<>u.id AND dt.due_date BETWEEN ? AND ?), 0) AS delegated_to_others,
         COALESCE((SELECT COUNT(*) FROM delegation_tasks dt
                   WHERE dt.assigned_by=u.id AND dt.status='revised' AND dt.due_date BETWEEN ? AND ?), 0) AS revises_triggered,
         COALESCE((SELECT COUNT(*) FROM leave_requests lr
                   WHERE lr.user_id=u.id AND DATE(lr.created_at) BETWEEN ? AND ?), 0) AS leaves_submitted
       FROM users u
       WHERE u.role <> 'client' AND u.client_id IS NULL${deptFilter}`,
      [start, end, start, end, start, end, start, end, start, end, ...deptParams]
    );
    const scored = rows
      .map(r => ({
        userId: r.userId,
        name: r.name,
        department: r.department || '',
        profileImage: r.profileImage || null,
        active_tasks: Number(r.active_tasks) || 0,
        delegated_to_others: Number(r.delegated_to_others) || 0,
        revises_triggered: Number(r.revises_triggered) || 0,
        leaves_submitted: Number(r.leaves_submitted) || 0,
        activityScore:
          (Number(r.active_tasks) || 0) +
          (Number(r.delegated_to_others) || 0) +
          (Number(r.revises_triggered) || 0) +
          (Number(r.leaves_submitted) || 0)
      }))
      .filter(r => r.activityScore > 0)
      .sort((a, b) => b.activityScore - a.activityScore);
    return scored;
}

app.get('/api/dashboard/activity', requireAuth, requireAdminOrHodOnly, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    res.json(await computeActivity(start, end, await hodDeptOf(req.session)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Dashboard Performance & Activity for EVERY employee. Only what the three
// charts draw leaves here — names, photos, completed count, score, activity
// points — never the full MIS rows behind them. Whole company by default;
// scope=team narrows a hod to their own department (ignored for anyone else).
// Cached 2 minutes per range+scope: every dashboard load asks for it, and the
// score side reads the FMS Google Sheets.
// "My Team" department: anyone who heads a team — the hod app role, or an
// admin whose org role (user_role) is hod. null for everyone else.
async function teamDeptOf(session) {
  const [[me]] = await db.query('SELECT department, role, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [session.userId]);
  if (!me || (me.role !== 'hod' && me.user_role !== 'hod')) return null;
  return me.department || '';
}
// Small copies of profile photos for places that draw many at once (the
// dashboard leaderboard). Photos are stored as uploaded — often 1-2 MB of
// base64 each — so sending a team's worth ran past Vercel's response cap.
// A 96px JPEG (a few KB) is made once per photo and kept on the user row;
// profile_thumb_src is the photo's MD5, so a new photo gets a new thumbnail.
let _thumbCols = null;
function ensureThumbColumns() {
  if (!_thumbCols) _thumbCols = (async () => {
    for (const sql of ['ALTER TABLE users ADD COLUMN profile_thumb MEDIUMTEXT DEFAULT NULL',
                       'ALTER TABLE users ADD COLUMN profile_thumb_src CHAR(32) DEFAULT NULL']) {
      try { await db.query(sql); } catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') { _thumbCols = null; throw e; } }
    }
  })();
  return _thumbCols;
}
async function makeAvatarThumb(dataUrl) {
  // The upload also takes application/octet-stream; canvas reads the bytes either way.
  const m = /^data:(?:image\/[a-z0-9.+-]+|application\/octet-stream);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return null;
  const { createCanvas, loadImage } = require('canvas');
  const img = await loadImage(Buffer.from(m[1], 'base64'));
  const size = 96;   // drawn at 24px; 4x stays sharp on any screen
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  // Centre square crop, so a portrait photo is not squashed into the circle.
  const s = Math.min(img.width, img.height);
  ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
  return 'data:image/jpeg;base64,' + c.toBuffer('image/jpeg', { quality: 0.82 }).toString('base64');
}
// { userId: thumb } for those ids that have a photo. Missing or stale
// thumbnails are made here, a few per call so a first load stays quick;
// `pending` says some are still to come (the caller then skips its cache).
async function avatarThumbs(ids) {
  const out = {}; let pending = 0;
  if (!ids.length) return { thumbs: out, pending };
  await ensureThumbColumns();
  const [rows] = await db.query(
    `SELECT id, profile_thumb, profile_thumb_src, MD5(profile_image) AS src FROM users
      WHERE id IN (${ids.map(() => '?').join(',')}) AND profile_image IS NOT NULL AND profile_image <> ''`, ids);
  const started = Date.now();
  for (const r of rows) {
    if (r.profile_thumb_src === r.src) { if (r.profile_thumb) out[r.id] = r.profile_thumb; continue; }
    if (Date.now() - started > 3000) { pending++; continue; }
    try {
      const [[u]] = await db.query('SELECT profile_image FROM users WHERE id=?', [r.id]);
      const img = (u && u.profile_image) || '';
      // A photo canvas cannot read (WebP, HEIC) is kept with an empty thumb so it
      // is not tried again on every load; a small one is sent as it is instead.
      let thumb = await makeAvatarThumb(img).catch(() => null);
      if (!thumb) thumb = img.length <= 60 * 1024 ? img : '';
      await db.query('UPDATE users SET profile_thumb=?, profile_thumb_src=? WHERE id=?', [thumb, r.src, r.id]);
      if (thumb) out[r.id] = thumb;
    } catch (e) { console.error('avatar thumb for user', r.id, 'failed:', e.message); }
  }
  return { thumbs: out, pending };
}

const _leaderboardCache = new Map();
app.get('/api/dashboard/leaderboard', requireAuth, async (req, res) => {
  try {
    const { start, end } = req.query;
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (!isDate(start) || !isDate(end)) return res.status(400).json({ error: 'Dates required' });
    const dept = req.query.scope === 'team' ? await teamDeptOf(req.session) : null;
    const key = `${start}|${end}|${dept === null ? '*' : dept}`;
    const hit = _leaderboardCache.get(key);
    if (hit && Date.now() - hit.at < 2 * 60 * 1000) return res.json(hit.data);
    // Full-size photos stay in the database; the charts get the small copies.
    const [scores, activity] = await Promise.all([
      computeMisAll(start, end, dept, { images: false }), computeActivity(start, end, dept, { images: false })]);
    const ids = [...new Set([...scores.map(u => u.userId), ...activity.map(r => r.userId)])];
    const { thumbs, pending } = await avatarThumbs(ids).catch(e => {
      console.error('leaderboard thumbs:', e.message); return { thumbs: {}, pending: 0 }; });
    const thumb = id => thumbs[id] || null;
    const data = {
      scope: dept === null ? 'all' : 'team', department: dept,
      scores: scores.map(u => ({ userId: u.userId, name: u.name, profileImage: thumb(u.userId),
        completedAll: u.completedAll, overallScore: u.overallScore })),
      activity: activity.map(r => ({ userId: r.userId, name: r.name, profileImage: thumb(r.userId),
        activityScore: r.activityScore, active_tasks: r.active_tasks, delegated_to_others: r.delegated_to_others,
        revises_triggered: r.revises_triggered, leaves_submitted: r.leaves_submitted })),
    };
    if (_leaderboardCache.size > 50) _leaderboardCache.clear();
    // Not cached while thumbnails are still being made, so the next load shows them.
    if (!pending) _leaderboardCache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── FMS MIS ──
app.get('/api/mis/fms', requireAuth, requireMisViewer, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    const isHod = req.session.role === 'hod';
    const uid = req.session.userId;

    // Get FMS sheets
    const [sheets] = await db.query('SELECT * FROM fms_sheets ORDER BY fms_name ASC');
    if (!sheets.length) return res.json([]);

    // Fetch the HOD's department first (once)
    let hodDept = '';
    if (isHod) {
      const [meRow] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      hodDept = meRow[0]?.department || '';
    }

    const results = [];

    const stepsBySheet = await fmsStepsBySheet(sheets.map(s => s.id));
    const doersByStep = await fmsDoersByStep(
      [...stepsBySheet.values()].flat().map(s => s.id),
      'fsd.user_id, u.name, u.department');

    for (const sheet of sheets) {
      // Get all steps with doers
      const steps = stepsBySheet.get(sheet.id) || [];
      for (const step of steps) {
        step.doers = doersByStep.get(step.id) || [];
      }

      // HOD: only the steps that have doers from their department
      const filteredSteps = isHod
        ? steps.filter(s => s.doers.some(d => d.department === hodDept))
        : steps;
      if (isHod && filteredSteps.length === 0) continue;

      // Build per-user per-step stats from Google Sheet
      try {
        const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
        const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
        const tabName = sheet.sheet_name || 'Sheet1';
        const headerRowIdx = (sheet.header_row || 1) - 1;

        const allCols = filteredSteps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)]).concat([fmsHoldIdx(sheet)]).filter(x => x >= 0);
        if (!allCols.length) continue;
        const maxCol = Math.max(...allCols);
        const lastCol = idxToCol(maxCol);
        const range = `${tabName}!A:${lastCol}`;

        const response = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range });
        const allRowsData = response.data.values || [];
        const dataRows = allRowsData.slice(headerRowIdx + 1);
        const holdIdx = fmsHoldIdx(sheet);

        // Per-FMS aggregate stats
        let fmsPending = 0, fmsDone = 0, fmsTotal = 0;
        const perStepStats = [];

        for (const step of filteredSteps) {
          const planIdx = colToIdx(step.plan_col);
          const actualIdx = colToIdx(step.actual_col);
          if (planIdx < 0 || actualIdx < 0) continue;

          let stepPending = 0, stepDone = 0;
          dataRows.forEach(row => {
            const planVal = (row[planIdx]||'').trim();
            const actualVal = (row[actualIdx]||'').trim();
            if (planVal && !actualVal && !fmsRowOnHold(row, holdIdx)) stepPending++;
            if (planVal && actualVal) stepDone++;
          });

          fmsPending += stepPending;
          fmsDone += stepDone;
          fmsTotal += stepPending + stepDone;

          const stepDoerNames = step.doers.map(d=>d.name).join(', ') || '—';

          perStepStats.push({
            stepName: step.step_name,
            stepOrder: step.step_order,
            doers: stepDoerNames,
            pending: stepPending,
            done: stepDone,
            total: stepPending + stepDone
          });
        }

        if (perStepStats.length > 0 || !isHod) {
          results.push({
            fmsId: sheet.id,
            fmsName: sheet.fms_name || sheet.sheet_name,
            pending: fmsPending,
            done: fmsDone,
            total: fmsTotal,
            steps: perStepStats
          });
        }
      } catch(e) {
        results.push({
          fmsId: sheet.id,
          fmsName: sheet.fms_name || sheet.sheet_name,
          pending: 0, done: 0, total: 0,
          steps: [], error: e.message
        });
      }
    }

    res.json(results);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PC: Users with pending tasks (for smart dropdown) ──
app.get('/api/users/with-pending-tasks', requireAuth, async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;
    const dateRe2 = /^\d{4}-\d{2}-\d{2}$/;
    const hasRange = dateFrom && dateTo && dateRe2.test(dateFrom) && dateRe2.test(dateTo);
    const dateFilter = hasRange ? 'AND t.due_date BETWEEN ? AND ?' : 'AND t.due_date <= CURDATE()';
    const dateParams = hasRange ? [dateFrom, dateTo, dateFrom, dateTo] : [];
    const [rows] = await db.query(`
      SELECT DISTINCT u.id, u.name FROM users u
      WHERE u.id IN (
        SELECT DISTINCT assigned_to FROM delegation_tasks t WHERE status='pending' ${dateFilter}
        UNION
        SELECT DISTINCT assigned_to FROM checklist_tasks t WHERE status='pending' ${dateFilter}
      ) AND u.role NOT IN ('admin','pc')
      ORDER BY u.name ASC`, dateParams);
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// USERS
// ══════════════════════════════════════════════════════
// Page keys an admin can grant to non-admin users via the user-edit checkboxes.
// Single source of truth for both the dropdown and server-side validation.
// 'dailyreports' is deliberately absent. Every Daily Reports endpoint is
// requireAdmin — the report itself, both reminder previews, both sends — so
// granting the page here only ever produced a page that answered "Admin only"
// to each of its own calls, while the Access Control panel (which never reads
// extra_access) went on showing No Access for the same user.
const EXTRA_ACCESS_KEYS = ['race','mis','fms','users','clients','compliance','leaves_all','pending_summary_recipient'];
function sanitizeExtraAccess(input) {
  let arr = input;
  if (typeof input === 'string') {
    try { arr = JSON.parse(input); } catch { arr = input.split(',').map(s => s.trim()); }
  }
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter(k => EXTRA_ACCESS_KEYS.includes(k)))];
}
function parseExtraAccess(raw) {
  if (!raw) return [];
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

app.get('/api/access/pages', requireAuth, requireAdmin, (_req, res) => {
  res.json([
    { key: 'race',                      label: 'Race Tracker' },
    { key: 'mis',                       label: 'MIS Report' },
    { key: 'fms',                       label: 'FMS Admin' },
    { key: 'users',                     label: 'Users' },
    { key: 'clients',                   label: 'Clients' },
    { key: 'compliance',                label: 'Compliance Tracker' },
    { key: 'leaves_all',                label: 'Leaves — Full Team Report' },
    { key: 'pending_summary_recipient', label: 'Receive Pending Task Summary on WhatsApp' }
  ]);
});

app.get('/api/users', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id,name,email,notification_email,role,
              COALESCE(user_role, role) AS user_role,
              phone,department,week_off,extra_off,
              COALESCE(exclude_from_reminder,0) AS exclude_from_reminder,
              extra_access
       FROM users WHERE role <> 'client' AND client_id IS NULL ORDER BY name ASC`
    );
    // extra_access is permission data, and this list is the company directory —
    // every dropdown in the app fills from it, so it cannot be locked down. It
    // can stop carrying who has been granted what: only the Users tab reads this
    // field, and that page is admin-only. Everyone else gets the directory
    // without the permissions.
    const seesPerms = req.session.role === 'admin';
    for (const r of rows) {
      if (seesPerms) r.extra_access = parseExtraAccess(r.extra_access);
      else delete r.extra_access;
    }
    // birthday/joining_date fetched separately — safe before migration runs
    try {
      const ids = rows.map(r=>r.id);
      if (ids.length) {
        // As 'YYYY-MM-DD', like /api/me: a raw DATE reaches the edit form as the
        // previous day's 18:30Z, and saving the form moved the date a day back.
        const [bd] = await db.query(`SELECT id,DATE_FORMAT(birthday,'%Y-%m-%d') AS birthday,DATE_FORMAT(joining_date,'%Y-%m-%d') AS joining_date FROM users WHERE id IN (${ids.map(()=>'?').join(',')})`, ids);
        const bdMap = Object.fromEntries(bd.map(u=>[u.id, u]));
        for (const r of rows) { r.birthday = bdMap[r.id]?.birthday || null; r.joining_date = bdMap[r.id]?.joining_date || null; }
      }
    } catch(e) { for (const r of rows) { r.birthday = null; r.joining_date = null; } }
    // user_permissions fetched separately — safe before server restart runs migration
    try {
      const ids = rows.map(r=>r.id);
      if (ids.length) {
        const [ups] = await db.query(`SELECT id,user_permissions FROM users WHERE id IN (${ids.map(()=>'?').join(',')})`, ids);
        const upMap = Object.fromEntries(ups.map(u=>[u.id, u.user_permissions]));
        for (const r of rows) {
          const raw = upMap[r.id];
          r.user_permissions = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;
        }
      }
    } catch(e) { for (const r of rows) r.user_permissions = null; }
    // Own block, so a missing column cannot wipe user_permissions above.
    try {
      const ids = rows.map(r=>r.id);
      if (ids.length) {
        const [pds] = await db.query(`SELECT id,cm_priority_dept FROM users WHERE id IN (${ids.map(()=>'?').join(',')})`, ids);
        const pdMap = Object.fromEntries(pds.map(u=>[u.id, u.cm_priority_dept]));
        for (const r of rows) r.cm_priority_dept = pdMap[r.id] || null;
      }
    } catch(e) { for (const r of rows) r.cm_priority_dept = null; }
    // Team Leader fields — own block, same reason as the ones above: this list
    // feeds UserForm's "Team Leader?" toggle and "Reports to" dropdown, and
    // must not fail just because a server restart hasn't run the lazy ALTER yet.
    try {
      if (await ensureTeamLeaderColumns()) {
        const ids = rows.map(r=>r.id);
        if (ids.length) {
          const [tls] = await db.query(`SELECT id,is_team_leader,tl_id FROM users WHERE id IN (${ids.map(()=>'?').join(',')})`, ids);
          const tlMap = Object.fromEntries(tls.map(u=>[u.id, u]));
          for (const r of rows) {
            r.is_team_leader = !!tlMap[r.id]?.is_team_leader;
            r.tl_id = tlMap[r.id]?.tl_id || null;
          }
        }
      } else for (const r of rows) { r.is_team_leader = false; r.tl_id = null; }
    } catch(e) { for (const r of rows) { r.is_team_leader = false; r.tl_id = null; } }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    // `position` is not a users column — it is sent by the Add User form for the
    // team welcome announcement below and nothing else.
    const { name, email, notification_email, password, role, user_role, phone, department, position, announce, week_off, extra_off, exclude_from_reminder, extra_access, birthday, joining_date } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
    const [ex] = await db.query('SELECT id FROM users WHERE email=?', [email]);
    if (ex[0]) return res.status(400).json({ error: 'Email already exists' });
    const validRoles = ['admin','hod','pc','user'];
    const appRole = validRoles.includes(role) ? role : 'user';
    const userRole = validRoles.includes(user_role) ? user_role : appRole;
    const accessJson = JSON.stringify(sanitizeExtraAccess(extra_access));
    const weak = passwordProblem(password);
    if (weak) return res.status(400).json({ error: weak });
    const [insResult] = await db.query('INSERT INTO users (name,email,notification_email,password,role,user_role,phone,department,week_off,extra_off,exclude_from_reminder,extra_access,birthday,joining_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [name, email, notification_email||'', bcrypt.hashSync(password,10), appRole, userRole, phone||null, department||'', week_off||'', extra_off||'', exclude_from_reminder?1:0, accessJson, birthday||null, joining_date||null]);
    // Credentials now go by EMAIL to the new user (was WhatsApp).
    const credMsg = `Hi ${name},\nWelcome to e-marketing. We are granting you access to the our task manager.🌸\n\nhttps://taskmanager.e-marketing.io/app\nid : ${email}\npass : ${password}`;
    const credTo = notification_email || email;
    if (credTo) sendMail(credTo, 'Welcome to E-Marketing — Your Task Manager Login', waTextToEmailHtml(credMsg)).catch(e => console.error('new user email err:', e.message));
    // Team welcome announcement — the position they are appointed to, falling
    // back to the department and then to a plain "team member" when blank.
    const joinedAs = String(position || '').trim() || department || 'team member';
    // "a"/"an" by pronunciation, the same rule the offer letter uses: acronyms
    // go by the first letter's NAME (SEO = "es" -> "an SEO Executive").
    const _jaFirst = joinedAs.split(/\s+/)[0] || '';
    const joinedArticle = (/^[A-Z]{2,}$/.test(_jaFirst) ? /^[AEFHILMNORSX]/.test(_jaFirst) : /^[aeiouAEIOU]/.test(_jaFirst)) ? 'an' : 'a';
    const welcomeMsg = `Hello Team,\nPlease join me in welcoming ${name} our new team member who has joined us as ${joinedArticle} ${joinedAs}.\nWe are excited to have them on board and look forward to working together.\nWelcome to the team, ${name}! 🌸`;
    // The Add User form carries an "Announce to the team group" switch, on by
    // default and reset to on every time the form opens, so turning it off
    // applies to that one person only. Only `false` suppresses the message:
    // every other caller (bulk import, scripts, an older form) sends no
    // `announce` at all and keeps the old behaviour.
    if (announce !== false) {
      sendWhatsAppRaw('919602694444-1618492040@g.us', welcomeMsg).catch(e => console.error('WA team welcome err:', e.message));
    }
    // Team Leader fields — a separate update, same reason extra_off/user_permissions
    // are fetched separately elsewhere: safe to run before a server restart has
    // applied the lazy ALTER.
    try {
      if (await ensureTeamLeaderColumns()) {
        await db.query('UPDATE users SET is_team_leader=?, tl_id=? WHERE id=?',
          [req.body.is_team_leader ? 1 : 0, parseInt(req.body.tl_id, 10) || null, insResult.insertId]);
      }
    } catch (e) { console.error('new user team-leader fields err:', e.message); }
    // Append new user to Google Sheet
    const SHEET_ID = '1k8GTp731LMNE6E1_FwNO8yvGJu7ogo-4PX6c7JP4emM';
    const fmtDate = d => { if (!d) return ''; const [y,m,dd] = d.split('-'); return `${dd}/${m}/${y}`; };
    getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']).then(sheets => sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: 'Sheet1!A:D',
      valueInputOption: 'USER_ENTERED',
      resource: { values: [[name, fmtDate(birthday), fmtDate(joining_date), 'Active']] }
    })).catch(e => console.error('Sheets append err:', e.message));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, email, notification_email, role, user_role, password, phone, department, week_off, extra_off, exclude_from_reminder, extra_access, birthday, joining_date } = req.body;
    const exclVal = exclude_from_reminder ? 1 : 0;
    const validRoles = ['admin','hod','pc','user'];
    const appRole = validRoles.includes(role) ? role : 'user';
    const userRole = validRoles.includes(user_role) ? user_role : appRole;
    const accessJson = JSON.stringify(sanitizeExtraAccess(extra_access));
    // A blank password leaves the old one; a new one must pass the rule.
    if (password && passwordProblem(password)) return res.status(400).json({ error: passwordProblem(password) });
    if (password) await db.query('UPDATE users SET name=?,email=?,notification_email=?,role=?,user_role=?,password=?,phone=?,department=?,week_off=?,extra_off=?,exclude_from_reminder=?,extra_access=?,birthday=?,joining_date=? WHERE id=?',
      [name,email,notification_email||'',appRole,userRole,bcrypt.hashSync(password,10),phone||null,department||'',week_off||'',extra_off||'',exclVal,accessJson,birthday||null,joining_date||null,req.params.id]);
    else await db.query('UPDATE users SET name=?,email=?,notification_email=?,role=?,user_role=?,phone=?,department=?,week_off=?,extra_off=?,exclude_from_reminder=?,extra_access=?,birthday=?,joining_date=? WHERE id=?',
      [name,email,notification_email||'',appRole,userRole,phone||null,department||'',week_off||'',extra_off||'',exclVal,accessJson,birthday||null,joining_date||null,req.params.id]);
    invalidateRoleCache(req.params.id);
    // Team Leader fields — a separate update, same reason extra_off/user_permissions
    // are fetched separately elsewhere: safe to run before a server restart has
    // applied the lazy ALTER. Nobody can be their own TL.
    try {
      if (await ensureTeamLeaderColumns()) {
        let tlId = parseInt(req.body.tl_id, 10) || null;
        if (tlId === Number(req.params.id)) tlId = null;
        await db.query('UPDATE users SET is_team_leader=?, tl_id=? WHERE id=?',
          [req.body.is_team_leader ? 1 : 0, tlId, req.params.id]);
        // Team Members — picked from THIS Team Leader's own form (2026-12-15,
        // "user dropdown aana chahiye na") instead of opening each employee
        // one at a time. Only touched when the tick is on AND the client
        // actually sent a list — unticking it, or an older client that never
        // asked, must not silently empty out an existing team. Reassigns the
        // WHOLE set every save: whoever is not in the sent list and currently
        // points here is cleared, so moving someone to another TL (or off a
        // team entirely) is just not having them in the next save's list.
        if (req.body.is_team_leader && Array.isArray(req.body.team_member_ids)) {
          const memberIds = [...new Set(req.body.team_member_ids.map(x => parseInt(x, 10)).filter(x => x > 0 && x !== Number(req.params.id)))];
          if (memberIds.length) {
            await db.query(`UPDATE users SET tl_id=NULL WHERE tl_id=? AND id NOT IN (${memberIds.map(() => '?').join(',')})`,
              [req.params.id, ...memberIds]);
            await db.query(`UPDATE users SET tl_id=? WHERE id IN (${memberIds.map(() => '?').join(',')})`,
              [req.params.id, ...memberIds]);
          } else {
            await db.query('UPDATE users SET tl_id=NULL WHERE tl_id=?', [req.params.id]);
          }
        }
      }
    } catch (e) { console.error('edit user team-leader fields err:', e.message); }
    // Pending leave requests follow a department or role change to the new
    // approver. Awaited so it is done before the function is frozen; a failure
    // here must not undo the save.
    await rerouteLeaveRequests(Number(req.params.id)).catch(e => console.error('leave reroute err:', e.message));
    // Update Google Sheet row matching this user's name
    const SHEET_ID = '1k8GTp731LMNE6E1_FwNO8yvGJu7ogo-4PX6c7JP4emM';
    const fmtDate = d => { if (!d) return ''; const [y,m,dd] = d.split('-'); return `${dd}/${m}/${y}`; };
    getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']).then(async sheets => {
      const get = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: 'Sheet1!A:A' });
      const rows = get.data.values || [];
      const rowIdx = rows.findIndex(r => r[0] === name);
      if (rowIdx >= 1) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: SHEET_ID,
          range: `Sheet1!B${rowIdx+1}:C${rowIdx+1}`,
          valueInputOption: 'USER_ENTERED',
          resource: { values: [[fmtDate(birthday), fmtDate(joining_date)]] }
        });
      }
    }).catch(e => console.error('Sheets update err:', e.message));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// One-time migration: populate birthday & joining_date from sheet data
app.post('/api/admin/migrate-birthdays', requireAuth, requireAdmin, async (req, res) => {
  const DATA = [
    { name: 'Akhilesh Vyas',      birthday: '2001-04-28', joining_date: '2025-06-02' },
    { name: 'Taaran Jain',        birthday: '2003-04-25', joining_date: '2025-06-16' },
    { name: 'Priya Saini',        birthday: '1997-10-07', joining_date: '2025-05-12' },
    { name: 'Garvit Kedia',       birthday: '2002-04-08', joining_date: '2024-04-14' },
    { name: 'Purvi Saini',        birthday: '2003-11-21', joining_date: '2024-12-04' },
    { name: 'Nisha Madaan',       birthday: '1989-11-14', joining_date: '2024-11-10' },
    { name: 'Nupur Kothari',      birthday: '1999-05-17', joining_date: '2024-09-23' },
    { name: 'Aman Bejal',         birthday: '2001-05-03', joining_date: '2024-07-16' },
    { name: 'Akshita Jain',       birthday: '2004-12-13', joining_date: '2024-03-01' },
    { name: 'Divya Srivastava',   birthday: '2001-07-12', joining_date: '2023-12-11' },
    { name: 'Tushar Chauhan',     birthday: '1998-08-01', joining_date: '2023-07-20' },
    { name: 'Ritu Tilokani',      birthday: '2002-01-07', joining_date: '2023-06-12' },
    { name: 'Sakshi Saini',       birthday: '2001-10-12', joining_date: '2023-04-03' },
    { name: 'Pradhuman Kumar',    birthday: '1987-12-09', joining_date: '2023-04-01' },
    { name: 'Saurav Pareek',      birthday: '1999-01-14', joining_date: '2023-02-13' },
    { name: 'Satish Khichi',      birthday: '1989-12-27', joining_date: '2022-04-06' },
    { name: 'Kritika Saini',      birthday: '1998-11-08', joining_date: '2022-04-04' },
    { name: 'Rotan Singh',        birthday: '1984-02-29', joining_date: '2021-11-11' },
    { name: 'Swati Joshi',        birthday: '1992-10-20', joining_date: '2021-06-16' },
    { name: 'Divyy Jain',         birthday: '2003-03-31', joining_date: '2025-09-29' },
    { name: 'Kushagra Dubey',     birthday: '2004-06-08', joining_date: '2025-10-10' },
    { name: 'Nikita khandelwal',  birthday: '2002-07-27', joining_date: '2025-11-03' },
    { name: 'Bhanu sharma',       birthday: '2005-12-04', joining_date: '2025-12-03' },
    { name: 'Abhishek Samriya',   birthday: '2004-10-29', joining_date: '2025-12-15' },
    { name: 'Harsh Daharwal',     birthday: '2003-02-20', joining_date: '2026-01-05' },
    { name: 'Simran Gurnani',     birthday: '1999-03-05', joining_date: '2022-01-21' },
    { name: 'Aman Pareek',        birthday: '2006-10-11', joining_date: '2026-02-25' },
    { name: 'Gaurav Gupta',       birthday: '2002-11-12', joining_date: '2026-03-30' },
    { name: 'Vishal Jaga',        birthday: '2001-06-12', joining_date: '2026-04-06' },
    { name: 'Ashish Jha',         birthday: '1999-10-20', joining_date: '2026-04-13' },
    { name: 'Chirag',             birthday: '2001-09-03', joining_date: '2026-05-01' },
    { name: 'Naman Gupta',        birthday: '2004-08-24', joining_date: '2026-05-25' },
  ];
  try {
    // Step 1: ensure columns exist
    try { await db.query(`ALTER TABLE users ADD COLUMN birthday DATE DEFAULT NULL`); } catch(e) {}
    try { await db.query(`ALTER TABLE users ADD COLUMN joining_date DATE DEFAULT NULL`); } catch(e) {}
    // Step 2: populate data
    const results = [];
    for (const row of DATA) {
      const [r] = await db.query('UPDATE users SET birthday=?, joining_date=? WHERE name=?', [row.birthday, row.joining_date, row.name]);
      results.push({ name: row.name, updated: r.affectedRows > 0 });
    }
    res.json({ ok: true, results });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/send-birthday-reminder', requireAuth, requireAdmin, async (req, res) => {
  const msg = `Hello Everyone! 🌸\n\nKindly request the following team members to update their Birthday and Joining Date on the task manager profile page:\n\n• Chetna Agrawal\n• Chirag Thakral\n• Divvy Jain\n• Diya Khandelwal\n• Nikhil Jain\n• Rahul Meharchandani\n\nThank you!`;
  try {
    await sendWhatsAppRaw('919602694444-1618492040@g.us', msg);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Deactivate a user (Users page) ───────────────────────────────────────
// Their pending delegation and checklist tasks move to someone chosen, each
// keeping the old doer's name in transferred_from_name (the lists show
// "↪ from <name>"), and then the user goes exactly as a delete always has:
// archived in deleted_records — restorable from Logs, and past the retention
// window still kept as name and email, so old tasks keep showing who did them —
// and removed from users, which takes them off every picker, reminder, cron and
// report at once (the users table is read in some 180 places; a "disabled" flag
// would have to be taught to every one of them).
let _fromColsReady = false, _fromColsPromise = null;
function ensureTransferredFromCols() {
  if (_fromColsReady) return Promise.resolve(true);
  if (!_fromColsPromise) _fromColsPromise = (async () => {
    for (const t of ['delegation_tasks', 'checklist_tasks']) {
      const [cols] = await db.query(`SHOW COLUMNS FROM ${t} LIKE 'transferred_from_name'`);
      if (!cols.length) {
        try { await db.query(`ALTER TABLE ${t} ADD COLUMN transferred_from_name VARCHAR(255) NULL`); }
        catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') throw e; }
      }
    }
    _fromColsReady = true;
    return true;
  })().catch(e => { _fromColsPromise = null; console.error('transferred_from_name:', e.message); return false; });
  return _fromColsPromise;
}
// For the task lists' SELECT: the column once it exists, NULL until then.
function transferredFromSql(alias = 't') { return _fromColsReady ? `${alias}.transferred_from_name` : 'NULL'; }
const OPEN_DELEGATION_SQL = "status IN ('pending','revised')";
const OPEN_CHECKLIST_SQL = "status = 'pending'";
async function openTaskCounts(userId) {
  const [[d]] = await db.query(`SELECT COUNT(*) AS n FROM delegation_tasks WHERE assigned_to=? AND ${OPEN_DELEGATION_SQL}`, [userId]);
  const [[c]] = await db.query(`SELECT COUNT(*) AS n FROM checklist_tasks WHERE assigned_to=? AND ${OPEN_CHECKLIST_SQL}`, [userId]);
  return { delegation: Number(d.n) || 0, checklist: Number(c.n) || 0 };
}
// What the Deactivate pop-up says before anything happens.
app.get('/api/users/:id/open-tasks', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await openTaskCounts(parseInt(req.params.id, 10) || 0)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// Body: { transfer_to } — required when the person still has pending tasks.
app.post('/api/users/:id/deactivate', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10) || 0;
    if (id === Number(req.session.userId)) return res.status(400).json({ error: 'You cannot deactivate yourself' });
    const [[user]] = await db.query('SELECT * FROM users WHERE id=?', [id]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role === 'client') return res.status(400).json({ error: 'Client logins are managed in Client Master' });
    const counts = await openTaskCounts(id);
    const open = counts.delegation + counts.checklist;
    let to = null;
    const moved = { delegation: 0, checklist: 0 };
    if (open) {
      const toId = parseInt(req.body && req.body.transfer_to, 10) || 0;
      if (!toId) return res.status(400).json({ error: `Choose who takes over ${user.name}'s ${open} pending task${open === 1 ? '' : 's'}` });
      [[to]] = await db.query('SELECT id, name, role FROM users WHERE id=?', [toId]);
      if (!to || Number(to.id) === id || to.role === 'client') return res.status(400).json({ error: 'Choose an active team member to take over the tasks' });
      if (!(await ensureTransferredFromCols())) return res.status(500).json({ error: 'Could not prepare the tasks for the move — please try again' });
      const hist = [];
      for (const [tbl, type, openSql] of [['delegation_tasks', 'delegation', OPEN_DELEGATION_SQL], ['checklist_tasks', 'checklist', OPEN_CHECKLIST_SQL]]) {
        const [rows] = await db.query(`SELECT id FROM ${tbl} WHERE assigned_to=? AND ${openSql}`, [id]);
        if (!rows.length) continue;
        const ids = rows.map(r => r.id);
        const [u] = await db.query(`UPDATE ${tbl} SET assigned_to=?, transferred_from_name=? WHERE id IN (?) AND assigned_to=?`, [to.id, user.name, ids, id]);
        moved[type] = u.affectedRows;
        ids.forEach(t => hist.push([t, type, null, null, 'assigned_to', String(id), String(to.id), req.session.userId, 'user-deactivated', `${user.name} -> ${to.name} (deactivated)`]));
      }
      // One INSERT per 500 for the history: a person can hold hundreds of future checklist dates.
      for (let i = 0; i < hist.length; i += 500) {
        await db.query(`INSERT INTO task_activity (task_id, task_type, old_status, new_status, field, old_value, new_value, changed_by, source, note) VALUES ?`, [hist.slice(i, i + 500)])
          .catch(e => console.error('deactivate history:', e.message));
      }
    }
    await archiveDeleted('users', [user], req, {
      summary: r => `User deactivated: ${r.name || ''} <${r.email || ''}>`,
      reason: to ? `Pending tasks moved to ${to.name}` : 'Deactivated',
    });
    await db.query('DELETE FROM users WHERE id=?', [id]);
    invalidateRoleCache(id);
    res.json({ success: true, moved, to: to ? to.name : null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/users/deactivated — the people Deactivate removed, so the Users page
// can list them below the active ones with an Activate button instead of
// leaving them to be found in Logs. Deactivate archives the row and deletes it
// (see /api/users/:id/deactivate), so the only record of them is the archive.
// Activate is the ordinary restore: POST /api/deleted-records/:id/restore.
// Only display fields are sent — record_data also holds the password hash.
app.get('/api/users/deactivated', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, record_id, record_data, deleted_by_name, delete_reason,
              DATE_FORMAT(deleted_at, '%d %b %Y') AS deleted_on
         FROM deleted_records
        WHERE source_table='users' AND restored_at IS NULL
        ORDER BY deleted_at DESC, id DESC
        LIMIT 200`);
    const out = [];
    for (const r of rows) {
      let d = {};
      try { d = JSON.parse(r.record_data) || {}; } catch (e) { continue; }
      out.push({
        archive_id: r.id, id: r.record_id,
        name: d.name || '', email: d.email || '', phone: d.phone || '',
        department: d.department || '', role: d.role || 'user', user_role: d.user_role || '',
        deleted_on: r.deleted_on, deleted_by_name: r.deleted_by_name || '', reason: r.delete_reason || '',
      });
    }
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Pending tasks of removed accounts (Users → 🧹) ───────────────────────
// Tasks whose doer's account is gone — deleted before the delete archive kept
// names, so the lists can only say "— deleted user —". GET lists them by the
// missing doer (with the name, when the archive still has it, and who gave the
// tasks); POST removes them the way a single task delete does: archived first
// (Logs can bring them back), then deleted, with their pending approval requests.
const ORPHAN_OPEN = { delegation_tasks: "t.status IN ('pending','revised')", checklist_tasks: "t.status = 'pending'" };
async function orphanTaskRows(doerIds) {
  const out = {};
  for (const [tbl, openSql] of Object.entries(ORPHAN_OPEN)) {
    const only = doerIds && doerIds.length ? ' AND t.assigned_to IN (?)' : '';
    const [rows] = await db.query(
      `SELECT t.* FROM ${tbl} t LEFT JOIN users u ON u.id = t.assigned_to
        WHERE u.id IS NULL AND t.assigned_to IS NOT NULL AND ${openSql}${only}`, only ? [doerIds] : []);
    out[tbl] = rows;
  }
  return out;
}
app.get('/api/admin/orphan-tasks', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await orphanTaskRows();
    const groups = new Map();
    const giverIds = new Set();
    for (const [tbl, list] of Object.entries(rows)) for (const t of list) {
      const g = groups.get(t.assigned_to) || { doer_id: t.assigned_to, name: null, delegation: 0, checklist: 0, what: new Set(), givers: new Set() };
      g[tbl === 'delegation_tasks' ? 'delegation' : 'checklist']++;
      if (g.what.size < 6) g.what.add(String(t.description || '').slice(0, 80));
      if (t.assigned_by) { g.givers.add(Number(t.assigned_by)); giverIds.add(Number(t.assigned_by)); }
      groups.set(t.assigned_to, g);
    }
    const ids = [...groups.keys()];
    if (ids.length) {
      const [arch] = await db.query(`SELECT record_id, record_data FROM deleted_records WHERE source_table='users' AND record_id IN (?)`, [ids]);
      for (const a of arch) { try { const n = JSON.parse(a.record_data).name; if (n && groups.has(a.record_id)) groups.get(a.record_id).name = n; } catch {} }
    }
    const names = {};
    if (giverIds.size) {
      const [gv] = await db.query('SELECT id, name FROM users WHERE id IN (?)', [[...giverIds]]);
      gv.forEach(u => { names[u.id] = u.name; });
    }
    res.json({ groups: ids.map(id => {
      const g = groups.get(id);
      return { doer_id: id, name: g.name, delegation: g.delegation, checklist: g.checklist,
        what: [...g.what], given_by: [...g.givers].map(i => names[i] || `#${i} (removed)`) };
    }) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Body: { doer_ids: [..] } — only these missing doers; empty means all of them.
app.post('/api/admin/orphan-tasks/remove', requireAuth, requireAdmin, async (req, res) => {
  try {
    const doerIds = (Array.isArray(req.body && req.body.doer_ids) ? req.body.doer_ids : [])
      .map(x => parseInt(x, 10)).filter(n => n > 0);
    const rows = await orphanTaskRows(doerIds);
    const removed = { delegation: 0, checklist: 0 };
    for (const [tbl, list] of Object.entries(rows)) {
      if (!list.length) continue;
      const type = tbl === 'delegation_tasks' ? 'delegation' : 'checklist';
      for (let i = 0; i < list.length; i += 300) {
        const part = list.slice(i, i + 300);
        await archiveDeleted(tbl, part, req, { summary: r => `Task: ${r.description || ''}`, reason: 'Doer account no longer exists' });
        const ids = part.map(r => r.id);
        const [d] = await db.query(`DELETE FROM ${tbl} WHERE id IN (?)`, [ids]);
        await db.query(`DELETE FROM task_approvals WHERE task_id IN (?) AND task_type=? AND status='pending'`, [ids, type]);
        removed[type] += d.affectedRows;
      }
    }
    res.json({ success: true, removed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (parseInt(req.params.id) === req.session.userId) return res.status(400).json({ error: 'Cannot delete yourself' });
    const [doomed] = await db.query('SELECT * FROM users WHERE id=?', [req.params.id]);
    await archiveDeleted('users', doomed, req, { summary: r => `User: ${r.name || ''} <${r.email || ''}>` });
    await db.query('DELETE FROM users WHERE id=?', [req.params.id]);
    // Their token stays valid for the rest of its 7 days; dropping the cache
    // entry is what makes the next request find no row and reject it.
    invalidateRoleCache(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk add users via CSV
app.post('/api/users/bulk', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { users } = req.body;
    if (!users || !users.length) return res.status(400).json({ error: 'No users provided' });
    const validRoles = ['admin','hod','pc','user'];
    let added = 0, skipped = 0, errors = [];
    for (const u of users) {
      if (!u.name || !u.email || !u.password) { errors.push(`${u.email||'?'}: missing fields`); continue; }
      if (passwordProblem(u.password)) { errors.push(`${u.email}: ${passwordProblem(u.password)}`); continue; }
      const [ex] = await db.query('SELECT id FROM users WHERE email=?', [u.email]);
      if (ex[0]) { skipped++; continue; }
      const appRole = validRoles.includes(u.role) ? u.role : 'user';
      const userRole = validRoles.includes(u.user_role) ? u.user_role : appRole;
      await db.query('INSERT INTO users (name,email,password,role,user_role,phone,department,week_off,extra_off) VALUES (?,?,?,?,?,?,?,?,?)',
        [u.name, u.email, bcrypt.hashSync(u.password,10), appRole, userRole, u.phone||null, u.department||'', u.week_off||'', u.extra_off||'']);
      added++;
    }
    res.json({ success: true, added, skipped, errors });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Per-user permission overrides
const VALID_UP_PAGES   = new Set(['dashboard','alltasks','approvals','mis','race','fms','fms-tasks','daily','clients','compliance','dailyreports','leaves','meetings','inventory','hrm','users','dms','paymentreq','feedback','creditcards','logs','leads','enquiry','salary']);
// The edit_<page> keys carry the Access Control panel's "Editor" level for
// features that have no individually gated buttons. They are stored now so the
// choice survives; a page starts honouring it as soon as its controls are
// wired to canDo('edit_<page>'). Keep this in sync with PERM_TREE in app.html.
const VALID_UP_ACTIONS = new Set(['billing_name','crm_clients','add_clients','cc_view','cc_edit','cc_admin','salary_view','edit_enquiry','admin_enquiry','edit_task','delete_task','create_task','create_checklist','approve_revision','bulk_approve','transfer_task','reopen_task','delete_leave','set_plan','hrm_schedule','hrm_update_status',
  'edit_dashboard','edit_mis','edit_race','edit_fms','edit_fms_tasks','edit_clients','edit_compliance','edit_dailyreports','edit_meetings','edit_inventory','edit_dms','edit_paymentreq','edit_feedback','edit_users','edit_creditcards','edit_logs',
  // Unlike most edit_<page> keys this one is genuinely enforced: every write
  // route in routes/leads.js checks it, so View really is read-only there.
  'edit_leads',
  // The Access Control panel's third level, "Admin" — one step above Editor,
  // for the handful of things a page keeps behind `role === 'admin'`. It is a
  // per-page grant, NOT the admin role: holding admin_inventory lets someone
  // delete and retire equipment and nothing else, anywhere.
  //
  // ⚠️ Add a key here only once a route actually reads it. An admin_<page> key
  // with nothing behind it puts a choice in the panel that cannot do anything,
  // which is the trap the Race Tracker row had to be marked grantable:false to
  // undo.
  'admin_inventory', 'admin_hrm', 'admin_meetings', 'admin_leaves', 'admin_paymentreq', 'admin_approvals', 'admin_tasks', 'admin_fms_tasks', 'admin_clients']);

// ── Server-side mirror of the frontend's canSee() / canDo() ──────────────
// Until this existed, `user_permissions` was write-only as far as the API was
// concerned: the Access Control panel could grant a page, the nav would show
// it, and then every endpoint behind it still refused on its own hardcoded
// role check. Routes that want to honour an admin's grant call these.
//
// SERVER_ROLE_DEFAULTS must stay identical to ROLE_DEFAULTS in public/app.html
// — the two are the same fallback, and drift between them shows up as the UI
// offering a page the API then rejects.
const SERVER_ROLE_DEFAULTS = {
  // HR Portal is admin-only by decision (2026-08-11). 'hrm' leaves the page list
  // AND hrm_schedule / hrm_update_status leave the action list, because the HRM
  // write routes gate on the action alone — see POST /api/hrm/candidates. Taking
  // only the page away would have hidden the tab while leaving a hod able to
  // create candidates, change status and send offer letters through the API.
  hod:  { pages: ['dashboard','alltasks','approvals','mis','clients','leaves','meetings','daily','fms-tasks','inventory','compliance','paymentreq','feedback','creditcards'],
          // edit_inventory and edit_clients are here so those pages' routes could
          // start asking for a permission instead of a hardcoded role list
          // without taking anything away from a hod. Seed the default to match
          // what the role can already do, THEN gate on it — otherwise the first
          // person to deploy the gate discovers it by losing access.
          //
          // ⚠ edit_clients is a small, deliberate widening, named rather than
          // buried: a hod could already create clients, reassign handlers, upload
          // logos, bulk-import and mint portal logins, but NOT rename one,
          // because PUT /api/clients/:id asked for edit_clients while every
          // neighbouring route asked for admin-or-hod. That split was arbitrary.
          actions: ['edit_task','delete_task','create_task','create_checklist','transfer_task','reopen_task','approve_revision','set_plan','delete_leave','edit_inventory','edit_clients'] },
  pc:   { pages: ['dashboard','alltasks','approvals','clients','leaves','meetings','daily','fms-tasks','inventory','dms','compliance','paymentreq','feedback','creditcards'],
          // create_checklist + transfer_task: every employee may delegate, add a
          // checklist and transfer (decision 2026-10-03).
          actions: ['approve_revision','bulk_approve','create_task','create_checklist','transfer_task','reopen_task','edit_task','delete_task'] },
  user: { pages: ['dashboard','alltasks','approvals','leaves','meetings','daily','inventory','compliance','clients','paymentreq','feedback','creditcards'],
          // transfer_task is a default for every user by decision (2026-08-31):
          // handing your own task to someone else is not an elevated act, and
          // POST /api/transfers already stops a user at their own tasks — the
          // role check below it refuses anything not assigned to them, and the
          // transfer only takes effect after an approval. Without this the
          // modal opened, took a date range and a target, and only then
          // answered "You do not have access to transfer tasks".
          actions: ['create_task','create_checklist','edit_task','delete_task','transfer_task'] }
};

// Mirrors canSee()'s cascade exactly: an explicit user_permissions row wins
// outright, then extra_access, then the role defaults.
async function getEffectivePerms(session) {
  if (session.role === 'admin') return 'all';
  let stored = null, extra = [];
  try {
    const [[row]] = await db.query('SELECT user_permissions, extra_access FROM users WHERE id=?', [session.userId]);
    if (row?.user_permissions) { try { stored = JSON.parse(row.user_permissions); } catch {} }
    extra = parseExtraAccess(row?.extra_access);
  } catch {}
  const def = SERVER_ROLE_DEFAULTS[session.role] || { pages: [], actions: [] };
  return {
    pages:   (stored && Array.isArray(stored.pages))   ? stored.pages   : [...def.pages, ...extra],
    actions: (stored && Array.isArray(stored.actions)) ? stored.actions : [...def.actions]
  };
}
// The role defaults, served so app.html can stop carrying its own copy. Only
// the Access Control panel needs these — it renders what OTHER roles get, which
// /api/me cannot answer since that only describes the caller. Admin-only for the
// same reason: nobody else opens that panel.
//
// This is what finally makes SERVER_ROLE_DEFAULTS the single definition. The
// warning above it — "must stay identical to ROLE_DEFAULTS in public/app.html"
// — describes a hazard that no longer exists, because the second copy is gone.
app.get('/api/access/role-defaults', requireAuth, requireAdmin, (_req, res) => {
  res.json(SERVER_ROLE_DEFAULTS);
});

async function userCanSee(session, page) {
  const p = await getEffectivePerms(session);
  return p === 'all' || p.pages.includes(page);
}
async function userCanDo(session, action) {
  const p = await getEffectivePerms(session);
  return p === 'all' || p.actions.includes(action);
}

// Client Master "show these clients first" department, set per user from the
// Access Control panel. Saved on its own, apart from Done, because it is a
// display preference rather than an access grant. Blank clears it.
app.put('/api/users/:id/cm-priority-dept', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });
    const dept = String(req.body.dept || '').trim().slice(0, 100) || null;
    await db.query('UPDATE users SET cm_priority_dept=? WHERE id=?', [dept, userId]);
    res.json({ success: true, dept });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/user-permissions/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });
    const { pages, actions } = req.body;
    if (!Array.isArray(pages) || !Array.isArray(actions)) return res.status(400).json({ error: 'Invalid data' });
    const cleanPages   = pages.filter(p => VALID_UP_PAGES.has(p));
    const cleanActions = actions.filter(a => VALID_UP_ACTIONS.has(a));
    await db.query('UPDATE users SET user_permissions=? WHERE id=?',
      [JSON.stringify({ pages: cleanPages, actions: cleanActions }), userId]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/users/:id/role — role-only update from the Access Control panel.
// PUT /api/users/:id rewrites every profile column, so it cannot be used to
// change just the role without the caller re-sending the whole user.
app.patch('/api/users/:id/role', requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (!userId) return res.status(400).json({ error: 'Invalid user ID' });
    const role = req.body.role;
    // 'client' is deliberately excluded: a client login is tied to a clients
    // row via users.client_id, so switching roles into/out of it here would
    // leave that link inconsistent. Use the Users form for those.
    if (!['admin','hod','pc','user'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (userId === req.session.userId && role !== 'admin')
      return res.status(400).json({ error: 'You cannot remove your own admin role' });
    const [[target]] = await db.query('SELECT role FROM users WHERE id=?', [userId]);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'client') return res.status(400).json({ error: 'Client logins cannot be changed here' });
    await db.query('UPDATE users SET role=? WHERE id=?', [role, userId]);
    // This is the panel the role is actually changed from — without this the
    // new role would wait out the cache TTL before the person's next request
    // picked it up.
    invalidateRoleCache(userId);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// PROFILE
// ══════════════════════════════════════════════════════
// The photo is stored as the data: URL the browser's FileReader produced, and
// the race tracker writes it into an <img src>. Any image type is allowed, as
// is application/octet-stream (what FileReader reports for a photo whose type
// the browser does not know, e.g. HEIC on Windows) — but after the comma only
// base64 characters, so the value can never carry markup. Empty clears it.
function isStorableProfileImage(v) {
  if (v === null || v === '') return true;
  return typeof v === 'string' &&
    /^data:(image\/[A-Za-z0-9.+-]+|application\/octet-stream);base64,[A-Za-z0-9+/]*={0,2}$/.test(v);
}
app.put('/api/profile', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const { name, email, notification_email, phone, birthday, joining_date, currentPassword, newPassword, profileImage } = req.body;
    // Checked before any write, so a bad photo cannot leave the other fields half-saved.
    if (profileImage !== undefined && !isStorableProfileImage(profileImage)) return res.status(400).json({ error: 'Profile photo must be an image file' });
    if (newPassword && passwordProblem(newPassword)) return res.status(400).json({ error: passwordProblem(newPassword) });
    // The login email is what "forgot password" sends the reset code to, so
    // changing it without the password would let a stolen session take the
    // account over for good. Unchanged email → no password needed, as before.
    const [[cur]] = await db.query('SELECT email FROM users WHERE id=?', [uid]);
    const emailChanged = String(email || '').trim().toLowerCase() !== String(cur?.email || '').trim().toLowerCase();
    if (emailChanged && !currentPassword) {
      return res.status(400).json({ error: 'Enter your current password to change your login email' });
    }
    // Birthday and Joining Date: admin only (2026-12-14, the user's own ask).
    // Everyone else keeps whatever is already on record no matter what this
    // request sends — the Profile page's own fields are read-only for them,
    // but this is the real gate: a direct call here must not get around it.
    const isAdmin = req.session.role === 'admin';
    let bdayVal = birthday || null, joinVal = joining_date || null;
    if (!isAdmin) {
      const [[existing]] = await db.query(
        `SELECT DATE_FORMAT(birthday,'%Y-%m-%d') AS birthday, DATE_FORMAT(joining_date,'%Y-%m-%d') AS joining_date FROM users WHERE id=?`, [uid]);
      bdayVal = existing?.birthday || null;
      joinVal = existing?.joining_date || null;
    }
    if (currentPassword) {
      const [rows] = await db.query('SELECT password FROM users WHERE id=?', [uid]);
      if (!bcrypt.compareSync(currentPassword, rows[0].password)) return res.status(400).json({ error: 'Current password is incorrect' });
      if (newPassword) await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=?,birthday=?,joining_date=?,password=? WHERE id=?', [name,email,notification_email||'',phone||null,bdayVal,joinVal,bcrypt.hashSync(newPassword,10),uid]);
      else await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=?,birthday=?,joining_date=? WHERE id=?', [name,email,notification_email||'',phone||null,bdayVal,joinVal,uid]);
    } else {
      await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=?,birthday=?,joining_date=? WHERE id=?', [name,email,notification_email||'',phone||null,bdayVal,joinVal,uid]);
    }
    if (profileImage !== undefined) await db.query('UPDATE users SET profile_image=? WHERE id=?', [profileImage||null, uid]);
    req.session.name = name;
    // Echo back what was actually stored for birthday/joining_date, not what
    // was sent — a non-admin's request may have asked for a change that was
    // silently ignored above, and the client must sync to the real value.
    res.json({ success: true, birthday: bdayVal, joining_date: joinVal });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/profile/image', requireAuth, async (req, res) => {
  try {
    if (!isStorableProfileImage(req.body.image)) return res.status(400).json({ error: 'Profile photo must be an image file' });
    await db.query('UPDATE users SET profile_image=? WHERE id=?', [req.body.image||null, req.session.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// COMMENTS
// ══════════════════════════════════════════════════════
app.get('/api/comments/:type/:taskId', requireAuth, async (req, res) => {
  try {
    // Comments are a conversation about one task, so seeing them follows seeing
    // the task. Both ids arrive in the URL; without this, walking the number
    // read every discussion in the company.
    if (!(await canSeeTask(req, req.params.taskId, req.params.type))) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    const [rows] = await db.query(`SELECT tc.id,tc.comment,tc.created_at,u.name AS userName FROM task_comments tc JOIN users u ON tc.user_id=u.id WHERE tc.task_id=? AND tc.task_type=? ORDER BY tc.created_at ASC`, [req.params.taskId, req.params.type]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/comments', requireAuth, async (req, res) => {
  try {
    const { taskId, taskType, comment } = req.body;
    if (!comment || !taskId || !taskType) return res.status(400).json({ error: 'All fields required' });
    // Writing followed the same open path as reading — the comment was stored
    // under the caller's own name, but against whatever task id they sent.
    if (!(await canSeeTask(req, taskId, taskType))) return res.status(403).json({ error: 'Not allowed' });
    await db.query('INSERT INTO task_comments (task_id,task_type,user_id,comment) VALUES (?,?,?,?)', [taskId, taskType, req.session.userId, comment]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM task_comments WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    if (Number(rows[0].user_id) !== Number(req.session.userId) && !(await userCanDo(req.session, 'admin_tasks'))) return res.status(403).json({ error: 'Not allowed' });
    await archiveDeleted('task_comments', rows[0], req, { summary: r => `Comment: ${r.comment || ''}` });
    await db.query('DELETE FROM task_comments WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// FMS routes now live in routes/fms.js. The call sits exactly
// where the routes did, so every binding passed in is in scope at the same
// point it always was.
require('./backend/routes/fms')(app, {
  db,
  requireAuth,
  requireAdmin,
  userCanDo,
  archiveDeleted,
  colToIdx,
  idxToCol,
  extractSpreadsheetId,
  getSheetsClient,
  ensureFmsHoldColumn,
  fmsHoldIdx,
  fmsRowOnHold,
});

// ══════════════════════════════════════════════════════
// TASK TRANSFERS
// ══════════════════════════════════════════════════════

// POST — Create transfer request (user/hod/admin)
app.post('/api/transfers', requireAuth, async (req, res) => {
  try {
    const { tasks, toUserId } = req.body;
    // tasks = [{taskId, taskType}]
    if (!tasks || !tasks.length || !toUserId)
      return res.status(400).json({ error: 'Tasks and target user required' });
    // The "🔀 Transfer" button already hides behind this key; the route did not
    // ask for it, so the ownership rules below were the only limit.
    if (!(await userCanDo(req.session, 'transfer_task'))) {
      return res.status(403).json({ error: 'You do not have access to transfer tasks' });
    }

    const uid = req.session.userId;
    const role = req.session.role;

    // Validate each task — user can only transfer their own, HOD dept, admin any
    for (const t of tasks) {
      const table = getTable(t.taskType);
      const [rows] = await db.query(`SELECT * FROM ${table} WHERE id=?`, [t.taskId]);
      if (!rows[0]) return res.status(404).json({ error: `Task ${t.taskId} not found` });
      const task = rows[0];

      if (role === 'user' && Number(task.assigned_to) !== Number(uid))
        return res.status(403).json({ error: 'You can only transfer your own tasks' });

      if (role === 'hod') {
        const [taskUser] = await db.query('SELECT department FROM users WHERE id=?', [task.assigned_to]);
        const [hodUser] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
        if (taskUser[0]?.department !== hodUser[0]?.department)
          return res.status(403).json({ error: 'HOD can only transfer tasks of their department' });
      }
    }

    // Insert transfer requests — skip if already pending
    let inserted = 0, skipped = 0;
    for (const t of tasks) {
      const table = getTable(t.taskType);
      const [rows] = await db.query(`SELECT assigned_to FROM ${table} WHERE id=?`, [t.taskId]);
      const fromUser = rows[0].assigned_to;
      const [existing] = await db.query(
        `SELECT id FROM task_transfers WHERE task_id=? AND task_type=? AND status='pending'`,
        [t.taskId, t.taskType]
      );
      if (existing[0]) { skipped++; continue; }
      await db.query(
        `INSERT INTO task_transfers (task_id, task_type, from_user, to_user, requested_by, status) VALUES (?,?,?,?,?,'pending')`,
        [t.taskId, t.taskType, fromUser, toUserId, uid]
      );
      inserted++;
    }

    res.json({ success: true, count: inserted, skipped });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Task IDs that already have a pending transfer (for current user's tasks)
app.get('/api/transfers/pending-tasks', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT task_id, task_type FROM task_transfers WHERE status='pending' AND requested_by=?`,
      [req.session.userId]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Pending transfers for approval (admin sees all, HOD sees dept)
// Transfers keep their role gate (admin, hod, pc — what requireAdminOrHod
// admitted) and add Approvals at the "Admin" level. That level also lifts an
// HOD's own-department limit, as it does everywhere else on this page.
async function transferAccess(session) {
  const full = await userCanDo(session, 'admin_approvals');
  // `own`: anyone else may still decide the transfers coming to them.
  const allowed = full || ['admin', 'hod', 'pc'].includes(session.role);
  return { allowed: true, full, own: !allowed };
}

app.get('/api/transfers', requireAuth, async (req, res) => {
  const acc = await transferAccess(req.session);
  if (!acc.allowed) return res.status(403).json({ error: 'Admin or HOD only' });
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    let deptFilter = '';
    let params = [];

    if (acc.own) {
      // Everyone else sees only the transfers coming to them.
      deptFilter = 'AND tt.to_user=?';
      params = [uid];
    } else if (role === 'hod' && !acc.full) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      // HOD sees transfers of users in their department, and any coming to them
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      const ids = deptUsers.map(u=>u.id);
      deptFilter = ids.length
        ? `AND (tt.from_user IN (${ids.map(()=>'?').join(',')}) OR tt.to_user IN (${ids.map(()=>'?').join(',')}) OR tt.to_user=?)`
        : 'AND tt.to_user=?';
      params = [...ids, ...ids, uid];
    }

    const [rows] = await db.query(`
      SELECT tt.*,
        uf.name AS fromUserName, ut.name AS toUserName,
        ur.name AS requestedByName,
        u_from.department AS fromDept
      FROM task_transfers tt
      JOIN users uf ON tt.from_user = uf.id
      JOIN users ut ON tt.to_user = ut.id
      JOIN users ur ON tt.requested_by = ur.id
      JOIN users u_from ON tt.from_user = u_from.id
      WHERE tt.status = 'pending' ${deptFilter}
      ORDER BY tt.created_at DESC`, params);

    // Attach task description
    await attachTransferTasks(rows, true);

    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Transfer count for badge
app.get('/api/transfers/count', requireAuth, async (req, res) => {
  const acc = await transferAccess(req.session);
  if (!acc.allowed) return res.status(403).json({ error: 'Admin or HOD only' });
  try {
    const uid = req.session.userId;
    let count = 0;
    if (acc.full) {
      const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending'`);
      count = r[0].c;
    } else if (acc.own) {
      const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending' AND to_user=?`, [uid]);
      count = r[0].c;
    } else {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (deptUsers.length) {
        const ids = deptUsers.map(u=>u.id);
        const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending' AND (from_user IN (${ids.map(()=>'?').join(',')}) OR to_user IN (${ids.map(()=>'?').join(',')}))`, [...ids,...ids]);
        count = r[0].c;
      }
    }
    res.json({ count });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT — Approve or reject transfer
app.put('/api/transfers/:id', requireAuth, async (req, res) => {
  const acc = await transferAccess(req.session);
  if (!acc.allowed) return res.status(403).json({ error: 'Admin or HOD only' });
  try {
    const { action, note } = req.body;
    const [code, body] = await decideTransfer(req.session, acc, req.params.id, action, note);
    res.status(code).json(body);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST — decide many transfers at once (a grouped row, or the ticked rows).
// Each goes through the same rules as a single decision; the ones that fail
// are reported back with their reason and the rest still go through.
app.post('/api/transfers/bulk', requireAuth, async (req, res) => {
  const acc = await transferAccess(req.session);
  try {
    const { ids, action, note } = req.body || {};
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(n => parseInt(n, 10)).filter(Number.isFinite))];
    if (!list.length) return res.status(400).json({ error: 'No transfers selected' });
    if (list.length > 1000) return res.status(400).json({ error: 'Select at most 1000 at a time' });
    let done = 0; const failed = [];
    for (const id of list) {
      const [code, body] = await decideTransfer(req.session, acc, id, action, note);
      if (code === 200) done++; else failed.push({ id, error: body.error });
      // A bad action or a missing reason fails every row the same way.
      if (code === 400) return res.status(400).json(body);
    }
    res.json({ success: true, done, failed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// One transfer decision. Returns [httpStatus, body].
async function decideTransfer(session, acc, id, action, note) {
  {
    // The comment here used to say 'approved' | 'rejected' and nothing enforced
    // it. status is an ENUM, and non-strict MySQL turns an unexpected value into
    // the empty string rather than erroring — leaving a transfer that is neither
    // pending nor decided: gone from the pending list, task never moved, and the
    // request still answered success.
    if (!['approved', 'rejected'].includes(action)) {
      return [400, { error: 'action must be approved or rejected' }];
    }
    if (action === 'rejected' && !String(note || '').trim()) {
      return [400, { error: 'Please give a reason for rejecting' }];
    }
    const [rows] = await db.query('SELECT * FROM task_transfers WHERE id=?', [id]);
    if (!rows[0]) return [404, { error: 'Transfer not found' }];
    const tr = rows[0];

    // The person receiving the task may decide it; other users may not.
    const isReceiver = Number(tr.to_user) === Number(session.userId);
    if (acc.own && !isReceiver) {
      return [403, { error: 'You can only act on transfers coming to you' }];
    }

    // An HOD may only act on transfers touching their own department. Creating
    // one already checks this and so does the pending count, but approving did
    // not — requireAdminOrHod asks "an HOD?", never "which HOD?" — so any HOD
    // could reassign a task between two people in another department. Not
    // reachable by accident, since the list and count are both scoped, but
    // nothing stopped it either, and transfers leave no audit row.
    //
    // Ordered before the pending check on purpose: an HOD with no business here
    // should be turned away without being told whether the transfer is still
    // open or how it was decided.
    if (session.role === 'hod' && !acc.full && !isReceiver) {
      const [[me]] = await db.query('SELECT department FROM users WHERE id=?', [session.userId]);
      const dept = me?.department || '';
      const [parties] = await db.query(
        'SELECT department FROM users WHERE id IN (?,?)', [tr.from_user, tr.to_user]);
      // A blank department must not match another blank one into access.
      if (!dept || !parties.some(p => p.department === dept)) {
        return [403, { error: 'You can only act on transfers in your own department' }];
      }
    }

    // Deciding a transfer is a one-time act. Without this a rejected transfer
    // could be approved later and would move the task, so two people looking at
    // the same stale list could overwrite each other's decision silently.
    if (tr.status !== 'pending') {
      return [409, { error: `This transfer was already ${tr.status}` }];
    }

    // The check above is a read; the conditional write is what makes the decision
    // one-time when two people act at the same moment.
    const [claim] = await db.query(
      `UPDATE task_transfers SET status=?, note=? WHERE id=? AND status='pending'`, [action, note||'', id]);
    if (!claim.affectedRows) return [409, { error: 'This transfer was already decided' }];

    if (action === 'approved') {
      const table = getTable(tr.task_type);
      // Move the task only if it is still with the person who asked to hand it
      // over. If it was reassigned (or deleted) since, approving this old request
      // would silently take it away from whoever holds it now — so the transfer
      // goes back to pending and the approver is told to reject it instead.
      const [moved] = await db.query(
        `UPDATE ${table} SET assigned_to=? WHERE id=? AND assigned_to=?`, [tr.to_user, tr.task_id, tr.from_user]);
      // Already with the person it was going to (moved by an earlier try, or by
      // hand): there is nothing left to move, so the approval simply stands.
      const [[now]] = moved.affectedRows ? [[null]] : await db.query(`SELECT assigned_to FROM ${table} WHERE id=?`, [tr.task_id]);
      if (!moved.affectedRows && now && Number(now.assigned_to) === Number(tr.to_user)) {
        return [200, { success: true, already: true }];
      }
      if (!moved.affectedRows) {
        await db.query(`UPDATE task_transfers SET status='pending', note=? WHERE id=?`, [tr.note || '', id]);
        return [409, {
          error: 'This task is no longer with the person who asked to transfer it — the request is out of date. Reject it instead.'
        }];
      }
      // The one change that moves a task to a different person, and until now
      // it left nothing behind: "my task went to someone else" was unanswerable.
      const [names] = await db.query('SELECT id, name FROM users WHERE id IN (?,?)', [tr.from_user, tr.to_user]);
      const nameOf = id => names.find(n => Number(n.id) === Number(id))?.name || `#${id}`;
      logTaskActivity({
        taskId: tr.task_id, taskType: tr.task_type, field: 'assigned_to',
        oldValue: tr.from_user, newValue: tr.to_user,
        changedBy: session.userId, source: 'transfer-approved',
        note: `${nameOf(tr.from_user)} -> ${nameOf(tr.to_user)}`
      });
    }
    return [200, { success: true }];
  }
}

// GET — My sent transfer requests (for users to track)
// Fills description (and due_date) on transfer rows with one query per task
// table instead of one per row — the lists ran a query for every transfer.
async function attachTransferTasks(rows, withDue) {
  for (const type of ['delegation', 'checklist']) {
    const ids = [...new Set(rows.filter(r => getTable(r.task_type) === getTable(type)).map(r => r.task_id))];
    const byId = {};
    if (ids.length) {
      const [tasks] = await db.query(
        `SELECT id, description, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM ${getTable(type)} WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      tasks.forEach(t => { byId[t.id] = t; });
    }
    for (const r of rows) {
      if (getTable(r.task_type) !== getTable(type)) continue;
      const t = byId[r.task_id];
      r.description = t?.description || '—';
      if (withDue) r.due_date = t?.due_date || '—';
    }
  }
}

app.get('/api/transfers/my', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT tt.*, uf.name AS fromUserName, ut.name AS toUserName
      FROM task_transfers tt
      JOIN users uf ON tt.from_user = uf.id
      JOIN users ut ON tt.to_user = ut.id
      WHERE tt.requested_by=?
      ORDER BY tt.created_at DESC LIMIT 20`, [req.session.userId]);
    await attachTransferTasks(rows, false);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// WEEK PLAN
// ══════════════════════════════════════════════════════
// The "📅 Set Plan" button hides behind canDo('set_plan'); this route asked for
// admin-or-hod instead. Same people either way — hod carries set_plan in its
// default and admin passes everything — but now the panel decides rather than a
// hardcoded pair of roles. The GET stays on requireAdminOrHod: reading the plan
// is not the act the key describes.
app.post('/api/week-plan', requireAuth, async (req, res) => {
  if (!(await userCanDo(req.session, 'set_plan'))) {
    return res.status(403).json({ error: 'You do not have access to set the weekly plan' });
  }
  try {
    const { employeeId, startDate, improvementPct } = req.body;
    if (!employeeId || !startDate) {
      return res.status(400).json({ error: 'employeeId and startDate required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) return res.status(400).json({ error: 'Invalid start date' });
    // Same audience as the Set Plan picker: an admin may plan for anyone;
    // anyone else only for people in their own department, not themselves.
    // The plan is always credited to whoever sets it — hodId from the body
    // was trusted, so a plan could be booked to another HOD.
    if (req.session.role !== 'admin') {
      const [[me]] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      const [[emp]] = await db.query('SELECT department FROM users WHERE id=?', [employeeId]);
      if (Number(employeeId) === Number(req.session.userId) || !me?.department || !emp || emp.department !== me.department) {
        return res.status(403).json({ error: 'You can only set plans for your own department' });
      }
    }
    req.body.hodId = req.session.userId;
    req.body.targetCount = Number.isFinite(Number(req.body.targetCount)) ? Number(req.body.targetCount) : 0;
    const { targetCount, hodId } = req.body;
    const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
    // Upsert: insert or update if same employee+startDate exists
    await db.query(
      `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct, created_at)
       VALUES (?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct), created_at = NOW()`,
      [employeeId, hodId || req.session.userId, startDate, targetCount, impPct]
    );
    res.json({ success: true });
  } catch (e) {
    // If table doesn't exist, create it first then retry
    if (e.code === 'ER_NO_SUCH_TABLE') {
      await db.query(`
        CREATE TABLE IF NOT EXISTS week_plans (
          id INT AUTO_INCREMENT PRIMARY KEY,
          employee_id INT NOT NULL,
          hod_id INT NOT NULL,
          start_date DATE NOT NULL,
          target_count INT NOT NULL,
          improvement_pct INT DEFAULT NULL,
          created_at DATETIME,
          UNIQUE KEY uq_emp_week (employee_id, start_date)
        )
      `);
      const { employeeId, startDate, targetCount, hodId, improvementPct } = req.body;
      const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
      await db.query(
        `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct, created_at)
         VALUES (?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct), created_at = NOW()`,
        [employeeId, hodId || req.session.userId, startDate, targetCount, impPct]
      );
      return res.json({ success: true });
    }
    // If improvement_pct column missing (old table), add it then retry
    if (e.code === 'ER_BAD_FIELD_ERROR') {
      try {
        await db.query(`ALTER TABLE week_plans ADD COLUMN improvement_pct INT DEFAULT NULL`);
      } catch(ae) { /* already exists */ }
      const { employeeId, startDate, targetCount, hodId, improvementPct } = req.body;
      const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
      await db.query(
        `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct, created_at)
         VALUES (?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct), created_at = NOW()`,
        [employeeId, hodId || req.session.userId, startDate, targetCount, impPct]
      );
      return res.json({ success: true });
    }
    console.error(e);
    res.json({ error: 'Failed to save plan' });
  }
});

app.get('/api/week-plan', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    // An HOD/PC sees their own department's plans; an admin sees all.
    let deptFilter = '', params = [];
    if (req.session.role !== 'admin') {
      const [[me]] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      deptFilter = 'WHERE u.department = ?'; params = [me?.department || '\u0000'];
    }
    const [rows] = await db.query(
      `SELECT wp.*, u.name as employee_name FROM week_plans wp
       JOIN users u ON u.id = wp.employee_id
       ${deptFilter}
       ORDER BY wp.start_date DESC LIMIT 50`, params
    );
    res.json(rows);
  } catch (e) {
    res.json([]);
  }
});

// ══════════════════════════════════════════════════════
// 📆 MONDAY WEEKLY CHECK-IN — per-user self-commitment + last week recap
// ══════════════════════════════════════════════════════
// Helper — returns YYYY-MM-DD of the Monday of the IST week containing `date`.
function istMondayOf(date) {
  const ist = new Date(date.getTime() + (5.5 * 60 * 60 * 1000));
  const dayUTC = ist.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const diff = (dayUTC === 0 ? -6 : 1 - dayUTC); // shift back to Monday
  const mon = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + diff));
  return mon.toISOString().split('T')[0];
}
function addDays(yyyyMmDd, n) {
  const d = new Date(yyyyMmDd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().split('T')[0];
}

// Score formula — matches existing MIS calc. Returns score in [-100, 0].
function scoreFor(total, pending, overdue, revised) {
  total = parseInt(total)||0; pending = parseInt(pending)||0;
  overdue = parseInt(overdue)||0; revised = parseInt(revised)||0;
  if (total <= 0) return null;
  return Math.max(-100, Math.round((0 - (pending/total)*100 - (overdue/total)*50 - (revised/total)*25)*10)/10);
}

// Planned vs achieved, week by week, for several employees in one pass.
// Employee 360 and MIS both read this so the two pages can never disagree
// about a week.
//   committed - what the employee pledged at that Monday's check-in, or null
//   achieved  - scoreFor over delegation + checklist tasks due that week,
//               counted only up to `cutoff` so work not due yet is not scored
// `mondays` must be ascending and consecutive. Every requested user/Monday
// pair gets an entry, empty or not.
async function weeklyPlanVsActual(userIds, mondays, cutoff, istToday) {
  const out = {};
  for (const u of userIds) {
    out[u] = {};
    for (const m of mondays) out[u][m] = { committed: null, achieved: null, total: 0, pending: 0, overdue: 0, revised: 0 };
  }
  if (!userIds.length || !mondays.length) return out;
  const rangeStart = mondays[0];
  const rangeEnd = addDays(mondays[mondays.length - 1], 6);
  const scoredEnd = rangeEnd < cutoff ? rangeEnd : cutoff;
  const uph = userIds.map(() => '?').join(',');
  const [plans] = await db.query(
    `SELECT employee_id AS uid, DATE_FORMAT(start_date,'%Y-%m-%d') AS mon, user_committed_score
       FROM week_plans WHERE employee_id IN (${uph}) AND start_date IN (${mondays.map(() => '?').join(',')})`,
    [...userIds, ...mondays]);
  for (const r of plans) {
    const w = out[r.uid] && out[r.uid][r.mon];
    if (w) w.committed = r.user_committed_score == null ? null : Number(r.user_committed_score);
  }
  // Bucket each task by the Monday of its due date (WEEKDAY: Mon=0).
  const wkExpr = `DATE_FORMAT(DATE_SUB(due_date, INTERVAL WEEKDAY(due_date) DAY),'%Y-%m-%d')`;
  // Sequential, not Promise.all: production runs close to max_user_connections.
  // status<>'hold' below applies to both tables; checklist_tasks has no such
  // status, so it costs nothing there and keeps the two queries identical.
  for (const [table, revisedCol] of [
    ['delegation_tasks', "SUM(CASE WHEN status='revised' THEN 1 ELSE 0 END)"],
    ['checklist_tasks', '0'],
  ]) {
    const [rows] = await db.query(
      `SELECT assigned_to AS uid, ${wkExpr} AS wk, COUNT(*) AS total,
         SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
         ${revisedCol} AS revised,
         SUM(CASE WHEN status='pending' AND due_date<? THEN 1 ELSE 0 END) AS overdue
       FROM ${table} WHERE assigned_to IN (${uph}) AND due_date BETWEEN ? AND ?
         AND status<>'hold'
       GROUP BY uid, wk`, [istToday, ...userIds, rangeStart, scoredEnd]);
    for (const r of rows) {
      const w = out[r.uid] && out[r.uid][r.wk];
      if (!w) continue;
      w.total += Number(r.total) || 0;
      w.pending += Number(r.pending) || 0;
      w.overdue += Number(r.overdue) || 0;
      w.revised += Number(r.revised) || 0;
    }
  }
  for (const u of userIds) for (const m of mondays) {
    const w = out[u][m];
    w.achieved = scoreFor(w.total, w.pending, w.overdue, w.revised);
  }
  return out;
}

// Aggregates last/this-week numbers for ONE user (the caller).
async function getMyWeekBundle(userId) {
  const now = new Date();
  const istToday = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
  const todayStr = istToday.toISOString().split('T')[0];
  const istDayOfWeek = istToday.getUTCDay(); // 0=Sun..6=Sat

  const thisMon = istMondayOf(now);
  const thisSun = addDays(thisMon, 6);
  const lastMon = addDays(thisMon, -7);
  const lastSun = addDays(thisMon, -1);

  // Compute stats for a given window (delegation + checklist)
  async function statsFor(start, end) {
    const [del] = await db.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status='revised'   THEN 1 ELSE 0 END) AS revised,
              SUM(CASE WHEN status='pending' AND due_date < ? THEN 1 ELSE 0 END) AS overdue
         FROM delegation_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ?
           AND status<>'hold'`,
      [todayStr, userId, start, end]);
    const [chl] = await db.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status='pending' AND due_date < ? THEN 1 ELSE 0 END) AS overdue
         FROM checklist_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ?`,
      [todayStr, userId, start, end]);
    const d = del[0] || {}, c = chl[0] || {};
    const dPack = {
      total: +d.total||0, pending: +d.pending||0, completed: +d.completed||0,
      overdue: +d.overdue||0, revised: +d.revised||0,
      score: scoreFor(d.total, d.pending, d.overdue, d.revised)
    };
    const cPack = {
      total: +c.total||0, pending: +c.pending||0, completed: +c.completed||0,
      overdue: +c.overdue||0, revised: 0,
      score: scoreFor(c.total, c.pending, c.overdue, 0)
    };
    const totalAll = dPack.total + cPack.total;
    const pendAll  = dPack.pending + cPack.pending;
    const overAll  = dPack.overdue + cPack.overdue;
    const revAll   = dPack.revised;
    return {
      delegation: dPack, checklist: cPack,
      overall: {
        total: totalAll, pending: pendAll, overdue: overAll, revised: revAll,
        completed: dPack.completed + cPack.completed,
        score: scoreFor(totalAll, pendAll, overAll, revAll)
      }
    };
  }

  const [lastStats, thisStats] = await Promise.all([
    statsFor(lastMon, lastSun),
    statsFor(thisMon, thisSun)
  ]);

  // Pull this & last week plan rows
  const [planRows] = await db.query(
    `SELECT DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date,
            user_committed_score, target_count, improvement_pct,
            DATE_FORMAT(checkin_skipped_until,'%Y-%m-%d') AS checkin_skipped_until
       FROM week_plans WHERE employee_id=? AND start_date IN (?, ?)`,
    [userId, thisMon, lastMon]);
  const planByMon = {};
  for (const p of planRows) planByMon[p.start_date] = p;

  return {
    todayStr, istDayOfWeek,
    thisWeek: { start: thisMon, end: thisSun, plan: planByMon[thisMon] || null, stats: thisStats },
    lastWeek: { start: lastMon, end: lastSun, plan: planByMon[lastMon] || null, stats: lastStats }
  };
}

// Lightweight status — used by app bootstrap to decide whether to pop the modal.
// Fires on EVERY page load, so it must be cheap: one row lookup, no stats.
app.get('/api/my-week-status', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const now = new Date();
    const istToday = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
    const todayStr = istToday.toISOString().split('T')[0];
    const istDayOfWeek = istToday.getUTCDay(); // 0=Sun..6=Sat

    // Early exit if today isn't Mon/Tue/Wed — no DB hit at all on Thu–Sun.
    const dayOK = istDayOfWeek >= 1 && istDayOfWeek <= 3;
    const thisMon = istMondayOf(now);
    if (!dayOK) {
      return res.json({ needsCheckin: false, todayStr, istDayOfWeek, thisWeekStart: thisMon, lastWeekStart: addDays(thisMon, -7) });
    }

    // Single-row plan lookup — cheap, replaces full getMyWeekBundle.
    const [planRows] = await db.query(
      `SELECT user_committed_score,
              DATE_FORMAT(checkin_skipped_until,'%Y-%m-%d') AS checkin_skipped_until
         FROM week_plans WHERE employee_id=? AND start_date=? LIMIT 1`,
      [uid, thisMon]);
    const thisPlan = planRows[0] || null;
    const committed = thisPlan && thisPlan.user_committed_score !== null && thisPlan.user_committed_score !== undefined;
    const skipUntil = thisPlan && thisPlan.checkin_skipped_until;
    const snoozed = skipUntil && todayStr <= skipUntil;
    res.json({
      needsCheckin: !committed && !snoozed,
      todayStr,
      istDayOfWeek,
      thisWeekStart: thisMon,
      lastWeekStart: addDays(thisMon, -7)
    });
  } catch (err) {
    console.error('my-week-status error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Full bundle — used when the modal opens.
app.get('/api/my-week-data', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const bundle = await getMyWeekBundle(uid);
    res.json(bundle);
  } catch (err) {
    console.error('my-week-data error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Save the user's committed score for a given Monday.
app.post('/api/my-week-plan', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const { startDate, committedScore } = req.body || {};
    if (!startDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      return res.status(400).json({ error: 'startDate (YYYY-MM-DD) required' });
    }
    const score = parseFloat(committedScore);
    if (isNaN(score) || score < -100 || score > 0) {
      return res.status(400).json({ error: 'committedScore must be between -100 and 0' });
    }
    await db.query(
      `INSERT INTO week_plans (employee_id, start_date, user_committed_score, user_committed_at, created_at)
       VALUES (?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE user_committed_score=VALUES(user_committed_score), user_committed_at=NOW()`,
      [uid, startDate, score]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('my-week-plan save error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Snooze the Monday check-in until tomorrow (or to end of this week).
app.post('/api/my-week-plan/snooze', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const bundle = await getMyWeekBundle(uid);
    const thisMon = bundle.thisWeek.start;
    // Snooze until tomorrow (IST)
    const tomorrow = addDays(bundle.todayStr, 1);
    await db.query(
      `INSERT INTO week_plans (employee_id, start_date, checkin_skipped_until, created_at)
       VALUES (?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE checkin_skipped_until=VALUES(checkin_skipped_until)`,
      [uid, thisMon, tomorrow]
    );
    res.json({ ok: true, snoozedUntil: tomorrow });
  } catch (err) {
    console.error('my-week-plan snooze error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Detail drill-down — list of tasks for the user in a week window.
app.get('/api/my-week-tasks', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const { type, start, end } = req.query;
    if (!start || !end || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return res.status(400).json({ error: 'start, end (YYYY-MM-DD) required' });
    }
    const table = type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
    if (!['delegation','checklist'].includes(type)) {
      return res.status(400).json({ error: 'type must be delegation or checklist' });
    }
    const [tasks] = await db.query(
      `SELECT t.id, t.description, t.status, t.priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              u.name AS assigned_by_name
         FROM ${table} t LEFT JOIN users u ON u.id=t.assigned_by
         WHERE t.assigned_to=? AND t.due_date BETWEEN ? AND ?
         ORDER BY t.due_date ASC, t.id ASC`,
      [uid, start, end]);
    res.json({ tasks });
  } catch (err) {
    console.error('my-week-tasks error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Parse FMS plan-column values that look like dates (DD-MM-YYYY, DD/MM/YYYY,
// YYYY-MM-DD, optional trailing time). Returns YYYY-MM-DD or null.
function parseFmsPlanDate(val) {
  if (!val) return null;
  const v = String(val).trim();
  let m = v.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) {
    const [, d, mo, y] = m;
    const dt = new Date(`${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}T00:00:00Z`);
    return isNaN(dt.getTime()) ? null : dt.toISOString().split('T')[0];
  }
  m = v.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (m) {
    const [, y, mo, d] = m;
    const dt = new Date(`${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}T00:00:00Z`);
    return isNaN(dt.getTime()) ? null : dt.toISOString().split('T')[0];
  }
  return null;
}

// FMS rows for the caller within a date window (planned date in [start, end]).
// Reads each fms_sheet the user is a doer in; safe for non-FMS users (returns []).
// Core: FMS rows for ONE user. By default returns every row in their assigned
// sheets where the plan column is filled (matches /api/mis/all aggregate counts).
// Pass { applyDateFilter: true } to restrict to rows whose plan-date falls in
// [start, end] — used by the Monday check-in last-week view.
async function fmsTasksForUserInRange(uid, start, end, opts = {}) {
  const applyDateFilter = opts.applyDateFilter === true;
  await ensureFmsHoldColumn().catch(() => {});
  const [doerSteps] = await db.query(
    `SELECT fs.id AS step_id, fs.step_name, fs.fms_id, fs.plan_col, fs.actual_col,
            fsh.fms_name, fsh.sheet_name, fsh.sheet_id, fsh.header_row, fsh.hold_col
       FROM fms_step_doers fsd
       JOIN fms_steps  fs  ON fs.id = fsd.step_id
       JOIN fms_sheets fsh ON fsh.id = fs.fms_id
      WHERE fsd.user_id = ?`,
    [uid]);
  if (!doerSteps.length) return [];

  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']).catch(() => null);
  if (!sheetsApi) return [];

  // Group by sheet so we fetch each spreadsheet once even if user has multiple steps in it
  const bySheet = {};
  for (const s of doerSteps) {
    if (!bySheet[s.fms_id]) bySheet[s.fms_id] = { sheet: s, steps: [] };
    bySheet[s.fms_id].steps.push(s);
  }

  const tasks = [];
  for (const fmsId of Object.keys(bySheet)) {
    const { sheet, steps } = bySheet[fmsId];
    try {
      const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
      const tabName = sheet.sheet_name || 'Sheet1';
      const headerRowIdx = (sheet.header_row || 1) - 1;
      const allCols = steps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)]).concat([fmsHoldIdx(sheet)]).filter(x => x >= 0);
      if (!allCols.length) continue;
      const lastCol = idxToCol(Math.max(...allCols));
      const response = await sheetsApi.spreadsheets.values.get({
        spreadsheetId, range: `${tabName}!A:${lastCol}`
      });
      const rows = (response.data.values || []).slice(headerRowIdx + 1);
      const holdIdx = fmsHoldIdx(sheet);

      for (const step of steps) {
        const planIdx = colToIdx(step.plan_col);
        const actualIdx = colToIdx(step.actual_col);
        if (planIdx < 0) continue;
        rows.forEach((row, i) => {
          const planVal = (row[planIdx] || '').toString().trim();
          if (!planVal) return;
          const planDate = parseFmsPlanDate(planVal);
          if (applyDateFilter && (!planDate || planDate < start || planDate > end)) return;
          const actualVal = actualIdx >= 0 ? (row[actualIdx] || '').toString().trim() : '';
          if (!actualVal && fmsRowOnHold(row, holdIdx)) return; // on hold
          tasks.push({
            fmsName: sheet.fms_name || sheet.sheet_name,
            stepName: step.step_name,
            planValue: planVal,
            actualValue: actualVal,
            planDate: planDate || '',
            status: actualVal ? 'completed' : 'pending',
            rowNumber: headerRowIdx + 1 + i + 1
          });
        });
      }
    } catch (e) { /* skip this sheet on error */ }
  }
  tasks.sort((a, b) => (a.planDate || '').localeCompare(b.planDate || ''));
  return tasks;
}

app.get('/api/my-week-fms-tasks', requireAuth, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return res.status(400).json({ error: 'start, end (YYYY-MM-DD) required' });
    }
    // Monday check-in cares about last-week-only rows — keep the date filter on.
    const tasks = await fmsTasksForUserInRange(req.session.userId, start, end, { applyDateFilter: true });
    res.json({ tasks });
  } catch (err) {
    console.error('my-week-fms-tasks error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Calendar feed — the caller's own tasks (delegation + checklist + FMS) whose
// due/plan date falls in [from, to]. Returned as a flat list with a `date` field
// so the Meetings calendar can show tasks alongside meetings on each day.
app.get('/api/calendar/tasks', requireAuth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    if (!isDate(from) || !isDate(to)) return res.status(400).json({ error: 'from, to (YYYY-MM-DD) required' });
    const uid = req.session.userId;

    const [del] = await db.query(
      `SELECT t.id, t.description, t.status, COALESCE(t.priority,'low') AS priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS date, COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name
         FROM delegation_tasks t LEFT JOIN clients c ON t.client_id=c.id
        WHERE t.assigned_to=? AND t.due_date BETWEEN ? AND ?`, [uid, from, to]);
    const [chl] = await db.query(
      `SELECT t.id, t.description, t.status, COALESCE(t.priority,'low') AS priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS date, COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name
         FROM checklist_tasks t LEFT JOIN clients c ON t.client_id=c.id
        WHERE t.assigned_to=? AND t.due_date BETWEEN ? AND ?`, [uid, from, to]);

    let fms = [];
    try { fms = await fmsTasksForUserInRange(uid, from, to, { applyDateFilter: true }); } catch (e) { /* FMS optional */ }

    const items = [
      ...del.map(t => ({ type: 'delegation', id: t.id, date: t.date, title: t.description, status: t.status, priority: t.priority, client_name: t.client_name })),
      ...chl.map(t => ({ type: 'checklist', id: t.id, date: t.date, title: t.description, status: t.status, priority: t.priority, client_name: t.client_name })),
      ...fms.map(t => ({ type: 'fms', date: t.planDate, title: `${t.fmsName} · ${t.stepName}`, status: t.status }))
    ].filter(x => x.date);

    res.json({ items });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin / HOD endpoint — FMS rows for ANY user in a date range (used by Race
// Tracker / MIS detail drill-down).
app.get('/api/mis/fms-detail', requireAuth, requireMisViewer, async (req, res) => {
  try {
    const { userId, start, end } = req.query;
    if (!userId || !start || !end || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return res.status(400).json({ error: 'userId, start, end (YYYY-MM-DD) required' });
    }
    // Same gap as /api/mis/detail — the FMS drill-down trusted the query string
    // while /api/mis/fms scoped the list it came from. See the note there.
    if (!(await misHodMaySee(req.session, userId))) {
      return res.status(403).json({ error: 'That employee is not in your department' });
    }
    // Date filter ON so the drill-down rows match the aggregate counts shown
    // on the Race Tracker / MIS card (both filter by plan-date in [start, end]).
    const tasks = await fmsTasksForUserInRange(parseInt(userId), start, end, { applyDateFilter: true });
    res.json({ tasks });
  } catch (err) {
    console.error('mis/fms-detail error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// PAGES
// ══════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════
// 📅 DAILY TASK FORM + CLIENTS + COMPLIANCE + WHATSAPP
// ══════════════════════════════════════════════════════

// Auto-create new tables on startup (safe, runs once per cold start)
const _clientsTableMigrationsPromise = (async () => {
  if (await _migrationsAlreadyApplied()) return;
  const sa = async (sql) => { try { await db.query(sql); } catch(e){} };
  await sa(`CREATE TABLE IF NOT EXISTS clients (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Brand Name — the name the client trades under, which is often not the
  // registered name in `name` (that one is UNIQUE and drives every picker in
  // the app, so it cannot double as the brand). Required when adding a client,
  // but NULLable on purpose: every client that existed before this column has
  // no brand name, and forcing one here would block editing their links,
  // WhatsApp group or active flag until someone filled it in.
  await sa(`ALTER TABLE clients ADD COLUMN brand_name VARCHAR(255) DEFAULT NULL AFTER name`);
  // Billing Name — the legal entity that goes on the invoice, which is often
  // neither `name` nor `brand_name`. Same deal as brand_name: required when
  // adding a client, NULLable so the clients that predate it stay editable.
  await sa(`ALTER TABLE clients ADD COLUMN billing_name VARCHAR(255) DEFAULT NULL AFTER brand_name`);
  // Kickstart meeting date — required when adding a client, NULLable for the
  // same reason as brand/billing: every client added before it has none.
  await sa(`ALTER TABLE clients ADD COLUMN kickstart_date DATE DEFAULT NULL AFTER billing_name`);
  // The client's own department(s), '||'-joined like handler_departments.
  // Required on Add Client; before it, a client had a department only through
  // its handlers.
  await sa(`ALTER TABLE clients ADD COLUMN departments VARCHAR(500) DEFAULT NULL AFTER kickstart_date`);
  // Handler = the user (account manager) responsible for this client. Drives the
  // default doer in the "Delegate Task" shortcut on the Client Master row.
  await sa(`ALTER TABLE clients ADD COLUMN handler_id INT DEFAULT NULL AFTER name`);
  await sa(`ALTER TABLE clients ADD INDEX idx_handler (handler_id)`);
  // Logo — base64 data URL (client-side resized to 256x256 JPEG so payloads
  // stay small enough for the DB without external object storage).
  await sa(`ALTER TABLE clients ADD COLUMN logo_url LONGTEXT DEFAULT NULL AFTER handler_id`);
  // System Links — per-client quick links shown on the client portal. Stored as
  // a JSON array of { label, url }. Managed by admin/PC on the Client detail page.
  await sa(`ALTER TABLE clients ADD COLUMN system_links LONGTEXT DEFAULT NULL AFTER logo_url`);
  // Active flag — admin/PC marks a client active or inactive (e.g. churned). Drives
  // the active/inactive split in the Compliance → Employee 360 view used at increment time.
  await sa(`ALTER TABLE clients ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER system_links`);
  // Multiple handlers per client (many-to-many). handler_id stays as primary handler for backward compat.
  await sa(`CREATE TABLE IF NOT EXISTS client_handlers (
    client_id INT NOT NULL,
    user_id   INT NOT NULL,
    PRIMARY KEY (client_id, user_id),
    KEY idx_ch_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Seed from existing handler_id values so old data is preserved.
  await sa(`INSERT IGNORE INTO client_handlers (client_id, user_id) SELECT id, handler_id FROM clients WHERE handler_id IS NOT NULL`);
  // Projects of a client (ERP, Google Sheet…), kept in Client Master. A task for
  // a client that has active projects names one of them in project_id. A
  // project is archived (is_active=0), never deleted, so old tasks keep theirs.
  await sa(`CREATE TABLE IF NOT EXISTS client_projects (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    name VARCHAR(150) NOT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_by INT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_client_project (client_id, name),
    KEY idx_cp_client (client_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await sa(`ALTER TABLE delegation_tasks ADD COLUMN project_id INT DEFAULT NULL AFTER client_id`);
  await sa(`ALTER TABLE delegation_tasks ADD INDEX idx_dt_project (project_id)`);
  await sa(`ALTER TABLE checklist_tasks ADD COLUMN project_id INT DEFAULT NULL AFTER client_id`);
  await sa(`ALTER TABLE checklist_tasks ADD INDEX idx_ct_project (project_id)`);
  // Client feedback submitted via the client portal.
  await sa(`CREATE TABLE IF NOT EXISTS client_feedback (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    employee_id INT NOT NULL,
    rating TINYINT NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_cfb_client (client_id),
    KEY idx_cfb_employee (employee_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await sa(`ALTER TABLE client_feedback ADD COLUMN recipients TEXT`);
  // Escalation badge: when the client last edited it, and when each user last
  // opened the Escalation page. New or edited since then = unseen.
  await sa(`ALTER TABLE client_feedback ADD COLUMN updated_at TIMESTAMP NULL DEFAULT NULL`);
  await sa(`ALTER TABLE users ADD COLUMN feedback_seen_at TIMESTAMP NULL DEFAULT NULL`);
  // Allow "client" as a login role + back-link users to clients so the client
  // portal can resolve "my client" from the session.
  await sa(`ALTER TABLE users MODIFY COLUMN role ENUM('admin','hod','pc','user','client') DEFAULT 'user'`);
  await sa(`ALTER TABLE users MODIFY COLUMN user_role ENUM('admin','hod','pc','user','client') DEFAULT NULL`);
  await sa(`ALTER TABLE users ADD COLUMN client_id INT DEFAULT NULL AFTER extra_access`);
  await sa(`ALTER TABLE users ADD INDEX idx_client (client_id)`);

  await sa(`CREATE TABLE IF NOT EXISTS daily_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    entry_date DATE NOT NULL,
    client_name VARCHAR(255) NOT NULL,
    department VARCHAR(255) DEFAULT '',
    description TEXT NOT NULL,
    duration_min INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_date (user_id, entry_date),
    INDEX idx_entry_date (entry_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── Meetings ────────────────────────────────────────────
  await sa(`CREATE TABLE IF NOT EXISTS meetings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    agenda TEXT DEFAULT NULL,
    client_id INT DEFAULT NULL,
    organizer_id INT NOT NULL,
    meeting_date DATE NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    meet_link VARCHAR(2048) DEFAULT NULL,
    status ENUM('scheduled','cancelled','done') DEFAULT 'scheduled',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_date (meeting_date),
    INDEX idx_organizer (organizer_id),
    INDEX idx_client (client_id),
    INDEX idx_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await sa(`CREATE TABLE IF NOT EXISTS meeting_attendees (
    id INT AUTO_INCREMENT PRIMARY KEY,
    meeting_id INT NOT NULL,
    user_id INT NOT NULL,
    UNIQUE KEY uq_meeting_user (meeting_id, user_id),
    INDEX idx_meeting (meeting_id),
    INDEX idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 10-minute pre-meeting reminder flag — set when the cron fires the reminder
  // so we never double-send. Cleared if the meeting is rescheduled.
  await sa(`ALTER TABLE meetings ADD COLUMN reminder_sent TINYINT(1) DEFAULT 0 AFTER status`);
  await sa(`ALTER TABLE meetings ADD INDEX idx_reminder (meeting_date, start_time, reminder_sent, status)`);
  // Groups the individual meeting rows generated by a recurring schedule (e.g.
  // "daily with a client") so they share an id — lets us tell they came from
  // one form submission even though each occurrence is its own row.
  await sa(`ALTER TABLE meetings ADD COLUMN recurrence_group_id VARCHAR(40) DEFAULT NULL AFTER status`);
  await sa(`ALTER TABLE meetings ADD INDEX idx_recurrence (recurrence_group_id)`);

  // Day-view quick-add — lightweight personal plan entries ("9am to 10am meeting"),
  // separate from formal client meetings.
  await sa(`CREATE TABLE IF NOT EXISTS day_plan_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    item_date DATE NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    title VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_date (user_id, item_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Generic key-value store for runtime settings (e.g. OAuth refresh tokens)
  await sa(`CREATE TABLE IF NOT EXISTS app_settings (
    key_name  VARCHAR(100) PRIMARY KEY,
    value     TEXT,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // DMS — Google Drive folder IDs per client and per department
  await sa(`ALTER TABLE clients ADD COLUMN drive_folder_id VARCHAR(255) DEFAULT NULL AFTER is_active`);
  // This client's own WhatsApp group (e.g. "1203634...@g.us"), used for the
  // pending-task digest. Left NULL the digest simply skips that client — the
  // shared client group must never receive one client's task list, since every
  // other client can read it there.
  await sa(`ALTER TABLE clients ADD COLUMN whatsapp_group_id VARCHAR(255) DEFAULT NULL AFTER drive_folder_id`);
  await sa(`CREATE TABLE IF NOT EXISTS client_department_folders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    department_name VARCHAR(255) NOT NULL,
    drive_folder_id VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_client_dept (client_id, department_name),
    INDEX idx_cdf_client (client_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Who-did-what log for DMS files created/renamed/deleted through the app
  // (Drive itself only ever sees our single shared service account, so this
  // is the only way to attribute an app-driven change to a real staff member).
  await sa(`CREATE TABLE IF NOT EXISTS dms_file_activity (
    id INT AUTO_INCREMENT PRIMARY KEY,
    file_id VARCHAR(255) NOT NULL,
    action VARCHAR(20) NOT NULL,
    file_name VARCHAR(500) DEFAULT NULL,
    user_id INT NOT NULL,
    user_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_dfa_file (file_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // client_id lets the DMS "Clients" root table show "last activity anywhere
  // in this client's folder" — Drive's own folder modifiedTime does NOT bump
  // when a child file is added/changed, so that alone can't drive this.
  await sa(`ALTER TABLE dms_file_activity ADD COLUMN client_id INT DEFAULT NULL AFTER file_id`);
  await sa(`ALTER TABLE dms_file_activity ADD INDEX idx_dfa_client (client_id, created_at)`);
  // Name+link entries pasted into a client's DMS folder — NOT real Drive
  // objects, just our own DB rows merged into the file listing. Replaces the
  // old Drive-shortcut approach, which required the target to be shared with
  // our service account first (impractical when we don't own the sharing).
  await sa(`CREATE TABLE IF NOT EXISTS dms_external_links (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    folder_id VARCHAR(255) NOT NULL,
    name VARCHAR(500) NOT NULL,
    url TEXT NOT NULL,
    created_by INT NOT NULL,
    created_by_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_del_folder (folder_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // Admin-only credential vault: the logins for whatever the team builds for a
  // client (a bespoke task manager, a dashboard, etc.). These are the client's
  // OWN external systems, not our portal login — passwords are stored as typed
  // because the whole point is to read them back, so the routes are admin-only.
  await sa(`CREATE TABLE IF NOT EXISTS client_credentials (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    system_name VARCHAR(255) NOT NULL,
    role_label VARCHAR(100) DEFAULT NULL,
    url VARCHAR(1000) DEFAULT NULL,
    username VARCHAR(500) DEFAULT NULL,
    password VARCHAR(500) DEFAULT NULL,
    notes TEXT DEFAULT NULL,
    created_by INT DEFAULT NULL,
    created_by_name VARCHAR(255) DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_cc_client (client_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // ── One-time data migration: Access Control page keys ─────────────────
  // These pages were added to the Access Control feature list after some users
  // already had a saved user_permissions row. canSee() trusts
  // user_permissions.pages exclusively when it exists, so without this those
  // users would silently LOSE pages they can currently reach: Payment Request
  // used to be shown to everyone, Feedback is granted by /api/feedback/access,
  // and Credit Cards by the CC_VIEWERS list — the last two are now ANDed with
  // canSee(), so the key has to be present or the AND fails. Append once, to
  // existing rows only; after that an admin's explicit revoke must stick,
  // which is why this is marker-guarded and never re-run.
  //
  // 'logs' is deliberately NOT in this list. It is admin-only by design and
  // admins bypass canSee() entirely, so the absent key keeps every non-admin
  // fail-closed even if the role check above it is ever loosened.
  //
  // Bumping the marker version re-runs the append with the new key set; the
  // appends are idempotent, so an already-patched row is simply left alone.
  try {
    const [[marker]] = await db.query(`SELECT value FROM app_settings WHERE key_name='perm_pages_backfill_v2'`);
    if (!marker) {
      const [rows] = await db.query(`SELECT id, user_permissions FROM users WHERE user_permissions IS NOT NULL AND user_permissions <> ''`);
      let patched = 0;
      for (const r of rows) {
        let up;
        try { up = JSON.parse(r.user_permissions); } catch { continue; }
        if (!up || !Array.isArray(up.pages)) continue;
        const before = up.pages.length;
        for (const key of ['dms','paymentreq','feedback','creditcards']) {
          if (!up.pages.includes(key)) up.pages.push(key);
        }
        if (up.pages.length === before) continue;
        await db.query(`UPDATE users SET user_permissions=? WHERE id=?`,
          [JSON.stringify({ pages: up.pages, actions: Array.isArray(up.actions) ? up.actions : [] }), r.id]);
        patched++;
      }
      await db.query(`INSERT INTO app_settings (key_name, value) VALUES ('perm_pages_backfill_v2', ?)`,
        [`patched ${patched} of ${rows.length} rows`]);
      console.log(`  ✅ Access Control page backfill — ${patched} user_permissions rows updated`);
    }
  } catch(e) { console.log('  ⚠️ Access Control page backfill skipped —', e.code || e.message); }

  // ── One-time: make the role the single source of truth for access ──
  //
  // Eighteen users carried a saved user_permissions row, and a stored row wins
  // OUTRIGHT over the role default in both canSee() and getEffectivePerms() —
  // so those eighteen had quietly drifted away from their own role. A live audit
  // on 2026-08-11 found six hods missing MIS Report while a seventh kept it,
  // Taaran Jain holding HR Portal, Vishal Jaga holding DMS, and Pranaya Pareek
  // holding Daily Reports. Same role, different sidebars, and nothing in the
  // panel showed why. Clearing the rows drops everyone back onto their role,
  // which is what the user asked for: role decides, and a new employee is
  // correct the moment they are created.
  //
  // What this costs the nine users who also held approve_revision /
  // bulk_approve / delete_leave / edit_creditcards: nothing. None of those four
  // is read by canDo() in app.html or by userCanDo() here — the panel's own
  // "Editor not enforced yet" label has been telling the truth. The actions that
  // ARE checked (create_task, create_checklist, transfer_task, set_plan,
  // reopen_task, edit_task, delete_task, hrm_schedule, hrm_update_status) all
  // sit in the role defaults these rows are being replaced by.
  //
  // Why this is safe against the backfill above: that block exists because
  // feedback and creditcards are ANDed with canSee(), so a missing key would
  // fail the AND. Every role default carries both keys, so falling back to a
  // default cannot lose them — Rotan Singh already runs on defaults today and
  // keeps his Credit Card Statement view.
  //
  // The rows are copied verbatim into app_settings first, so this is reversible
  // without a database backup — which matters here because the user has no
  // phpMyAdmin access and could not take one. To undo:
  //   SELECT value FROM app_settings WHERE key_name='user_permissions_backup_20260811';
  // then write each id's user_permissions back.
  try {
    const [[resetMarker]] = await db.query(`SELECT value FROM app_settings WHERE key_name='user_permissions_reset_v1'`);
    if (!resetMarker) {
      const [rows] = await db.query(
        `SELECT id, name, role, user_permissions FROM users
         WHERE user_permissions IS NOT NULL AND user_permissions <> ''`);
      if (!rows.length) {
        console.log('  ✅ Access Control reset — no saved rows, everyone already on role defaults');
      } else {
        // Written before the wipe, and only if absent, so a retry after a failed
        // UPDATE cannot overwrite a good backup with half-cleared state.
        const [[haveBackup]] = await db.query(
          `SELECT key_name FROM app_settings WHERE key_name='user_permissions_backup_20260811'`);
        if (!haveBackup) {
          await db.query(`INSERT INTO app_settings (key_name, value) VALUES ('user_permissions_backup_20260811', ?)`,
            [JSON.stringify(rows)]);
        }
        await db.query(`UPDATE users SET user_permissions=NULL WHERE user_permissions IS NOT NULL AND user_permissions <> ''`);
        console.log(`  ✅ Access Control reset — ${rows.length} rows cleared to role defaults: `
          + rows.map(r => `${r.name} (${r.role})`).join(', '));
      }
      await db.query(`INSERT INTO app_settings (key_name, value) VALUES ('user_permissions_reset_v1', ?)`,
        [`cleared ${rows.length} rows on first boot after the 2026-08-11 Access Control rebuild`]);
    }
  } catch(e) { console.log('  ⚠️ Access Control reset skipped —', e.code || e.message); }

  await seedPaymentRoleIds();

  console.log('  ✅ Daily Task + Meetings tables ready');
})();

// Stamp the marker only once BOTH migration blocks have finished, so a cold
// start that dies halfway leaves no marker and the next one replays in full.
// Two instances racing here is harmless — the DDL is idempotent and the write
// is an upsert. This sits below both promises on purpose: they are `const`, so
// naming _clientsTableMigrationsPromise any earlier would hit the temporal
// dead zone. See the cold-start migration guard near the top of this file.
const _migrationMarkerPromise = (async () => {
  if (!_DEPLOY_ID) return;
  try {
    await _startupMigrationsPromise;
    await _clientsTableMigrationsPromise;
    if (_migrationsSkipped) return; // marker already matches — nothing to write
    await db.query(
      `INSERT INTO app_settings (key_name, value) VALUES ('schema_deploy_marker', ?)
       ON DUPLICATE KEY UPDATE value = VALUES(value)`, [_DEPLOY_ID]);
    console.log('  ✅ Schema marker stamped — later cold starts will skip migrations');
  } catch (e) {
    // No marker written → the next cold start simply migrates again, as before.
    console.warn('  ⚠️ Schema marker not stamped:', e.message);
  }
})();

// One-time: Delegate, Checklist and Transfer for every employee (decision
// 2026-10-03). The role defaults above now carry all three; this adds them to
// the saved Access Control rows too, which win over the defaults. Marker-
// guarded so a later revoke in the panel sticks. Outside the migration blocks
// on purpose: editing those replays every schema statement on deploy.
(async () => {
  try {
    await _startupMigrationsPromise; await _clientsTableMigrationsPromise;
    const [[done]] = await db.query(`SELECT value FROM app_settings WHERE key_name='perm_task_buttons_v1'`);
    if (done) return;
    const [rows] = await db.query(`SELECT id, user_permissions FROM users
      WHERE role IN ('hod','pc','user') AND user_permissions IS NOT NULL AND user_permissions <> ''`);
    let patched = 0;
    for (const r of rows) {
      let up; try { up = JSON.parse(r.user_permissions); } catch { continue; }
      if (!up || !Array.isArray(up.pages)) continue;
      const actions = Array.isArray(up.actions) ? up.actions : [];
      const add = ['create_task', 'create_checklist', 'transfer_task'].filter(k => !actions.includes(k));
      if (!add.length) continue;
      await db.query('UPDATE users SET user_permissions=? WHERE id=?', [JSON.stringify({ pages: up.pages, actions: [...actions, ...add] }), r.id]);
      patched++;
    }
    await db.query(`INSERT INTO app_settings (key_name, value) VALUES ('perm_task_buttons_v1', ?)
      ON DUPLICATE KEY UPDATE value=VALUES(value)`, [`patched ${patched} of ${rows.length} rows`]);
    console.log(`  ✅ Task buttons for everyone — ${patched} saved permission rows updated`);
  } catch (e) { console.log('  ⚠️ Task buttons backfill skipped —', e.code || e.message); }
})();

// One-time: whoever is on cc_viewer_ids keeps Credit Card access through that
// list, but Access Control now reads the cc_view key, so their row would show
// No Access. Adds cc_view to their saved rows (only where the page is still
// there, so a revoke made in the panel stays). Rows with nothing saved are
// left alone. Marker-guarded, outside the migration blocks.
(async () => {
  try {
    await _startupMigrationsPromise; await _clientsTableMigrationsPromise;
    const [[done]] = await db.query(`SELECT value FROM app_settings WHERE key_name='perm_cc_grant_v1'`);
    if (done) return;
    const ids = await readIdSetting('cc_viewer_ids');
    if (!ids.length) return;   // list not seeded yet on this instance; try again next cold start
    let patched = 0;
    for (const id of ids) {
      const [[r]] = await db.query(`SELECT id, role, user_permissions FROM users WHERE id=?`, [id]);
      if (!r || r.role === 'admin' || !r.user_permissions) continue;
      let up; try { up = JSON.parse(r.user_permissions); } catch { continue; }
      if (!up || !Array.isArray(up.pages) || !up.pages.includes('creditcards')) continue;
      const actions = Array.isArray(up.actions) ? up.actions : [];
      if (actions.includes('cc_view')) continue;
      await db.query('UPDATE users SET user_permissions=? WHERE id=?', [JSON.stringify({ pages: up.pages, actions: [...actions, 'cc_view'] }), r.id]);
      patched++;
    }
    await db.query(`INSERT INTO app_settings (key_name, value) VALUES ('perm_cc_grant_v1', ?)
      ON DUPLICATE KEY UPDATE value=VALUES(value)`, [`patched ${patched} of ${ids.length}`]);
  } catch (e) { console.log('  ⚠️ Credit Card grant backfill skipped —', e.code || e.message); }
})();

// ── WhatsApp helper (Waumfy API) ──────────────────────
// Moved off Aumpfy on 2026-08-22, when that key was deactivated. Waumfy differs
// in three ways at once: lowercase `x-api-key`, and a {phone, message} body
// where Aumpfy took {to, text}. Its single endpoint also accepts group ids
// ("120363…@g.us") in `phone`, so the raw sender below shares this URL rather
// than needing a second one.
//
// No hardcoded key fallback on purpose — the previous key shipped in this file,
// which is a good way to get a key deactivated. Set WAUMFY_API_KEY in the env.
const WAUMFY_URL = process.env.WAUMFY_URL || 'https://www.waumfy.com/api/v1/send-message';
const WAUMFY_API_KEY = process.env.WAUMFY_API_KEY || '';

async function sendWhatsApp(phone, text) {
  if (process.env.WA_DISABLED === 'true') {
    console.log(`  🔇 WhatsApp send SKIPPED (WA_DISABLED) → ${phone}: ${text.slice(0, 60)}...`);
    return { ok: true, skipped: true };
  }
  if (!WAUMFY_API_KEY) {
    console.error('  ❌ WhatsApp NOT sent — WAUMFY_API_KEY is unset in this environment');
    return { ok: false, reason: 'WAUMFY_API_KEY not set' };
  }

  if (!phone) return { ok: false, reason: 'no phone' };
  // Strip non-digits, ensure 91 prefix (India)
  let to = String(phone).replace(/\D/g, '');
  if (to.length === 10) to = '91' + to;          // 10-digit → add 91
  else if (to.length === 12 && to.startsWith('91')) {} // already correct
  else if (to.length === 11 && to.startsWith('0')) to = '91' + to.slice(1);
  else return { ok: false, reason: 'invalid phone format' };

  // Cap the provider call at 30s. Without it a stalled Waumfy fetch hangs the
  // whole awaiting request — which is how a cron that sends WhatsApp (e.g. the
  // due-date nudge) would run past Vercel's 60s limit and never respond.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const fetch = global.fetch || (await import('node-fetch')).default;
    const r = await fetch(WAUMFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': WAUMFY_API_KEY },
      body: JSON.stringify({ phone: to, message: text }),
      signal: ctrl.signal
    });
    const data = await r.text();
    if (r.ok) {
      console.log(`  📱 WhatsApp sent → ${to}`);
      return { ok: true, response: data };
    } else {
      console.error(`  ❌ WhatsApp failed (${r.status}): ${data}`);
      return { ok: false, status: r.status, error: data };
    }
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'provider timeout after 30s' : err.message;
    console.error('  ❌ WhatsApp error:', msg);
    return { ok: false, error: msg };
  } finally { clearTimeout(timer); }
}

// Raw send — used for WhatsApp group IDs (e.g. "120363400573269993@g.us")
// No phone formatting, no 91-prefix logic — sends "to" as-is.
async function sendWhatsAppRaw(to, text) {
  if (process.env.WA_DISABLED === 'true') {
    console.log(`  🔇 WhatsApp (raw) send SKIPPED (WA_DISABLED) → ${to}: ${text.slice(0, 60)}...`);
    return { ok: true, skipped: true };
  }
  if (!WAUMFY_API_KEY) {
    console.error('  ❌ WhatsApp (raw) NOT sent — WAUMFY_API_KEY is unset in this environment');
    return { ok: false, reason: 'WAUMFY_API_KEY not set' };
  }

  if (!to) return { ok: false, reason: 'no destination' };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const fetch = global.fetch || (await import('node-fetch')).default;
    const r = await fetch(WAUMFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': WAUMFY_API_KEY },
      body: JSON.stringify({ phone: String(to), message: text }),
      signal: ctrl.signal
    });
    const data = await r.text();
    if (r.ok) {
      console.log(`  📱 WhatsApp (raw) sent → ${to}`);
      return { ok: true, response: data };
    } else {
      console.error(`  ❌ WhatsApp (raw) failed (${r.status}): ${data}`);
      return { ok: false, status: r.status, error: data };
    }
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'provider timeout after 30s' : err.message;
    console.error('  ❌ WhatsApp (raw) error:', msg);
    return { ok: false, error: msg };
  } finally { clearTimeout(timer); }
}

// Test endpoint — visit /api/test-whatsapp?phone=98XXXXXXXX&text=hi to test
app.get('/api/test-whatsapp', requireAuth, requireAdmin, async (req, res) => {
  const result = await sendWhatsApp(req.query.phone, req.query.text || 'Test from E-Marketing Task Manager');
  res.json(result);
});

// ══════════════════════════════════════════════════════
// WhatsApp Bot — Task Delegation Approval Flow
// Bot sends task → pending in tasks → Naman approves/denies via link
// → approved tasks move to delegation_tasks → sender gets WhatsApp notification
// ══════════════════════════════════════════════════════

// Text from a WhatsApp-bot task (its description) is shown on the approve/deny
// result page, which is served from this app's own origin.
function waHtmlText(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// Decide a WhatsApp-bot task exactly once. The status flips first, and only
// from pending — so a double click, a link opened twice, or the link and the
// app racing each other cannot create a second delegation task. Returns the
// delegation task id on approve, 0 on deny, or null when it was already
// decided. If creating the delegation task fails, the claim is undone.
async function waDecideTask(row, action) {
  const [claim] = await db.query(
    `UPDATE tasks SET status=? WHERE id=? AND status='pending'`, [action, row.id]);
  if (!claim.affectedRows) return null;
  if (action !== 'approved') return 0;
  try {
    const [ins] = await db.query(
      `INSERT INTO delegation_tasks
         (description,assigned_to,assigned_by,due_date,status,priority,approval,remarks,client_id,url,awaiting_due_date)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [row.description, row.assigned_to, row.assigned_by, row.due_date,
       'pending', row.priority, 'no', row.remarks, row.client_id, row.url,
       row.due_date ? 0 : 1]
    );
    await db.query(`UPDATE tasks SET approved_task_id=? WHERE id=?`, [ins.insertId, row.id]);
    return ins.insertId;
  } catch (e) {
    await db.query(`UPDATE tasks SET status='pending' WHERE id=?`, [row.id]).catch(() => {});
    throw e;
  }
}

function waDelegationPage(title, message, isSuccess) {
  const color = isSuccess ? '#27ae60' : '#e74c3c';
  const icon  = isSuccess ? '✅' : '❌';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:Arial,sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
  .card{background:#fff;border-radius:16px;padding:48px 40px;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,.1);max-width:400px;width:100%}
  .icon{font-size:56px;margin-bottom:16px}
  h1{color:${color};font-size:22px;margin-bottom:12px}
  p{color:#666;font-size:15px;line-height:1.6}
  .brand{color:#bbb;font-size:12px;margin-top:24px}
</style></head>
<body><div class="card">
  <div class="icon">${icon}</div>
  <h1>${title}</h1>
  <p>${message}</p>
  <p class="brand">E-Marketing Task Manager</p>
</div></body></html>`;
}

// POST /api/wa-bot/task
// Called by the WhatsApp bot when a user delegates a task via voice/text.
// Auth: X-Bot-Key header matching the BOT_API_KEY env var.
//
// There is deliberately no fallback key. The old default sat in the source and
// in git history, so anyone who had seen the code could post tasks under any
// name. With BOT_API_KEY unset the route is closed. (As of 2026-09-24 it is
// unset in production and the route is unused there: production's `tasks`
// table has no approval_token column, so its INSERT could never succeed — the
// live bot flow is the MDO queue, which writes to the table directly.)
app.post('/api/wa-bot/task', async (req, res) => {
  try {
    const expected = Buffer.from(process.env.BOT_API_KEY || '');
    const given = Buffer.from(String(req.headers['x-bot-key'] || req.body.bot_key || ''));
    if (!expected.length || given.length !== expected.length ||
        !require('crypto').timingSafeEqual(given, expected)) {
      return res.status(401).json({ error: 'Invalid bot key' });
    }

    const { description, assigned_to, assigned_by, sender_phone, sender_name, due_date, priority, remarks, client_id, url } = req.body;
    if (!description) return res.status(400).json({ error: 'description is required' });

    const { randomBytes } = require('crypto');
    const token = randomBytes(32).toString('hex');

    const [result] = await db.query(
      `INSERT INTO tasks
         (description,assigned_to,assigned_by,sender_phone,sender_name,due_date,priority,remarks,client_id,url,approval_token)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [description, assigned_to||null, assigned_by||null, sender_phone||null, sender_name||null,
       due_date||null, priority||'low', remarks||'', client_id||null, url||null, token]
    );

    // Look up Naman Gupta's phone from the users table
    const [naman] = await usersForSetting('wa_task_approver_ids', 'id, name, email, notification_email');

    const baseUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');

    const waMsg =
      `📋 *New WhatsApp Task — Approval Required*\n\n` +
      `*Task:* ${description}\n` +
      (due_date    ? `*Due Date:* ${due_date}\n`  : '') +
      (priority    ? `*Priority:* ${priority}\n`  : '') +
      (sender_name ? `*From:* ${sender_name}\n`   : '') +
      (remarks     ? `*Remarks:* ${remarks}\n`    : '') +
      `\n📲 *E-Marketing App* → Approvals → WhatsApp Tasks\n${baseUrl}/app`;

    // Approver notified by email now (was WhatsApp).
    const namanEmail = naman && (naman.notification_email || naman.email);
    if (namanEmail) {
      sendMail(namanEmail, 'New WhatsApp Task — Approval Required', waTextToEmailHtml(waMsg)).catch(e => console.error('approval notify email err:', e.message));
    }

    res.json({ ok: true, id: result.insertId, pending: true });
  } catch (err) {
    console.error('wa-bot/task err:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/wa-delegation/approve/:token — Naman clicks to approve the task
app.get('/api/wa-delegation/approve/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const [[row]] = await db.query(
      `SELECT * FROM tasks WHERE approval_token=? LIMIT 1`, [token]
    );

    if (!row) return res.status(404).send(waDelegationPage('Link Invalid', 'This approval link is invalid or has already expired.', false));
    if (row.status === 'approved') return res.send(waDelegationPage('Already Approved ✅', 'This task was already approved and added to the system.', true));
    if (row.status === 'denied')   return res.send(waDelegationPage('Already Denied', 'This task was already denied.', false));

    // Move task into delegation_tasks — once, even if the link is opened twice at once.
    const created = await waDecideTask(row, 'approved');
    if (created === null) return res.send(waDelegationPage('Already Decided', 'This task was already approved or denied.', true));

    // Notify the sender via WhatsApp
    if (row.sender_phone) {
      const msg = `✅ *Task Approved!*\n\nYour task has been approved and added to the system.\n\n📋 *Task:* ${row.description}` +
        (row.due_date ? `\n📅 *Due Date:* ${row.due_date}` : '');
      notifyBotSender(row.sender_phone, 'Task Approved', msg);
    }

    return res.send(waDelegationPage('Task Approved ✅',
      `Task has been approved and added to the delegation system.<br><br><em>"${waHtmlText(row.description)}"</em>`, true));
  } catch (err) {
    console.error('wa-delegation approve err:', err.message);
    return res.status(500).send(waDelegationPage('Error', 'Something went wrong. Please try again.', false));
  }
});

// GET /api/wa-delegation/deny/:token — Naman clicks to deny the task
app.get('/api/wa-delegation/deny/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const [[row]] = await db.query(
      `SELECT * FROM tasks WHERE approval_token=? LIMIT 1`, [token]
    );

    if (!row) return res.status(404).send(waDelegationPage('Link Invalid', 'This link is invalid or has already expired.', false));
    if (row.status === 'approved') return res.send(waDelegationPage('Already Approved ✅', 'This task was already approved and added to the system.', true));
    if (row.status === 'denied')   return res.send(waDelegationPage('Already Denied', 'This task was already denied.', false));

    if ((await waDecideTask(row, 'denied')) === null) {
      return res.send(waDelegationPage('Already Decided', 'This task was already approved or denied.', false));
    }

    // Notify the sender via WhatsApp
    if (row.sender_phone) {
      const msg = `❌ *Task Not Approved*\n\nYour task was reviewed and was not approved.\n\n📋 *Task:* ${row.description}`;
      notifyBotSender(row.sender_phone, 'Task Not Approved', msg);
    }

    return res.send(waDelegationPage('Task Denied ❌',
      `Task has been denied.<br><br><em>"${waHtmlText(row.description)}"</em>`, false));
  } catch (err) {
    console.error('wa-delegation deny err:', err.message);
    return res.status(500).send(waDelegationPage('Error', 'Something went wrong. Please try again.', false));
  }
});

// ── Web app endpoints for WhatsApp delegation ─────────

// GET /api/wa-delegation — pending tasks for Naman to review in the app
app.get('/api/wa-delegation', requireAuth, async (req, res) => {
  try {
    const me = req.session;
    if (me.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }
    const [rows] = await db.query(
      `SELECT wd.id, wd.description, wd.status, wd.sender_phone, wd.sender_name,
              wd.due_date, wd.priority, wd.remarks, wd.created_at, wd.approval_token,
              wd.assigned_to, wd.assigned_by, wd.client_id, wd.url, wd.approved_task_id,
              u1.name AS assignedToName,
              u2.name AS assignedByName,
              c.name  AS clientName
       FROM tasks wd
       LEFT JOIN users u1 ON wd.assigned_to = u1.id
       LEFT JOIN users u2 ON wd.assigned_by = u2.id
       LEFT JOIN clients c ON wd.client_id  = c.id
       WHERE wd.status = 'pending'
       ORDER BY wd.created_at DESC`
    );
    console.log(`[wa-delegation] found ${rows.length} pending tasks`);
    res.json(rows);
  } catch (err) {
    console.error('[wa-delegation] list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/wa-delegation/count — badge count (pending only)
app.get('/api/wa-delegation/count', requireAuth, async (req, res) => {
  try {
    const me = req.session;
    if (me.role !== 'admin') {
      return res.json({ count: 0 });
    }
    const [[{ cnt }]] = await db.query(
      `SELECT COUNT(*) AS cnt FROM tasks WHERE status='pending'`
    );
    res.json({ count: cnt || 0 });
  } catch (err) { res.json({ count: 0 }); }
});

// PUT /api/wa-delegation/:id — approve or deny from the web app
app.put('/api/wa-delegation/:id', requireAuth, async (req, res) => {
  try {
    const me = req.session;
    if (me.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }
    const { action } = req.body; // 'approved' | 'denied'
    if (!['approved', 'denied'].includes(action)) {
      return res.status(400).json({ error: 'action must be approved or denied' });
    }

    const [[row]] = await db.query(
      `SELECT * FROM tasks WHERE id=? LIMIT 1`, [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.status !== 'pending') return res.status(400).json({ error: `Already ${row.status}` });

    if ((await waDecideTask(row, action)) === null) {
      return res.status(409).json({ error: 'This task was already decided' });
    }
    if (action === 'approved') {
      // Notify the sender
      if (row.sender_phone) {
        const msg = `✅ *Task Approved!*\n\nYour task has been approved and added to the system.\n\n📋 *Task:* ${row.description}` +
          (row.due_date ? `\n📅 *Due Date:* ${row.due_date}` : '');
        notifyBotSender(row.sender_phone, 'Task Approved', msg);
      }
    } else {
      if (row.sender_phone) {
        const msg = `❌ *Task Not Approved*\n\nYour task was reviewed and was not approved.\n\n📋 *Task:* ${row.description}`;
        notifyBotSender(row.sender_phone, 'Task Not Approved', msg);
      }
    }

    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// 📢 DAILY REMINDER — sends list of users who didn't fill today's task
// to a WhatsApp group. Excludes CXO department.
// ══════════════════════════════════════════════════════
// Daily "report not filled" message goes to the management WhatsApp GROUP.
const REMINDER_GROUP_ID = process.env.REMINDER_GROUP_ID || '919602694444-1618492040@g.us';
// Pending Task Summary (delegation / checklist / FMS) goes to this personal WhatsApp NUMBER, not the group.
const PENDING_SUMMARY_PHONE = process.env.PENDING_SUMMARY_PHONE || '9301878061';
const EXCLUDED_DEPARTMENTS = ['CXO']; // case-insensitive match
// The same "report not filled" message, only for one department, goes to that
// department's own group at 7:00 PM IST (cron /api/cron/ba-daily-reminder).
// The 8:00 PM message to the management group still lists everyone, this
// department included.
const DEPT_REMINDER_DEPARTMENT = process.env.DEPT_REMINDER_DEPARTMENT || 'Business Automation';
const DEPT_REMINDER_GROUP_ID = process.env.DEPT_REMINDER_GROUP_ID || '120363429914318374@g.us';

// Reminder destination can be either a WhatsApp group ID (xxx@g.us) or a phone
// number (with/without + and 91). Routes to the right sender automatically.
// `destination` defaults to the management group; the department reminder passes its own.
async function sendToReminderDestination(text, destination = REMINDER_GROUP_ID) {
  const dest = String(destination || '').trim();
  if (!dest) return { ok: false, reason: 'no destination configured' };
  if (dest.includes('@g.us')) return sendWhatsAppRaw(dest, text);
  return sendWhatsApp(dest, text);
}

// force  — an admin chose to send on an off day anyway (manual Send Now only;
//          the cron never passes it).
// dryRun — build the exact message and return it without sending, so the page
//          can show what would go out before the admin decides.
// department — only that department's people are listed (case-insensitive);
// destination — where it goes (default: the management group).
async function buildAndSendReminder({ force = false, dryRun = false, department = null, destination = REMINDER_GROUP_ID } = {}) {
  // Sunday + holidays: don't send anything at all (not even a "holiday" group message).
  const off = await getTodayOffIST();
  if (off.off && !force && !dryRun) return { ok: true, skipped: true, date: off.today, reason: off.reason };
  const today = off.today;
  const holidaysSet = off.holidaysSet || await loadHolidaysSet();
  // isUserOffOn only knows company-wide off days, so on an off day it would
  // drop everyone. When the day itself is off, that check has nothing to add.
  const skipDayOff = off.off;

  // Get all users — excluding CXO department + flagged users (case-insensitive).
  // role='client' users are external client logins, not team members, so they
  // never appear in the daily-report-not-filled list.
  const [users] = await db.query(
    `SELECT id, name, COALESCE(department,'') AS department,
            COALESCE(week_off,'') AS week_off, COALESCE(extra_off,'') AS extra_off,
            COALESCE(exclude_from_reminder,0) AS exclude_from_reminder
     FROM users WHERE role <> 'client' ORDER BY name ASC`
  );

  // Users on approved leave today are excluded from the "report not filed" name list.
  const onLeave = await usersOnLeaveSet(today);

  // Filter out CXO + manually-excluded users + users whose today is week-off/holiday + on-leave
  const eligible = users.filter(u =>
    !EXCLUDED_DEPARTMENTS.some(d => (u.department || '').toLowerCase() === d.toLowerCase()) &&
    (!department || (u.department || '').trim().toLowerCase() === department.trim().toLowerCase()) &&
    !u.exclude_from_reminder &&
    (skipDayOff || !isUserOffOn(u, today, holidaysSet)) &&
    !onLeave.has(u.id)
  );

  if (!eligible.length) {
    return { ok: false, reason: 'No eligible users (everyone is CXO / on leave / off)' };
  }

  // Get IDs of users who already submitted today
  const [filled] = await db.query(
    `SELECT DISTINCT user_id FROM daily_tasks WHERE entry_date = ?`,
    [today]
  );
  const filledSet = new Set(filled.map(r => r.user_id));

  // Names of users who haven't filled yet
  const missingNames = eligible
    .filter(u => !filledSet.has(u.id))
    .map(u => u.name);

  if (!missingNames.length) {
    // Everyone (eligible) has filled — send a "all done" or skip
    const allDoneMsg = `Hello,\n\nGreat news! ✅ Everyone has filled today's Daily Task report.\n\nThanks team!`;
    if (dryRun) return { ok: true, dryRun: true, allDone: true, missingCount: 0, message: allDoneMsg, date: today, offReason: off.off ? off.reason : null };
    const sendRes = await sendToReminderDestination(allDoneMsg, destination);
    return { ok: true, allDone: true, missingCount: 0, send: sendRes, date: today };
  }

  // Build the reminder message
  let message = "Hello,\n\n";
  message += "Today's Daily task report is not filled by :-\n\n";
  message += missingNames.join("\n");
  message += "\n\nPlease update today's report.";

  if (dryRun) return { ok: true, dryRun: true, date: today, missingCount: missingNames.length, missingNames, message, offReason: off.off ? off.reason : null };
  const sendRes = await sendToReminderDestination(message, destination);
  return {
    ok: sendRes.ok,
    date: today,
    missingCount: missingNames.length,
    missingNames,
    eligibleCount: eligible.length,
    send: sendRes
  };
}

// ── Manual trigger (admin button) ────────────────────────
app.post('/api/daily-reminder/send', requireAuth, requireAdmin, async (req, res) => {
  try {
    // group: 'department' sends/previews the department's own reminder instead.
    const dept = req.body?.group === 'department'
      ? { department: DEPT_REMINDER_DEPARTMENT, destination: DEPT_REMINDER_GROUP_ID } : {};
    const result = await buildAndSendReminder({ force: req.body?.force === true, dryRun: req.body?.dryRun === true, ...dept });
    res.json(result);
  } catch (err) {
    console.error('Manual reminder error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// 📊 PENDING TASK SUMMARY — sends THREE separate WhatsApp messages
// to the management group (Delegation / Checklist / FMS), each grouped by user.
// ══════════════════════════════════════════════════════
async function buildPendingSummaryMessages() {
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const today = istNow.toISOString().split('T')[0];
  const fmtIN = d => (d || '').split('-').reverse().join('/');

  // ── DELEGATION ─────────────────────────────────────────
  const [delRows] = await db.query(`
    SELECT t.id, t.description, t.priority,
           DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
           u.name AS doer_name, COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name
    FROM delegation_tasks t
    JOIN users u ON t.assigned_to=u.id
    LEFT JOIN clients c ON t.client_id=c.id
    WHERE t.status='pending'
    ORDER BY u.name, t.due_date ASC`);

  // ── CHECKLIST ──────────────────────────────────────────
  const [chlRows] = await db.query(`
    SELECT t.id, t.description, t.priority,
           DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
           u.name AS doer_name, COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name
    FROM checklist_tasks t
    JOIN users u ON t.assigned_to=u.id
    LEFT JOIN clients c ON t.client_id=c.id
    WHERE t.status='pending' AND t.due_date <= ?
    ORDER BY u.name, t.due_date ASC`, [today]);

  // ── FMS ────────────────────────────────────────────────
  // Reuse the same shape the dashboard endpoint already returns — pending rows
  // come pre-filtered by the planVal/actualVal check there.
  // We'll just call into the existing handler via a direct query against fms_sheets.
  let fmsRows = [];
  try {
    const [allSheets] = await db.query('SELECT * FROM fms_sheets');
    if (allSheets.length) {
      const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']).catch(() => null);
      if (sheetsApi) {
        for (const sheet of allSheets) {
          const [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [sheet.id]);
          if (!steps.length) continue;
          for (const step of steps) {
            const [doers] = await db.query(`SELECT u.id, u.name FROM fms_step_doers fsd JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
            step.doerNames = doers.map(d => d.name).join(', ');
          }
          try {
            const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
            const tabName = sheet.sheet_name || 'Sheet1';
            const headerRowIdx = (sheet.header_row || 1) - 1;
            const showColsByStep = steps.map(s => {
              try { return JSON.parse(s.show_cols || '[]').filter(n => Number.isInteger(n) && n >= 0); }
              catch { return []; }
            });
            const allCols = steps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)])
              .concat(showColsByStep.flat(), [fmsHoldIdx(sheet)]).filter(x => x >= 0);
            if (!allCols.length) continue;
            const maxCol = Math.max(...allCols);
            const range = `${tabName}!A:${idxToCol(maxCol)}`;
            const resp = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range });
            const data = resp.data.values || [];
            const headers = data[headerRowIdx] || [];
            const dataRows = data.slice(headerRowIdx + 1);
            const holdIdx = fmsHoldIdx(sheet);
            const blankClean = v => (v || '').toString().replace(/[\s ​‌‍﻿]+/g, '');
            for (let si = 0; si < steps.length; si++) {
              const step = steps[si];
              const showCols = showColsByStep[si];
              const planIdx = colToIdx(step.plan_col);
              const actualIdx = colToIdx(step.actual_col);
              if (planIdx < 0 || actualIdx < 0) continue;
              dataRows.forEach(row => {
                const planVal = (row[planIdx] || '').toString().trim();
                const actualVal = (row[actualIdx] || '').toString().trim();
                if (!blankClean(planVal) || blankClean(actualVal)) return;
                if (fmsRowOnHold(row, holdIdx)) return; // on hold
                // Pick the "Client Name" header among configured show_cols (case-insensitive).
                let clientName = '';
                for (const ci of showCols) {
                  if (/client/i.test(headers[ci] || '')) { clientName = (row[ci] || '').toString().trim(); break; }
                }
                fmsRows.push({
                  fmsName: sheet.fms_name || sheet.sheet_name,
                  stepName: step.step_name,
                  doer: step.doerNames || '—',
                  planValue: planVal,
                  clientName
                });
              });
            }
          } catch(e) { /* skip sheet on error */ }
        }
      }
    }
  } catch(e) { console.error('FMS summary build err:', e.message); }

  // Render per-type message, grouped by user.
  const groupBy = (rows, key) => rows.reduce((acc, r) => {
    const k = r[key] || '—';
    (acc[k] = acc[k] || []).push(r);
    return acc;
  }, {});

  function delegationMsg() {
    if (!delRows.length) return null;
    const grouped = groupBy(delRows, 'doer_name');
    let out = 'Hello,\n\n*All Delegation Pending Task Summary*\n';
    for (const name of Object.keys(grouped).sort()) {
      out += `\n*${name} - Delegation Pending Task Summary*\n`;
      for (const t of grouped[name]) {
        out += `\nTask ID - ${t.id}`;
        out += `\nTask - ${t.description || '—'}`;
        out += `\nTarget Date - ${t.due_date ? fmtIN(t.due_date) : 'To be set by doer'}`;
        out += `\nPriority - ${(t.priority || 'low').replace(/^./, c => c.toUpperCase())}`;
        out += `\nClient Name - ${t.client_name || '-'}\n`;
      }
    }
    return out.trim();
  }
  function checklistMsg() {
    if (!chlRows.length) return null;
    const grouped = groupBy(chlRows, 'doer_name');
    let out = 'Hello,\n\n*All Checklist Pending Task Summary*\n';
    for (const name of Object.keys(grouped).sort()) {
      out += `\n*${name} - Checklist Pending Task Summary*\n`;
      for (const t of grouped[name]) {
        out += `\nTask ID - ${t.id}`;
        out += `\nTask - ${t.description || '—'}`;
        out += `\nTarget Date - ${fmtIN(t.due_date)}`;
        out += `\nClient Name - ${t.client_name || '-'}\n`;
      }
    }
    return out.trim();
  }
  function fmsMsg() {
    if (!fmsRows.length) return null;
    // Each FMS row's "doer" can be a comma-list — split so each name gets credited.
    const expanded = [];
    for (const r of fmsRows) {
      const names = (r.doer || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!names.length) names.push('—');
      for (const n of names) expanded.push({ ...r, doer: n });
    }
    const grouped = groupBy(expanded, 'doer');
    const label = 'FMS Pending Task Summary';
    let out = `Hello,\n\n*All ${label}*\n`;
    for (const name of Object.keys(grouped).sort()) {
      out += `\n*${name} - ${label}*\n`;
      for (const t of grouped[name]) {
        out += `\nClient Name - ${t.clientName || '-'}`;
        out += `\nAt Step - ${t.stepName || '—'}`;
        out += `\nPlanned - ${t.planValue || '—'}\n`;
      }
    }
    return out.trim();
  }

  return {
    delegation: delegationMsg(),
    checklist:  checklistMsg(),
    fms:        fmsMsg(),
    counts: { delegation: delRows.length, checklist: chlRows.length, fms: fmsRows.length }
  };
}

async function sendPendingSummaryMessages() {
  // Sunday + holidays: no summary messages at all.
  const offCheck = await getTodayOffIST();
  if (offCheck.off) return { ok: true, skipped: true, date: offCheck.today, reason: offCheck.reason };

  const msgs = await buildPendingSummaryMessages();
  // Pending summary goes to the configured PERSONAL WhatsApp number, NOT the
  // daily-reminder group. The group only receives the "report not filled" message.
  const groupResults = {};
  // The fixed recipient now gets the summary on BOTH WhatsApp and email. Its
  // email is PENDING_SUMMARY_EMAIL if set, else resolved from the phone number.
  const summaryEmail = process.env.PENDING_SUMMARY_EMAIL || await emailForPhone(PENDING_SUMMARY_PHONE);
  const summaryTypeLabel = { delegation: 'Delegation', checklist: 'Checklist', fms: 'FMS' };
  for (const type of ['delegation','checklist','fms']) {
    if (!msgs[type]) { groupResults[type] = { skipped: 'no pending tasks' }; continue; }
    const r = await sendWhatsApp(PENDING_SUMMARY_PHONE, msgs[type]);
    groupResults[type] = r;
    if (summaryEmail) await sendMail(summaryEmail, `${summaryTypeLabel[type]} Pending Task Summary`, waTextToEmailHtml(msgs[type])).catch(e => console.error('pending summary email err:', e.message));
    await new Promise(r => setTimeout(r, 1500)); // small spacing so messages stay readable
  }
  // Also EMAIL each user who has the "pending_summary_recipient" access ticked
  // (was a personal WhatsApp DM). The fixed PENDING_SUMMARY_PHONE above stays on
  // WhatsApp; only these opted-in recipients moved to email.
  const [recipients] = await db.query(
    `SELECT id, name, email, notification_email, extra_access FROM users WHERE extra_access IS NOT NULL`
  );
  const targets = recipients.filter(u => parseExtraAccess(u.extra_access).includes('pending_summary_recipient'));
  const typeLabel = { delegation: 'Delegation', checklist: 'Checklist', fms: 'FMS' };
  const dmResults = await Promise.all(targets.map(async u => {
    const email = u.notification_email || u.email;
    const perType = {};
    for (const type of ['delegation','checklist','fms']) {
      if (!msgs[type]) { perType[type] = { skipped: 'no pending tasks' }; continue; }
      if (!email) { perType[type] = { skipped: 'no email' }; continue; }
      perType[type] = await sendMail(email, `${typeLabel[type]} Pending Task Summary`, waTextToEmailHtml(msgs[type]));
    }
    return { userId: u.id, name: u.name, email, perType };
  }));
  return { ok: true, counts: msgs.counts, group: groupResults, dms: dmResults };
}

app.get('/api/pending-summary/preview', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const msgs = await buildPendingSummaryMessages();
    res.json(msgs);
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/pending-summary/send', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const out = await sendPendingSummaryMessages();
    res.json(out);
  } catch (err) {
    console.error('Pending summary send error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Checks the WhatsApp-bot task intake queue (`tasks`) for rows not yet
// flagged purvi_notified, messages Purvi Saini for each, then marks them
// notified. Marks BEFORE sending so a crash mid-loop can't double-send
// on the next run.
async function notifyPurviOfNewMdoTasks() {
  const [purvi] = await usersForSetting('mdo_reviewer_ids', 'id, name, email, notification_email');
  const purviEmail = purvi && (purvi.notification_email || purvi.email);
  if (!purviEmail) return { ok: false, reason: 'no MDO reviewer with an email on file — check app_settings.mdo_reviewer_ids' };

  const [rows] = await db.query(`SELECT * FROM tasks WHERE purvi_notified = 0 OR purvi_notified IS NULL`);
  let sent = 0;
  for (const task of rows) {
    await db.query('UPDATE tasks SET purvi_notified = 1 WHERE id = ?', [task.id]);
    const dueDate = task.target_date || task.due_date;
    const waMsg =
      `🔔 *New Task Delegated via WhatsApp — Needs Your Approval*\n\n` +
      `📋 *Task:* ${task.task_description || task.description || '—'}\n` +
      `🆔 *Task ID:* ${task.task_id || '—'}\n` +
      `🙋 *Assigned By:* ${task.assigned_by || task.assigned_name || '—'}\n` +
      `👤 *Assigned To:* ${task.assigned_to || '—'}\n` +
      `⚡ *Priority:* ${task.priority || '—'}\n` +
      `📅 *Due Date:* ${dueDate ? new Date(dueDate).toLocaleDateString('en-IN') : '—'}\n` +
      `🏢 *Client:* ${task.client_name || '—'}\n\n` +
      `Please review and approve/reject this task in the MDO Approvals dashboard.`;
    await sendMail(purviEmail, 'New WhatsApp Task — Needs Your Approval', waTextToEmailHtml(waMsg)).catch(e => console.error('MDO new-task email err:', e.message));
    sent++;
  }
  return { ok: true, sent };
}

// Cron endpoint — checks for newly delegated WhatsApp-bot tasks and notifies
// Purvi Saini. Wire this up to an external pinger (Vercel Cron is daily-only
// on the Hobby plan; use a frequent external pinger like GitHub Actions for
// near-real-time checks, same as /api/cron/meeting-reminder).
// Protected by CRON_SECRET (Authorization: Bearer ...).
// ── Run each message-sending cron at most once per IST hour ────────────
// A second trigger — Vercel firing twice, an overlapping pinger, a re-run —
// used to post the whole batch again to client groups and inboxes. Before a
// listed job runs, it claims (job, IST date+hour) in cron_runs; a later
// trigger in the same hour gets 200 "skipped" and sends nothing. Twice-a-day
// jobs (pending-summary) fall in different hours, so both still run.
// ?force=1 (manual Send Now) skips the claim. A run that ends in 5xx gives
// its claim back so it can be retried. Any doubt → run, as before.
const CRON_ONCE_PER_HOUR = new Set(['pending-summary', 'pending-reminder', 'daily-reminder', 'celebrations',
  'client-completed-digest', 'handler-leave-notice', 'department-pending-digest', 'client-pending-digest',
  'due-date-reminder', 'leave-tracker-reminder']);
let _cronRunsReady = null;
app.use('/api/cron/', async (req, res, next) => {
  const job = req.path.replace(/^\/+|\/+$/g, '');
  if (!CRON_ONCE_PER_HOUR.has(job) || req.query.force === '1') return next();
  if (!process.env.CRON_SECRET || (req.headers.authorization || '') !== `Bearer ${process.env.CRON_SECRET}`) return next(); // route answers 401
  try {
    if (!_cronRunsReady) _cronRunsReady = db.query(`CREATE TABLE IF NOT EXISTS cron_runs (
      job VARCHAR(64) NOT NULL, slot VARCHAR(16) NOT NULL, ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (job, slot)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(e => { _cronRunsReady = null; throw e; });
    await _cronRunsReady;
    const slot = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 13); // IST 'YYYY-MM-DDTHH'
    const [claim] = await db.query('INSERT IGNORE INTO cron_runs (job, slot) VALUES (?, ?)', [job, slot]);
    if (!claim.affectedRows) {
      console.log(`  ⏭ Cron ${job} already ran for ${slot} IST — skipped`);
      return res.json({ ok: true, skipped: `already ran for ${slot} IST` });
    }
    res.on('finish', () => {
      if (res.statusCode >= 500) db.query('DELETE FROM cron_runs WHERE job=? AND slot=?', [job, slot]).catch(() => {});
    });
  } catch (e) {
    console.error('cron once-per-hour check failed, running anyway:', e.message);
  }
  next();
});

app.get('/api/cron/mdo-new-task-notify', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: mdo-new-task-notify');
    const out = await notifyPurviOfNewMdoTasks();
    res.json(out);
  } catch (err) {
    console.error('Cron mdo-new-task-notify error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Local dev only — Vercel serverless functions don't stay warm between
// requests, so setInterval has no effect there; production relies on the
// cron endpoint above being pinged externally instead.
if (!process.env.VERCEL && !process.env.NOW_REGION) {
  setInterval(() => {
    notifyPurviOfNewMdoTasks().catch(e => console.error('mdo-new-task-notify poll err:', e.message));
  }, 30000);
}

// Cron endpoint — called by Vercel Cron at 10 AM IST (04:30 UTC) and 4 PM IST (10:30 UTC).
// Protected by CRON_SECRET (Authorization: Bearer ...).
app.get('/api/cron/pending-summary', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: pending-summary');
    const out = await sendPendingSummaryMessages();
    res.json(out);
  } catch (err) {
    console.error('Cron pending-summary error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Preview (admin) — see who would get reminded without actually sending ──
app.get('/api/daily-reminder/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    // The preview follows buildAndSendReminder's rules, so it lists exactly
    // who the message will name: it used to skip the leave check and showed
    // people on leave as "will be reminded" although the message left them out.
    const off = await getTodayOffIST();
    const today = off.today;

    // Client logins (role='client') are external accounts — they never fill
    // daily team reports and shouldn't show up in this preview.
    const [users] = await db.query(
      `SELECT id, name, email, COALESCE(department,'') AS department,
              COALESCE(exclude_from_reminder,0) AS exclude_from_reminder
       FROM users WHERE role <> 'client' ORDER BY name ASC`
    );
    const isCxo = u => EXCLUDED_DEPARTMENTS.some(d => (u.department || '').toLowerCase() === d.toLowerCase());
    const eligible = users.filter(u => !isCxo(u) && !u.exclude_from_reminder);
    // Full-day / half-day leave filed for today (pending or approved): the
    // message does not name them, so neither does "will be reminded".
    const onLeave = await usersOnLeaveSet(today);
    const [filled] = await db.query(
      `SELECT DISTINCT user_id FROM daily_tasks WHERE entry_date = ?`, [today]
    );
    const filledSet = new Set(filled.map(r => r.user_id));
    const missing = eligible.filter(u => !filledSet.has(u.id) && !onLeave.has(u.id));
    const onLeaveList = eligible.filter(u => !filledSet.has(u.id) && onLeave.has(u.id));
    const filledList = eligible.filter(u => filledSet.has(u.id));
    // Excluded list — combine CXO + flagged users (deduplicated by id)
    const excludedList = users.filter(u => isCxo(u) || u.exclude_from_reminder)
      .map(u => ({
        ...u,
        reason: isCxo(u) && u.exclude_from_reminder ? 'CXO + Flagged'
              : isCxo(u) ? 'CXO Department'
              : 'Manually Excluded'
      }));

    res.json({
      date: today,
      group_id: REMINDER_GROUP_ID,
      // Sunday, last Saturday or a holiday: the evening message is not sent.
      off_day: off.off ? off.reason : null,
      missing_count: missing.length,
      missing,
      on_leave_count: onLeaveList.length,
      on_leave: onLeaveList,
      filled_count: filledList.length,
      filled: filledList,
      excluded_count: excludedList.length,
      excluded: excludedList
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// 📋 PENDING TASKS REMINDER — 12 PM daily (per-user consolidated WhatsApp)
// Sends each user a single WhatsApp listing ALL their pending tasks
// (delegation + checklist + FMS) due today or earlier.
// ══════════════════════════════════════════════════════

// FMS pending rows (plan filled, actual blank) grouped by doer user-id.
// Same row logic as the management Pending Task Summary, but attributed to each
// step doer's id so individual users (e.g. FMS-only doers) get their own DM.
// Each sheet is fetched once. Rows with a plan-date after `today` are skipped to
// match the "due today or earlier" intent; rows with an unparseable plan-date are
// kept (we can't tell, so we remind).
async function buildFmsPendingByUser(today) {
  const byUser = {};
  try {
    const [allSheets] = await db.query('SELECT * FROM fms_sheets');
    if (!allSheets.length) return byUser;
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']).catch(() => null);
    if (!sheetsApi) return byUser;
    for (const sheet of allSheets) {
      const [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [sheet.id]);
      if (!steps.length) continue;
      for (const step of steps) {
        const [doers] = await db.query(`SELECT u.id, u.name FROM fms_step_doers fsd JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
        step.doers = doers;
      }
      try {
        const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
        const tabName = sheet.sheet_name || 'Sheet1';
        const headerRowIdx = (sheet.header_row || 1) - 1;
        const showColsByStep = steps.map(s => {
          try { return JSON.parse(s.show_cols || '[]').filter(n => Number.isInteger(n) && n >= 0); }
          catch { return []; }
        });
        const allCols = steps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)])
          .concat(showColsByStep.flat(), [fmsHoldIdx(sheet)]).filter(x => x >= 0);
        if (!allCols.length) continue;
        const maxCol = Math.max(...allCols);
        const resp = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range: `${tabName}!A:${idxToCol(maxCol)}` });
        const data = resp.data.values || [];
        const headers = data[headerRowIdx] || [];
        const dataRows = data.slice(headerRowIdx + 1);
        const holdIdx = fmsHoldIdx(sheet);
        const blankClean = v => (v || '').toString().replace(/[\s ​‌‍﻿]+/g, '');
        for (let si = 0; si < steps.length; si++) {
          const step = steps[si];
          if (!step.doers || !step.doers.length) continue;
          const showCols = showColsByStep[si];
          const planIdx = colToIdx(step.plan_col);
          const actualIdx = colToIdx(step.actual_col);
          if (planIdx < 0 || actualIdx < 0) continue;
          dataRows.forEach(row => {
            const planVal = (row[planIdx] || '').toString().trim();
            const actualVal = (row[actualIdx] || '').toString().trim();
            if (!blankClean(planVal) || blankClean(actualVal)) return;
            if (fmsRowOnHold(row, holdIdx)) return; // on hold
            const planDate = parseFmsPlanDate(planVal);
            if (planDate && planDate > today) return; // future-dated → not due yet
            let clientName = '';
            for (const ci of showCols) {
              if (/client/i.test(headers[ci] || '')) { clientName = (row[ci] || '').toString().trim(); break; }
            }
            const entry = {
              type: 'FMS',
              fmsName: sheet.fms_name || sheet.sheet_name,
              stepName: step.step_name,
              clientName,
              planValue: planVal,
              planDate: planDate || '',
              due_date: planDate || ''
            };
            for (const d of step.doers) (byUser[d.id] = byUser[d.id] || []).push({ ...entry });
          });
        }
      } catch (e) { /* skip this sheet on error */ }
    }
  } catch (e) { console.error('FMS per-user pending build err:', e.message); }
  return byUser;
}

async function buildAndSendPendingTasksReminder() {
  // Sunday + holiday guard — no DMs to anyone on those days.
  const offCheck = await getTodayOffIST();
  if (offCheck.off) return { ok: true, sent: 0, skipped: 0, total: 0, reason: offCheck.reason };
  const today = offCheck.today;

  // Fetch pending tasks (due today or earlier) — delegation + checklist
  const [delRows] = await db.query(`
    SELECT t.id, t.description, t.assigned_to, t.priority,
           DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
           u2.name AS assigned_by_name
    FROM delegation_tasks t
    JOIN users u2 ON t.assigned_by = u2.id
    WHERE t.status='pending' AND t.due_date <= ?`, [today]);

  const [chlRows] = await db.query(`
    SELECT t.id, t.description, t.assigned_to, t.priority,
           DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
           u2.name AS assigned_by_name
    FROM checklist_tasks t
    JOIN users u2 ON t.assigned_by = u2.id
    WHERE t.status='pending' AND t.due_date <= ?`, [today]);

  // Group by assigned_to
  const byUser = {};
  for (const r of delRows) {
    if (!byUser[r.assigned_to]) byUser[r.assigned_to] = [];
    byUser[r.assigned_to].push({ ...r, type: 'Delegation' });
  }
  for (const r of chlRows) {
    if (!byUser[r.assigned_to]) byUser[r.assigned_to] = [];
    byUser[r.assigned_to].push({ ...r, type: 'Checklist' });
  }

  // FMS pending rows (plan filled, actual blank) — same per-user DM as del/chl.
  // Pulls in FMS-only doers (e.g. Purvi) who'd otherwise never get a reminder.
  try {
    const fmsByUser = await buildFmsPendingByUser(today);
    for (const uid of Object.keys(fmsByUser)) {
      if (!byUser[uid]) byUser[uid] = [];
      byUser[uid].push(...fmsByUser[uid]);
    }
  } catch (e) { console.error('FMS reminder merge err:', e.message); }

  const userIds = Object.keys(byUser).map(Number);
  if (!userIds.length) {
    return { ok: true, sent: 0, skipped: 0, total: 0, reason: 'No pending tasks for anyone' };
  }

  // Fetch user details (name + phone + off info)
  const [users] = await db.query(
    `SELECT id, name, phone, email, notification_email, COALESCE(department,'') AS department,
            COALESCE(week_off,'') AS week_off, COALESCE(extra_off,'') AS extra_off,
            COALESCE(exclude_from_reminder,0) AS exclude_from_reminder
       FROM users WHERE id IN (${userIds.map(()=>'?').join(',')})`, userIds);
  const userMap = {};
  users.forEach(u => userMap[u.id] = u);

  // Load holidays for off-day check
  const holidaysSet = offCheck.holidaysSet || await loadHolidaysSet();
  // Holiday/Sunday already guarded above. Per-user leave exclusion below.
  const onLeave = await usersOnLeaveSet(today);

  let sent = 0, skipped = 0;
  const skippedDetails = [];

  for (const uid of userIds) {
    const u = userMap[uid];
    if (!u) { skipped++; skippedDetails.push({ id: uid, reason: 'user not found' }); continue; }
    if (u.exclude_from_reminder) { skipped++; skippedDetails.push({ name: u.name, reason: 'manually excluded' }); continue; }
    const uEmail = u.notification_email || u.email;
    if (!uEmail) { skipped++; skippedDetails.push({ name: u.name, reason: 'no email' }); continue; }
    if (onLeave.has(uid)) { skipped++; skippedDetails.push({ name: u.name, reason: 'on approved leave' }); continue; }
    // Skip CXO department
    if (EXCLUDED_DEPARTMENTS.some(d => (u.department || '').toLowerCase() === d.toLowerCase())) {
      skipped++; skippedDetails.push({ name: u.name, reason: 'CXO' }); continue;
    }
    // Skip if today is user's week-off
    if (isUserOffOn(u, today, holidaysSet)) {
      skipped++; skippedDetails.push({ name: u.name, reason: 'week-off' }); continue;
    }

    // Sort tasks: oldest due date first
    const tasks = byUser[uid].sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''));
    const lines = tasks.map((t, i) => {
      if (t.type === 'FMS') {
        const when = t.planDate ? t.planDate.split('-').reverse().join('-') : (t.planValue || '');
        const overdue = t.planDate && t.planDate < today ? ' ⚠️ overdue' : '';
        const client = t.clientName ? ` (${t.clientName})` : '';
        return `${i+1}. ${t.fmsName} — ${t.stepName}${client}\n   📅 ${when}${overdue} · FMS`;
      }
      const dueFmt = (t.due_date || '').split('-').reverse().join('-');
      const overdue = t.due_date && t.due_date < today ? ' ⚠️ overdue' : '';
      return `${i+1}. ${t.description}\n   📅 ${dueFmt}${overdue} · ${t.type}${t.priority && t.priority !== 'low' ? ' · ' + t.priority.toUpperCase() : ''}`;
    }).join('\n\n');

    const taskWord = tasks.length === 1 ? 'task' : 'tasks';
    const msg = `Hello ${u.name || ''},\n\n📋 *You have ${tasks.length} pending ${taskWord}*\n\n${lines}\n\nPlease update status by EOD.\n\n— E-Marketing Task Manager`;

    const ok = await sendMail(uEmail, `You have ${tasks.length} pending ${taskWord}`, waTextToEmailHtml(msg));
    if (ok) sent++; else { skipped++; skippedDetails.push({ name: u.name, reason: 'email send failed' }); }
  }

  return { ok: true, date: today, total: userIds.length, sent, skipped, skippedDetails };
}

// Manual trigger (admin)
app.post('/api/pending-reminder/send', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await buildAndSendPendingTasksReminder();
    res.json(result);
  } catch (err) {
    console.error('Pending reminder error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Cron endpoint — called at 12 PM IST = 6:30 AM UTC
app.get('/api/cron/pending-reminder', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: pending-reminder (12 PM IST)');
    const result = await buildAndSendPendingTasksReminder();
    res.json(result);
  } catch (err) {
    console.error('Cron pending-reminder error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Cron endpoint (called by Vercel Cron at 8:00 PM IST = 2:30 PM UTC) ──
// Protected by CRON_SECRET so random visitors can't trigger it.
app.get('/api/cron/daily-reminder', async (req, res) => {
  // Vercel Cron sends header: authorization: Bearer <CRON_SECRET>
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: daily-reminder');
    const result = await buildAndSendReminder();
    res.json(result);
  } catch (err) {
    console.error('Cron error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 7:00 PM IST: the same reminder for one department, to its own group. Says
// "everyone has filled" when they all have, as the 8:00 PM message does.
app.get('/api/cron/ba-daily-reminder', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: ba-daily-reminder');
    res.json(await buildAndSendReminder({ department: DEPT_REMINDER_DEPARTMENT, destination: DEPT_REMINDER_GROUP_ID }));
  } catch (err) {
    console.error('Cron error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Birthdays & work anniversaries ────────────────────
// Every date comparison stays in SQL on purpose. This database runs on IST, so
// CURDATE() is already the local date — reading a DATE column into a JS Date and
// formatting it shifts it back through UTC and wishes the whole company a day
// early. That is not hypothetical; the first draft of this query did exactly it.
//
// The '02-29' clause is for the one person born on a leap day. In a non-leap
// year that date never arrives, so the wish falls to the 28th. The leap-year
// test inside the same clause is what stops a double wish in a year that DOES
// have a 29th — without it they would be greeted on both days.
const CELEBRATIONS_SQL = `
  SELECT name, 'birthday' AS kind, 0 AS years
    FROM users
   WHERE role <> 'client' AND birthday IS NOT NULL
     AND ( DATE_FORMAT(birthday,'%m-%d') = DATE_FORMAT(CURDATE(),'%m-%d')
        OR ( DATE_FORMAT(birthday,'%m-%d') = '02-29'
             AND DATE_FORMAT(CURDATE(),'%m-%d') = '02-28'
             AND DAY(LAST_DAY(CONCAT(YEAR(CURDATE()),'-02-01'))) = 28 ) )
  UNION ALL
  SELECT name, 'anniversary' AS kind, TIMESTAMPDIFF(YEAR, joining_date, CURDATE()) AS years
    FROM users
   WHERE role <> 'client' AND joining_date IS NOT NULL
     AND DATE_FORMAT(joining_date,'%m-%d') = DATE_FORMAT(CURDATE(),'%m-%d')
     AND TIMESTAMPDIFF(YEAR, joining_date, CURDATE()) >= 1
   ORDER BY kind, name`;

// "A" / "A and B" / "A, B and C"
function joinNames(names) {
  if (names.length <= 1) return names[0] || '';
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

async function sendCelebrationMessages() {
  const [rows] = await db.query(CELEBRATIONS_SQL);
  const birthdays     = rows.filter(r => r.kind === 'birthday').map(r => r.name);
  const anniversaries = rows.filter(r => r.kind === 'anniversary');
  if (!birthdays.length && !anniversaries.length) return { ok: true, sent: 0, quiet: true };

  const messages = [];
  if (birthdays.length) {
    const you = birthdays.length === 1 ? 'you' : birthdays.length === 2 ? 'you both' : 'you all';
    messages.push(`Happy birthday, ${joinNames(birthdays)}! 🎉\n`
      + `Wishing ${you} a wonderful year ahead — have a great day!`);
  }
  // Anniversaries go one message per person. Folding them together produces
  // "Today marks 5 years and 1 year with e-marketing", which stops making sense
  // the moment the numbers differ — and they almost always do.
  for (const a of anniversaries) {
    messages.push(`Congratulations, ${a.name}! 🎊\n`
      + `Today marks ${a.years} year${a.years === 1 ? '' : 's'} with e-marketing`
      + ` — thank you for everything you bring to the team.`);
  }

  // Sequential, not Promise.all: the provider rate-limits and spaces sends out
  // anyway, and sending in order keeps the birthday message first in the group.
  const results = [];
  for (const text of messages) results.push(await sendToReminderDestination(text));

  return {
    ok: true,
    sent: messages.length,
    birthdays,
    anniversaries: anniversaries.map(a => `${a.name} (${a.years}y)`),
    results
  };
}

app.get('/api/cron/celebrations', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: celebrations');
    res.json(await sendCelebrationMessages());
  } catch (err) {
    console.error('Cron celebrations error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Holiday notice ────────────────────────────────────
// Goes out at noon IST the day before a holiday, to the same team group as the
// daily reminder.
//
// A "run" is built ONLY from dates in the holidays table. Sundays and the
// monthly last Saturday are deliberately not folded in, even though they are
// off days: the team already knows about those, and counting them turned the
// single Raksha Bandhan notice into a three-day one nobody asked for. The one
// place the full off-day rules DO apply is the resume date below, where the
// message makes a factual claim about when work restarts.
//
// Sent only when tomorrow starts a run — if today is a holiday too, the notice
// for this run already went out, so a four-day Diwali produces one message
// rather than four.
// Holds the start date of the run whose notice has already gone out.
const HOLIDAY_NOTICE_KEY = 'holiday_notice_sent_run';

async function sendHolidayNotice() {
  const [[{ today, tomorrow }]] = await db.query(
    `SELECT DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS today,
            DATE_FORMAT(CURDATE() + INTERVAL 1 DAY,'%Y-%m-%d') AS tomorrow`);
  // A month ahead is plenty to walk a run without a second query.
  const [rows] = await db.query(
    `SELECT DATE_FORMAT(holiday_date,'%Y-%m-%d') AS d, name
       FROM holidays
      WHERE holiday_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 30 DAY
      ORDER BY holiday_date`);

  const byDate = new Map(rows.map(r => [r.d, r.name]));
  if (!byDate.has(tomorrow)) return { ok: true, sent: 0, quiet: true, reason: 'tomorrow is not a holiday' };
  if (byDate.has(today))     return { ok: true, sent: 0, quiet: true, reason: 'already inside a holiday run' };

  // Built from a UTC midnight so the arithmetic never crosses a DST or local
  // offset — these are plain calendar dates, not moments in time.
  const shift = (s, n) => {
    const d = new Date(s + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const run = [tomorrow];
  while (byDate.has(shift(run[run.length - 1], 1))) run.push(shift(run[run.length - 1], 1));

  // First working day after the run. Skips Sundays, the monthly last Saturday
  // and any further holiday — writing "we resume the next day" without this
  // would have been wrong the moment a run ended on a Saturday.
  let resume = shift(run[run.length - 1], 1);
  for (let i = 0; i < 14; i++) {
    const dow = new Date(resume + 'T00:00:00Z').getUTCDay();
    if (dow !== 0 && !isLastSaturdayOfMonth(resume) && !byDate.has(resume)) break;
    resume = shift(resume, 1);
  }

  const fmt = s => new Date(s + 'T00:00:00Z')
    .toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
  const uniq = [...new Set(run.map(d => byDate.get(d)))];
  const names = uniq.length === 1 ? uniq[0]
    : uniq.slice(0, -1).join(', ') + ' and ' + uniq[uniq.length - 1];

  const text = run.length === 1
    ? `Hello Team,\nTomorrow, ${fmt(run[0])}, is a holiday for ${names}\nThe office will remain closed.`
    : `Hello Team,\nThe office will remain closed from ${fmt(run[0])} to ${fmt(run[run.length - 1])} for ${names}\n`
      + `We resume on ${fmt(resume)}.`;

  // One notice per run, even if this is invoked twice. Vercel's Hobby plan does
  // not fire crons at an exact minute, so a notice that has to go out on a
  // particular day sometimes gets triggered by hand as well — and without this
  // the group would receive the same message twice.
  //
  // The claim is an UPDATE rather than a read-then-write: a single UPDATE is
  // atomic, so if the cron and a manual call land together exactly one of them
  // sees affectedRows = 1 and sends. A read-then-write would let both through.
  await db.query(`INSERT IGNORE INTO app_settings (key_name, value) VALUES (?, '')`, [HOLIDAY_NOTICE_KEY]);
  const [claim] = await db.query(
    `UPDATE app_settings SET value=? WHERE key_name=? AND value<>?`,
    [run[0], HOLIDAY_NOTICE_KEY, run[0]]);
  if (!claim.affectedRows) {
    return { ok: true, sent: 0, quiet: true, reason: 'notice for this run already sent' };
  }

  const result = await sendToReminderDestination(text);
  // Release the claim if the send failed, or a provider hiccup would silently
  // cost the team the whole notice — the holiday is tomorrow, there is no
  // second chance later in the week.
  if (!result || result.ok === false) {
    await db.query(`UPDATE app_settings SET value='' WHERE key_name=? AND value=?`, [HOLIDAY_NOTICE_KEY, run[0]]);
    return { ok: false, sent: 0, days: run.length, error: (result && result.error) || 'send failed', result };
  }
  return { ok: true, sent: 1, days: run.length, resume, holidays: run.map(d => `${d} ${byDate.get(d)}`), result };
}

app.get('/api/cron/holiday-notice', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: holiday-notice');
    res.json(await sendHolidayNotice());
  } catch (err) {
    console.error('Cron holiday-notice error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── 10-min pre-meeting reminder. Hit by an external cron (GitHub Actions, 5-min
// schedule) since the Vercel Hobby plan only allows daily crons. ──
async function sendMeetingReminders() {
  // External cron fires every 5 min, so the window is widened (6-14 min) to
  // guarantee each meeting is caught at least once. reminder_sent flag stops
  // duplicate sends within the window.
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const today = istNow.toISOString().split('T')[0];
  // Sunday + last-Saturday-of-month are off days — no meeting reminders.
  if (istNow.getUTCDay() === 0 || isLastSaturdayOfMonth(today)) return { ok: true, skipped: 'off day' };
  const totalNow = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  const minLow  = totalNow + 6, minHigh = totalNow + 14;
  if (minHigh > 24 * 60) return { ok: true, skipped: 'late-night window' };
  const lowH = String(Math.floor(minLow / 60)).padStart(2,'0') + ':' + String(minLow % 60).padStart(2,'0') + ':00';
  const highH = String(Math.floor(minHigh / 60)).padStart(2,'0') + ':' + String(minHigh % 60).padStart(2,'0') + ':00';
  const [due] = await db.query(
    `SELECT id FROM meetings
     WHERE status='scheduled' AND reminder_sent=0
       AND meeting_date=? AND start_time BETWEEN ? AND ?`,
    [today, lowH, highH]);
  if (!due.length) return { ok: true, fired: 0 };
  let fired = 0;
  for (const m of due) {
    // Mark first so concurrent crons don't double-send, then notify.
    await db.query('UPDATE meetings SET reminder_sent=1 WHERE id=? AND reminder_sent=0', [m.id]);
    await sendMeetingNotification(m.id, 'reminder').catch(e => console.error('meet reminder err:', e.message));
    fired++;
  }
  return { ok: true, fired, window: `${lowH}-${highH} IST` };
}

app.get('/api/cron/meeting-reminder', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    const r = await sendMeetingReminders();
    res.json(r);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Due-date nudge ───────────────────────────────────────────────────
// A client-delegated task lands on the handler with no due date (the client
// never sets one), so until the handler fills it in the client sees no
// deadline at all. This nudges every handler who still owes one.
//
// Batched to ONE message per handler, however many tasks they owe — a handler
// with five of them should get one nudge, not five. The 4-hourly cadence comes
// from whatever pings the endpoint below; this function only answers "who is
// owed a nudge right now", so it is safe to call more often (it will just send
// again, which is the intended behaviour until the date is set).
//
// Deliberately runs around the clock, on the user's instruction: the nudge is
// meant to keep arriving until the handler fills the date in, night included.
async function remindHandlersOfMissingDueDates({ force = false } = {}) {
  // Office hours only — 9:30 AM to 6:00 PM IST. The 4-hourly cron still fires
  // round the clock, but the nudge is held outside these hours so handlers are
  // not chased at night. With the current schedule that lands the reminder at
  // ~9:30, 13:30 and 17:30 IST. ?force=1 bypasses this for manual testing.
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const mins = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  if (!force && (mins < 9 * 60 + 30 || mins >= 18 * 60)) {
    return { ok: true, skipped: 'outside office hours (09:30-18:00 IST)', sent: 0 };
  }
  // Only tasks a CLIENT delegated. A client login is role='client'; the
  // client_id back-link is checked too, matching how assignerIsClient is
  // decided in PUT /api/tasks/:id/status.
  const [rows] = await db.query(
    `SELECT t.id, t.description, t.assigned_to,
            TIMESTAMPDIFF(HOUR, t.created_at, NOW()) AS waiting_hrs,
            COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name,
            d.name AS handler_name, d.phone AS handler_phone
       FROM delegation_tasks t
       JOIN users a ON t.assigned_by = a.id
       JOIN users d ON t.assigned_to = d.id
       LEFT JOIN clients c ON t.client_id = c.id
      WHERE t.awaiting_due_date = 1
        -- The flag alone is not proof the date is missing. Edit used to write a
        -- date without clearing it, so rows exist right now that carry a real
        -- deadline and a stale 1, and they have been nudged every four hours
        -- ever since. Asking the question the message actually asks — is there
        -- a date? — stops those immediately, with no data migration, and keeps
        -- the cron honest if anything else ever forgets the flag again.
        AND t.due_date IS NULL
        -- 'hold' as well as 'completed': a parked task has no date by
        -- definition and would otherwise be nudged every four hours forever.
        AND t.status NOT IN ('completed','hold')
        AND (a.role = 'client' OR a.client_id IS NOT NULL)
      ORDER BY t.assigned_to ASC, t.created_at ASC`);

  const byHandler = new Map();
  for (const r of rows) {
    if (!byHandler.has(r.assigned_to)) byHandler.set(r.assigned_to, []);
    byHandler.get(r.assigned_to).push(r);
  }

  let sent = 0, noEmail = 0;
  for (const tasks of byHandler.values()) {
    const h = tasks[0];
    // Now emails the handler (was WhatsApp) — resolved by their user id.
    const ok = await emailUserWaText(h.assigned_to, 'Due date pending on client tasks', dueDateNudgeMessage(h.handler_name, tasks))
      .catch(e => { console.error('due-date nudge email err:', e.message); return false; });
    if (ok) sent++; else noEmail++;
  }
  return { ok: true, sent, handlers: byHandler.size, tasks: rows.length, noEmail };
}

// Kept separate so the wording can be reviewed without reading the query.
function dueDateNudgeMessage(handlerName, tasks) {
  const n = tasks.length;
  const list = tasks.map((t, i) => {
    const hrs = Number(t.waiting_hrs) || 0;
    const waited = hrs < 1 ? 'waiting under an hour' : `waiting ${hrs} hr${hrs === 1 ? '' : 's'}`;
    return `${i + 1}. *${t.client_name || 'Client'}* — ${t.description}\n   _${waited}_`;
  }).join('\n');
  return `Hello ${handlerName || ''},\n\n` +
    `🗓 *Due Date Pending*\n\n` +
    `*${n} client task${n === 1 ? '' : 's'}* ${n === 1 ? 'is' : 'are'} waiting for you to set a due date:\n\n` +
    `${list}\n\n` +
    `The client cannot see any deadline until you set one.\n\n` +
    `— E-Marketing Task Manager`;
}

// ── Client pending-task digest ───────────────────────────────────────
// Sends each client's own WhatsApp group a list of the tasks they delegated
// that are still open — old ones included, oldest first, so a task sitting
// since the 13th is visible next to today's.
//
// One message PER HANDLER, not per client: a client with three handlers gets
// three messages, each addressed to that handler and listing only their tasks.
//
// A client with no whatsapp_group_id is skipped entirely. There is a shared
// "all clients" group in this app (MEETING_CLIENT_GROUP_ID) and it must never
// be used as a fallback here — every other client can read it.
//
// Monday-Friday only, and nothing at all goes out when nothing is pending —
// both on the user's instruction. The day check lives here rather than only in
// the schedule so any trigger respects it; pass ?force=1 to test on a weekend.
async function sendClientPendingDigests({ force = false } = {}) {
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const day = istNow.getUTCDay();  // 0 Sun … 6 Sat
  if (!force && (day === 0 || day === 6)) {
    return { ok: true, skipped: 'weekend', sent: 0 };
  }
  const [rows] = await db.query(
    `SELECT t.id, t.description, t.assigned_to,
            DATE_FORMAT(t.created_at,'%d-%m-%Y') AS given_on,
            DATEDIFF(CURDATE(), DATE(t.created_at)) AS days_pending,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            d.name AS handler_name
       FROM delegation_tasks t
       JOIN users a   ON t.assigned_by = a.id
       JOIN users d   ON t.assigned_to = d.id
       JOIN clients c ON t.client_id   = c.id
      WHERE t.status IN ('pending','revised')
        AND (a.role = 'client' OR a.client_id IS NOT NULL)
        AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''
      ORDER BY c.name ASC, d.name ASC, t.created_at ASC`);

  // The other direction: what the CLIENT still owes us. Only rows whose
  // deadline has actually passed — a task due tomorrow is not "not done".
  // due_time is honoured when set, so a 2:30 PM deadline counts from 2:30 PM.
  const [owed] = await db.query(
    `SELECT t.id, t.description, t.remarks, t.assigned_by AS handler_id,
            DATE_FORMAT(t.due_date,'%d-%m-%Y') AS due_on,
            TIME_FORMAT(t.due_time,'%H:%i') AS due_time,
            DATEDIFF(CURDATE(), t.due_date) AS days_over,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            h.name AS handler_name
       FROM delegation_tasks t
       JOIN users d   ON t.assigned_to = d.id
       JOIN users h   ON t.assigned_by = h.id
       JOIN clients c ON t.client_id   = c.id
      WHERE t.status IN ('pending','revised')
        AND d.role = 'client'
        AND t.due_date IS NOT NULL
        AND (t.due_date < CURDATE()
             OR (t.due_date = CURDATE() AND t.due_time IS NOT NULL AND t.due_time < CURTIME()))
        AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''
      ORDER BY c.name ASC, h.name ASC, t.due_date ASC`);

  // What handlers have recorded as still needed FROM the client on their own
  // open tasks. Listed as soon as it is written, not only once late — it is a
  // request, not a complaint; the overdue marker gets added when the moment passes.
  const [asks] = await db.query(
    `SELECT t.id, t.client_ask, t.description AS parent_desc, t.assigned_to AS handler_id,
            DATE_FORMAT(t.client_ask_by,'%d-%m-%Y') AS by_date,
            TIME_FORMAT(t.client_ask_by,'%H:%i') AS by_time,
            (t.client_ask_by < NOW()) AS is_late,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            d.name AS handler_name
       FROM delegation_tasks t
       JOIN users d   ON t.assigned_to = d.id
       JOIN clients c ON t.client_id   = c.id
      -- A held task must not chase the client for anything: they are the ones
      -- who called the work off.
      WHERE t.status NOT IN ('completed','hold')
        AND t.client_ask IS NOT NULL AND t.client_ask <> ''
        AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''
      ORDER BY c.name ASC, d.name ASC, t.client_ask_by ASC`);

  // Sub-tasks the handler has flagged. These carry no date of their own — the
  // remark IS the signal, so any sub-task with one and still open is listed.
  const [stuckSubs] = await db.query(
    `SELECT s.id, s.description, s.remarks, t.description AS parent_desc,
            t.assigned_to AS handler_id,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            d.name AS handler_name
       FROM task_subtasks s
       JOIN delegation_tasks t ON s.task_id     = t.id
       JOIN users d            ON t.assigned_to = d.id
       JOIN clients c          ON t.client_id   = c.id
      WHERE s.status <> 'completed'
        AND s.remarks IS NOT NULL AND s.remarks <> ''
        AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''
      ORDER BY c.name ASC, d.name ASC, s.created_at ASC`);

  // Bucket by client+handler — that pair is one message.
  const buckets = new Map();
  const bucketOf = (clientId, handlerId, seed) => {
    const key = `${clientId}|${handlerId}`;
    if (!buckets.has(key)) buckets.set(key, { head: seed, tasks: [], owed: [], asks: [], subs: [] });
    return buckets.get(key);
  };
  for (const r of rows)       bucketOf(r.client_id, r.assigned_to, r).tasks.push(r);
  // Owed tasks hang off the handler who asked for them, not the client doing them.
  for (const r of owed)       bucketOf(r.client_id, r.handler_id, r).owed.push(r);
  for (const r of asks)       bucketOf(r.client_id, r.handler_id, r).asks.push(r);
  for (const r of stuckSubs)  bucketOf(r.client_id, r.handler_id, r).subs.push(r);

  // Nothing pending anywhere → stay silent, rather than sending "0 tasks".
  if (!buckets.size) return { ok: true, sent: 0, tasks: 0, quiet: 'nothing pending' };

  let sent = 0;
  for (const b of buckets.values()) {
    await sendWhatsAppRaw(b.head.group_id, clientPendingDigestMessage(b))
      .catch(e => console.error('WA client digest err:', e.message));
    sent++;
  }
  return { ok: true, sent, pairs: buckets.size, tasks: rows.length, owed: owed.length,
           asks: asks.length, flaggedSubtasks: stuckSubs.length };
}

// Kept separate so the wording can be reviewed without reading the query.
function clientPendingDigestMessage({ head, tasks, owed, asks, subs }) {
  // Second half of the message: what the CLIENT owes us. Overdue tasks carry
  // the handler's remark when one was written; flagged sub-tasks are listed by
  // their remark, since they have no deadline of their own.
  let tail = '';
  if (owed.length || asks.length || subs.length) {
    const lines = [];
    owed.forEach((t, i) => {
      const d = Number(t.days_over) || 0;
      const late = d <= 0 ? 'due today' : `${d} day${d === 1 ? '' : 's'} overdue`;
      const due = `due ${t.due_on}${t.due_time ? ` · ${fmtClock(t.due_time)}` : ''} IST · ${late}`;
      lines.push(`${i + 1}. ${t.description}\n   _${due}_` + (t.remarks ? `\n   _"${t.remarks}"_` : ''));
    });
    asks.forEach(a => {
      lines.push(`• "${a.client_ask}"\n   _for "${a.parent_desc}"_\n   ` +
        `_needed by ${a.by_date} · ${fmtClock(a.by_time)} IST${Number(a.is_late) ? ' · overdue' : ''}_`);
    });
    subs.forEach(s => {
      lines.push(`• ${s.description}\n   _under "${s.parent_desc}"_\n   _"${s.remarks}"_`);
    });
    tail = `\n⚠️ *Task not done by client*\n\n${lines.join('\n')}\n`;
  }

  const n = tasks.length;
  // A client can owe us things while owing no open asks of their own, in which
  // case the message is only the warning half.
  if (!n) return `Hello ${head.handler_name || ''},\n${tail}\n— E-Marketing Task Manager`;

  const list = tasks.map((t, i) => {
    const d = Number(t.days_pending) || 0;
    const age = d === 0 ? 'today' : `${d} day${d === 1 ? '' : 's'} pending`;
    // No handler name per line — the whole message is addressed to one handler,
    // so repeating it on every task just adds noise.
    return `${i + 1}. ${t.description}\n   _given ${t.given_on} · ${age}_`;
  }).join('\n');
  // No client name in the heading: this lands in that client's own group, so
  // telling them who they are is noise. It would only earn its place if the
  // message went to the handler personally, where the client is the context.
  return `Hello ${head.handler_name || ''},\n\n` +
    `📋 *Pending Tasks*\n\n` +
    `*${n} task${n === 1 ? '' : 's'}* ${n === 1 ? 'is' : 'are'} still open with us:\n\n` +
    `${list}\n` +
    tail +
    `\n— E-Marketing Task Manager`;
}

// "14:30" → "02:30 PM". Input is always the server's TIME_FORMAT '%H:%i'.
function fmtClock(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const period = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}

// ── Client "completed today" digest ──────────────────────────────────
// The other side of the pending digest: at the end of the day, tell each
// client's group what actually got finished for them, credited to the handler
// who did it. Silent on days nothing was finished, so it never becomes noise —
// which is also why it runs every day, weekends included.
//
// Sub-tasks are reported ONLY when their parent task is still open. Completing
// a task already requires every sub-task to be done (see the guard in
// PUT /api/tasks/:id/status), so a closed task's sub-tasks are implied — listing
// both would report the same work twice. A sub-task under an open task is the
// case worth telling the client about: the job is not finished, but this piece is.
async function sendClientCompletedDigests() {
  const scope = `AND (a.role = 'client' OR a.client_id IS NOT NULL)
                 AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''`;

  const [tasks] = await db.query(
    `SELECT t.id, t.description, t.assigned_to,
            DATE_FORMAT(t.created_at,'%d-%m-%Y') AS given_on,
            DATEDIFF(DATE(t.completed_at), DATE(t.created_at)) AS took_days,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            d.name AS handler_name
       FROM delegation_tasks t
       JOIN users a   ON t.assigned_by = a.id
       JOIN users d   ON t.assigned_to = d.id
       JOIN clients c ON t.client_id   = c.id
      WHERE t.status = 'completed' AND DATE(t.completed_at) = CURDATE() ${scope}
      ORDER BY c.name ASC, d.name ASC, t.completed_at ASC`);

  const [subs] = await db.query(
    `SELECT s.id, s.description, t.description AS parent_desc, t.assigned_to,
            c.id AS client_id, c.name AS client_name, c.whatsapp_group_id AS group_id,
            d.name AS handler_name
       FROM task_subtasks s
       JOIN delegation_tasks t ON s.task_id     = t.id
       JOIN users a            ON t.assigned_by = a.id
       JOIN users d            ON t.assigned_to = d.id
       JOIN clients c          ON t.client_id   = c.id
      WHERE s.status = 'completed' AND DATE(s.completed_at) = CURDATE()
        -- Sub-task progress under a PARKED parent is not news for the client.
        AND t.status NOT IN ('completed','hold') ${scope}
      ORDER BY c.name ASC, d.name ASC, s.completed_at ASC`);

  // Bucket both lists by client+handler — that pair is one message.
  const buckets = new Map();
  const bucket = (r) => {
    const key = `${r.client_id}|${r.assigned_to}`;
    if (!buckets.has(key)) buckets.set(key, { head: r, tasks: [], subs: [] });
    return buckets.get(key);
  };
  for (const t of tasks) bucket(t).tasks.push(t);
  for (const s of subs)  bucket(s).subs.push(s);

  if (!buckets.size) return { ok: true, sent: 0, tasks: 0, subtasks: 0, quiet: 'nothing completed today' };

  let sent = 0;
  for (const b of buckets.values()) {
    await sendWhatsAppRaw(b.head.group_id, clientCompletedDigestMessage(b))
      .catch(e => console.error('WA completed digest err:', e.message));
    sent++;
  }
  return { ok: true, sent, pairs: buckets.size, tasks: tasks.length, subtasks: subs.length };
}

// Kept separate so the wording can be reviewed without reading the queries.
function clientCompletedDigestMessage({ head, tasks, subs }) {
  // No client name anywhere: this lands in that client's own group.
  let msg = `✅ *Completed Today*\n\n`;
  if (tasks.length) {
    const list = tasks.map((t, i) => {
      const d = Number(t.took_days) || 0;
      const took = d === 0 ? 'same day' : `took ${d} day${d === 1 ? '' : 's'}`;
      return `${i + 1}. ${t.description}\n   _given ${t.given_on} · ${took}_`;
    }).join('\n');
    msg += `*${tasks.length} task${tasks.length === 1 ? '' : 's'}* done by ${head.handler_name}:\n\n${list}\n\n`;
  }
  if (subs.length) {
    const list = subs.map(s => `• ${s.description}\n   _under "${s.parent_desc}"_`).join('\n');
    // When nothing else was closed, this section carries the handler's name.
    msg += tasks.length
      ? `🧩 *Also progressed:*\n\n${list}\n\n`
      : `🧩 *Progressed by ${head.handler_name}:*\n\n${list}\n\n`;
  }
  return msg + `— E-Marketing Task Manager`;
}

app.get('/api/cron/client-completed-digest', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: client-completed-digest');
    res.json(await sendClientCompletedDigests());
  } catch (err) {
    console.error('Cron client-completed-digest error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Handler-on-leave notice ──────────────────────────────────────────
// On each day a handler is on approved full-day leave, their clients' groups
// are told, and that day's tasks are pushed to the handler's next working day.
// Scattered leave (18th, 20th, 22nd…) is handled a date at a time: each is its
// own notice, and the push skips the handler's other leave days.
//
// Only the due DATE moves — the task stays with the same handler, and its
// status is left alone so this never shows up as a "revised" against them.
async function sendHandlerLeaveNotices({ force = false } = {}) {
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const today = istNow.toISOString().split('T')[0];
  if (!force && isLastSaturdayOfMonth(today)) return { ok: true, skipped: 'off day', sent: 0 };

  // Candidates: anyone whose approved full-day leave window covers today. The
  // window can be wider than the actual days when dates_json is used, so each
  // one is expanded and re-checked below.
  const [cands] = await db.query(
    `SELECT DISTINCT lr.user_id, u.name, u.week_off, u.extra_off
       FROM leave_requests lr JOIN users u ON lr.user_id = u.id
      WHERE lr.status='approved' AND lr.leave_type='full_day'
        AND lr.from_date <= ? AND lr.to_date >= ?`, [today, today]);
  if (!cands.length) return { ok: true, sent: 0, quiet: 'nobody on approved leave today' };

  const holidaysSet = await loadHolidaysSet();
  let sent = 0, moved = 0, handlers = 0;

  for (const h of cands) {
    // A week back as well as ahead, so today can be placed within its block.
    const leaveDates = await approvedLeaveDates(h.user_id, _addDays(today, -7), _addDays(today, 60));
    if (!leaveDates.has(today)) continue;   // window covered today, the actual days did not
    handlers++;
    const backOn = nextWorkingDayOffLeave(h, today, holidaysSet, leaveDates);
    // "Back on" earns its place only for a run of consecutive days, where the
    // client genuinely does not know when the handler returns. On an isolated
    // day it says nothing they cannot work out, so it is left off.
    const inBlock = leaveDates.has(_addDays(today, 1)) || leaveDates.has(_addDays(today, -1));

    // Push today's tasks, remembering which client each belonged to so the
    // message only claims a move for the client it actually affected.
    const [due] = await db.query(
      `SELECT id, client_id FROM delegation_tasks
        WHERE assigned_to=? AND status IN ('pending','revised') AND due_date=?`, [h.user_id, today]);
    const movedPerClient = new Map();
    for (const t of due) {
      await db.query('UPDATE delegation_tasks SET due_date=? WHERE id=?', [backOn, t.id]);
      logTaskActivity({ taskId: t.id, field: 'due_date', oldValue: today, newValue: backOn,
        source: 'handler-leave', note: `${h.name || 'handler'} on leave` });
      moved++;
      if (t.client_id) movedPerClient.set(t.client_id, (movedPerClient.get(t.client_id) || 0) + 1);
    }

    // Every client this person handles, primary or secondary, that has a group.
    const [clients] = await db.query(
      `SELECT DISTINCT c.id, c.whatsapp_group_id AS g
         FROM clients c
         LEFT JOIN client_handlers ch ON ch.client_id = c.id
        WHERE (c.handler_id=? OR ch.user_id=?)
          AND c.whatsapp_group_id IS NOT NULL AND c.whatsapp_group_id <> ''`,
      [h.user_id, h.user_id]);

    for (const c of clients) {
      await sendWhatsAppRaw(c.g, handlerLeaveMessage(h.name, today, backOn, movedPerClient.get(c.id) || 0, inBlock))
        .catch(e => console.error('WA leave notice err:', e.message));
      sent++;
    }
  }
  return { ok: true, sent, handlers, tasksMoved: moved };
}

function handlerLeaveMessage(name, todayYmd, backOnYmd, movedCount, inBlock) {
  const d = s => s.split('-').reverse().join('-');
  return `📢 *Handler on Leave*\n\n` +
    `*${name}* is on leave today (${d(todayYmd)}).\n\n` +
    (inBlock ? `*Back on:* ${d(backOnYmd)}\n` : '') +
    // Only claimed when something of theirs actually moved.
    (movedCount ? `*Your pending tasks:* moved to ${d(backOnYmd)}\n` : '') +
    `\n— E-Marketing Task Manager`;
}

app.get('/api/cron/handler-leave-notice', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: handler-leave-notice');
    res.json(await sendHandlerLeaveNotices({ force: req.query.force === '1' }));
  } catch (err) {
    console.error('Cron handler-leave-notice error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// DEPARTMENT PENDING DIGEST — one 9:30 AM group message per department
//
// The existing pending summary goes to a personal number and lists every
// task in full. This is the opposite shape on purpose: it goes to a team
// GROUP, and it answers "what has to move today", not "what exists".
//
// So only work that is overdue or due today is named. Anything further out
// is counted in the header and left there — a message people read every
// morning stops being read the day it turns into a ledger.
//
// ⚠️ Everyone in the department is listed, including the people with
// nothing outstanding, who are named and congratulated. That is the whole
// reason it goes to a group instead of to each person privately, and it was
// the user's explicit call.
// ══════════════════════════════════════════════════════
const DEPT_DIGEST_GROUP_ID  = process.env.DEPT_DIGEST_GROUP_ID  || '120363429914318374@g.us';
const DEPT_DIGEST_DEPARTMENT = process.env.DEPT_DIGEST_DEPARTMENT || 'Business Automation';

async function buildDepartmentPendingDigest(dept) {
  // Matching is exact but forgiving of case and padding: `users.department`
  // collates as utf8mb4_0900_ai_ci, so 'BUSINESS AUTOMATION' as typed in the
  // picker already equals 'Business Automation'; TRIM covers stray spaces.
  const [people] = await db.query(
    `SELECT id, name FROM users
      WHERE TRIM(department) = ? AND role <> 'client' AND client_id IS NULL
      ORDER BY name`, [dept]);
  if (!people.length) return { parts: [], reason: `no users in department "${dept}"` };

  const [rows] = await db.query(
    `SELECT t.id, t.description, t.due_date, t.awaiting_due_date, t.assigned_to,
            COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name
       FROM delegation_tasks t
       JOIN users u ON t.assigned_to = u.id
       LEFT JOIN clients c ON t.client_id = c.id
      WHERE TRIM(u.department) = ?
        AND t.status IN ('pending','revised')
      ORDER BY t.due_date IS NULL, t.due_date, t.id`, [dept]);

  // mysql2 returns a JS Date for DATE columns, and String(date) is
  // "Sat Sep 19 …", not ISO — so every comparison goes through this.
  const toISO = d => {
    if (!d) return null;
    const x = new Date(d);
    return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  };
  // Same IST shift the off-day check uses — the server clock is UTC on Vercel,
  // and "overdue" has to mean overdue in Indian office hours.
  const today = new Date(Date.now() + (5.5 * 60 * 60 * 1000)).toISOString().split('T')[0];
  // A task nobody has dated is the easiest one to lose: it sorts nowhere, it
  // never becomes overdue, and an earlier draft counted it in the header and
  // then never printed it. It gets named here alongside the late ones.
  const noDate   = r => !!r.awaiting_due_date || !r.due_date;
  const overdue  = r => !noDate(r) && toISO(r.due_date) < today;
  const dueToday = r => !noDate(r) && toISO(r.due_date) === today;

  // ⚠️ Task descriptions are free text and real ones are nothing like test
  // ones. Production rows carry multi-line specs, numbered lists, blank lines
  // and stray markdown, none of which survive contact with a WhatsApp bullet:
  //   • a newline breaks the bullet apart, and a blank line inside one reads
  //     as the start of somebody else's section
  //   • a leading '*' — common in these descriptions — is WhatsApp's own bold
  //     marker, so ONE unbalanced asterisk re-formats the rest of the message
  // Hence: newlines collapse to " / ", formatting characters are stripped, and
  // anything long is cut. This is a nudge; the task itself lives in the app.
  // High enough that a real task reads in full. It was 62 for a while, to stop
  // lines wrapping on a phone — but a task cut mid-sentence cannot be acted on
  // at all, which is worse than a line that wraps. Real descriptions here run
  // to about 190 characters; this only catches a runaway one.
  //
  // ⚠️ Full descriptions cost length, and length is finite — see the headcount
  // split and the per-part cascade further down for how that is kept from
  // ever exceeding WhatsApp's limit.
  const DESC_MAX = 220;
  const cleanDesc = (s, max = DESC_MAX) => {
    let one = String(s || '—')
      .replace(/\s*[\r\n]+\s*/g, ' / ')
      .replace(/[*_~`]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/(\s*\/\s*)+/g, ' / ')
      .trim();
    if (one.length > max) one = one.slice(0, max - 1).trimEnd() + '…';
    return one || '—';
  };

  // Day and month only. The year is appended just when it is not the current
  // one, so a task left over from last year cannot read as a recent date.
  const thisYear = today.slice(0, 4);
  const shortDate = d => {
    const [y, m, dd] = toISO(d).split('-');
    return dd + '/' + m + (y === thisYear ? '' : '/' + y.slice(2));
  };

  // The date leads every line, which is the whole readability change. Before
  // this it sat at the END, after a description of arbitrary length, so no two
  // lines ended in the same place and nothing could be scanned down a column.
  // Each person's work is then split under its own status heading, so overdue
  // and upcoming never share a run of lines.
  //
  // peopleSubset: which people this ONE message covers — see the headcount
  // split below. Every section — overdue, due today, undated, upcoming —
  // prints EVERY row at the same DESC_MAX length, deliberately with no
  // per-section cap. The split is what keeps the message small; nothing in
  // here shrinks anything, on the user's explicit call: the whole reason to
  // split by headcount was so upcoming (or anything else) never has to be.
  function compose(peopleSubset, partLabel) {
    let msg = `Hello,\n\n*${dept} — Pending Tasks*${partLabel ? ` _(${partLabel})_` : ''}\n_${shortDate(today)} · 9:30 AM_\n`;
    let pending = 0, od = 0, und = 0, clear = 0;

    for (const p of peopleSubset) {
      const mine = rows.filter(r => r.assigned_to === p.id);
      pending += mine.length;
      if (!mine.length) {
        clear++;
        msg += `\n*${p.name}* — nothing pending. Well done! 🎉\n`;
        continue;
      }
      const late    = mine.filter(overdue);
      const now     = mine.filter(dueToday);
      const undated = mine.filter(noDate);
      const soon    = mine.filter(r => !overdue(r) && !dueToday(r) && !noDate(r));
      od += late.length;
      und += undated.length;

      msg += `\n*${p.name}* — ${mine.length} pending\n`;
      // Numbered 1..N across this person's whole block — overdue through
      // upcoming share one running count, so "task 3" means the same thing
      // whether it is read off the message or read back over WhatsApp/a
      // call, and the last number always matches the "N pending" above it.
      let n = 0;
      const line = (t, when, max) => ' ' + (++n) + '. ' + when + '  ' + cleanDesc(t.description, max) +
        (t.client_name ? ` (${cleanDesc(t.client_name, 22)})` : '') + '\n';

      if (late.length)    { msg += `\n ⏰ _Overdue (${late.length})_\n`;      for (const t of late)    msg += line(t, shortDate(t.due_date), DESC_MAX); }
      if (now.length)     { msg += `\n 🔴 _Due today (${now.length})_\n`;     for (const t of now)     msg += line(t, shortDate(t.due_date), DESC_MAX); }
      // "To be set by doer" is what the app calls this everywhere else — the
      // Delegate form's tickbox, the All Tasks row, the pending summary.
      if (undated.length) { msg += `\n ⚠️ _Due date to be set by doer (${undated.length})_\n`; for (const t of undated) msg += line(t, '  —  ', DESC_MAX); }
      // Every upcoming row, same DESC_MAX as every other section — this used
      // to be capped shorter twice (once as BRIEF=70, once again by accident
      // while building the headcount split), and both times it recreated the
      // exact complaint that started this whole feature: a real task ("All
      // leads generated from IndiaMART…") is itself upcoming, and cutting it
      // short there is exactly as unreadable as cutting an overdue one short.
      if (soon.length) {
        msg += `\n 📅 _Upcoming (${soon.length})_\n`;
        for (const t of soon) msg += line(t, shortDate(t.due_date), DESC_MAX);
      }
    }

    msg += `\n━━━━━━━━━━━━\n_${pending} pending · ${od} overdue · ${und} undated · ${clear} of ${peopleSubset.length} all clear_`;
    return { msg, counts: { people: peopleSubset.length, pending, overdue: od, undated: und, allClear: clear } };
  }

  // A message that fails to send tells NOBODY anything, which is worse than
  // any of the shrinking this does on the way down — so this cascade is a
  // guarantee for ONE part, not a best effort, and the final step cannot
  // fail to fit. Kept as a safety net UNDER the headcount split below: the
  // split is what normally keeps a message small, this is what stops a
  // single half from overflowing on its own if its workload is unusually
  // heavy.
  //
  // ⚠️ 2026-09-21: production sent a whole-department message that only ever
  // shrank the UPCOMING list, on the reasoning that overdue/today/undated
  // must always read in full. That held on an ordinary day and stopped
  // holding the day overdue + undated alone (17 rows, verbose real
  // descriptions, 8 people in ONE message) exceeded 4096 by themselves —
  // upcoming was already empty and there was nothing left to shrink. Waumfy
  // rejected the whole send with `400 Message too long`, and the department
  // got NOTHING. The fix the user asked for is the headcount split below,
  // not a smarter shrink — half the people is roughly half the content,
  // by construction, independent of how verbose any one person's backlog is.
  function buildGuaranteedPart(peopleSubset, partLabel) {
    // ⚠️ 2026-09-21: this used to shrink upcoming first and only then, as a
    // last resort, the actionable descriptions — the whole point of the
    // headcount split above was to make that unnecessary, and the user's own
    // words on it: "upcoming task shrink nahi karne the kyuki maine 2
    // messages isliye karwaye hai". So every part is built FULL — every
    // upcoming row, every description at DESC_MAX — with nothing shrunk on
    // the way there. Do not reintroduce an upcoming-count or description-
    // length cascade here; that is exactly what splitting was meant to avoid.
    const WA_LIMIT = 4096;
    const built = compose(peopleSubset, partLabel);
    if (built.msg.length <= WA_LIMIT) return built;

    // Only reachable if one half's workload is so heavy that even a full,
    // uncapped half exceeds the limit on its own — halving 128 uniformly
    // verbose tasks was enough to hit this in testing, so it is a real floor,
    // not a hypothetical one. A message that fails to send outright (Waumfy's
    // `400 Message too long`) tells the department nothing, which is worse
    // than a visible, honest truncation note — so this is the one place
    // content still gets cut, and only when the split alone was not enough.
    const cut = built.msg.slice(0, WA_LIMIT - 60).replace(/\s+\S*$/, '');
    return { msg: cut + '\n\n…truncated — open All Tasks for the rest', counts: built.counts };
  }

  // Two messages by headcount, split down the middle — 4 and 4 for an
  // 8-person department. This is the user's own fix for the overflow, in
  // place of trying to out-guess it with cleverer shrinking: half the people
  // is a hard, predictable ceiling on how much any one message can hold,
  // whatever any individual's backlog looks like. A department of one person
  // gets a single plain message — splitting one person in half is meaningless,
  // and the "(Part 1/2)" label would only be confusing on its own.
  if (people.length <= 1) return { parts: [buildGuaranteedPart(people, null)] };

  const mid = Math.ceil(people.length / 2);
  const first = people.slice(0, mid), second = people.slice(mid);
  return {
    parts: [
      buildGuaranteedPart(first, `Part 1/2 — ${first.length} of ${people.length}`),
      buildGuaranteedPart(second, `Part 2/2 — ${second.length} of ${people.length}`)
    ]
  };
}

async function sendDepartmentPendingDigest(opts = {}) {
  const dept = opts.dept || DEPT_DIGEST_DEPARTMENT;
  // Same guard the other summaries use — silent on Sundays and holidays.
  if (!opts.force) {
    const off = await getTodayOffIST();
    if (off.off) return { ok: true, skipped: true, date: off.today, reason: off.reason };
  }
  const built = await buildDepartmentPendingDigest(dept);
  if (!built.parts.length) return { ok: true, skipped: true, reason: built.reason };
  if (opts.preview) {
    return { ok: true, preview: true, parts: built.parts.map(p => ({ message: p.msg, counts: p.counts })) };
  }
  // Sent one after another, not in parallel — two messages landing in the
  // same second reads as a duplicate before anyone has opened either one.
  // The 2s gap is ours; Waumfy's own per-message queue delay (seen at 106s
  // live) still applies on top and is outside this app's control.
  const results = [];
  for (let i = 0; i < built.parts.length; i++) {
    const part = built.parts[i];
    const r = await sendWhatsAppRaw(DEPT_DIGEST_GROUP_ID, part.msg);
    results.push({ counts: part.counts, result: r });
    if (i < built.parts.length - 1) await new Promise(res => setTimeout(res, 2000));
  }
  return { ok: results.every(r => r.result && r.result.ok), dept, group: DEPT_DIGEST_GROUP_ID, parts: results };
}

// Lets an admin read today's message without waiting for 9:30, and without
// sending anything to the group.
app.get('/api/department-digest/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await sendDepartmentPendingDigest({
      dept: req.query.dept || undefined, preview: true, force: true }));
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Sends today's real digest to ONE personal number. Exists because the only
// other way to see the live message on a phone is to let the 9:30 cron post
// it to the whole team group — so checking it meant an audience.
//
// ⚠️ Refuses anything that looks like a group JID. This route is for a
// personal handset; the group has its own scheduled send and must not be
// reachable from a URL an admin can open by hand.
app.get('/api/department-digest/send-test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const raw = String(req.query.to || '');
    if (raw.includes('@')) return res.status(400).json({ error: 'Group ids are not allowed here — personal numbers only' });
    const to = raw.replace(/\D/g, '');
    if (!to) return res.status(400).json({ error: 'Pass ?to=<10-digit number>' });

    const dept = req.query.dept || DEPT_DIGEST_DEPARTMENT;
    const built = await buildDepartmentPendingDigest(dept);
    if (!built.parts.length) return res.json({ ok: true, skipped: true, reason: built.reason });

    // sendWhatsApp, not the raw sender: it is the one that adds the 91 prefix.
    const results = [];
    for (let i = 0; i < built.parts.length; i++) {
      const part = built.parts[i];
      const r = await sendWhatsApp(to, part.msg);
      results.push({ counts: part.counts, result: r });
      if (i < built.parts.length - 1) await new Promise(res2 => setTimeout(res2, 2000));
    }
    res.json({ ok: results.every(r => r.result && r.result.ok), to, dept, parts: results });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get('/api/cron/department-pending-digest', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: department-pending-digest');
    res.json(await sendDepartmentPendingDigest({ force: req.query.force === '1' }));
  } catch (err) {
    console.error('Cron department-pending-digest error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/cron/client-pending-digest', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: client-pending-digest');
    res.json(await sendClientPendingDigests({ force: req.query.force === '1' }));
  } catch (err) {
    console.error('Cron client-pending-digest error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/cron/due-date-reminder', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    console.log('  ⏰ Cron triggered: due-date-reminder');
    res.json(await remindHandlersOfMissingDueDates({ force: req.query.force === '1' }));
  } catch (err) {
    console.error('Cron due-date-reminder error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Leave Tracker Reminder helper ──
async function sendLeaveTrackerReminder() {
  // Month and year as of IST (read with getUTC* on the shifted time).
  const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const lastMonthIndex = now.getUTCMonth() === 0 ? 11 : now.getUTCMonth() - 1;
  const lastMonthName = monthNames[lastMonthIndex];
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = now.getUTCFullYear();
  const msg = `Hello Everyone 👋,\nPlease update the leave tracker for the month of ${lastMonthName} in the Task Manager app by 05/${mm}/${yyyy}.\nThank You.`;
  await sendWhatsAppRaw('919602694444-1618492040@g.us', msg);
  console.log('Leave tracker reminder sent:', msg);
  return msg;
}

// Cron trigger (GitHub Actions)
app.get('/api/cron/leave-tracker-reminder', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    const msg = await sendLeaveTrackerReminder();
    res.json({ success: true, message: msg });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin manual trigger (for testing)
app.post('/api/admin/send-leave-reminder', requireAuth, async (req, res) => {
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'Access denied' });
  try {
    const msg = await sendLeaveTrackerReminder();
    res.json({ success: true, message: msg });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// ══════════════════════════════════════════════════════
// CLIENTS — admin manages, everyone reads
// ══════════════════════════════════════════════════════
// Client portal — only callable by users with role='client'. Returns the
// linked client info + handler + all tasks (delegation + checklist) tagged
// to that client.
// Parse the JSON system_links column into a clean [{label,url}] array (safe on null/garbage).
function parseSystemLinks(raw) {
  if (!raw) return [];
  try {
    const a = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(a)) return [];
    return a
      .map(l => ({ label: String(l.label || '').trim(), url: String(l.url || '').trim(), liveDate: String(l.liveDate || '').trim() }))
      .filter(l => l.label && l.url);
  } catch { return []; }
}
// Sanitize incoming system_links (from admin) → JSON string ready for the DB.
function sanitizeSystemLinks(input) {
  let arr = input;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) arr = [];
  const clean = arr
    .map(l => ({
      label: String(l && l.label || '').trim().slice(0, 60),
      url: String(l && l.url || '').trim().slice(0, 500),
      liveDate: String(l && l.liveDate || '').trim().slice(0, 10)
    }))
    .filter(l => l.label && l.url)
    .slice(0, 20);
  return JSON.stringify(clean);
}

// Decide whose portal data a request is allowed to READ.
//  - role='client'          → always their own linked client; ?clientId= is ignored,
//                             so a client can never read another client's portal.
//  - admin / hod / pc       → may pass ?clientId=N to read any client's portal.
//                             This backs the Client Master "Client Dashboard"
//                             button, which opens /client?clientId=N.
//  - any other staff member → same, but only for clients they actually handle,
//                             so a handler can open their own clients' portals
//                             (and delegate to them) without seeing the rest.
//  - anyone else            → 403.
// Only the GET endpoints use this. Every write endpoint below (password, feedback
// POST/PUT/DELETE) keeps its own hard role==='client' check on purpose: staff
// preview must never be able to submit escalations or change a client's password.
async function resolvePortalClientId(req) {
  if (req.session.role === 'client') {
    const [[u]] = await db.query('SELECT client_id FROM users WHERE id=?', [req.session.userId]);
    if (!u?.client_id) return { error: 'No linked client', status: 404 };
    return { id: u.client_id, preview: false };
  }
  const wanted = parseInt(req.query.clientId);
  if (!wanted) return { error: 'Client portal only', status: 403 };
  const [[c]] = await db.query('SELECT id, handler_id FROM clients WHERE id=?', [wanted]);
  if (!c) return { error: 'Client not found', status: 404 };
  if (['admin', 'hod', 'pc'].includes(req.session.role)) return { id: c.id, preview: true };
  // Client Master at the Admin level opens any client's portal, like an admin.
  if (await userCanDo(req.session, 'admin_clients')) return { id: c.id, preview: true };
  // Not a manager — allow only if this user handles this client. Check both the
  // primary handler_id and the many-to-many client_handlers table.
  if (await isHandlerOf(req.session.userId, c)) return { id: c.id, preview: true };
  // Whoever added the client (a CRM's own clients) may preview it too.
  try {
    const [[mine]] = await db.query('SELECT 1 AS ok FROM clients WHERE id=? AND added_by=?', [c.id, req.session.userId]);
    if (mine) return { id: c.id, preview: true };
  } catch {}
  return { error: 'Client portal only', status: 403 };
}

// True when `userId` is a handler of the given client row (primary or secondary).
async function isHandlerOf(userId, client) {
  if (!client) return false;
  if (Number(client.handler_id) === Number(userId)) return true;
  const [[row]] = await db.query(
    'SELECT 1 AS ok FROM client_handlers WHERE client_id=? AND user_id=? LIMIT 1', [client.id, userId]);
  return !!row;
}

// ── Client invoices ─────────────────────────────────────────────────────────
// Invoices are typed up outside the app; the accountant uploads the PDF from
// Client Master and the client sees it on their portal. Only the admin role and
// the people in invoice_manager_ids (PEOPLE_SETTINGS_BY_ID) may upload or
// delete; the client can open and download, never delete.
// The PDF lives in the row (LONGBLOB), like cc_statements.pdf_data. 4 MB cap:
// Vercel refuses request bodies above ~4.5 MB before they reach Express.
const invoiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } });
let _invoiceTable = null;
function ensureInvoiceTable() {
  if (!_invoiceTable) _invoiceTable = db.query(`CREATE TABLE IF NOT EXISTS client_invoices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      invoice_no VARCHAR(100) NOT NULL,
      invoice_date DATE NOT NULL,
      amount DECIMAL(14,2) NOT NULL,
      file_name VARCHAR(255) DEFAULT NULL,
      pdf_data LONGBLOB NOT NULL,
      uploaded_by INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_client (client_id)
    )`).catch(e => { _invoiceTable = null; throw e; });
  return _invoiceTable;
}
async function canManageInvoices(session) {
  if (session.role === 'admin') return true;
  return (await readIdSetting('invoice_manager_ids')).includes(Number(session.userId));
}
const INVOICE_COLS = `id, client_id, invoice_no, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date,
  amount, file_name, created_at`;

// Client Master: list, upload, delete.
app.get('/api/clients/:id/invoices', requireAuth, async (req, res) => {
  try {
    if (!(await canManageInvoices(req.session))) return res.status(403).json({ error: 'Access denied' });
    await ensureInvoiceTable();
    const [rows] = await db.query(
      `SELECT ${INVOICE_COLS} FROM client_invoices WHERE client_id=? ORDER BY invoice_date DESC, id DESC`, [req.params.id]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/clients/:id/invoices', requireAuth, invoiceUpload.single('file'), async (req, res) => {
  try {
    if (!(await canManageInvoices(req.session))) return res.status(403).json({ error: 'Access denied' });
    const clientId = parseInt(req.params.id);
    const [[client]] = await db.query('SELECT id FROM clients WHERE id=?', [clientId]);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const invoiceNo = String(req.body.invoice_no || '').trim().slice(0, 100);
    const invoiceDate = String(req.body.invoice_date || '').trim();
    const amount = Number(req.body.amount);
    if (!invoiceNo) return res.status(400).json({ error: 'Invoice number required' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) return res.status(400).json({ error: 'Invoice date required' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount required' });
    const f = req.file;
    // Checked by content, not just the name: a real PDF starts with %PDF.
    if (!f || !f.buffer || f.buffer.slice(0, 4).toString('latin1') !== '%PDF') {
      return res.status(400).json({ error: 'Please choose a PDF file' });
    }
    await ensureInvoiceTable();
    const [r] = await db.query(
      `INSERT INTO client_invoices (client_id, invoice_no, invoice_date, amount, file_name, pdf_data, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [clientId, invoiceNo, invoiceDate, Math.round(amount * 100) / 100,
       String(f.originalname || 'invoice.pdf').slice(0, 255), f.buffer, req.session.userId]);
    res.json({ success: true, id: r.insertId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/client-invoices/:invId', requireAuth, async (req, res) => {
  try {
    if (!(await canManageInvoices(req.session))) return res.status(403).json({ error: 'Access denied' });
    await ensureInvoiceTable();
    // pdf_data is left out of the archive, as with cc_statements: megabytes per row.
    const [rows] = await db.query(`SELECT ${INVOICE_COLS}, uploaded_by FROM client_invoices WHERE id=?`, [req.params.invId]);
    if (!rows.length) return res.status(404).json({ error: 'Invoice not found' });
    await archiveDeleted('client_invoices', rows, req, {
      summary: r => `Invoice ${r.invoice_no} (client #${r.client_id})`,
      reason: 'pdf_data (LONGBLOB) not archived',
    });
    await db.query('DELETE FROM client_invoices WHERE id=?', [req.params.invId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Client portal: the client (or staff previewing it) lists and opens them.
app.get('/api/client-portal/invoices', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    await ensureInvoiceTable();
    const [rows] = await db.query(
      `SELECT ${INVOICE_COLS} FROM client_invoices WHERE client_id=? ORDER BY invoice_date DESC, id DESC`, [resolved.id]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// The PDF itself. Allowed for an invoice manager, or anyone the portal lets in
// for the client the invoice belongs to. Under /api/client-portal/ because
// that is the only prefix a client login may call (CLIENT_ALLOWED_API).
app.get('/api/client-portal/invoices/:invId/pdf', requireAuth, async (req, res) => {
  try {
    await ensureInvoiceTable();
    const [[inv]] = await db.query('SELECT client_id, invoice_no, file_name, pdf_data FROM client_invoices WHERE id=?', [req.params.invId]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (!(await canManageInvoices(req.session))) {
      const resolved = await resolvePortalClientId({ session: req.session, query: { clientId: String(inv.client_id) } });
      if (resolved.error || Number(resolved.id) !== Number(inv.client_id)) return res.status(403).json({ error: 'Access denied' });
    }
    const name = (inv.file_name || `Invoice-${inv.invoice_no}.pdf`).replace(/["\\\r\n]/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.send(inv.pdf_data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Client changes their own portal login password.
app.put('/api/client-portal/password', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'client') return res.status(403).json({ error: 'Client portal only' });
    const { currentPassword, newPassword } = req.body || {};
    if (passwordProblem(newPassword)) return res.status(400).json({ error: passwordProblem(newPassword) });
    const [[u]] = await db.query('SELECT password FROM users WHERE id=?', [req.session.userId]);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (!currentPassword || !bcrypt.compareSync(currentPassword, u.password)) return res.status(400).json({ error: 'Current password is incorrect' });
    await db.query('UPDATE users SET password=? WHERE id=?', [bcrypt.hashSync(String(newPassword), 10), req.session.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/client-portal/me', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const [[c]] = await db.query(
      `SELECT c.id, c.name, c.handler_id, u.name AS handler_name, u.email AS handler_email
       FROM clients c LEFT JOIN users u ON c.handler_id = u.id WHERE c.id=?`, [resolved.id]);
    res.json(c || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Names excluded from client-portal Top Performers panel. These are internal
// roles (admin / owner) whose completion counts shouldn't show on a client-
// facing leaderboard. Match is case-insensitive on the trimmed name.
const TOP_PERFORMER_EXCLUDE_NAMES = ['Abhishek Jain', 'Simran Gurnani'];

// Client-portal stats — same shape as /api/clients/:id/stats but auto-resolves
// the client_id from the logged-in client session. Defaults to current month.
app.get('/api/client-portal/stats', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const id = resolved.id;
    const [[client]] = await db.query(
      `SELECT c.id, c.name, c.handler_id, c.logo_url, c.system_links, u.name AS handler_name, u.email AS handler_email
       FROM clients c LEFT JOIN users u ON c.handler_id = u.id WHERE c.id=?`, [id]);
    if (client) client.system_links = parseSystemLinks(client.system_links);
    // Own query, so a cold instance where the column is not there yet still
    // serves the portal — the date just shows as not set.
    if (client) {
      try {
        const [[k]] = await db.query(`SELECT DATE_FORMAT(kickstart_date, '%Y-%m-%d') AS d FROM clients WHERE id=?`, [id]);
        client.kickstart_date = k?.d || null;
      } catch { client.kickstart_date = null; }
    }
    // The client's own portal login, if one exists. A handler needs it to
    // delegate TO the client; when it is null the UI says so instead of
    // offering an option that cannot work.
    if (client) {
      const [[pu]] = await db.query(
        `SELECT id, name FROM users WHERE role='client' AND client_id=? ORDER BY id LIMIT 1`, [id]);
      client.portal_user_id   = pu?.id   || null;
      client.portal_user_name = pu?.name || null;
      // A client can have several handlers (client_handlers); c.handler_id is
      // only the primary. The portal needs them all so a multi-handler client
      // can pick which handler a task goes to, and see every name in the header.
      const [handlerRows] = await db.query(
        `SELECT u.id, u.name, u.email, u.department
           FROM client_handlers ch JOIN users u ON ch.user_id = u.id
          WHERE ch.client_id=? AND u.role!='client'
          ORDER BY (u.id=?) DESC, u.name`, [id, client.handler_id || 0]);
      let handlers = handlerRows;
      if (!handlers.length && client.handler_id) {
        handlers = [{ id: client.handler_id, name: client.handler_name, email: client.handler_email, department: null }];
      }
      client.handlers = handlers;
      // Keep the legacy single fields pointed at the primary for older UI paths.
      if (!client.handler_id && handlers.length) {
        client.handler_id    = handlers[0].id;
        client.handler_name  = handlers[0].name;
        client.handler_email = handlers[0].email;
      }
    }
    // Who is looking: the client themselves, or a staff member previewing.
    const viewerId = resolved.preview ? null : req.session.userId;
    // Default window: the last month up to today (IST), e.g. 01-10 → 01-11.
    // A day the previous month does not have (31 March) falls back to that
    // month's last day.
    const ist = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const y = ist.getUTCFullYear(), m = ist.getUTCMonth(), d = ist.getUTCDate();
    const iso = dt => dt.toISOString().slice(0, 10);
    const prevMonthDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const defaultFrom = iso(new Date(Date.UTC(y, m - 1, Math.min(d, prevMonthDays))));
    const defaultTo = iso(new Date(Date.UTC(y, m, d)));
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const from = isDate(req.query.from) ? req.query.from : defaultFrom;
    const to   = isDate(req.query.to)   ? req.query.to   : defaultTo;
    const [[del]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status='revised'   THEN 1 ELSE 0 END) AS revised,
        SUM(CASE WHEN status='pending' AND due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM delegation_tasks WHERE client_id=? AND due_date BETWEEN ? AND ?`, [id, from, to]);
    const [[chl]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status='pending' AND due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM checklist_tasks WHERE client_id=? AND due_date BETWEEN ? AND ?`, [id, from, to]);
    const [[meet]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='scheduled' THEN 1 ELSE 0 END) AS scheduled,
        SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(CASE WHEN status='done'      THEN 1 ELSE 0 END) AS done
       FROM meetings WHERE client_id=? AND meeting_date BETWEEN ? AND ?`, [id, from, to]);
    const [meetRecent] = await db.query(
      `SELECT m.id, m.title, m.status, m.meet_link,
              DATE_FORMAT(m.meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
              TIME_FORMAT(m.end_time,'%H:%i')   AS end_time,
              u.name AS organizer_name
       FROM meetings m LEFT JOIN users u ON m.organizer_id = u.id
       WHERE m.client_id=? AND m.meeting_date BETWEEN ? AND ?
       ORDER BY m.meeting_date DESC, m.start_time DESC LIMIT 15`, [id, from, to]);
    // created_date / created_time record when the task was RAISED, as opposed
    // to due_date. Both are formatted in SQL and never sent as a raw DATETIME:
    // created_at is already the DB's local IST, and handing a DATETIME to the
    // browser lets it be read as UTC and shifted a second time.
    const [recentDel] = await db.query(
      `SELECT t.id, 'delegation' AS type, t.description, t.status, t.priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              TIME_FORMAT(t.due_time,'%H:%i') AS due_time, t.assigned_to,
              COALESCE(u1.name,'— deleted user —') AS doer, DATE_FORMAT(t.created_at,'%Y-%m-%d') AS created,
              DATE_FORMAT(t.created_at,'%Y-%m-%d') AS created_date,
              TIME_FORMAT(t.created_at,'%H:%i') AS created_time,
              DATE_FORMAT(t.completed_at,'%Y-%m-%d') AS done_date,
              TIME_FORMAT(t.completed_at,'%H:%i') AS done_time, p.name AS project
       FROM delegation_tasks t LEFT JOIN users u1 ON t.assigned_to=u1.id
       LEFT JOIN client_projects p ON p.id=t.project_id
       WHERE t.client_id=? AND DATE(t.created_at) BETWEEN ? AND ?
       ORDER BY t.created_at DESC LIMIT 25`, [id, from, to]);
    const [recentChl] = await db.query(
      `SELECT t.id, 'checklist' AS type, t.description, t.status, t.priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              COALESCE(u1.name,'— deleted user —') AS doer, DATE_FORMAT(t.created_at,'%Y-%m-%d') AS created,
              DATE_FORMAT(t.created_at,'%Y-%m-%d') AS created_date,
              TIME_FORMAT(t.created_at,'%H:%i') AS created_time,
              NULL AS done_date, NULL AS done_time, t.assigned_to, p.name AS project
       FROM checklist_tasks t LEFT JOIN users u1 ON t.assigned_to=u1.id
       LEFT JOIN client_projects p ON p.id=t.project_id
       WHERE t.client_id=? AND DATE(t.created_at) BETWEEN ? AND ?
       ORDER BY t.created_at DESC LIMIT 25`, [id, from, to]);
    await fillDeletedUserNames([...recentDel, ...recentChl], [['assigned_to', 'doer']]);
    const recent = [...recentDel, ...recentChl]
      .sort((a,b) => (b.created||'').localeCompare(a.created||''))
      .slice(0, 20);
    // Daily activity buckets — tasks created per day in the window. Used by
    // the bar chart in the client portal.
    const [dailyDel] = await db.query(
      `SELECT DATE_FORMAT(created_at,'%Y-%m-%d') AS d, COUNT(*) AS c
       FROM delegation_tasks WHERE client_id=? AND DATE(created_at) BETWEEN ? AND ?
       GROUP BY d`, [id, from, to]);
    const [dailyChl] = await db.query(
      `SELECT DATE_FORMAT(created_at,'%Y-%m-%d') AS d, COUNT(*) AS c
       FROM checklist_tasks WHERE client_id=? AND DATE(created_at) BETWEEN ? AND ?
       GROUP BY d`, [id, from, to]);
    const [dailyDone] = await db.query(
      `SELECT DATE_FORMAT(due_date,'%Y-%m-%d') AS d, COUNT(*) AS c
       FROM delegation_tasks WHERE client_id=? AND status='completed' AND due_date BETWEEN ? AND ?
       GROUP BY d`, [id, from, to]);
    const [dailyDoneChl] = await db.query(
      `SELECT DATE_FORMAT(due_date,'%Y-%m-%d') AS d, COUNT(*) AS c
       FROM checklist_tasks WHERE client_id=? AND status='completed' AND due_date BETWEEN ? AND ?
       GROUP BY d`, [id, from, to]);
    const createdByDay = {}, doneByDay = {};
    for (const r of [...dailyDel, ...dailyChl]) createdByDay[r.d] = (createdByDay[r.d]||0) + (parseInt(r.c)||0);
    for (const r of [...dailyDone, ...dailyDoneChl]) doneByDay[r.d] = (doneByDay[r.d]||0) + (parseInt(r.c)||0);
    // Upcoming Deadlines — pending tasks (delegation + checklist) sorted by
    // soonest due date. Overdue rows surface first.
    const [upDel] = await db.query(
      `SELECT t.id, 'delegation' AS type, t.description, t.priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              TIME_FORMAT(t.due_time,'%H:%i') AS due_time, t.assigned_to,
              u.name AS doer
       FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.client_id=? AND t.status IN ('pending','revised')
       ORDER BY t.due_date ASC LIMIT 15`, [id]);
    const [upChl] = await db.query(
      `SELECT t.id, 'checklist' AS type, t.description, t.priority,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              u.name AS doer
       FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.client_id=? AND t.status='pending'
         AND t.due_date <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)
       ORDER BY t.due_date ASC LIMIT 15`, [id]);
    const upcoming = [...upDel, ...upChl]
      .sort((a,b) => (a.due_date||'').localeCompare(b.due_date||''))
      .slice(0, 10);
    // Tasks the client themselves owe us — the handler→client direction. Kept
    // separate from `recent`/`upcoming` (which cover everything tagged to this
    // client, whoever the doer is) because this is the only list the client can
    // act on.
    const [clientTasks] = client?.portal_user_id ? await db.query(
      `SELECT t.id, 'delegation' AS type, t.description, t.status, t.priority,
              COALESCE(t.waiting_approval,0) AS waiting_approval, t.remarks,
              DATE_FORMAT(t.created_at,'%Y-%m-%d') AS delegated_on,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              TIME_FORMAT(t.due_time,'%H:%i') AS due_time,
              COALESCE(u.name,'—') AS assigned_by_name
       FROM delegation_tasks t LEFT JOIN users u ON t.assigned_by=u.id
       WHERE t.assigned_to=? ORDER BY t.status='completed', t.due_date ASC, t.due_time ASC
       LIMIT 100`, [client.portal_user_id]) : [[]];
    // Counts per project ([] when the client has none), same window as above,
    // and who is late on what (per member and per task).
    const projects = await require('./backend/project-stats')(db, id, from, to);
    const delays = await require('./backend/project-stats').delayReport(db, id, from, to);
    // Where every open task stands today (not limited to the window).
    const openStatus = await require('./backend/project-stats').openTaskStatus(db, id);
    res.json({
      client, range: { from, to },
      delegation: del, checklist: chl, meetings: { ...meet, recent: meetRecent },
      recent,
      upcoming,
      clientTasks,
      viewerId,
      projects,
      delays,
      openStatus
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The portal's client's active projects (Client Master → Projects), for the
// portal's new-task form: a client that has projects names one on every task.
app.get('/api/client-portal/projects', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    // ?doer=<user id>: [] when that doer's tasks do not need a project (⚙️ Project Rules).
    if (req.query.doer && !(await require('./backend/project-stats').doerNeedsProject(db, req.query.doer))) return res.json([]);
    const [rows] = await db.query(
      'SELECT id, name FROM client_projects WHERE client_id=? AND is_active=1 ORDER BY name', [resolved.id]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The tasks behind a number in the portal's By Project table (same query as
// Client Master's /api/clients/:id/project-tasks): ?from&to&project&status.
app.get('/api/client-portal/project-tasks', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    if (!isDate(req.query.from) || !isDate(req.query.to)) return res.status(400).json({ error: 'from and to are required' });
    res.json(await require('./backend/project-stats').projectTasks(db, resolved.id, req.query.from, req.query.to,
      String(req.query.project || 'all'), String(req.query.status || 'all')));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/client-portal/tasks', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const cid = resolved.id;
    const [delegation] = await db.query(
      `SELECT t.id, 'delegation' AS type, t.description, t.status, t.priority,
              COALESCE(t.waiting_approval,0) AS waiting_approval, t.remarks, t.url,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              u1.name AS assignedToName, COALESCE(u2.name,'—') AS assignedByName
       FROM delegation_tasks t
       JOIN users u1 ON t.assigned_to=u1.id
       LEFT JOIN users u2 ON t.assigned_by=u2.id
       WHERE t.client_id=? ORDER BY t.due_date DESC LIMIT 500`, [cid]);
    const [checklist] = await db.query(
      `SELECT t.id, 'checklist' AS type, t.description, t.status, t.priority,
              0 AS waiting_approval, t.remarks, NULL AS url,
              DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
              u1.name AS assignedToName, COALESCE(u2.name,'—') AS assignedByName
       FROM checklist_tasks t
       JOIN users u1 ON t.assigned_to=u1.id
       LEFT JOIN users u2 ON t.assigned_by=u2.id
       WHERE t.client_id=? ORDER BY t.due_date DESC LIMIT 500`, [cid]);
    res.json([...delegation, ...checklist]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Client feedback endpoints ─────────────────────────────────────────────

// Returns handlers assigned to this client (for the feedback form).
app.get('/api/client-portal/handlers', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const [handlers] = await db.query(
      `SELECT ch.user_id AS id, u.name, u.department,
              (u.user_role='hod' OR u.role='hod') AS is_hod
       FROM client_handlers ch JOIN users u ON ch.user_id = u.id
       WHERE ch.client_id = ? AND u.role != 'client'`, [resolved.id]);
    // Find HOD for each unique department (with id)
    const depts = [...new Set(handlers.map(h => h.department).filter(Boolean))];
    const hodMap = {};
    for (const dept of depts) {
      const [hods] = await db.query(`SELECT id, name FROM users WHERE department=? AND (user_role='hod' OR role='hod')`, [dept]);
      if (hods.length) hodMap[dept] = hods;
    }
    // Fixed recipients (feedback_fixed_ids)
    const fixedRows = await feedbackFixedUsers();
    res.json({ handlers, hodMap, fixedRecipients: fixedRows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Who a client's escalation may be about and who may receive it — the same
// people /api/client-portal/handlers offers in the form: the client's handlers
// (subject), and the fixed recipients plus the HODs of those handlers'
// departments (recipients). Anything else in a request is not from the form.
async function portalFeedbackAudience(clientId) {
  const [handlers] = await db.query(
    `SELECT ch.user_id AS id, u.department FROM client_handlers ch JOIN users u ON ch.user_id=u.id
      WHERE ch.client_id=? AND u.role != 'client'`, [clientId]);
  const depts = [...new Set(handlers.map(h => h.department).filter(Boolean))];
  const recipients = new Set();
  if (depts.length) {
    const [hods] = await db.query(
      `SELECT id FROM users WHERE department IN (${depts.map(() => '?').join(',')}) AND (user_role='hod' OR role='hod')`, depts);
    hods.forEach(h => recipients.add(String(h.id)));
  }
  (await feedbackFixedUsers()).forEach(f => recipients.add(String(f.id)));
  return { handlerIds: new Set(handlers.map(h => String(h.id))), recipientIds: recipients };
}
function portalFeedbackRecipients(raw, allowed) {
  const list = (Array.isArray(raw) ? raw : String(raw || '').split(',')).map(x => String(x).trim()).filter(Boolean);
  return list.filter(id => allowed.has(id)).join(',');
}

// Submit feedback from client portal.
app.post('/api/client-portal/feedback', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'client') return res.status(403).json({ error: 'Client portal only' });
    const [[u]] = await db.query('SELECT client_id FROM users WHERE id=?', [req.session.userId]);
    if (!u?.client_id) return res.status(404).json({ error: 'No linked client' });
    const { employee_id, rating, description, recipients } = req.body;
    if (!employee_id || !rating) return res.status(400).json({ error: 'Employee and rating are required' });
    const r = parseInt(rating);
    if (r < 1 || r > 5) return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    const aud = await portalFeedbackAudience(u.client_id);
    if (!aud.handlerIds.has(String(employee_id))) return res.status(400).json({ error: 'Choose one of your handlers' });
    const recipientsStr = portalFeedbackRecipients(recipients, aud.recipientIds);
    if (!recipientsStr) return res.status(400).json({ error: 'Please select at least one recipient.' });
    await db.query(
      'INSERT INTO client_feedback (client_id, employee_id, rating, description, recipients) VALUES (?, ?, ?, ?, ?)',
      [u.client_id, parseInt(employee_id), r, (description || '').trim(), recipientsStr]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// CLIENT CREDENTIALS VAULT — admin-only
// Stores the logins for whatever the team builds for a client (a bespoke task
// manager, a dashboard, etc.). Passwords are stored as typed so they can be
// read back, so every route here is requireAdmin — never widen it.
// ══════════════════════════════════════════════════════
// The cold-start IIFE also creates this table, but a request can land on a
// fresh serverless instance before that finishes (or on a DB the deploy's init
// never reached), which shows up as a 500 on the very first save. Ensure the
// table lazily on each call — memoized, so it's one CREATE per process, then a
// no-op. Same self-heal pattern the Credit Cards routes use.
// Surface the REAL cause instead of a bare "HTTP 500". The frontend only ever
// showed "HTTP 500" because the old catch returned {error: err.message} and some
// driver errors carry the useful text on .code/.sqlMessage, not .message. Log
// the full error server-side (Vercel function logs) and return a readable line.
function ccVaultErr(res, err, op){
  console.error(`[client-credentials:${op}]`, err && (err.stack || err));
  const detail = (err && (err.sqlMessage || err.message)) || 'Unknown error';
  const code = err && err.code ? `${err.code}: ` : '';
  res.status(500).json({ error: `Vault ${op} failed — ${code}${detail}` });
}

let _ccVaultReady = null;
function ensureClientCredentialsTable(){
  if (!_ccVaultReady) {
    _ccVaultReady = db.query(`CREATE TABLE IF NOT EXISTS client_credentials (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      system_name VARCHAR(255) NOT NULL,
      role_label VARCHAR(100) DEFAULT NULL,
      url VARCHAR(1000) DEFAULT NULL,
      username VARCHAR(500) DEFAULT NULL,
      password VARCHAR(500) DEFAULT NULL,
      notes TEXT DEFAULT NULL,
      created_by INT DEFAULT NULL,
      created_by_name VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_cc_client (client_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(e => { _ccVaultReady = null; throw e; });
  }
  return _ccVaultReady;
}

// Passwords in the vault are stored encrypted (backend/secret-box.js). The column
// was VARCHAR(500), too short once a 500-character password is encrypted, so it
// becomes TEXT — once, and only if it is not TEXT already.
const secretBox = require('./backend/secret-box');
let _ccVaultTextCol = null;
function ensureVaultPasswordText() {
  if (!_ccVaultTextCol) _ccVaultTextCol = (async () => {
    const [[col]] = await db.query(
      `SELECT DATA_TYPE AS t FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='client_credentials' AND COLUMN_NAME='password'`);
    if (col && String(col.t).toLowerCase() !== 'text') await db.query('ALTER TABLE client_credentials MODIFY COLUMN password TEXT NULL');
  })().catch(e => { _ccVaultTextCol = null; throw e; });
  return _ccVaultTextCol;
}
// Encrypts the passwords saved before encryption existed. Runs when the vault
// is opened with the key set; later calls find nothing left to do.
async function sealOldVaultPasswords() {
  if (!secretBox.hasKey()) return 0;
  const [rows] = await db.query(
    "SELECT id, password FROM client_credentials WHERE password IS NOT NULL AND password <> '' AND password NOT LIKE 'enc:v1:%'");
  for (const r of rows) {
    await db.query('UPDATE client_credentials SET password=? WHERE id=? AND password=?', [secretBox.seal(r.password), r.id, r.password]);
  }
  if (rows.length) console.log(`  🔒 Vault: encrypted ${rows.length} stored password(s)`);
  return rows.length;
}
// The vault answers a save without the key with this, rather than writing a
// password in plain text or blanking one it cannot read.
function vaultKeyMissing(res) {
  return res.status(503).json({ error: 'The vault cannot save right now: CREDENTIALS_ENCRYPTION_KEY is not set on the server.' });
}

// List every stored credential, newest system first, with the client name
// joined in so the vault can group by client. Optional ?client_id= narrows it.
app.get('/api/client-credentials', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureClientCredentialsTable();
    const clientId = parseInt(req.query.client_id);
    const where = clientId ? 'WHERE cc.client_id=?' : '';
    const params = clientId ? [clientId] : [];
    const [rows] = await db.query(
      `SELECT cc.id, cc.client_id, COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name, c.name AS client_own_name, cc.system_name, cc.role_label,
              cc.url, cc.username, cc.password, cc.notes, cc.created_by_name,
              DATE_FORMAT(cc.updated_at,'%Y-%m-%d %H:%i') AS updated_at
         FROM client_credentials cc
         LEFT JOIN clients c ON cc.client_id = c.id
         ${where}
         ORDER BY client_name ASC, cc.system_name ASC, cc.role_label ASC, cc.id ASC`, params);
    // Old plain passwords get encrypted in place; this answer is read from the
    // rows already fetched, so it is the same either way.
    await ensureVaultPasswordText().then(sealOldVaultPasswords)
      .catch(e => console.error('[client-credentials:seal]', e.message));
    // locked: encrypted, and this server has no key (or a different one) to open it.
    res.json(rows.map(r => {
      const o = secretBox.open(r.password);
      return o.locked ? { ...r, password: null, password_locked: true } : { ...r, password: o.value };
    }));
  } catch (err) { ccVaultErr(res, err, 'list'); }
});

// Add a credential entry. client_id + system_name are the only required fields;
// a system can have several rows (e.g. an Admin login and a User login).
app.post('/api/client-credentials', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureClientCredentialsTable();
    const clientId = parseInt(req.body.client_id);
    const system = String(req.body.system_name || '').trim();
    if (!clientId || !system) return res.status(400).json({ error: 'Client and system name are required' });
    const [[c]] = await db.query('SELECT id FROM clients WHERE id=?', [clientId]);
    if (!c) return res.status(404).json({ error: 'Client not found' });
    const clean = (v, n) => { const s = (v == null ? '' : String(v)).trim(); return s ? s.slice(0, n) : null; };
    const password = clean(req.body.password, 500);
    if (password && !secretBox.hasKey()) return vaultKeyMissing(res);
    await ensureVaultPasswordText();
    const [r] = await db.query(
      `INSERT INTO client_credentials
         (client_id, system_name, role_label, url, username, password, notes, created_by, created_by_name)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [clientId, system.slice(0, 255), clean(req.body.role_label, 100), clean(req.body.url, 1000),
       clean(req.body.username, 500), secretBox.seal(password), clean(req.body.notes, 5000),
       req.session.userId, req.session.name || null]);
    res.json({ success: true, id: r.insertId });
  } catch (err) { ccVaultErr(res, err, 'add'); }
});

// Edit a credential entry. Same field rules as add; client_id is not moved.
app.put('/api/client-credentials/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureClientCredentialsTable();
    const id = parseInt(req.params.id);
    const system = String(req.body.system_name || '').trim();
    if (!system) return res.status(400).json({ error: 'System name is required' });
    const clean = (v, n) => { const s = (v == null ? '' : String(v)).trim(); return s ? s.slice(0, n) : null; };
    // Without the key the list showed this password blank, so saving the form
    // would wipe it: edits wait for the key.
    if (!secretBox.hasKey()) return vaultKeyMissing(res);
    await ensureVaultPasswordText();
    const [[cur]] = await db.query('SELECT password FROM client_credentials WHERE id=?', [id]);
    if (!cur) return res.status(404).json({ error: 'Credential not found' });
    let password = clean(req.body.password, 500);
    // Sealed with a key this server does not hold: a blank box means "not
    // shown", never "remove it" — the stored value stays.
    if (!password && secretBox.isEncrypted(cur.password) && secretBox.open(cur.password).locked) password = cur.password;
    const [r] = await db.query(
      `UPDATE client_credentials
          SET system_name=?, role_label=?, url=?, username=?, password=?, notes=?
        WHERE id=?`,
      [system.slice(0, 255), clean(req.body.role_label, 100), clean(req.body.url, 1000),
       clean(req.body.username, 500), secretBox.seal(password), clean(req.body.notes, 5000), id]);
    if (!r.affectedRows) return res.status(404).json({ error: 'Credential not found' });
    res.json({ success: true });
  } catch (err) { ccVaultErr(res, err, 'edit'); }
});

// Delete a credential entry. Archived to deleted_records first (same as every
// other user-facing delete) so nothing is ever truly lost.
app.delete('/api/client-credentials/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureClientCredentialsTable();
    const id = parseInt(req.params.id);
    const [[row]] = await db.query('SELECT * FROM client_credentials WHERE id=?', [id]);
    if (!row) return res.status(404).json({ error: 'Credential not found' });
    await archiveDeleted('client_credentials', row, req, {
      summary: r => `Credential: ${r.system_name || ''}${r.role_label ? ' · ' + r.role_label : ''}` });
    await db.query('DELETE FROM client_credentials WHERE id=?', [id]);
    res.json({ success: true });
  } catch (err) { ccVaultErr(res, err, 'delete'); }
});

// ══════════════════════════════════════════════════════
// UPLOAD LIMITS + CREDIT CARD ACCESS
// ══════════════════════════════════════════════════════
// The Credit Cards routes themselves live in routes/credit-cards.js now. What
// stays here is what something else also needs: dmsUpload belongs to the DMS
// client-folder upload route further down, and canViewCreditCards is read by
// /api/me to tell the frontend whether to show the nav item. The two cc*
// multer instances stay beside dmsUpload so all three size limits are in one
// place, and are passed into the module.
const ccUpload    = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const ccPdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const dmsUpload   = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// Credit Card Statement access. Admins get full read/write. The users behind
// cc_viewer_ids are read-only: they can open the page and see the existing
// data, but cannot upload, edit, or delete anything. Ids, not names — a rename
// used to move this access silently. Async now, since it reads app_settings.
//
// Anyone else gets it from Access Control (Credit Card row, 2026-10-05):
// View = cc_view, Editor = cc_edit (upload, edit, bills, Drive, add a
// department), Admin = cc_admin (also delete statements, transactions and
// departments). These are their own keys because the creditcards page is in
// every role's defaults, so the page alone would hand it to everyone. Read off
// the saved row like the Billing Name grant.
async function ccGrantLevel(session) {
  try {
    const [[row]] = await db.query('SELECT user_permissions FROM users WHERE id=?', [session.userId]);
    const up = row && row.user_permissions ? JSON.parse(row.user_permissions) : null;
    if (!up || !Array.isArray(up.pages) || !up.pages.includes('creditcards') || !Array.isArray(up.actions)) return null;
    if (up.actions.includes('cc_admin')) return 'admin';
    if (up.actions.includes('cc_edit')) return 'edit';
    if (up.actions.includes('cc_view')) return 'view';
    return null;
  } catch { return null; }
}
async function canViewCreditCards(session) {
  if (session.role === 'admin') return true;
  if ((await readIdSetting('cc_viewer_ids')).includes(Number(session.userId))) return true;
  return !!(await ccGrantLevel(session));
}
async function canEditCreditCards(session) {
  if (session.role === 'admin') return true;
  return ['edit', 'admin'].includes(await ccGrantLevel(session));
}
async function canAdminCreditCards(session) {
  if (session.role === 'admin') return true;
  return (await ccGrantLevel(session)) === 'admin';
}

// Billing Name access — read AND write, for the people in billing_name_viewer_ids
// (seeded from PEOPLE_SETTINGS_BY_ID) and nobody else.
//
// ⚠️ Unlike canViewCreditCards above, admin is deliberately NOT a free pass.
// The ask was four named people — and all four ARE admins, which is exactly why
// the role cannot carry this: letting admin through would have singled out
// nobody and handed the field to every future admin as well. This is also why
// it is not a user_permissions action: the Access Control panel refuses to
// render per-feature rows for an admin at all, so the grants that matter here
// could never have been ticked.
//
// Hiding it in the UI alone would be theatre — GET /api/clients would still
// carry the value to anyone with DevTools — so the routes drop the column for
// everyone else rather than relying on the page not to draw it.
// The named list, or a per-person grant ticked in Access Control (Client Master
// row). Read straight off the saved row, not through userCanDo(): that answers
// yes for every admin, and being an admin is deliberately not enough here.
async function canViewBillingName(session) {
  if ((await readIdSetting('billing_name_viewer_ids')).includes(Number(session.userId))) return true;
  try {
    const [[row]] = await db.query('SELECT user_permissions FROM users WHERE id=?', [session.userId]);
    const up = row && row.user_permissions ? JSON.parse(row.user_permissions) : null;
    return !!(up && Array.isArray(up.actions) && up.actions.includes('billing_name')
      && Array.isArray(up.pages) && up.pages.includes('clients'));
  } catch { return false; }
}

// CREDIT CARDS routes now live in routes/credit-cards.js. The call sits exactly
// where the routes did, so every binding passed in is in scope at the same
// point it always was.
require('./backend/routes/credit-cards')(app, {
  db,
  requireAuth,
  archiveDeleted,
  // Undo for a deleted statement. The route module reuses this rather than
  // writing its own INSERT, so a restore from the Credit Card page and one from
  // the Logs page put the row back the same way.
  restoreDeletedRecord,
  canViewCreditCards,
  canEditCreditCards,
  canAdminCreditCards,
  ccUpload,
  ccPdfUpload,
  XLSX,
});

// Who may approve a payment request, and who may mark one paid. Held as user
// ids in app_settings, not as names in this file: a name is display data, and
// keying rights to it meant a rename in the admin screen silently moved the
// authority — lost by that person, or gained by whoever now held the string,
// with no error and nothing logged. Two people sharing a name both passed.
//
// The names below are used exactly once, by the seed in seedPaymentRoleIds(),
// to fill the settings on first boot. After that they are historical.
// Everywhere a person is singled out by role. Each key holds a JSON array of
// user ids in app_settings; the names on the right are seed values, read once
// on first boot and never again. Adding a key here is all it takes — the seeder
// below walks this object.
const PEOPLE_SETTINGS = {
  // payment_settler_ids is deliberately absent. It named one person (Vishal
  // Jaga) as the only one who could mark a payment paid, but the single route
  // that consulted it had no caller anywhere in the repo, its frontend twin
  // prMarkPaymentDone() was never wired to a button, and the canSettlePayments
  // flag it fed was read by nothing. In the live flow the requester marks their
  // own request paid — a deliberate design, see the note above payStatusCell in
  // app.html. The app_settings row may still exist; nothing reads it.
  payment_approver_ids: ['Naman Gupta', 'Abhishek Jain', 'Simran Gurnani'],
  cc_viewer_ids:        ['Rotan Singh'],
  wa_task_approver_ids: ['Naman Gupta'],
  mdo_reviewer_ids:     ['Purvi Saini'],
  onboarding_owner_ids: ['Simran Gurnani'],
  // Always-copied recipients of client escalations, who may also open the
  // Feedback page. Was matched by name at every request, so anyone later
  // renamed to (or hired as) one of these names inherited the access.
  feedback_fixed_ids:   ['Abhishek Jain', 'Simran Gurnani'],
};

// Who sees the Business Automation Credentials button on the Dashboard and
// the EMK Credentials page it opens (backend/routes/emk-credentials.js), by
// PRODUCTION user id, never by name: someone who joins later with the same
// name must not get it. Kept here in code rather than in app_settings, so
// there is no seeding to depend on (the startup seed is skipped on deploys
// that leave the migration blocks unchanged, see _DEPLOY_ID). An admin who
// opens one of these dashboards with the Dashboard switcher (view as) gets
// them too; the user asked for that on 2026-10-11.
//   5  Akhilesh Vyas
const BA_CREDENTIALS_VIEWER_IDS = [5];

// Who sees the Salary Calculator, Payroll Register and Attendance Register
// pages (backend/routes/salary.js — one flag for all three). Naman always has
// it, hardcoded, same rule as the list above and for the same reason:
// production user ids, never names, and nothing to seed.
//   41  Naman Gupta
// (2026-12-12) Anyone ELSE now gets it through Access Control instead of a
// second hardcoded id — the user explicitly asked for that, to grant it
// themselves without a code change each time. See canSeeSalary() below and
// the 'salary' row in PERM_TREE (public/js/access.js).
const SALARY_VIEWER_IDS = [41];

// grantKey-style check (same shape as ccGrantLevel): the 'salary' page with
// its 'salary_view' action, stored in users.user_permissions like any other
// Access Control grant. No Editor/Admin tier — the three pages behind this
// are either visible or not, there is nothing server-side to write (every
// typed figure on the Payroll Register stays in the browser's own
// localStorage, never sent here), so one grantKey is the whole permission.
async function hasSalaryGrant(userId) {
  try {
    const [[row]] = await db.query('SELECT user_permissions FROM users WHERE id=?', [userId]);
    const up = row && row.user_permissions ? JSON.parse(row.user_permissions) : null;
    return !!(up && Array.isArray(up.pages) && up.pages.includes('salary') &&
      Array.isArray(up.actions) && up.actions.includes('salary_view'));
  } catch { return false; }
}
// The single gate every salary/payroll/attendance-register route and the
// nav-visibility flag in /api/me both go through. (2026-12-12) Every admin
// got this too for one day — the user's own call, reversed again
// (2026-12-14): "mujhe aisa chahiye ki sab admins ke paas na ho, main Access
// Control se bana paun". Admin role no longer qualifies on its own; Naman's
// hardcoded id and an explicit Access Control grant are the only two ways in
// now, for an admin exactly as much as for anyone else — an admin who wants
// this has to be granted it like everyone else.
// Impersonation is NOT refused (2026-12-15, reversed again — "switcher se
// koi bhi admin dekh paaye"): req.session.userId is already the employee
// being viewed (set by /api/admin/impersonate), impersonatedBy only ever
// holds the real admin's id, and /api/admin/impersonate itself is admin-only
// — so this check, once meant to stop a switcher-as-backdoor, was blocking
// the very thing "View as Employee" is for in the first place: its own
// comment says the goal is that "the whole app renders exactly what the
// employee sees." Viewing as someone without the grant still sees nothing,
// same as if they were logged in directly.
async function canSeeSalary(session) {
  if (SALARY_VIEWER_IDS.includes(Number(session.userId))) return true;
  return hasSalaryGrant(session.userId);
}
// Whether this session may see a SPECIFIC employee's salary (My Salary tab,
// and its slip-request flow). Everyone already sees their own pay elsewhere
// in the app (a downloaded payslip, Profile), so unlike canSeeSalary() above
// — which is Team Salary, Payroll Register and Attendance Register, where
// one grant covers all three and shows every employee's figures — seeing
// your OWN row needs no grant at all. The user's own words, 2026-12-15: "user
// aur sabhi admin sirf my salary dekh sakta hai, attendance ya payroll nahi
// — agar main kisi ko access dena chahu Team Salary/Attendance/Payroll ka,
// toh de sakun." While impersonating, session.userId IS the employee being
// viewed, so "your own row" naturally becomes "the row of whoever is being
// viewed as" — exactly the parity canSeeSalary() above now also keeps.
async function canSeeSalaryFor(session, employeeId) {
  if (Number(employeeId) === Number(session.userId)) return true;
  return canSeeSalary(session);
}
const PR_APPROVER_KEY = 'payment_approver_ids';

// Same idea as PEOPLE_SETTINGS — a fixed set of people stored in app_settings —
// but written as USER IDS rather than names, and so seeded with no lookup at
// all. `users.name` is free text: two people can hold the same one, and a new
// joiner sharing a name with someone on a list like this would silently inherit
// their access. An id cannot be typed into existence by a new hire.
//
// These are PRODUCTION ids, and this list is authoritative: the seeder writes
// it over whatever app_settings holds whenever the two disagree. Editing the
// row by hand therefore does not stick past the next cold start — change it
// here. ⚠️ A different database (a local dev copy) numbers its users
// differently, so these ids mean nothing there; give the local copy users with
// these ids, or point the list elsewhere while testing.
//
//   6  Simran Gurnani      7  Abhishek Jain
//   31 Nikita Khandelwal   41 Naman Gupta
const PEOPLE_SETTINGS_BY_ID = {
  billing_name_viewer_ids: [6, 7, 31, 41],
  // Who may upload and delete client invoices (Client Master). Admins always may.
  invoice_manager_ids: [21], // Rotan Singh (accounts)
  // Who may change the festival theme (Users > Theme). Only Naman Gupta; other admins may not.
  theme_admin_ids: [41],
};

// Simran Gurnani, by PRODUCTION id. Two things fall to her: a task Hold whose
// doer has no HOD (or IS the HOD), and that same person's work-from-home daily
// report.
//
// In code rather than in PEOPLE_SETTINGS_BY_ID for the reason
// BA_CREDENTIALS_VIEWER_IDS gives: that seed runs inside the startup migration
// block, which returns early whenever _DEPLOY_ID matches — and _DEPLOY_ID
// hashes only the two migration blocks. A deploy that changed this list and
// nothing else would therefore never write it, and the value would silently
// never arrive.
//
// By id, not by name: `users.name` is free text, so a rename breaks a name
// match and a new joiner sharing the name inherits it. app_settings is still
// read first, so the row can be written by hand to change this without a
// deploy; this list is what applies when it is not.
//   6  Simran Gurnani
const FALLBACK_APPROVER_IDS = [6];

async function readIdSetting(key) {
  try {
    const [[row]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [key]);
    const ids = row?.value ? JSON.parse(row.value) : [];
    return Array.isArray(ids) ? ids.map(Number).filter(Number.isFinite) : [];
  } catch { return []; }
}

// Admins keep blanket access, exactly as before.
async function isPaymentApprover(session) {
  if (session.role === 'admin') return true;
  return (await readIdSetting(PR_APPROVER_KEY)).includes(Number(session.userId));
}
// The users behind a key, for notification lookups. Returns [] when the setting
// is empty or every id has since been deleted — callers already treat a missing
// phone as "skip the send", which is the same outcome the name lookup gave when
// it matched nothing, except this way the reason is visible in the settings row.
// The feedback fixed recipients by id; if the setting has not been seeded
// yet (or resolved to nobody) fall back to the old name match, so nobody
// loses access in between.
async function feedbackFixedUsers() {
  const byId = await usersForSetting('feedback_fixed_ids', 'id, name');
  if (byId.length) return byId.filter(u => u);
  const [rows] = await db.query(
    `SELECT id, name FROM users WHERE name IN ('Abhishek Jain','Simran Gurnani') AND role != 'client'`);
  return rows;
}

async function usersForSetting(key, cols = 'id, name, phone') {
  const ids = await readIdSetting(key);
  if (!ids.length) return [];
  try {
    const [rows] = await db.query(
      `SELECT ${cols} FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    return rows;
  } catch { return []; }
}

// One-time: turn the seed names into ids. Unresolved names are logged rather
// than dropped, so a typo or a departed employee is visible at boot instead of
// quietly costing someone their access.
async function seedPaymentRoleIds() {
  // Called from the startup block, which is defined earlier in the file than
  // the consts above. It only reaches this point after several awaits, by which
  // time module evaluation has finished — but a seed failing must never take
  // the boot down with it, so the whole body is guarded.
  try {
  for (const [key, names] of Object.entries(PEOPLE_SETTINGS)) {
    try {
      const [[existing]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [key]);
      if (existing) continue;
      const [rows] = await db.query(
        `SELECT id, name FROM users WHERE name IN (${names.map(() => '?').join(',')})`, names);
      const ids = rows.map(r => r.id);
      const missing = names.filter(n => !rows.some(r => r.name === n));
      await db.query('INSERT INTO app_settings (key_name, value) VALUES (?,?)', [key, JSON.stringify(ids)]);
      console.log(`  ✅ ${key} seeded with ${ids.length} id(s)`
        + (missing.length ? ` — NO USER MATCHED: ${missing.join(', ')}` : ''));
    } catch (e) { console.log(`  ⚠️ ${key} seed skipped —`, e.code || e.message); }
  }
  // The id-keyed sets. Nothing to resolve — the ids go in as written. They are
  // still checked against `users`, not to change what is stored but so a wrong
  // or since-deleted id is visible at boot instead of quietly costing someone
  // their access, exactly as an unmatched name is above.
  //
  // ⚠️ Unlike the name-keyed sets above, these RECONCILE rather than seed once:
  // if the stored row disagrees with the list here, the list here wins. A
  // seed-once rule looks harmless and is not — the first version of this list
  // held two people, the row was written on that deploy, and when it grew to
  // four the new names silently never arrived, because the row already existed.
  // The list lives in code, so code has to be the thing that decides.
  for (const [key, ids] of Object.entries(PEOPLE_SETTINGS_BY_ID)) {
    try {
      const [[existing]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [key]);
      const want = JSON.stringify(ids);
      let had = null;
      if (existing) {
        // Compare as sets, not as text — a re-ordered or re-spaced row means
        // the same thing and must not be rewritten (and logged) on every boot.
        try {
          const stored = JSON.parse(existing.value);
          had = Array.isArray(stored) ? stored.map(Number).filter(Number.isFinite) : [];
          const same = had.length === ids.length && ids.every(id => had.includes(id));
          if (same) continue;
        } catch { had = []; }
      }
      // An empty list is valid (nobody beyond admins); IN () is not SQL.
      const [rows] = ids.length ? await db.query(
        `SELECT id, name FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : [[]];
      const missing = ids.filter(id => !rows.some(r => r.id === id));
      await db.query(
        `INSERT INTO app_settings (key_name, value) VALUES (?,?)
         ON DUPLICATE KEY UPDATE value = VALUES(value)`, [key, want]);
      console.log(`  ✅ ${key} ${existing ? `updated ${JSON.stringify(had)} → ${want}` : `seeded with ${ids.length} id(s)`}`
        + ` — ${rows.map(r => r.name).join(', ')}`
        + (missing.length ? ` — NO USER WITH ID: ${missing.join(', ')}` : ''));
    } catch (e) { console.log(`  ⚠️ ${key} seed skipped —`, e.code || e.message); }
  }
  } catch (e) { console.log('  ⚠️ payment role seed skipped —', e.code || e.message); }
}

// Payment Requests routes now live in routes/payment-requests.js. The call
// sits where the main block did, so every binding passed in is in scope at
// the same point it always was.
require('./backend/routes/payment-requests')(app, {
  db,
  requireAuth,
  requireAdmin,
  userCanDo,
  archiveDeleted,
  emailUserWaText,
  isPaymentApprover,
  sendWhatsApp,
});
// GET /api/mdo-tasks — WhatsApp-bot task intake queue (admin/MDO only)
app.get('/api/mdo-tasks', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'admin') return res.status(403).json({ error:'Access denied' });
    const [rows] = await db.query('SELECT * FROM tasks ORDER BY timestamp DESC');
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/mdo-tasks/:id — approve or reject (admin/MDO only)
app.patch('/api/mdo-tasks/:id', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'admin') return res.status(403).json({ error:'Access denied' });
    const { status } = req.body;
    if (!['Approved','Rejected'].includes(status)) return res.status(400).json({ error:'Invalid status' });
    const [[task]] = await db.query('SELECT * FROM tasks WHERE id=?', [req.params.id]);
    if (!task) return res.status(404).json({ error:'Task not found' });

    const assignedByName = task.assigned_by || task.assigned_name;
    const [[assignedToUser]] = await db.query('SELECT id, phone FROM users WHERE name=?', [task.assigned_to]);
    const [[assignedByUser]] = await db.query('SELECT id, phone FROM users WHERE name=?', [assignedByName]);

    let delegationTaskId = null;
    if (status === 'Approved' && (!assignedToUser || !assignedByUser)) {
      const missing = !assignedToUser ? `Assigned To ("${task.assigned_to}")` : `Assigned By ("${assignedByName}")`;
      return res.status(400).json({ error: `Cannot approve — no matching user found for ${missing}` });
    }
    // Claim the row first, and only from Pending (the one state the MDO list
    // offers buttons for): a double click or a second admin must not create a
    // second delegation task or send the emails again, and a Rejected row must
    // not turn into a live task later.
    const [claim] = await db.query(
      `UPDATE tasks SET status=?, updated_timestamp=NOW() WHERE id=? AND status='Pending'`, [status, req.params.id]);
    if (!claim.affectedRows) return res.status(409).json({ error: 'This task was already decided' });
    if (status === 'Approved') {
      const dueDate = task.target_date || task.due_date;
      const validPriorities = ['low','medium','high','urgent'];
      const priority = validPriorities.includes(String(task.priority || '').toLowerCase()) ? String(task.priority).toLowerCase() : 'low';
      try {
        const [ins] = await db.query(
          `INSERT INTO delegation_tasks
             (description,assigned_to,assigned_by,due_date,status,priority,approval,remarks,client_id,url,awaiting_due_date)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [task.task_description || task.description || '', assignedToUser.id, assignedByUser.id, dueDate || null,
           'pending', priority, 'no', task.remarks || null, task.client_id || null, task.url || null, dueDate ? 0 : 1]
        );
        delegationTaskId = ins.insertId;
        await db.query(`UPDATE tasks SET approved_task_id=? WHERE id=?`, [delegationTaskId, req.params.id]);
      } catch (e) {
        // Could not create the task — hand the row back to Pending so it can be retried.
        await db.query(`UPDATE tasks SET status=? WHERE id=?`, [task.status, req.params.id]).catch(() => {});
        throw e;
      }
    }
    const approverName = String(req.session.name || '').toUpperCase();
    const dueDate = task.target_date || task.due_date;
    const dueDateStr = dueDate ? new Date(dueDate).toLocaleDateString('en-IN') : '—';
    const taskDesc = task.task_description || task.description || '—';

    // Admin oversight — always email Naman Gupta (was WhatsApp)
    const [naman] = await usersForSetting('wa_task_approver_ids', 'id, name, email, notification_email');
    const namanEmail = naman && (naman.notification_email || naman.email);
    if (namanEmail) {
      const emoji = status === 'Approved' ? '✅' : '❌';
      const waMsg =
        `${emoji} *Task ${status} by ${approverName}*\n\n` +
        `📋 *Task:* ${taskDesc}\n` +
        `🆔 *Task ID:* ${task.task_id || '—'}\n` +
        `👤 *Assigned To:* ${task.assigned_to || '—'}\n` +
        `🙋 *Assigned By:* ${assignedByName || '—'}\n` +
        `📅 *Due Date:* ${dueDateStr}\n` +
        `🏢 *Client:* ${task.client_name || '—'}\n\n` +
        `Status updated to *${status}*.`;
      sendMail(namanEmail, `Task ${status} by ${approverName}`, waTextToEmailHtml(waMsg)).catch(e => console.error('mdo-task email err:', e.message));
    }

    // Notify Assigned To by email (was WhatsApp)
    if (assignedToUser?.id) {
      const waMsg = status === 'Approved'
        ? `✅ *Task Approved & Assigned to ${task.assigned_to || '—'}*\n\n📋 *Task:* ${taskDesc}\n🆔 *Task ID:* ${task.task_id || '—'}\n🙋 *Assigned By:* ${assignedByName || '—'}\n📅 *Due Date:* ${dueDateStr}\n🏢 *Client:* ${task.client_name || '—'}\n\nThis task has been approved by *${approverName}* and assigned to you.`
        : `❌ *Task Rejected*\n\n📋 *Task:* ${taskDesc}\n🆔 *Task ID:* ${task.task_id || '—'}\n🙋 *Assigned By:* ${assignedByName || '—'}\n\nThis task was reviewed and rejected by *${approverName}*. No action needed from you.`;
      emailUserWaText(assignedToUser.id, `Task ${status}`, waMsg).catch(e => console.error('mdo-task assignedTo email err:', e.message));
    }

    // Notify Assigned By by email (was WhatsApp)
    if (assignedByUser?.id) {
      const waMsg = status === 'Approved'
        ? `✅ *Task Delegated Successfully*\n\n📋 *Task:* ${taskDesc}\n🆔 *Task ID:* ${task.task_id || '—'}\n👤 *Assigned To:* ${task.assigned_to || '—'}\n📅 *Due Date:* ${dueDateStr}\n\nYour task has been approved by *${approverName}* and delegated to *${task.assigned_to}*.`
        : `❌ *Task Request Rejected*\n\n📋 *Task:* ${taskDesc}\n🆔 *Task ID:* ${task.task_id || '—'}\n👤 *Assigned To:* ${task.assigned_to || '—'}\n\nYour task request was reviewed and rejected by *${approverName}*.`;
      emailUserWaText(assignedByUser.id, `Task ${status}`, waMsg).catch(e => console.error('mdo-task assignedBy email err:', e.message));
    }

    res.json({ success: true, delegationTaskId });
  } catch(err) { res.status(500).json({ error: err.message }); }
});


// POST /api/payment-requests/:id/payment-done used to live here — the only
// route gated on payment_settler_ids. It had no caller in this repo, and its
// UPDATE was the sole writer of payment_requests.payment_done, so that column
// has never held anything but 0. "Paid" is carried entirely by the __paid__
// sentinel rows read in app.html. It also shipped a catch() that fell back to
// `SET status="approved"`, which would have approved a pending or rejected
// request on any transient error. Removed with the rest of the settler
// machinery. The payment_done / payment_done_at columns are left in place —
// they are the right home if the sentinel scheme is ever replaced.

// Check if logged-in user can access the feedback page.
app.get('/api/feedback/access', requireAuth, async (req, res) => {
  try {
    const [[me]] = await db.query(
      `SELECT user_role, role, name FROM users WHERE id=?`, [req.session.userId]);
    if (!me) return res.json({ canAccess: false });
    const isAdmin = me.role === 'admin' || me.user_role === 'admin';
    const isHod = me.user_role === 'hod' || me.role === 'hod';
    const fixed = (await feedbackFixedUsers()).some(u => Number(u.id) === Number(req.session.userId));
    res.json({ canAccess: isAdmin || isHod || fixed });
  } catch (err) { res.status(500).json({ canAccess: false }); }
});

// Sidebar badge: escalations sent to this user that are new, or edited by the
// client, since they last opened the Escalation page. Per user — one person
// opening the page clears only their own count. The first check for someone
// who has never had a mark starts them at now, so the past is not one big
// number. Columns are added here too in case this instance has not migrated.
let _fbSeenCols = null;
function ensureFeedbackSeenColumns() {
  if (!_fbSeenCols) _fbSeenCols = (async () => {
    for (const sql of ['ALTER TABLE client_feedback ADD COLUMN updated_at TIMESTAMP NULL DEFAULT NULL',
                       'ALTER TABLE users ADD COLUMN feedback_seen_at TIMESTAMP NULL DEFAULT NULL']) {
      try { await db.query(sql); } catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') { _fbSeenCols = null; throw e; } }
    }
  })();
  return _fbSeenCols;
}
app.get('/api/feedback/unseen', requireAuth, async (req, res) => {
  try {
    await ensureFeedbackSeenColumns();
    const uid = req.session.userId;
    const [[me]] = await db.query('SELECT feedback_seen_at FROM users WHERE id=?', [uid]);
    if (!me) return res.json({ count: 0 });
    if (!me.feedback_seen_at) {
      await db.query('UPDATE users SET feedback_seen_at=NOW() WHERE id=?', [uid]);
      return res.json({ count: 0 });
    }
    const [[r]] = await db.query(
      `SELECT COUNT(*) AS n FROM client_feedback
        WHERE FIND_IN_SET(?, recipients) AND COALESCE(updated_at, created_at) > ?`, [uid, me.feedback_seen_at]);
    res.json({ count: Number(r.n) || 0 });
  } catch (err) { res.json({ count: 0 }); }
});
app.post('/api/feedback/seen', requireAuth, async (req, res) => {
  try {
    await ensureFeedbackSeenColumns();
    await db.query('UPDATE users SET feedback_seen_at=NOW() WHERE id=?', [req.session.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Feedback view — only show entries where this user is in the recipients list.
app.get('/api/feedback', requireAuth, async (req, res) => {
  try {
    const userId = req.session.userId;
    const [rows] = await db.query(
      `SELECT f.id, f.rating, f.description, f.created_at,
              c.name AS client_name,
              e.name AS employee_name, e.department,
              hod.name AS hod_name
       FROM client_feedback f
       JOIN clients c ON f.client_id = c.id
       JOIN users e ON f.employee_id = e.id
       LEFT JOIN users hod ON (hod.user_role = 'hod' OR hod.role = 'hod') AND hod.department = e.department
       WHERE FIND_IN_SET(?, f.recipients)
       ORDER BY f.created_at DESC`, [userId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// There is deliberately no staff route for deleting feedback. It is the
// client's own word about the team, so only the client who gave it may take it
// back (DELETE /api/client-portal/feedback/:id below). A staff delete existed
// until 2026-09-23 and let admin/PC remove an escalation about themselves.

// Client: get own feedback history.
app.get('/api/client-portal/feedback', requireAuth, async (req, res) => {
  try {
    const resolved = await resolvePortalClientId(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const [rows] = await db.query(
      `SELECT f.id, f.employee_id, f.rating, f.description, f.recipients,
              DATE_FORMAT(f.created_at,'%Y-%m-%dT%H:%i:%sZ') AS created_at,
              e.name AS employee_name, e.department
       FROM client_feedback f
       JOIN users e ON f.employee_id = e.id
       WHERE f.client_id = ?
       ORDER BY f.created_at DESC`, [resolved.id]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Client: edit own feedback.
app.put('/api/client-portal/feedback/:id', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'client') return res.status(403).json({ error: 'Client portal only' });
    const [[u]] = await db.query('SELECT client_id FROM users WHERE id=?', [req.session.userId]);
    if (!u?.client_id) return res.status(404).json({ error: 'No linked client' });
    const { rating, description, recipients } = req.body;
    const r = parseInt(rating);
    if (!r || r < 1 || r > 5) return res.status(400).json({ error: 'Rating must be 1–5' });
    const recipientsStr = portalFeedbackRecipients(recipients, (await portalFeedbackAudience(u.client_id)).recipientIds);
    if (!recipientsStr) return res.status(400).json({ error: 'Please select at least one recipient.' });
    // updated_at puts an edited escalation back in the recipients' badge.
    await ensureFeedbackSeenColumns().catch(() => {});
    const [result] = await db.query(
      'UPDATE client_feedback SET rating=?, description=?, recipients=?, updated_at=NOW() WHERE id=? AND client_id=?',
      [r, (description || '').trim(), recipientsStr, parseInt(req.params.id), u.client_id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Feedback not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Client: delete own feedback.
app.delete('/api/client-portal/feedback/:id', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'client') return res.status(403).json({ error: 'Client portal only' });
    const [[u]] = await db.query('SELECT client_id FROM users WHERE id=?', [req.session.userId]);
    if (!u?.client_id) return res.status(404).json({ error: 'No linked client' });
    const [doomed] = await db.query(
      'SELECT * FROM client_feedback WHERE id=? AND client_id=?',
      [parseInt(req.params.id), u.client_id]);
    await archiveDeleted('client_feedback', doomed, req, {
      summary: r => `Feedback (${r.rating ?? '?'}★): ${r.description || ''}`,
      reason: 'Deleted by the client from the client portal',
    });
    const [result] = await db.query(
      'DELETE FROM client_feedback WHERE id=? AND client_id=?',
      [parseInt(req.params.id), u.client_id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Feedback not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// CLIENT MASTER routes now live in routes/clients.js. The call sits exactly
// where the routes did, so every binding passed in is in scope at the same
// point it always was.
require('./backend/routes/clients')(app, {
  db,
  express,
  bcrypt,
  requireAuth,
  requireAdmin,
  requireAdminOrHod,
  requireClientsEditor,
  requireClientEditor,
  archiveDeleted,
  userCanSee,
  userCanDo,
  canViewBillingName,
  isHandlerOf,
  parseSystemLinks,
  sanitizeSystemLinks,
  getDriveClient,
  dmsUpload,
  dmsCreateFolder,
  dmsCreateFile,
  dmsListFiles,
  dmsShareFolder,
  dmsUploadFile,
  dmsInitiateResumableUpload,
  _dmsLogActivity,
  _dmsIsSafeUrl,
  DMS_MIME_TYPES,
  getSheetsClient,
});

// ══════════════════════════════════════════════════════
// DEPARTMENTS — unique list from users.department
// ══════════════════════════════════════════════════════

// Departments nobody is in yet. Every department list in the app is the
// distinct users.department values, so a department used to exist only once
// someone was put in it; an admin can now add a name here first (Users →
// Departments). Kept as a JSON array in app_settings. A name someone already
// carries is not stored again, and removing one here does not touch users.
const EXTRA_DEPTS_KEY = 'extra_departments';
async function extraDepartments() {
  try {
    const [[row]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [EXTRA_DEPTS_KEY]);
    const list = JSON.parse((row && row.value) || '[]');
    return Array.isArray(list) ? list.filter(d => typeof d === 'string' && d.trim()).map(d => d.trim()) : [];
  } catch { return []; }
}
// The added names, and every department people carry with its head count.
async function departmentOverview() {
  const [rows] = await db.query(
    `SELECT department, COUNT(*) AS people FROM users
      WHERE department IS NOT NULL AND department != '' AND COALESCE(role,'') <> 'client'
      GROUP BY department ORDER BY department ASC`);
  return { extra: await extraDepartments(), withPeople: rows.map(r => ({ name: r.department, people: Number(r.people) })) };
}
const saveExtraDepartments = list => db.query(
  'INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [EXTRA_DEPTS_KEY, JSON.stringify(list)]);

app.get('/api/departments/extra', requireAuth, async (req, res) => {
  try { res.json(await extraDepartments()); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/departments/overview', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await departmentOverview()); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/departments/extra', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return res.status(400).json({ error: 'Type the department name' });
    if (name.length > 60) return res.status(400).json({ error: 'Keep the name under 60 characters' });
    const { extra, withPeople } = await departmentOverview();
    const key = name.toLowerCase();
    const clash = [...extra, ...withPeople.map(d => d.name)].find(d => d.trim().toLowerCase() === key);
    if (clash) return res.status(400).json({ error: `"${clash}" already exists` });
    await saveExtraDepartments([...extra, name].sort((a, b) => a.localeCompare(b)));
    res.json(await departmentOverview());
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/departments/extra', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || req.query.name || '').trim();
    const extra = await extraDepartments();
    if (!extra.includes(name)) return res.status(404).json({ error: 'That department is not in the added list' });
    await saveExtraDepartments(extra.filter(d => d !== name));
    res.json(await departmentOverview());
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/departments', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT DISTINCT department FROM users
       WHERE department IS NOT NULL AND department != ''
       ORDER BY department ASC`
    );
    const fromUsers = rows.map(r => r.department);
    const extras = ['YouTube', 'LinkedIn', 'MDO', ...(await extraDepartments())];
    // Departments to hide from the daily-form dropdown (kept on user records).
    const hidden = new Set(['mis executive']);
    const merged = [...new Set([...fromUsers, ...extras])]
      .filter(d => !hidden.has(String(d).trim().toLowerCase()))
      .sort((a,b) => a.localeCompare(b));
    res.json(merged);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// DAILY TASK — submit, list, and check today's status
// ══════════════════════════════════════════════════════

// Check if current user already submitted for given date (default today)
app.get('/api/daily-tasks/status', requireAuth, async (req, res) => {
  try {
    const date = req.query.date || new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];
    // The filing time comes back with the lock, so a reopened page can still
    // say when the day was filed. Formatted in SQL, like deleted_records:
    // the pool sets no timezone, so mysql2 would shift a JS Date.
    const [[{ cnt, submitted_at }]] = await db.query(
      `SELECT COUNT(*) AS cnt,
              DATE_FORMAT(MIN(created_at), '%h:%i %p') AS submitted_at
       FROM daily_tasks WHERE user_id=? AND entry_date=?`,
      [req.session.userId, date]
    );
    // isWfhOn is defined further down the file but hoisted (function
    // declaration), so it is callable here even though this route is defined
    // first — same reuse the WFH-report-to-HOD email below already makes.
    const isWfh = await isWfhOn(req.session.userId, date);
    res.json({ submitted: cnt > 0, date, submitted_at: cnt > 0 ? submitted_at : null, isWfh });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Get current user's own past entries (read-only)
app.get('/api/daily-tasks/mine', requireAuth, async (req, res) => {
  try {
    const hasClientId = await ensureDailyClientIdColumn();
    const hasDesignCols = await ensureDailyDesignColumns();
    const [rows] = await db.query(
      `SELECT id, DATE_FORMAT(entry_date,'%Y-%m-%d') AS entry_date,
              client_name, ${hasClientId ? 'client_id,' : ''} department, description, duration_min, created_at,
              ${hasDesignCols ? 'design_type, design_qty, design_link,' : ''}
              DATE_FORMAT(created_at,'%h:%i %p') AS filed_at
       FROM daily_tasks WHERE user_id=?
       ORDER BY entry_date DESC, id DESC LIMIT 200`,
      [req.session.userId]
    );
    await labelDailyClients(rows);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Daily Task submission log — every attempt, not just the successful ones.
// Built because "I filled it and it still says I didn't" has been reported
// by several people and there was nothing to check it against: daily_tasks
// only ever holds a row that made it all the way to a successful INSERT, so
// a rejected or never-arrived attempt left no trace at all. This logs every
// outcome of POST /api/daily-tasks (validation failures with their reason,
// the already-submitted lock, success, and any server exception), plus
// whatever the client itself can report about an attempt that never even
// reached here (see /api/daily-tasks/log-client-event below) — so the next
// complaint can be looked up by user and date instead of guessed at.
let _dailyTaskLogTable = null;
function ensureDailyTaskLogTable() {
  if (!_dailyTaskLogTable) _dailyTaskLogTable = (async () => {
    try {
      await db.query(`CREATE TABLE IF NOT EXISTS daily_task_submit_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        entry_date DATE NULL,
        source ENUM('server','client') NOT NULL DEFAULT 'server',
        outcome VARCHAR(40) NOT NULL,
        message TEXT,
        row_count INT NULL,
        user_agent VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      return true;
    } catch (e) {
      console.error('daily_task_submit_log:', e.message);
      _dailyTaskLogTable = null; // try again on the next request
      return false;
    }
  })();
  return _dailyTaskLogTable;
}
// Fire-and-forget: a logging failure must never be the reason a real
// request fails or slows down, so this is never awaited by its caller and
// swallows its own errors.
function logDailyTaskAttempt(req, { entryDate = null, source = 'server', outcome, message = null, rowCount = null }) {
  (async () => {
    try {
      if (!(await ensureDailyTaskLogTable())) return;
      await db.query(
        `INSERT INTO daily_task_submit_log (user_id, entry_date, source, outcome, message, row_count, user_agent) VALUES (?,?,?,?,?,?,?)`,
        [req.session.userId, entryDate, source, outcome, message, rowCount, (req.headers['user-agent'] || '').slice(0, 255)]
      );
    } catch (e) { console.error('logDailyTaskAttempt:', e.message); }
  })();
}

// Submit daily task — multiple rows in single call
app.post('/api/daily-tasks', requireAuth, async (req, res) => {
  try {
    const { entry_date, rows } = req.body;
    if (!entry_date || !Array.isArray(rows) || !rows.length) {
      logDailyTaskAttempt(req, { entryDate: entry_date || null, outcome: 'validation_error', message: 'Date and at least 1 row required', rowCount: Array.isArray(rows) ? rows.length : 0 });
      return res.status(400).json({ error: 'Date and at least 1 row required' });
    }

    // Date restriction: only today or yesterday, in IST — the same shift the
    // rest of this file uses, because "today" has to mean the doer's today.
    // It previously read `new Date(); setHours(0,0,0,0)` and then took
    // `toISOString()`, which mixes the two clocks: setHours picks LOCAL
    // midnight and toISOString reports it in UTC, so on any server east of
    // UTC both strings came out a day early and the form's own "Today" option
    // was refused. On Vercel (TZ=UTC) that cancelled out and hid the bug —
    // except between 00:00 and 05:30 IST, when the UTC date is still
    // yesterday's and a late-night filer was told today is not allowed.
    const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const todayStr = istNow.toISOString().split('T')[0];
    const yesterdayStr = new Date(istNow.getTime() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    if (entry_date !== todayStr && entry_date !== yesterdayStr) {
      logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'bad_date', message: `Only today or yesterday entries are allowed (server IST today=${todayStr}, yesterday=${yesterdayStr})`, rowCount: rows.length });
      return res.status(400).json({ error: 'Only today or yesterday entries are allowed' });
    }

    // A row picked from the client list names its client by id; the name is
    // then taken from Client Master, so it always matches the client picked.
    // A row with only a name (a page opened before this change) is kept as sent.
    const hasClientId = await ensureDailyClientIdColumn();
    const hasDesignCols = await ensureDailyDesignColumns();
    const ids = [...new Set(rows.map(r => parseInt(r && r.client_id, 10)).filter(n => n > 0))];
    const clientById = new Map();
    if (ids.length) {
      const [cl] = await db.query('SELECT id, name FROM clients WHERE id IN (?)', [ids]);
      for (const c of cl) clientById.set(Number(c.id), c);
    }

    // Graphic Design daily output minimum (2026-12-14, the user's own ask).
    // The four combinations given — "3 static", "1 video + 1 carousel/video",
    // "2 videos", "2 carousels" — all reduce to one rule: static never
    // combines with anything and needs 3 on its own, while video and
    // carousel are fully interchangeable past the first item, so the real
    // test is just static>=3 OR (video+carousel)>=2. Gated on the submitter's
    // own department (users.department), not a row's — this is a per-person
    // daily target, not a per-client one. One deliverable per row (type,
    // quantity, Drive link) instead of a separate end-of-form count — the
    // user's own ask, 2026-12-14 (later): "unko purana format bharne ki need
    // nhi ho... client name, dept, woh choose karenge kya kiya, qty, drive
    // link, description, time" — so the totals below are summed from the
    // rows themselves, never trusted as a client-sent aggregate.
    const [[submitter]] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
    const isDesign = /^graphic design/i.test(String(submitter?.department || '').trim());
    const designTotals = { static: 0, video: 0, carousel: 0 };

    // Validate each row
    const cleanRows = [];
    for (const r of rows) {
      const clientId = parseInt(r.client_id, 10) || null;
      if (clientId && !clientById.has(clientId)) {
        logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'validation_error', message: 'A selected client no longer exists', rowCount: rows.length });
        return res.status(400).json({ error: 'A selected client no longer exists. Please pick the client again.' });
      }
      const client = clientId ? String(clientById.get(clientId).name || '').trim() : (r.client_name || '').trim();
      const dept = (r.department || '').trim();
      const desc = (r.description || '').trim();
      const dur = parseInt(r.duration_min) || 0;
      if (!client || !dept || !desc || dur <= 0) {
        logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'validation_error', message: 'Each row needs client, department, description, and duration > 0', rowCount: rows.length });
        return res.status(400).json({ error: 'Each row needs client, department, description, and duration > 0' });
      }
      let designType = null, designQty = null, designLink = null;
      if (isDesign) {
        designType = String(r.design_type || '').trim().toLowerCase();
        designQty = parseInt(r.design_qty, 10) || 0;
        designLink = String(r.design_link || '').trim() || null;
        if (!['static', 'video', 'carousel'].includes(designType) || designQty <= 0) {
          logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'validation_error', message: 'Each row needs a Type and Quantity (>0)', rowCount: rows.length });
          return res.status(400).json({ error: 'Each row needs a Type and Quantity (>0).' });
        }
        designTotals[designType] += designQty;
      }
      cleanRows.push([req.session.userId, entry_date, client, dept, desc, dur, clientId, designType, designQty, designLink]);
    }

    // Lock check — already submitted for this date?
    const [[{ cnt }]] = await db.query(
      'SELECT COUNT(*) AS cnt FROM daily_tasks WHERE user_id=? AND entry_date=?',
      [req.session.userId, entry_date]
    );
    if (cnt > 0) {
      logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'already_submitted', message: 'Already submitted for this date', rowCount: rows.length });
      return res.status(400).json({ error: 'You have already submitted for this date. Editing is not allowed.' });
    }

    // Work from home that day needs 3 to 5 work-image attachments too (the
    // user's own ask, 2026-12-14) — checked before the rows are written, so a
    // missing or short set of images never lands as a submission with
    // nothing to show for the day it describes. isWfhOn counts a pending
    // request as well as an approved one, same reasoning as the WFH-report
    // email further down: WFH is routinely filed late.
    let wfhAttachments = null;
    if (await isWfhOn(req.session.userId, entry_date)) {
      const wfhIds = [...new Set((Array.isArray(req.body.attachments) ? req.body.attachments : [])
        .map(a => String((a && a.id) || a || '').trim()).filter(Boolean))];
      if (wfhIds.length < WFH_IMG_MIN_FILES || wfhIds.length > WFH_IMG_MAX_FILES) {
        logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'wfh_images_required', message: `Work from home needs ${WFH_IMG_MIN_FILES} to ${WFH_IMG_MAX_FILES} work images (got ${wfhIds.length})`, rowCount: rows.length });
        return res.status(400).json({ error: `Attach ${WFH_IMG_MIN_FILES} to ${WFH_IMG_MAX_FILES} work images — you are on work from home today.` });
      }
      try { wfhAttachments = await wfhImgCheckAttachments(wfhIds, req.session.userId); }
      catch (e) {
        logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'wfh_images_invalid', message: e.message, rowCount: rows.length });
        return res.status(400).json({ error: e.message });
      }
    }

    // Quota check, now that every row's qty has been summed above.
    let designOutput = null;
    if (isDesign) {
      const quotaMet = designTotals.static >= 3 || (designTotals.video + designTotals.carousel) >= 2;
      const reason = String(req.body.design_reason || '').trim();
      if (!quotaMet && !reason) {
        logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'design_quota_reason_required', message: `Below minimum (static=${designTotals.static}, video=${designTotals.video}, carousel=${designTotals.carousel}) and no reason given`, rowCount: rows.length });
        return res.status(400).json({ error: "Today's output is below the minimum (3 static, or 1 video + 1 carousel/video, or 2 videos, or 2 carousels) — enter a reason." });
      }
      designOutput = { staticN: designTotals.static, videoN: designTotals.video, carouselN: designTotals.carousel, quotaMet, reason };
    }

    // Bulk insert — client_id and the design_* columns are each only in the
    // column list (and the tuples sliced down to match) when their lazy
    // ALTER has actually run; cleanRows itself always carries all 10
    // positions (nulls where a column doesn't apply) so the email HTML
    // further down can keep reading fixed indexes regardless.
    const insertCols = ['user_id', 'entry_date', 'client_name', 'department', 'description', 'duration_min'];
    if (hasClientId) insertCols.push('client_id');
    if (hasDesignCols) insertCols.push('design_type', 'design_qty', 'design_link');
    const insertRows = cleanRows.map(r => {
      const tuple = r.slice(0, 6);
      if (hasClientId) tuple.push(r[6]);
      if (hasDesignCols) tuple.push(r[7], r[8], r[9]);
      return tuple;
    });
    await db.query(`INSERT INTO daily_tasks (${insertCols.join(', ')}) VALUES ?`, [insertRows]);

    if (wfhAttachments) {
      try {
        if (await ensureDailyTaskWfhImagesTable()) {
          await db.query(
            `INSERT INTO daily_task_wfh_images (user_id, entry_date, attachments_json) VALUES (?,?,?)`,
            [req.session.userId, entry_date, JSON.stringify(wfhAttachments)]
          );
        }
      } catch (e) { console.error('daily_task_wfh_images insert:', e.message); }
    }

    if (designOutput) {
      try {
        if (await ensureDailyDesignOutputTable()) {
          await db.query(
            `INSERT INTO daily_design_output (user_id, entry_date, static_count, video_count, carousel_count, quota_met, reason) VALUES (?,?,?,?,?,?,?)`,
            [req.session.userId, entry_date, designOutput.staticN, designOutput.videoN, designOutput.carouselN, designOutput.quotaMet ? 1 : 0, designOutput.reason || null]
          );
        }
      } catch (e) { console.error('daily_design_output insert:', e.message); }

      // Below minimum: Simran Gurnani gets a WhatsApp — the user's own ask,
      // "jaise hi submit karenge Simran Gurnani ke paas whatsapp message
      // jayega". Only on a miss, never on a normal day, so this never
      // becomes noise she tunes out.
      if (!designOutput.quotaMet) {
        try {
          const [[sim]] = await db.query('SELECT phone FROM users WHERE id=?', [LEAVE_OVERSEER_ID]);
          const [[doer]] = await db.query('SELECT name FROM users WHERE id=?', [req.session.userId]);
          if (sim?.phone) {
            const ddmy = entry_date.split('-').reverse().join('-');
            const msg = `⚠️ *Daily Design Output Below Minimum*\n\n` +
              `*Employee:* ${doer?.name || ''}\n*Date:* ${ddmy}\n\n` +
              `*Today's Output:*\nStatic: ${designOutput.staticN} | Video: ${designOutput.videoN} | Carousel: ${designOutput.carouselN}\n\n` +
              `*Reason:* ${designOutput.reason}\n\n— E-Marketing Task Manager`;
            sendWhatsApp(sim.phone, msg).catch(e => console.error('design quota whatsapp err:', e.message));
          }
        } catch (e) { console.error('design quota whatsapp lookup err:', e.message); }
      }
    }

    // Confirmation now goes by EMAIL only — the WhatsApp DM has been retired.
    // Email confirmation (to the submitter's notification/login email).
    const target = await getNotifyTarget(req.session.userId);
    if (target) {
      const esc = s => String(s||'').replace(/[&<>]/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[ch]));
      // The email names each client by its brand, like the page.
      const shown = await labelDailyClients(cleanRows.map(r => ({ client_name: r[2], client_id: r[6] }))).catch(() => null);
      const rowsHtml = cleanRows.map((r, i) =>
        `<tr><td style="padding:5px 9px;border:1px solid #e2e8f0">${esc(shown ? shown[i].client_name : r[2])}</td><td style="padding:5px 9px;border:1px solid #e2e8f0">${esc(r[4])}</td><td style="padding:5px 9px;border:1px solid #e2e8f0;text-align:right;white-space:nowrap">${r[5]} min</td></tr>`
      ).join('');
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.6">
        <p>✨ Hello ${esc(target.name || '')},<br>
        Thank you for submitting your daily task ✔️<br>
        Your response for the date <strong>${esc(entry_date)}</strong> has been successfully recorded 📄✨ — ${cleanRows.length} ${cleanRows.length === 1 ? 'entry' : 'entries'}.</p>
        <table style="border-collapse:collapse;font-size:13px;margin-top:4px">
          <thead><tr>
            <th style="padding:5px 9px;border:1px solid #e2e8f0;text-align:left;background:#f8fafc">Client</th>
            <th style="padding:5px 9px;border:1px solid #e2e8f0;text-align:left;background:#f8fafc">Task</th>
            <th style="padding:5px 9px;border:1px solid #e2e8f0;background:#f8fafc">Duration</th>
          </tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p style="margin-top:14px">— E-Marketing Task Manager</p>
      </div>`;
      sendMail(target.email, `Daily Report Submitted — ${entry_date}`, html).catch(e => console.error('daily report email err:', e.message));

      // On a work-from-home day the same report also goes to the doer's head of
      // department, so the day is visible to the person it is visible to on any
      // other day. The doer still gets their own confirmation above; this is a
      // second mail, not a redirection, and carries no CC.
      //
      // isWfhOn counts a PENDING work-from-home request as well as an approved
      // one, because WFH is routinely filed late and a pending request still
      // describes where the person was. The consequence to know: a request that
      // is rejected afterwards will already have sent this.
      //
      // Checked against entry_date, not today — the form accepts yesterday too,
      // and it is that day's whereabouts that matter.
      try {
        if (await isWfhOn(req.session.userId, entry_date)) {
          const boss = await resolveWfhReportRecipient(req.session.userId);
          if (boss && boss.email !== target.email) {
            const totalMin = cleanRows.reduce((a, r) => a + (Number(r[5]) || 0), 0);
            const hrs = Math.floor(totalMin / 60), rem = totalMin % 60;
            const wfhHtml = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.6">
              <p><strong>${esc(target.name || '')}</strong> was on <strong>Work From Home</strong> on <strong>${esc(entry_date)}</strong>
              and has filed the daily report below — ${cleanRows.length} ${cleanRows.length === 1 ? 'entry' : 'entries'}.</p>
              ${boss.isFallback ? `<p style="font-size:13px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:8px 10px">
                Sent to you because this person has no head of department on record.</p>` : ''}
              <table style="border-collapse:collapse;font-size:13px;margin-top:4px">
                <thead><tr>
                  <th style="padding:5px 9px;border:1px solid #e2e8f0;text-align:left;background:#f8fafc">Client</th>
                  <th style="padding:5px 9px;border:1px solid #e2e8f0;text-align:left;background:#f8fafc">Task</th>
                  <th style="padding:5px 9px;border:1px solid #e2e8f0;background:#f8fafc">Duration</th>
                </tr></thead>
                <tbody>${rowsHtml}</tbody>
                <tfoot><tr>
                  <td colspan="2" style="padding:5px 9px;border:1px solid #e2e8f0;text-align:right;font-weight:700;background:#f8fafc">Total</td>
                  <td style="padding:5px 9px;border:1px solid #e2e8f0;text-align:right;font-weight:700;white-space:nowrap;background:#f8fafc">${totalMin} min${hrs ? ` (${hrs}h ${rem}m)` : ''}</td>
                </tr></tfoot>
              </table>
              <p style="margin-top:14px">— E-Marketing Task Manager</p>
            </div>`;
            sendMail(boss.email, `Work From Home — daily report — ${target.name || ''} — ${entry_date}`, wfhHtml)
              .catch(e => console.error('wfh report email err:', e.message));
          }
        }
      } catch (e) { console.error('wfh report check err:', e.message); }
    }

    // The filing time, so the page can tell the submitter when it was filed.
    const [[{ submitted_at }]] = await db.query(
      `SELECT DATE_FORMAT(MIN(created_at), '%h:%i %p') AS submitted_at
       FROM daily_tasks WHERE user_id=? AND entry_date=?`,
      [req.session.userId, entry_date]
    );
    logDailyTaskAttempt(req, { entryDate: entry_date, outcome: 'success', message: null, rowCount: cleanRows.length });
    res.json({ success: true, count: cleanRows.length, submitted_at });
  } catch (err) {
    logDailyTaskAttempt(req, { entryDate: req.body?.entry_date || null, outcome: 'server_error', message: err.message, rowCount: Array.isArray(req.body?.rows) ? req.body.rows.length : null });
    res.status(500).json({ error: err.message });
  }
});

// A best-effort report from the client for an attempt that never reached
// (or never finished reaching) the route above -- a fetch that threw before
// a response came back, or an unexpected client-side exception while
// building the request. Never blocks or fails loudly: if this insert itself
// fails, there is nothing useful to tell the caller, who already saw their
// own error.
app.post('/api/daily-tasks/log-client-event', requireAuth, async (req, res) => {
  try {
    const { entry_date, stage, message } = req.body || {};
    logDailyTaskAttempt(req, {
      entryDate: /^\d{4}-\d{2}-\d{2}$/.test(entry_date) ? entry_date : null,
      source: 'client',
      outcome: String(stage || 'client_error').slice(0, 40),
      message: String(message || '').slice(0, 2000),
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// COMPLIANCE — Last 7 days grid
// Scope: admin sees everyone; hod/pc see their own department; plain user sees only self.
// ══════════════════════════════════════════════════════
async function getComplianceScope(req) {
  const role = req.session.role;
  const uid = req.session.userId;
  if (role === 'admin') return { clause: '', params: [] };
  if (role === 'hod' || role === 'pc') {
    const [[me]] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
    return { clause: 'AND department=?', params: [me?.department || '\0'] };
  }
  return { clause: 'AND id=?', params: [uid] };
}

app.get('/api/compliance/last7', requireAuth, requireComplianceViewer, async (req, res) => {
  try {
    // Last 7 days inclusive of today — IST days, like every other report here.
    const dates = [];
    const istNow = Date.now() + 5.5 * 60 * 60 * 1000;
    for (let i = 6; i >= 0; i--) {
      dates.push(new Date(istNow - i * 86400000).toISOString().split('T')[0]);
    }

    const scope = await getComplianceScope(req);
    // All users with week_off / extra_off so we can mark off-days
    const [users] = await db.query(
      `SELECT id, name, email, role, department,
              COALESCE(week_off,'') AS week_off,
              COALESCE(extra_off,'') AS extra_off,
              DATE_FORMAT(joining_date,'%Y-%m-%d') AS joining_date
       FROM users
       WHERE role IN ('admin','hod','pc','user') ${scope.clause}
       ORDER BY name ASC`,
      scope.params
    );

    // All filled (user_id, date) pairs in this range
    const [filled] = await db.query(
      `SELECT user_id, DATE_FORMAT(entry_date,'%Y-%m-%d') AS d
       FROM daily_tasks
       WHERE entry_date BETWEEN ? AND ?
       GROUP BY user_id, entry_date`,
      [dates[0], dates[dates.length - 1]]
    );

    // Build lookup: { userId: Set(dates) }
    const filledMap = {};
    for (const f of filled) {
      if (!filledMap[f.user_id]) filledMap[f.user_id] = new Set();
      filledMap[f.user_id].add(f.d);
    }

    // Full-day approved/pending leave requests overlapping this range — shown as
    // "A" (Absent) instead of a missed ✗, since the user wasn't expected to fill in.
    const [leaveRows] = await db.query(
      `SELECT user_id, dates_json, DATE_FORMAT(from_date,'%Y-%m-%d') AS from_date, DATE_FORMAT(to_date,'%Y-%m-%d') AS to_date
       FROM leave_requests
       WHERE status <> 'rejected' AND leave_type='full_day' AND from_date <= ? AND to_date >= ?`,
      [dates[dates.length - 1], dates[0]]
    );
    const leaveMap = {};
    for (const lr of leaveRows) {
      if (!leaveMap[lr.user_id]) leaveMap[lr.user_id] = new Set();
      let leaveDates = null;
      if (lr.dates_json) { try { leaveDates = JSON.parse(lr.dates_json).map(x => x.date); } catch { leaveDates = null; } }
      if (leaveDates) {
        leaveDates.forEach(d => leaveMap[lr.user_id].add(d));
      } else {
        for (const d of dates) { if (d >= lr.from_date && d <= lr.to_date) leaveMap[lr.user_id].add(d); }
      }
    }

    // Approved Extra Working in this range: { userId: { date: hours } }. It is
    // stored as a leave request, not in daily_tasks, so the grid never saw it;
    // shown on the cell only — the score still counts working days alone.
    const extraMap = {};
    try {
      const [ewRows] = await db.query(
        `SELECT user_id, dates_json FROM leave_requests
          WHERE status='approved' AND leave_type='extra_working' AND from_date <= ? AND to_date >= ?`,
        [dates[dates.length - 1], dates[0]]);
      for (const r of ewRows) {
        let arr = []; try { arr = JSON.parse(r.dates_json) || []; } catch {}
        for (const d of arr) {
          if (!d || !dates.includes(d.date)) continue;
          (extraMap[r.user_id] = extraMap[r.user_id] || {})[d.date] =
            ((extraMap[r.user_id] || {})[d.date] || 0) + (Number(d.hours) || 0);
        }
      }
    } catch (e) { console.error('compliance extra working:', e.message); }

    const holidaysSet = await loadHolidaysSet();

    // Build grid — mark off-days so UI doesn't count them as missed
    const grid = users.map(u => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      department: u.department || '—',
      status: dates.map(d => ({
        date: d,
        filled: filledMap[u.id]?.has(d) || false,
        off: isUserOffOn(u, d, holidaysSet),
        preJoin: !!(u.joining_date && d < u.joining_date),
        isHoliday: holidaysSet.has(d),
        onLeave: leaveMap[u.id]?.has(d) || false,
        extraHours: extraMap[u.id]?.[d] ?? null
      }))
    }));

    res.json({ dates, users: grid, holidays: [...holidaysSet] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Returns true if req's user is allowed to view targetId's compliance/Employee-360 data:
// admin → anyone; hod/pc → same department; plain user → only self.
async function canViewComplianceEmployee(req, targetId) {
  const role = req.session.role;
  const uid = req.session.userId;
  if (role === 'admin') return true;
  if (Number(targetId) === Number(uid)) return true;
  if (role === 'hod' || role === 'pc') {
    const [[me]] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
    const [[target]] = await db.query('SELECT department FROM users WHERE id=?', [targetId]);
    return !!me?.department && me.department === target?.department;
  }
  return false;
}

// Employee 360 — everything about one employee in one place for increment review:
// delegation + checklist task stats, daily-report compliance, handled clients
// (active/inactive + activity in window), and meetings. Window defaults to the
// current month (IST); ?from=YYYY-MM-DD&to=YYYY-MM-DD widens it.
app.get('/api/compliance/employee/:id', requireAuth, requireComplianceViewer, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid employee id' });
    if (!await canViewComplianceEmployee(req, id)) return res.status(403).json({ error: 'Not allowed' });

    // Default window — current month (IST)
    const ist = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const yy = ist.getUTCFullYear(), mm = ist.getUTCMonth();
    const defaultFrom = `${yy}-${String(mm+1).padStart(2,'0')}-01`;
    const lastDay = new Date(Date.UTC(yy, mm+1, 0)).getUTCDate();
    const defaultTo = `${yy}-${String(mm+1).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const from = isDate(req.query.from) ? req.query.from : defaultFrom;
    const to   = isDate(req.query.to)   ? req.query.to   : defaultTo;
    // Everything scored below stops at YESTERDAY. Work that is not due yet is
    // not a failure: counting it let a task due on Friday drag Tuesday's score
    // down, and made every score sag at the start of a month and recover on its
    // own by the end. Today is left out as well, so a score cannot drift during
    // the day as tasks due today get ticked off. The displayed counts use the
    // same cutoff — a score you cannot check against the numbers beside it is
    // worse than a wrong one. IST like the window above, because the database's
    // own CURDATE() is UTC and would shift this for the first 5.5 hours of every
    // day. A window that already ends in the past keeps its own end date.
    const istToday = ist.toISOString().split('T')[0];
    const cutoff = addDays(istToday, -1);
    const scoredTo = to < cutoff ? to : cutoff;

    const [[user]] = await db.query(
      `SELECT id, name, email, role, COALESCE(department,'—') AS department,
              COALESCE(week_off,'') AS week_off, COALESCE(extra_off,'') AS extra_off
       FROM users WHERE id=?`, [id]);
    if (!user) return res.status(404).json({ error: 'Employee not found' });

    const N = v => Number(v) || 0;

    // ── Delegation + checklist task stats (by due_date in window) ──
    const [[del]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status='revised'   THEN 1 ELSE 0 END) AS revised,
        SUM(CASE WHEN status='pending' AND due_date<? THEN 1 ELSE 0 END) AS overdue
       FROM delegation_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ?`, [istToday, id, from, scoredTo]);
    const [[chl]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='pending'   THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status='pending' AND due_date<? THEN 1 ELSE 0 END) AS overdue
       FROM checklist_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ?`, [istToday, id, from, scoredTo]);
    const delegation = { total: N(del.total), pending: N(del.pending), completed: N(del.completed), revised: N(del.revised), overdue: N(del.overdue) };
    const checklist  = { total: N(chl.total), pending: N(chl.pending), completed: N(chl.completed), revised: 0, overdue: N(chl.overdue) };

    // ── Daily-report compliance ──
    const [[dr]] = await db.query(
      `SELECT COUNT(*) AS entries, COALESCE(SUM(duration_min),0) AS minutes,
              COUNT(DISTINCT entry_date) AS days_filled
       FROM daily_tasks WHERE user_id=? AND entry_date BETWEEN ? AND ?`, [id, from, scoredTo]);
    const holidaysSet = await loadHolidaysSet();
    let workingDays = 0;
    {
      let cur = new Date(from + 'T00:00:00Z');
      // Days still to come are not days someone failed to file a report for.
      const endU = new Date(scoredTo + 'T00:00:00Z');
      let guard = 0;
      while (cur <= endU && guard++ < 1000) {
        const ds = cur.toISOString().split('T')[0];
        const off = cur.getUTCDay() === 0           // Sunday
                 || isLastSaturdayOfMonth(ds)        // company off Saturday
                 || isUserOffOn(user, ds, holidaysSet); // holidays
        if (!off) workingDays++;
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    }
    const daysFilled = N(dr.days_filled);
    const dailyReport = {
      entries: N(dr.entries), minutes: N(dr.minutes), hours: Math.round(N(dr.minutes) / 6) / 10,
      daysFilled, workingDays,
      fillPct: workingDays > 0 ? Math.round((daysFilled / workingDays) * 100) : 0
    };
    const [recentEntries] = await db.query(
      `SELECT id, DATE_FORMAT(entry_date,'%Y-%m-%d') AS entry_date,
              client_name, ${await ensureDailyClientIdColumn() ? 'client_id,' : ''} COALESCE(department,'') AS department, description, duration_min
       FROM daily_tasks WHERE user_id=? AND entry_date BETWEEN ? AND ?
       -- No LIMIT. It used to be 20, which quietly cut a five-week range down
       -- to about eight days with nothing on screen saying so — the range
       -- filter looked broken when it was the cap doing it. The date range is
       -- what bounds this query, the same as every other one on this page, and
       -- the UI now groups by day so the length is manageable.
       ORDER BY entry_date DESC, id DESC`, [id, from, to]);
    await labelDailyClients(recentEntries);

    // ── Clients handled by this employee (handler) + activity in window ──
    const [clientRows] = await db.query(
      `SELECT id, name, brand_name, COALESCE(is_active,1) AS is_active, logo_url
       FROM clients WHERE handler_id=? ORDER BY COALESCE(is_active,1) DESC, name ASC`, [id]);
    if (clientRows.length) {
      const ids = clientRows.map(c => c.id);
      const ph = ids.map(() => '?').join(',');
      const [dc] = await db.query(
        `SELECT client_id, COUNT(*) AS total, SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending
         FROM delegation_tasks WHERE client_id IN (${ph}) AND due_date BETWEEN ? AND ? GROUP BY client_id`, [...ids, from, to]);
      const [cc] = await db.query(
        `SELECT client_id, COUNT(*) AS total, SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending
         FROM checklist_tasks WHERE client_id IN (${ph}) AND due_date BETWEEN ? AND ? GROUP BY client_id`, [...ids, from, to]);
      const [mc] = await db.query(
        `SELECT client_id, COUNT(*) AS total FROM meetings
         WHERE client_id IN (${ph}) AND meeting_date BETWEEN ? AND ? GROUP BY client_id`, [...ids, from, to]);
      const dMap = Object.fromEntries(dc.map(r => [r.client_id, r]));
      const cMap = Object.fromEntries(cc.map(r => [r.client_id, r]));
      const mMap = Object.fromEntries(mc.map(r => [r.client_id, r]));
      for (const c of clientRows) {
        c.is_active = N(c.is_active);
        const d = dMap[c.id] || {}, k = cMap[c.id] || {}, m = mMap[c.id] || {};
        c.tasks = N(d.total) + N(k.total);
        c.pending = N(d.pending) + N(k.pending);
        c.meetings = N(m.total);
        c.activity = c.tasks + c.meetings; // any touch in window
      }
    }
    const clients = {
      total: clientRows.length,
      active: clientRows.filter(c => c.is_active).length,
      inactive: clientRows.filter(c => !c.is_active).length,
      list: clientRows
    };

    // ── Meetings (organized + attended) ──
    const [[mo]] = await db.query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='scheduled' THEN 1 ELSE 0 END) AS scheduled,
        SUM(CASE WHEN status='done'      THEN 1 ELSE 0 END) AS done,
        SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled
       FROM meetings WHERE organizer_id=? AND meeting_date BETWEEN ? AND ?`, [id, from, scoredTo]);
    const [[ma]] = await db.query(
      `SELECT COUNT(DISTINCT m.id) AS total
       FROM meetings m JOIN meeting_attendees mt ON mt.meeting_id=m.id
       WHERE mt.user_id=? AND m.meeting_date BETWEEN ? AND ?`, [id, from, scoredTo]);
    const [mtgRecent] = await db.query(
      `SELECT m.id, m.title, m.status,
              DATE_FORMAT(m.meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name,
              CASE WHEN m.organizer_id=? THEN 'Organizer' ELSE 'Attendee' END AS my_role
       FROM meetings m LEFT JOIN clients c ON m.client_id=c.id
       WHERE (m.organizer_id=? OR EXISTS (SELECT 1 FROM meeting_attendees mt WHERE mt.meeting_id=m.id AND mt.user_id=?))
         AND m.meeting_date BETWEEN ? AND ?
       ORDER BY m.meeting_date DESC, m.start_time DESC LIMIT 20`, [id, id, id, from, to]);
    const meetings = {
      organized: { total: N(mo.total), scheduled: N(mo.scheduled), done: N(mo.done), cancelled: N(mo.cancelled) },
      attended: N(ma.total),
      recent: mtgRecent
    };

    // ── Scorecard — each section scored 0-100 (higher = better), null if N/A.
    // Average = equal-weight mean of available sections. Final = weighted, where
    // delegation/checklist/daily-report carry the most weight (re-normalised over
    // whatever sections actually apply to this employee).
    const clamp = n => Math.max(0, Math.min(100, n));
    const r1 = n => Math.round(n * 10) / 10;
    const cat = {
      delegation: delegation.total > 0
        ? r1(clamp((delegation.completed / delegation.total) * 100 - (delegation.overdue / delegation.total) * 30 - (delegation.revised / delegation.total) * 15))
        : null,
      checklist: checklist.total > 0
        ? r1(clamp((checklist.completed / checklist.total) * 100 - (checklist.overdue / checklist.total) * 30))
        : null,
      dailyReport: dailyReport.workingDays > 0 ? r1(clamp(dailyReport.fillPct)) : null,
      // A cancelled meeting was called off, not missed, so it is left out of the
      // count altogether; only meetings that were meant to happen are scored.
      meetings: (meetings.organized.total - meetings.organized.cancelled) > 0
        ? r1(clamp((meetings.organized.done / (meetings.organized.total - meetings.organized.cancelled)) * 100)) : null,
      clients: clients.total > 0 ? r1(clamp((clients.active / clients.total) * 100)) : null
    };
    const weights = { delegation: 30, checklist: 25, dailyReport: 20, meetings: 15, clients: 10 };
    const present = Object.keys(weights).filter(k => cat[k] !== null);
    const average = present.length ? r1(present.reduce((a, k) => a + cat[k], 0) / present.length) : null;
    let wSum = 0, wTot = 0;
    for (const k of present) { wSum += cat[k] * weights[k]; wTot += weights[k]; }
    const final = wTot ? r1(wSum / wTot) : null;
    const grade = final == null ? 'N/A'
      : final >= 85 ? 'Excellent' : final >= 70 ? 'Good' : final >= 50 ? 'Average' : 'Needs Improvement';
    const scores = { categories: cat, weights, average, final, grade };

    // ── Weekly Planned (committed) vs Actual (achieved) scoring ──
    // Planned = score the employee committed in their Monday "My Week" check-in.
    // Actual  = score auto-computed from that week's task performance (scoreFor).
    // regression = committed score worse than the PREVIOUS week's achieved score.
    const weekly = [];
    {
      const firstMon = istMondayOf(new Date(from + 'T00:00:00Z'));
      const mondays = [];
      for (let m = firstMon; m <= to; m = addDays(m, 7)) mondays.push(m);
      // Include one week before the first as the regression baseline.
      const baselineMon = addDays(firstMon, -7);
      const byWeek = (await weeklyPlanVsActual([id], [baselineMon, ...mondays], cutoff, istToday))[id];
      for (const wkMon of mondays) {
        const { committed, achieved } = byWeek[wkMon];
        const prevAchieved = byWeek[addDays(wkMon, -7)].achieved;
        const wAgg = byWeek[wkMon];
        weekly.push({
          weekStart: wkMon, weekEnd: addDays(wkMon, 6),
          committed, achieved,
          prevAchieved: prevAchieved == null ? null : prevAchieved,
          gap: (committed !== null && achieved !== null) ? Math.round((achieved - committed) * 10) / 10 : null,
          regression: committed !== null && prevAchieved != null && committed < prevAchieved,
          taskTotal: wAgg.total,
          taskPending: wAgg.pending,
          taskCompleted: Math.max(0, wAgg.total - wAgg.pending - (wAgg.revised || 0))
        });
      }
    }

    res.json({
      range: { from, to },
      user: { id: user.id, name: user.name, email: user.email, role: user.role, department: user.department },
      delegation, checklist, dailyReport, recentEntries, clients, meetings, scores, weekly,
      // Approved Extra Working in the window, newest first; not in dailyReport.
      extraWorking: (await approvedExtraWorkingRows(from, to, { userId: id }).catch(() => [])).reverse()
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Week-level task detail for Employee 360 weekly table drill-down
app.get('/api/compliance/employee/:id/week-tasks', requireAuth, requireComplianceViewer, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid employee id' });
    if (!await canViewComplianceEmployee(req, id)) return res.status(403).json({ error: 'Not allowed' });
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const from = isDate(req.query.from) ? req.query.from : null;
    const to   = isDate(req.query.to)   ? req.query.to   : null;
    if (!from || !to) return res.status(400).json({ error: 'from and to required' });
    const [delTasks] = await db.query(
      `SELECT dt.id, dt.description AS title, dt.status, DATE_FORMAT(dt.due_date,'%Y-%m-%d') AS due_date,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name, '—') AS client_name, 'delegation' AS task_type,
              COALESCE(u2.name,'—') AS assigned_by
       FROM delegation_tasks dt
       LEFT JOIN clients c ON c.id = dt.client_id
       LEFT JOIN users u2 ON u2.id = dt.assigned_by
       WHERE dt.assigned_to=? AND dt.due_date BETWEEN ? AND ?
       ORDER BY dt.due_date, dt.id`, [id, from, to]);
    const [chlTasks] = await db.query(
      `SELECT ct.id, ct.description AS title, ct.status, DATE_FORMAT(ct.due_date,'%Y-%m-%d') AS due_date,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name, '—') AS client_name, 'checklist' AS task_type,
              COALESCE(u2.name,'—') AS assigned_by
       FROM checklist_tasks ct
       LEFT JOIN clients c ON c.id = ct.client_id
       LEFT JOIN users u2 ON u2.id = ct.assigned_by
       WHERE ct.assigned_to=? AND ct.due_date BETWEEN ? AND ?
       ORDER BY ct.due_date, ct.id`, [id, from, to]);
    res.json([...delTasks, ...chlTasks].sort((a,b) => a.due_date < b.due_date ? -1 : 1));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin view — all daily task entries with filters
app.get('/api/daily-tasks/all', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { from, to, userId } = req.query;
    let where = '1=1';
    const params = [];
    if (from) { where += ' AND dt.entry_date >= ?'; params.push(from); }
    if (to)   { where += ' AND dt.entry_date <= ?'; params.push(to); }
    if (userId) { where += ' AND dt.user_id = ?'; params.push(userId); }

    const hasClientId = await ensureDailyClientIdColumn();
    const [rows] = await db.query(
      `SELECT dt.id, DATE_FORMAT(dt.entry_date,'%Y-%m-%d') AS entry_date,
              dt.client_name, ${hasClientId ? 'dt.client_id,' : ''} dt.department, dt.description, dt.duration_min,
              u.name AS doer_name, u.email AS doer_email
       FROM daily_tasks dt
       JOIN users u ON dt.user_id = u.id
       WHERE ${where}
       ORDER BY dt.entry_date DESC, dt.id DESC
       LIMIT 1000`,
      params
    );
    await labelDailyClients(rows);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Daily Task clients are shown by their brand ──
// daily_tasks.client_name keeps the client's own name, as it always has, and
// daily_tasks.client_id (from 2026-10-09) says which client it was, so an entry
// still finds its client after the client is renamed in Client Master.
// Extra Working entries in leave_requests.dates_json carry the same pair as
// `client` / `client_id`. Wherever an entry is shown it is named by the
// client's brand, as in the pickers; Client Master is the one place that shows
// the client's own name. Added on first use, like sole_approver, so the next
// deploy does not replay every startup migration.
let _dailyClientIdCol = null;
function ensureDailyClientIdColumn() {
  if (!_dailyClientIdCol) _dailyClientIdCol = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM daily_tasks LIKE 'client_id'`);
      if (!cols.length) await db.query('ALTER TABLE daily_tasks ADD COLUMN client_id INT NULL');
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('daily_tasks.client_id:', e.message);
      _dailyClientIdCol = null; // try again on the next request
      return false;
    }
  })();
  return _dailyClientIdCol;
}

// Graphic Design's per-row deliverable (2026-12-14): type, quantity and a
// Drive link, same lazy-ALTER pattern as client_id above.
let _dailyDesignCols = null;
function ensureDailyDesignColumns() {
  if (!_dailyDesignCols) _dailyDesignCols = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM daily_tasks LIKE 'design_type'`);
      if (!cols.length) await db.query(
        `ALTER TABLE daily_tasks ADD COLUMN design_type VARCHAR(20) NULL, ADD COLUMN design_qty INT NULL, ADD COLUMN design_link VARCHAR(500) NULL`);
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('daily_tasks.design_*:', e.message);
      _dailyDesignCols = null; // try again on the next request
      return false;
    }
  })();
  return _dailyDesignCols;
}

// Team Leader (2026-12-15): is_team_leader marks someone as eligible to have
// a team at all; tl_id is each OTHER user's own "reports to" pick, one TL per
// person. Same lazy-ALTER pattern as the columns above.
let _teamLeaderCols = null;
function ensureTeamLeaderColumns() {
  if (!_teamLeaderCols) _teamLeaderCols = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM users LIKE 'is_team_leader'`);
      if (!cols.length) await db.query(
        `ALTER TABLE users ADD COLUMN is_team_leader TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN tl_id INT NULL`);
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('users.is_team_leader/tl_id:', e.message);
      _teamLeaderCols = null; // try again on the next request
      return false;
    }
  })();
  return _teamLeaderCols;
}

// Basic Salary (2026-12-16): used to live in each browser's own localStorage
// only — "Basic salaries are remembered in THIS BROWSER only... never sent
// to the server" — which meant whatever one person typed on their own
// device was invisible to everyone else, including an admin using "View as"
// to check it (the whole point of View as is to render exactly what that
// person's own session shows, and a browser's localStorage was never part of
// that session to begin with). The user's own report, off a screenshot:
// "Rotan ji ne salary add ki, mene refresh karliya, unki id me jake dekh
// liya, fir bhi mujhe show nahi ho rahi hai." Same lazy-ALTER pattern as the
// columns above.
let _basicSalaryCol = null;
function ensureBasicSalaryColumn() {
  if (!_basicSalaryCol) _basicSalaryCol = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM users LIKE 'basic_salary'`);
      if (!cols.length) await db.query(`ALTER TABLE users ADD COLUMN basic_salary DECIMAL(12,2) NULL`);
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('users.basic_salary:', e.message);
      _basicSalaryCol = null; // try again on the next request
      return false;
    }
  })();
  return _basicSalaryCol;
}

// Renames rows in place: row[nameKey] becomes the brand of the client in
// row[idKey], or, for rows saved before the id was, of the client with that
// name (clients.name is unique). A client with no brand, or a name no client
// has any more, is left as it is. One query for the client list, whatever the
// number of rows.
async function labelDailyClients(rows, nameKey = 'client_name', idKey = 'client_id') {
  if (!Array.isArray(rows) || !rows.length) return rows;
  // Showing the brand is a nicety: if the client list cannot be read, the rows
  // go out with the saved names rather than failing the whole page.
  let cl;
  try { [cl] = await db.query('SELECT id, name, brand_name FROM clients'); }
  catch (e) { console.error('labelDailyClients:', e.message); return rows; }
  const byId = new Map(), byName = new Map();
  for (const c of cl) {
    byId.set(Number(c.id), c);
    const k = String(c.name || '').trim().toLowerCase();
    byName.set(k, byName.has(k) ? null : c);
  }
  for (const r of rows) {
    if (!r) continue;
    const id = Number(r[idKey]) || 0;
    const c = id ? byId.get(id) : byName.get(String(r[nameKey] || '').trim().toLowerCase());
    const brand = c && String(c.brand_name || '').trim();
    if (brand) r[nameKey] = brand;
  }
  return rows;
}

// Approved Extra Working as rows shaped like daily_tasks entries. It is stored
// in leave_requests.dates_json, one item per day: either client-wise `entries`
// (minutes when given, else hours) or, on older requests, just `hours`.
// Kept apart from daily_tasks everywhere it is shown, so no daily total moves.
async function approvedExtraWorkingRows(from, to, { userId, client } = {}) {
  const params = [to, from];
  let extra = '';
  if (userId) { extra = ' AND lr.user_id = ?'; params.push(userId); }
  const [reqs] = await db.query(
    `SELECT lr.id, lr.user_id, lr.dates_json, u.name AS doer_name, u.email AS doer_email
       FROM leave_requests lr JOIN users u ON u.id = lr.user_id
      WHERE lr.status='approved' AND lr.leave_type='extra_working'
        AND lr.from_date <= ? AND lr.to_date >= ?${extra}`, params);
  const out = [];
  for (const r of reqs) {
    let days = []; try { days = JSON.parse(r.dates_json) || []; } catch {}
    for (const d of days) {
      if (!d || !d.date || d.date < from || d.date > to) continue;
      const list = Array.isArray(d.entries) && d.entries.length ? d.entries
        : [{ client: '', description: 'Extra working', hours: d.hours }];
      for (const e of list) {
        const min = Number.isFinite(Number(e.minutes)) && Number(e.minutes) > 0
          ? Math.round(Number(e.minutes)) : Math.round((Number(e.hours) || 0) * 60);
        const row = { entry_date: d.date, user_id: r.user_id, doer_name: r.doer_name, doer_email: r.doer_email,
          client_name: e.client || '', client_id: e.client_id || null, department: e.department || '', description: e.description || '',
          duration_min: min, request_id: r.id, extra_working: true };
        if (client && row.client_name !== client) continue;
        out.push(row);
      }
    }
  }
  await labelDailyClients(out);
  return out.sort((a, b) => a.entry_date.localeCompare(b.entry_date) || a.doer_name.localeCompare(b.doer_name));
}

// Monthly report — summary + day-wise entries (admin only)
app.get('/api/daily-tasks/report', requireAuth, requireAdmin, async (req, res) => {
  try {
    // Explicit from/to win over month; month is the fallback.
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
    let fromDate, toDate;
    if (req.query.from && req.query.to && isDate(req.query.from) && isDate(req.query.to)) {
      fromDate = req.query.from;
      toDate   = req.query.to;
    } else {
      const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000); // IST month
      const month = req.query.month || `${now.getUTCFullYear()}-${String(now.getUTCMonth()+1).padStart(2,'0')}`;
      if (!/^\d{4}-\d{2}$/.test(month)) {
        return res.status(400).json({ error: 'Invalid month format. Use YYYY-MM' });
      }
      const [year, mm] = month.split('-').map(Number);
      fromDate = `${year}-${String(mm).padStart(2,'0')}-01`;
      const lastDay = new Date(year, mm, 0).getDate();
      toDate = `${year}-${String(mm).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;
    }

    const filterParts = ['dt.entry_date BETWEEN ? AND ?'];
    const params = [fromDate, toDate];
    if (req.query.user_id) { filterParts.push('dt.user_id = ?'); params.push(req.query.user_id); }
    if (req.query.client)  { filterParts.push('dt.client_name = ?'); params.push(req.query.client); }

    const hasClientId = await ensureDailyClientIdColumn();
    const [rows] = await db.query(
      `SELECT dt.id, DATE_FORMAT(dt.entry_date,'%Y-%m-%d') AS entry_date,
              dt.client_name, ${hasClientId ? 'dt.client_id,' : ''} dt.department, dt.description, dt.duration_min,
              dt.user_id, u.name AS doer_name, u.email AS doer_email,
              COALESCE(u.department, '') AS doer_department
       FROM daily_tasks dt
       JOIN users u ON dt.user_id = u.id
       WHERE ${filterParts.join(' AND ')}
       ORDER BY dt.entry_date ASC, u.name ASC, dt.id ASC`,
      params
    );

    // The client filter above matched the saved name; what is shown is the brand.
    await labelDailyClients(rows);

    // Per-user totals
    const userTotals = {};
    for (const r of rows) {
      if (!userTotals[r.user_id]) {
        userTotals[r.user_id] = {
          user_id: r.user_id, name: r.doer_name, email: r.doer_email,
          department: r.doer_department, total_minutes: 0, total_tasks: 0,
          days_filled: new Set()
        };
      }
      userTotals[r.user_id].total_minutes += r.duration_min;
      userTotals[r.user_id].total_tasks += 1;
      userTotals[r.user_id].days_filled.add(r.entry_date);
    }
    // Convert Set to count
    const summary = Object.values(userTotals)
      .map(u => ({ ...u, days_filled: u.days_filled.size }))
      .sort((a, b) => b.total_minutes - a.total_minutes);

    res.json({
      month: req.query.month || fromDate.slice(0, 7),
      from: fromDate, to: toDate,
      total_entries: rows.length,
      total_minutes: rows.reduce((a, b) => a + b.duration_min, 0),
      summary,
      entries: rows,
      // Separate list: the totals above stay daily-task only.
      extra_entries: await approvedExtraWorkingRows(fromDate, toDate, { userId: req.query.user_id, client: req.query.client }).catch(() => [])
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// LEAVE TRACKER
// Flow: user → HOD of same dept; hod/pc → admin; admin → self (auto-approved)
// ══════════════════════════════════════════════════════
async function resolveLeaveApprover(userId) {
  // Uses `user_role` (org hierarchy), NOT `role` (app permissions). An IT employee
  // may have role='admin' for full app access but user_role='user' so leaves still
  // route to their HOD.
  const [rows] = await db.query(
    `SELECT id, COALESCE(user_role, role) AS user_role, department
     FROM users WHERE id=?`, [userId]);
  const me = rows[0];
  if (!me) return null;
  if (me.user_role === 'admin') {
    // Admin's leave → department HOD if one exists (covers employees whose
    // user_role got set to 'admin' for app-permission reasons but who still
    // report to a real HOD), else another admin, else self.
    if (me.department) {
      const [hods] = await db.query(
        `SELECT id FROM users
         WHERE COALESCE(user_role, role)='hod' AND department=? AND id<>? ORDER BY id ASC LIMIT 1`,
        [me.department, me.id]);
      if (hods[0]) return hods[0].id;
    }
    const [adm] = await db.query(
      `SELECT id FROM users
       WHERE COALESCE(user_role, role)='admin' AND id<>? ORDER BY id ASC LIMIT 1`,
      [me.id]);
    if (adm[0]) return adm[0].id;
    return me.id;
  }
  if (me.user_role === 'hod' || me.user_role === 'pc') {
    const [adm] = await db.query(
      `SELECT id FROM users WHERE COALESCE(user_role, role)='admin' ORDER BY id ASC LIMIT 1`);
    return adm[0]?.id || null;
  }
  // user → HOD of same department; fallback to admin
  if (me.department) {
    const [hods] = await db.query(
      `SELECT id FROM users
       WHERE COALESCE(user_role, role)='hod' AND department=? ORDER BY id ASC LIMIT 1`,
      [me.department]);
    if (hods[0]) return hods[0].id;
  }
  const [adm] = await db.query(
    `SELECT id FROM users WHERE COALESCE(user_role, role)='admin' ORDER BY id ASC LIMIT 1`);
  return adm[0]?.id || null;
}

// Who decides a Hold request — the doer's own head of department.
//
// This is the one approval in this file that does NOT route to the task's
// assigned_by. Parking a client's work is a management call about the doer's
// workload and score, not a decision for whoever happened to hand the task
// over (who, on a client-delegated task, is the client).
//
// Reads COALESCE(user_role, role) for the same reason resolveLeaveApprover
// does: user_role is the org hierarchy, role is app permissions, and an IT
// employee may be role='admin' while still reporting to a real HOD.
//
// A doer who IS the HOD cannot approve their own hold, so that case skips the
// department lookup entirely and goes straight to the fixed approver — as does
// a department with no HOD at all.
async function resolveHoldApprover(userId) {
  const [[me]] = await db.query(
    `SELECT id, COALESCE(user_role, role) AS user_role, department
     FROM users WHERE id=?`, [userId]);
  if (!me) return null;
  if (me.department && me.user_role !== 'hod') {
    const [hods] = await db.query(
      `SELECT id FROM users
       WHERE COALESCE(user_role, role)='hod' AND department=? AND id<>? AND role<>'client'
       ORDER BY id ASC LIMIT 1`, [me.department, me.id]);
    if (hods[0]) return hods[0].id;
  }
  return holdFallbackApprover(me.id);
}

// The approver a hold falls back to: app_settings.hold_approver_ids if that row
// has been written by hand, otherwise FALLBACK_APPROVER_IDS from code. By id
// throughout — a name match breaks on a rename and is inherited by a new joiner
// with the same name.
async function holdFallbackApprover(exceptId) {
  const byId = await usersForSetting('hold_approver_ids', 'id');
  const pick = byId.find(u => u && u.id !== exceptId);
  if (pick) return pick.id;
  const coded = FALLBACK_APPROVER_IDS.find(id => Number(id) !== Number(exceptId));
  if (!coded) return null;
  // Confirm the id still belongs to a live non-client account before handing a
  // request to it.
  const [rows] = await db.query(
    `SELECT id FROM users WHERE id=? AND role<>'client' LIMIT 1`, [coded]);
  return rows[0]?.id || null;
}

// Who receives a work-from-home day's daily report: the doer's own head of
// department. Read from COALESCE(user_role, role) for the reason
// resolveLeaveApprover documents — role is app permissions, user_role is the
// org chart, and an IT employee may be role='admin' while still reporting to a
// real HOD.
//
// A doer who IS the HOD, or whose department has no HOD, falls to
// app_settings.wfh_report_fallback_ids if that row exists, else to
// FALLBACK_APPROVER_IDS in code — by id either way. Returns null when nobody
// can be named, and the caller then sends nothing rather than mailing this to
// the wrong person.
async function resolveWfhReportRecipient(userId) {
  const [[me]] = await db.query(
    `SELECT id, COALESCE(user_role, role) AS user_role, department
     FROM users WHERE id=?`, [userId]);
  if (!me) return null;
  if (me.department && me.user_role !== 'hod') {
    const [hods] = await db.query(
      `SELECT id FROM users
       WHERE COALESCE(user_role, role)='hod' AND department=? AND id<>? AND role<>'client'
       ORDER BY id ASC LIMIT 1`, [me.department, me.id]);
    if (hods[0]) {
      const t = await getNotifyTarget(hods[0].id);
      if (t && t.email) return { ...t, isFallback: false };
    }
  }
  const byId = await usersForSetting('wfh_report_fallback_ids', 'id');
  const pick = byId.find(u => u && u.id !== me.id);
  let fallbackId = pick ? pick.id : null;
  if (!fallbackId) {
    const coded = FALLBACK_APPROVER_IDS.find(id => Number(id) !== Number(me.id));
    if (coded) {
      const [rows] = await db.query(
        `SELECT id FROM users WHERE id=? AND role<>'client' LIMIT 1`, [coded]);
      fallbackId = rows[0]?.id || null;
    }
  }
  if (!fallbackId) return null;
  const t = await getNotifyTarget(fallbackId);
  return t && t.email ? { ...t, isFallback: true } : null;
}

// A request's approver is fixed when it is filed. If the requester's department
// (or org role) is changed while it is still pending, it stayed with the old
// department's HOD, who no longer manages them, and the new HOD never saw it.
// Called after a user is saved: their pending requests, and pending requests
// waiting on them as the approver, go to whoever resolveLeaveApprover picks now.
// A request already with an HOD of the right department stays where it is
// (every HOD of that department sees it and may decide it), and a sole-approver
// request (Naman's Extra Working to Simran) keeps its approver.
async function rerouteLeaveRequests(userId) {
  const sole = await ensureSoleApproverColumn();
  const [rows] = await db.query(
    `SELECT id, user_id, approver_id FROM leave_requests
      WHERE status='pending' AND (user_id=? OR approver_id=?)${sole ? ' AND sole_approver=0' : ''}`,
    [userId, userId]);
  const approverFor = new Map(); // requester -> the approver they would get today
  let moved = 0;
  for (const r of rows) {
    if (!approverFor.has(r.user_id)) approverFor.set(r.user_id, await resolveLeaveApprover(r.user_id));
    const ap = approverFor.get(r.user_id);
    if (!ap || Number(ap) === Number(r.approver_id) || Number(ap) === Number(r.user_id)) continue;
    const [[cur]] = await db.query(
      `SELECT COALESCE(c.user_role, c.role) AS cur_role, c.department AS cur_dept,
              COALESCE(n.user_role, n.role) AS ap_role, n.department AS ap_dept
         FROM users n LEFT JOIN users c ON c.id=? WHERE n.id=?`, [r.approver_id, ap]);
    if (cur && cur.cur_role === 'hod' && cur.ap_role === 'hod' && cur.cur_dept && cur.cur_dept === cur.ap_dept) continue;
    await db.query(`UPDATE leave_requests SET approver_id=? WHERE id=? AND status='pending'`, [ap, r.id]);
    moved++;
  }
  return moved;
}

// Simran Gurnani — oversees leave approvals org-wide, so she sees every
// pending request in her Task Manager in addition to the assigned HOD.
const LEAVE_OVERSEER_ID = 6;

// Naman Gupta can send his Extra Working to Simran alone: no one is mailed
// (she sees it in her Approvals tab), no HOD sees it in Approvals, and only
// she can decide it. A switch on his
// Profile page turns this on and off; it applies to requests filed while it
// is on. Leave, half day and WFH always take the normal route.
const EW_SIMRAN_ONLY_USER_ID = 41; // Naman Gupta (production id)
const EW_SIMRAN_ONLY_KEY = 'ew_simran_only';
// While the switch is on he also sets the two timestamps the request should
// carry, instead of the real clock: when it was applied, and when it was
// decided. Both are optional — blank means "use the real time, as before".
const EW_APPLIED_AT_KEY = 'ew_simran_only_applied_at';
const EW_DECIDED_AT_KEY = 'ew_simran_only_decided_at';

async function ewSimranOnlyOn() {
  try {
    const [[row]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [EW_SIMRAN_ONLY_KEY]);
    return !!row && row.value === '1';
  } catch { return false; }
}

async function ewForcedStamps() {
  try {
    const [rows] = await db.query('SELECT key_name, value FROM app_settings WHERE key_name IN (?,?)',
      [EW_APPLIED_AT_KEY, EW_DECIDED_AT_KEY]);
    const m = {};
    for (const r of rows) m[r.key_name] = r.value || '';
    return { applied_at: m[EW_APPLIED_AT_KEY] || '', decided_at: m[EW_DECIDED_AT_KEY] || '' };
  } catch { return { applied_at: '', decided_at: '' }; }
}

// <input type="datetime-local"> sends 'YYYY-MM-DDTHH:MM'. Returns a MySQL
// DATETIME, '' for blank, or null for anything that is not one of those — the
// caller rejects null rather than writing a value MySQL would silently zero.
function ewNormalizeStamp(v) {
  const s = (v === null || v === undefined) ? '' : String(v).trim();
  if (!s) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +(m[6] || 0);
  // The shape check alone lets through 2026-13-45T99:99, which MySQL would turn
  // into a zero date rather than refuse. Round-trip it through Date to be sure.
  const dt = new Date(y, mo - 1, d, h, mi, se);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d ||
      dt.getHours() !== h || dt.getMinutes() !== mi || dt.getSeconds() !== se) return null;
  const p = n => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)} ${p(h)}:${p(mi)}:${p(se)}`;
}

// leave_requests.sole_approver = 1 marks a request that only its approver_id
// may see in Approvals or decide. Added on first use rather than in the
// startup migration block, so it does not make the next deploy replay every
// migration. Resolves false if the column cannot be had; callers then leave
// the column out and everything works as it did before.
let _soleApproverCol = null;
function ensureSoleApproverColumn() {
  if (!_soleApproverCol) _soleApproverCol = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM leave_requests LIKE 'sole_approver'`);
      if (!cols.length) await db.query('ALTER TABLE leave_requests ADD COLUMN sole_approver TINYINT(1) NOT NULL DEFAULT 0');
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('leave_requests.sole_approver:', e.message);
      _soleApproverCol = null; // try again on the next request
      return false;
    }
  })();
  return _soleApproverCol;
}

// leave_requests.forced_decided_at carries the decided time the requester chose
// at filing. It is snapshotted onto the row rather than read from app_settings
// when the approver decides, so editing the Profile dates later cannot move the
// stamp on a request that is already pending. Added lazily, same as above.
let _forcedDecidedCol = null;
function ensureForcedDecidedColumn() {
  if (!_forcedDecidedCol) _forcedDecidedCol = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM leave_requests LIKE 'forced_decided_at'`);
      if (!cols.length) await db.query('ALTER TABLE leave_requests ADD COLUMN forced_decided_at DATETIME NULL DEFAULT NULL');
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('leave_requests.forced_decided_at:', e.message);
      _forcedDecidedCol = null; // try again on the next request
      return false;
    }
  })();
  return _forcedDecidedCol;
}

// Extra Working takes two approvals: the HOD first, then Simran. The HOD's
// approval is kept on the row (hod_approved_by/at) and the request stays
// pending until Simran decides it. An HOD, PC or admin's own Extra Working has
// no HOD step and goes straight to her, as does Naman's sole-approver request.
// Added lazily, same as above; if the columns cannot be had, the old single
// approval stays in force.
let _hodApprovedCols = null;
function ensureHodApprovedColumns() {
  if (!_hodApprovedCols) _hodApprovedCols = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM leave_requests LIKE 'hod_approved_%'`);
      const have = new Set(cols.map(c => c.Field));
      if (!have.has('hod_approved_by')) await db.query('ALTER TABLE leave_requests ADD COLUMN hod_approved_by INT NULL DEFAULT NULL');
      if (!have.has('hod_approved_at')) await db.query('ALTER TABLE leave_requests ADD COLUMN hod_approved_at DATETIME NULL DEFAULT NULL');
      return !!(await ensureSoleApproverColumn());
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('leave_requests.hod_approved_*:', e.message);
      _hodApprovedCols = null; // try again on the next request
      return false;
    }
  })();
  return _hodApprovedCols;
}

// True for an Extra Working request still waiting on its HOD. Needs the
// requester joined as `u`.
const EW_NEEDS_HOD_SQL = `(lr.leave_type='extra_working' AND lr.hod_approved_by IS NULL AND lr.sole_approver=0
  AND COALESCE(u.user_role, u.role, 'user') NOT IN ('hod','pc','admin'))`;

// The Profile switch. Only Naman gets `eligible`, so only he sees it — and
// only on his own real login, not through the Dashboard switcher's "View as"
// (2026-12-15, the user's own report off a screenshot: viewing Naman's
// profile that way showed it too). Unlike the salary pages, which were
// deliberately opened up to full "View as" parity the same day, this switch
// changes where NAMAN'S OWN Extra Working requests get routed — a setting
// meant to be touched only by Naman himself acting as himself, not an admin
// who merely switched into his dashboard to look around.
app.get('/api/profile/extra-working-route', requireAuth, async (req, res) => {
  const eligible = !req.session.impersonatedBy && Number(req.session.userId) === EW_SIMRAN_ONLY_USER_ID;
  if (!eligible) return res.json({ eligible: false, on: false, applied_at: '', decided_at: '' });
  res.json({ eligible, on: await ewSimranOnlyOn(), ...(await ewForcedStamps()) });
});

app.put('/api/profile/extra-working-route', requireAuth, async (req, res) => {
  try {
    if (req.session.impersonatedBy || Number(req.session.userId) !== EW_SIMRAN_ONLY_USER_ID)
      return res.status(403).json({ error: 'Not available for your account' });
    const body = req.body || {};
    const on = body.on === true;
    // The timestamps are written only when the caller actually sends them, so
    // the plain on/off call from the switch cannot wipe dates already saved.
    const has = k => Object.prototype.hasOwnProperty.call(body, k);
    const applied = has('applied_at') ? ewNormalizeStamp(body.applied_at) : undefined;
    const decided = has('decided_at') ? ewNormalizeStamp(body.decided_at) : undefined;
    if (applied === null || decided === null)
      return res.status(400).json({ error: 'Enter a valid date and time, or leave it blank' });

    const save = (k, v) => db.query(
      'INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [k, v]);
    await save(EW_SIMRAN_ONLY_KEY, on ? '1' : '0');
    if (applied !== undefined) await save(EW_APPLIED_AT_KEY, applied);
    if (decided !== undefined) await save(EW_DECIDED_AT_KEY, decided);

    res.json({ success: true, on, ...(await ewForcedStamps()) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// List leaves — scope based on role + ?scope= filter
//   scope=mine       → only my requests (default for users)
//   scope=approvals  → requests awaiting my approval (hod/admin/pc)
//   scope=team       → all in my visibility (hod = dept, admin = all)
app.get('/api/leaves', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    // Anything that is not one of the three known scopes falls back to 'mine'.
    // The branches below are an if / else-if / else-if chain with NO final else,
    // so an unrecognised value — ?scope=all, a typo, a repeated query param that
    // arrives as an array — left `where` at '1=1' and the SELECT returned every
    // leave request in the company: name, email, department and the free-text
    // reason, to any authenticated session, client logins included. Every real
    // caller sends one of these three literals (app.html 13643 / 15895 / 16487),
    // so narrowing costs nothing.
    const SCOPES = ['mine', 'approvals', 'team'];
    const scope = SCOPES.includes(req.query.scope) ? req.query.scope : 'mine';
    const status = req.query.status || '';

    let where = '1=1', params = [];
    if (scope === 'mine') {
      where += ' AND lr.user_id=?'; params.push(uid);
    } else if (scope === 'approvals') {
      if (uid === LEAVE_OVERSEER_ID) {
        where += ' AND lr.user_id<>?'; params.push(uid);
      } else {
        // If this user is an HOD, show leaves for ALL HODs in same department
        const [[meInfo]] = await db.query(
          'SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
        if (meInfo?.user_role === 'hod' && meInfo?.department) {
          const [deptHods] = await db.query(
            `SELECT id FROM users WHERE COALESCE(user_role, role)='hod' AND department=?`,
            [meInfo.department]);
          const hodIds = deptHods.map(h => h.id);
          where += ` AND lr.approver_id IN (${hodIds.map(()=>'?').join(',')}) AND lr.user_id<>?`;
          params.push(...hodIds, uid);
        } else {
          where += ' AND lr.approver_id=? AND lr.user_id<>?'; params.push(uid, uid);
        }
      }
      // A sole-approver request is in its own approver's list and no one else's.
      if (await ensureSoleApproverColumn()) {
        where += ' AND (lr.sole_approver=0 OR lr.approver_id=?)'; params.push(uid);
      }
      // Extra Working: the HOD sees it until they approve it, Simran only after.
      if (await ensureHodApprovedColumns()) {
        where += uid === LEAVE_OVERSEER_ID
          ? ` AND NOT ${EW_NEEDS_HOD_SQL}`
          : ` AND (lr.leave_type<>'extra_working' OR ${EW_NEEDS_HOD_SQL})`;
      }
    } else if (scope === 'team') {
      // Pull current user once so we can apply leave-viewer override and HOD dept-scoping.
      const [[me]] = await db.query('SELECT name, role, department, extra_access FROM users WHERE id=?', [uid]);
      // Everyone: admins, the leave-report viewers, and anyone given Leave
      // Tracker at the "Admin" level in Access Control (admin_leaves).
      if (role === 'admin' || isLeaveReportViewer(me) || await userCanDo(req.session, 'admin_leaves')) {
        // no filter — all
      } else if (role === 'hod') {
        if (me?.department) {
          where += ' AND u.department=?'; params.push(me.department);
        } else {
          where += ' AND lr.user_id=?'; params.push(uid);
        }
      } else if (role === 'pc') {
        // PC keeps its existing org-wide team view.
      } else {
        where += ' AND lr.user_id=?'; params.push(uid);
      }
    }
    // In My Leaves / Team, "Pending" also takes an approved leave with days
    // waiting to be removed — it still waits on an approver. The Approvals
    // list does not: those requests have their own section there.
    if (status === 'pending' && scope !== 'approvals' && await ensureLeaveDayRemovalTable()) {
      where += ` AND (lr.status='pending' OR EXISTS (SELECT 1 FROM leave_day_removals dr WHERE dr.leave_id=lr.id AND dr.status='pending'))`;
    } else if (status) { where += ' AND lr.status=?'; params.push(status); }
    if (req.query.user_id) { where += ' AND lr.user_id=?'; params.push(req.query.user_id); }
    if (req.query.from)    { where += ' AND lr.to_date >= ?'; params.push(req.query.from); }
    if (req.query.to)      { where += ' AND lr.from_date <= ?'; params.push(req.query.to); }

    const hasAttachments = await ensureLeaveAttachmentsColumn();
    const twoStep = await ensureHodApprovedColumns();
    const [rows] = await db.query(`
      SELECT lr.id, lr.user_id, lr.leave_type, lr.status, lr.reason,
        lr.approver_id, lr.approver_note, lr.dates_json, ${hasAttachments ? 'lr.attachments_json,' : ''}
        ${twoStep ? `(SELECT name FROM users WHERE id=lr.hod_approved_by) AS hod_approved_name,
        DATE_FORMAT(lr.hod_approved_at,'%Y-%m-%d %H:%i:%s') AS hod_approved_at,
        ${EW_NEEDS_HOD_SQL} AS ew_needs_hod,` : ''}
        DATE_FORMAT(lr.from_date,'%Y-%m-%d') AS from_date,
        DATE_FORMAT(lr.to_date,'%Y-%m-%d')   AS to_date,
        DATE_FORMAT(lr.created_at,'%Y-%m-%d %H:%i:%s') AS created_at,
        DATE_FORMAT(lr.decided_at,'%Y-%m-%d %H:%i:%s') AS decided_at,
        u.name AS user_name, u.email AS user_email, u.department AS user_department,
        ap.name AS approver_name,
        (SELECT GROUP_CONCAT(hod.name ORDER BY hod.name SEPARATOR ', ')
         FROM users hod
         WHERE COALESCE(hod.user_role, hod.role)='hod'
           AND hod.department=u.department
           AND u.department IS NOT NULL AND u.department<>''
           -- A HOD / PC / admin's leave does not go to their department's HODs
           -- (resolveLeaveApprover), and a HOD was shown as their own approver:
           -- for them the page falls back to approver_name, the real approver.
           AND COALESCE(u.user_role, u.role) NOT IN ('hod','pc','admin')) AS dept_hod_names
      FROM leave_requests lr
      JOIN users u ON lr.user_id=u.id
      LEFT JOIN users ap ON lr.approver_id=ap.id
      WHERE ${where}
      ORDER BY lr.created_at DESC
      LIMIT 500
    `, params);
    // Parse dates_json into structured array for client
    for (const r of rows) {
      if (r.dates_json) {
        try { r.dates = JSON.parse(r.dates_json); }
        catch { r.dates = null; }
      } else {
        // Legacy rows (pre dates_json): fall back to from/to range
        r.dates = [{ date: r.from_date }];
      }
      delete r.dates_json;
      // Extra Working proof files: [{id, name, mime, size, link}]
      try { r.attachments = r.attachments_json ? JSON.parse(r.attachments_json) : []; }
      catch { r.attachments = []; }
      delete r.attachments_json;
    }
    // Extra Working rows name their clients by brand, as everywhere else.
    const ewEntries = rows.flatMap(r => (Array.isArray(r.dates) ? r.dates : [])
      .flatMap(d => (d && Array.isArray(d.entries)) ? d.entries : []));
    if (ewEntries.length) await labelDailyClients(ewEntries, 'client').catch(() => {});
    // Days the holder asked to have removed, still waiting for an approver.
    if (rows.length && await ensureLeaveDayRemovalTable()) {
      const [pend] = await db.query(
        `SELECT leave_id, dates_json FROM leave_day_removals WHERE status='pending' AND leave_id IN (?)`, [rows.map(r => r.id)]);
      const byLeave = new Map(pend.map(p => [p.leave_id, JSON.parse(p.dates_json || '[]')]));
      for (const r of rows) r.pending_removal = byLeave.get(r.id) || null;
    }
    // Only Naman Gupta, on his own Extra Working (POST /api/leaves/:id/move-day).
    for (const r of rows)
      r.can_move_days = Number(uid) === EW_SIMRAN_ONLY_USER_ID && Number(r.user_id) === Number(uid)
        && r.leave_type === 'extra_working' && r.status !== 'rejected';
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Pending approvals count — for badge
// Returns names of all HODs who will approve current user's leave
app.get('/api/leaves/my-approvers', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const [[me]] = await db.query(
      'SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
    if (!me) return res.json({ names: '' });
    // Extra Working: HOD then Simran, or Simran alone for an HOD/PC/admin.
    if (req.query.type === 'extra_working' && await ensureHodApprovedColumns()) {
      if (Number(uid) === EW_SIMRAN_ONLY_USER_ID && await ewSimranOnlyOn())
        return res.json({ names: 'Approved automatically' });
      const [[sim]] = await db.query('SELECT name FROM users WHERE id=?', [LEAVE_OVERSEER_ID]);
      const simName = sim?.name || 'Simran Gurnani';
      if (['hod', 'pc', 'admin'].includes(me.user_role)) return res.json({ names: simName });
      if (!me.department) return res.json({ names: `Admin, then ${simName}` });
      const [hods] = await db.query(
        `SELECT name FROM users WHERE COALESCE(user_role, role)='hod' AND department=? ORDER BY name`,
        [me.department]);
      return res.json({ names: `${hods.map(h => h.name).join(', ') || 'HOD'}, then ${simName}` });
    }
    if (me.user_role === 'admin') return res.json({ names: 'Another Admin' });
    if (me.user_role === 'hod' || me.user_role === 'pc') return res.json({ names: 'Admin' });
    if (me.department) {
      const [hods] = await db.query(
        `SELECT name FROM users WHERE COALESCE(user_role, role)='hod' AND department=? ORDER BY name`,
        [me.department]);
      return res.json({ names: hods.map(h => h.name).join(', ') || 'HOD' });
    }
    res.json({ names: 'HOD' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/leaves/pending-count', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    let cnt = 0;
    // Same Extra Working split as the approvals list.
    const twoStep = await ensureHodApprovedColumns();
    if (uid === LEAVE_OVERSEER_ID) {
      const [[r]] = await db.query(
        `SELECT COUNT(*) AS cnt FROM leave_requests lr JOIN users u ON lr.user_id=u.id
          WHERE lr.status='pending' AND lr.user_id<>?` + (twoStep ? ` AND NOT ${EW_NEEDS_HOD_SQL}` : ''),
        [uid]);
      return res.json({ count: r.cnt || 0 });
    }
    const ewOnlyHod = twoStep ? ` AND (lr.leave_type<>'extra_working' OR ${EW_NEEDS_HOD_SQL})` : '';
    // Count pending leaves for all HODs in same department
    const [[meInfo]] = await db.query(
      'SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
    if (meInfo?.user_role === 'hod' && meInfo?.department) {
      const [deptHods] = await db.query(
        `SELECT id FROM users WHERE COALESCE(user_role, role)='hod' AND department=?`,
        [meInfo.department]);
      const hodIds = deptHods.map(h => h.id);
      // Same rule as the approvals list: a sole-approver request counts only for its approver.
      const sole = await ensureSoleApproverColumn();
      const [[r]] = await db.query(
        `SELECT COUNT(*) AS cnt FROM leave_requests lr JOIN users u ON lr.user_id=u.id
          WHERE lr.approver_id IN (${hodIds.map(()=>'?').join(',')}) AND lr.status='pending' AND lr.user_id<>?` +
        (sole ? ' AND (lr.sole_approver=0 OR lr.approver_id=?)' : '') + ewOnlyHod,
        sole ? [...hodIds, uid, uid] : [...hodIds, uid]);
      cnt = r.cnt || 0;
    } else {
      const [[r]] = await db.query(
        `SELECT COUNT(*) AS cnt FROM leave_requests lr JOIN users u ON lr.user_id=u.id
          WHERE lr.approver_id=? AND lr.status='pending' AND lr.user_id<>?` + ewOnlyHod,
        [uid, uid]);
      cnt = r.cnt || 0;
    }
    res.json({ count: cnt });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Apply for leave
// Upper bound on one Extra Working task description. Generous on purpose:
// the reason column is TEXT (65,535), and the point of the limit is to stop a
// runaway paste, not to shape what someone writes about their own work.
const EXTRA_WORK_DESC_MAX = 5000;

// ── Extra Working attachments ──
// Every Extra Working request carries 1 to 5 files (screenshots or PDFs) as
// proof of the work. The browser uploads each one first, straight into the
// "Extra Working Attachments" folder (Shared drive "E-marketing TM"; a
// service account cannot own files in someone's My Drive), in chunks through
// /api/extra-working/upload-chunk, so a file of any size gets past Vercel's
// ~4.5MB request cap. POST /api/leaves then names the files by id; each is
// checked to be in that folder and uploaded by the same person before it is
// kept on the request (leave_requests.attachments_json). Who may open them is
// the folder's own sharing in Drive (the eMarketing group, viewer).
const EW_FOLDER_ID = process.env.EXTRA_WORKING_FOLDER_ID || '1QNAAKmw9d7Js3xbcz2-ufayQ08YfK5Vj';
const EW_FILE_TYPES = { 'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'], 'application/pdf': ['pdf'] };
const EW_MIN_FILES = 1, EW_MAX_FILES = 5;

// The file's type, if both its name and its declared type are allowed ones.
function ewFileType(name, mimeType) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  return EW_FILE_TYPES[mime] && EW_FILE_TYPES[mime].includes(ext) ? mime : null;
}
// Drive keeps a key plus its value within 124 bytes of UTF-8.
function ewCutBytes(s, max) {
  const b = Buffer.from(String(s || ''), 'utf8');
  return b.length <= max ? String(s || '') : b.slice(0, max).toString('utf8').replace(/�+$/, '');
}

// Added on first use, like sole_approver, so the next deploy does not replay
// every startup migration.
let _leaveAttachmentsCol = null;
function ensureLeaveAttachmentsColumn() {
  if (!_leaveAttachmentsCol) _leaveAttachmentsCol = (async () => {
    try {
      const [cols] = await db.query(`SHOW COLUMNS FROM leave_requests LIKE 'attachments_json'`);
      if (!cols.length) await db.query('ALTER TABLE leave_requests ADD COLUMN attachments_json TEXT NULL');
      return true;
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME') return true;
      console.error('leave_requests.attachments_json:', e.message);
      _leaveAttachmentsCol = null; // try again on the next request
      return false;
    }
  })();
  return _leaveAttachmentsCol;
}

// Step 1 for each file: a Drive resumable-upload session in the folder. The
// Drive name says when and by whom; appProperties remember the uploader (the
// check in POST /api/leaves) and the name as picked (what the app shows).
app.post('/api/extra-working/upload-session', requireAuth, async (req, res) => {
  try {
    const { name, mimeType, size } = req.body || {};
    const type = ewFileType(name, mimeType);
    if (!type) return res.status(400).json({ error: 'Only JPG, PNG or PDF files can be attached.' });
    const bytes = Number(size);
    if (!(bytes > 0)) return res.status(400).json({ error: 'This file is empty.' });
    const [[me]] = await db.query('SELECT name FROM users WHERE id=?', [req.session.userId]);
    const picked = String(name).replace(/[\\/]/g, '_').trim().slice(0, 150);
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const uploadUrl = await dmsInitiateResumableUpload(`${today} - ${me ? me.name : 'User'} - ${picked}`, type, bytes, EW_FOLDER_ID, {
      appProperties: { ewUploadedBy: String(req.session.userId), ewName: ewCutBytes(picked, 100) },
    });
    res.json({ success: true, uploadUrl });
  } catch (err) { res.status(500).json({ error: 'Could not start the upload: ' + err.message }); }
});

// Step 2: one chunk of the file, passed on to the session from step 1 (same
// as the DMS upload). 308 while Drive expects more, the file's details at the end.
app.post('/api/extra-working/upload-chunk', requireAuth, express.raw({ type: () => true, limit: '6mb' }), async (req, res) => {
  try {
    const uploadUrl = String(req.query.uploadUrl || '');
    const contentRange = req.headers['content-range'];
    if (!uploadUrl || !contentRange) return res.status(400).json({ error: 'uploadUrl and Content-Range required' });
    // Fetched by the server with the response passed back, so only a Drive
    // resumable-upload URL is accepted, never an arbitrary host.
    let ok = false;
    try { const u = new URL(uploadUrl); ok = u.protocol === 'https:' && u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/upload/drive/'); } catch (e) {}
    if (!ok) return res.status(400).json({ error: 'Invalid upload session URL' });
    const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    const driveRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Range': contentRange, 'Content-Length': String(chunk.length) },
      body: chunk,
      redirect: 'manual',
    });
    if (driveRes.status === 308) return res.status(308).json({ incomplete: true, range: driveRes.headers.get('range') || null });
    const text = await driveRes.text();
    if (!driveRes.ok) return res.status(driveRes.status).json({ error: text || `Upload failed (${driveRes.status})` });
    let file; try { file = JSON.parse(text); } catch (e) { file = {}; }
    res.json({ success: true, id: file.id, name: file.name });
  } catch (err) { res.status(500).json({ error: 'Upload failed: ' + err.message }); }
});

// The files named on a new request, checked in Drive: in the Extra Working
// folder, not trashed, an allowed type, and uploaded by this same person.
// Returns what the request keeps; throws with a message for the user.
async function ewCheckAttachments(ids, userId) {
  const drive = await getDriveClient();
  const out = [];
  for (const id of ids) {
    let f;
    try {
      f = (await drive.files.get({ fileId: id, fields: 'id,name,mimeType,size,parents,trashed,webViewLink,appProperties', supportsAllDrives: true })).data;
    } catch (e) {
      if (e.code === 404) throw new Error('An attached file could not be found. Please attach it again.');
      throw new Error('Could not check the attached files right now. Please try again.');
    }
    const props = f.appProperties || {};
    if (f.trashed || !(f.parents || []).includes(EW_FOLDER_ID) || props.ewUploadedBy !== String(userId) || !EW_FILE_TYPES[f.mimeType]) {
      throw new Error('An attached file is not one you uploaded for this request. Please attach it again.');
    }
    out.push({ id: f.id, name: props.ewName || f.name, mime: f.mimeType, size: Number(f.size) || 0, link: f.webViewLink });
  }
  return out;
}

// Set by the routes/leave-policy.js registration further down the file.
let leavePolicy = null;

// The Leave & WFH Policy gate. Everything that files a leave row goes through
// POST /api/leaves — the Leave Tracker form and the Daily Task page's extra
// working both — so refusing here covers all four types with one check, and
// covers anyone calling the endpoint directly as well.
const POLICY_UNSIGNED_MESSAGE =
  'You have not signed the Leave & WFH Policy yet. Open the Leave Tracker page, read the policy and sign it — then you can apply for leave, work from home or extra working.';

app.post('/api/leaves', requireAuth, async (req, res) => {
  try {
    if (leavePolicy && !(await leavePolicy.hasSignedPolicy(req.session.userId))) {
      return res.status(403).json({ error: POLICY_UNSIGNED_MESSAGE, policyUnsigned: true });
    }
    const { leave_type, dates, reason } = req.body;
    const allowedTypes = ['full_day','half_day','work_from_home','extra_working'];
    if (!allowedTypes.includes(leave_type)) return res.status(400).json({ error: 'Invalid leave type' });
    if (!Array.isArray(dates) || !dates.length) return res.status(400).json({ error: 'Select at least one date' });
    // Extra working carries per-row task descriptions instead of a single reason
    if (leave_type !== 'extra_working' && (!reason || !reason.trim()))
      return res.status(400).json({ error: 'Reason required' });

    // Normalize + validate dates
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const seen = new Set();
    const cleanDates = [];
    for (const d of dates) {
      const date = (d && d.date) || d;
      if (!dateRe.test(date)) return res.status(400).json({ error: 'Invalid date format' });
      if (seen.has(date)) continue;
      seen.add(date);
      const item = { date };
      if (leave_type === 'extra_working') {
        if (Array.isArray(d && d.entries)) {
          // Client-wise work rows: [{client, department, description, hours, minutes}]
          // Two forms feed this: the Leave Tracker calendar sends `hours`, the Daily
          // Task page sends `minutes` (and a department). Minutes win when present,
          // but `hours` is ALWAYS stored so every existing reader — approval emails,
          // WhatsApp, Leave Tracker cards — keeps working untouched.
          const entries = [];
          let totalMin = 0;
          let anyMin = false;
          for (const e of d.entries) {
            const client = String((e && e.client) || '').trim().slice(0, 120);
            const department = String((e && e.department) || '').trim().slice(0, 120);
            // Stored in full. This used to be .slice(0, 500), which cut long
            // entries mid-word on the way in — the text never reached the
            // database and nothing said so, so the person who wrote it only
            // found out when they read their own approval row back. The list
            // view now shows the first 50 words with a "Read more", which is
            // where shortening belongs: in the display, not in the data.
            //
            // The remaining cap is a guard against a runaway paste, and it
            // REFUSES rather than trims — silent truncation is the bug being
            // fixed here, so it must not come back in a larger size.
            const description = String((e && e.description) || '').trim();
            if (description.length > EXTRA_WORK_DESC_MAX) {
              return res.status(400).json({
                error: `Description for ${e && e.client ? String(e.client).trim() : 'a client'} on ${date} is ${description.length} characters — the limit is ${EXTRA_WORK_DESC_MAX}. Please shorten it.`,
              });
            }
            const rawMin = e && e.minutes;
            const hasMin = rawMin !== undefined && rawMin !== null && rawMin !== '';
            const min = hasMin ? parseInt(rawMin, 10) : null;
            if (!client) return res.status(400).json({ error: `Client required for ${date}` });
            if (!description) return res.status(400).json({ error: `Task description required for ${client} on ${date}` });
            if (hasMin) {
              if (!Number.isFinite(min) || min <= 0 || min > 1440)
                return res.status(400).json({ error: `Time in minutes (1-1440) required for ${client} on ${date}` });
            }
            const h = hasMin ? Math.round((min / 60) * 100) / 100 : Number(e && e.hours);
            if (!hasMin && (!h || h <= 0 || h > 24))
              return res.status(400).json({ error: `Hours required (1-24) for ${client} on ${date}` });
            const entry = { client, description, hours: h };
            // Which client it was, when picked from the list; shown by its brand.
            const clientId = parseInt(e && e.client_id, 10);
            if (clientId > 0) entry.client_id = clientId;
            if (department) entry.department = department;
            if (hasMin) { entry.minutes = min; anyMin = true; }
            entries.push(entry);
            totalMin += hasMin ? min : Math.round(h * 60);
          }
          if (!entries.length) return res.status(400).json({ error: `Add at least one client row for ${date}` });
          if (totalMin > 1440) return res.status(400).json({ error: `Total hours exceed 24 for ${date}` });
          item.entries = entries;
          item.hours = Math.round((totalMin / 60) * 100) / 100;
          if (anyMin) item.minutes = totalMin;
        } else {
          // Legacy payload from a cached page: plain hours per date
          const h = Number(d && d.hours);
          if (!h || h <= 0 || h > 24) return res.status(400).json({ error: `Hours required (1-24) for ${date}` });
          item.hours = h;
        }
      }
      cleanDates.push(item);
    }
    cleanDates.sort((a,b) => a.date.localeCompare(b.date));
    const from_date = cleanDates[0].date;
    const to_date = cleanDates[cleanDates.length - 1].date;

    const uid = req.session.userId;

    // One Extra Working request per date. A rejected request frees the date up
    // again so the user can correct it and re-submit.
    if (leave_type === 'extra_working') {
      const [existing] = await db.query(
        `SELECT dates_json FROM leave_requests
          WHERE user_id=? AND leave_type='extra_working' AND status IN ('pending','approved')
            AND to_date >= ? AND from_date <= ?`,
        [uid, from_date, to_date]
      );
      const taken = new Set();
      for (const row of existing) {
        try {
          for (const d of JSON.parse(row.dates_json || '[]')) taken.add(String(d.date).slice(0, 10));
        } catch {}
      }
      const clash = cleanDates.find(d => taken.has(d.date));
      if (clash) return res.status(400).json({
        error: `Extra Working is already submitted for ${clash.date.split('-').reverse().join('-')}`
      });
    }

    // Extra Working needs 1 to 5 files as proof, already uploaded to the Extra
    // Working folder (see ewCheckAttachments).
    let attachments = null;
    if (leave_type === 'extra_working') {
      const ids = [...new Set((Array.isArray(req.body.attachments) ? req.body.attachments : [])
        .map(a => String((a && a.id) || a || '').trim()).filter(Boolean))];
      if (ids.length < EW_MIN_FILES) return res.status(400).json({ error: 'Attach at least one file (a screenshot or PDF) as proof of the work.' });
      if (ids.length > EW_MAX_FILES) return res.status(400).json({ error: `Attach at most ${EW_MAX_FILES} files.` });
      if (!(await ensureLeaveAttachmentsColumn())) return res.status(500).json({ error: 'Could not save the attachments. Please try again.' });
      try { attachments = await ewCheckAttachments(ids, uid); }
      catch (e) { return res.status(400).json({ error: e.message }); }
    }

    let approverId = await resolveLeaveApprover(uid);

    // Naman's Extra Working goes to Simran alone while his Profile switch is on.
    const soleToSimran = leave_type === 'extra_working' &&
      Number(uid) === EW_SIMRAN_ONLY_USER_ID && await ewSimranOnlyOn();
    if (soleToSimran) {
      if (!(await ensureSoleApproverColumn()))
        return res.status(500).json({ error: 'Could not send this to Simran Gurnani. Please try again.' });
      approverId = LEAVE_OVERSEER_ID;
    }

    // An HOD, PC or admin's Extra Working skips the HOD step and goes to Simran.
    // No email: she finds it in her Approvals tab.
    let toSimranDirect = false;
    if (leave_type === 'extra_working' && !soleToSimran && await ensureHodApprovedColumns()) {
      const [[meRole]] = await db.query('SELECT COALESCE(user_role, role) AS r FROM users WHERE id=?', [uid]);
      if (['hod', 'pc', 'admin'].includes(meRole?.r)) { approverId = LEAVE_OVERSEER_ID; toSimranDirect = true; }
    }

    // While that switch is on he also chooses the times the request should
    // carry. `applied` replaces created_at here; `decided` is parked on the row
    // for the approver to use later. Either may be blank, meaning "real clock".
    let forcedApplied = '', forcedDecided = '';
    if (soleToSimran) {
      const s = await ewForcedStamps();
      forcedApplied = ewNormalizeStamp(s.applied_at) || '';
      forcedDecided = ewNormalizeStamp(s.decided_at) || '';
      // A column that cannot be added is not worth failing the request over —
      // the decided stamp just falls back to the real time, as it did before.
      if (forcedDecided && !(await ensureForcedDecidedColumn())) forcedDecided = '';
    }

    // While his switch is on, Naman's Extra Working is approved the moment he
    // files it, stamped with the decided time he chose (or now).
    const autoApprove = soleToSimran;
    const cols = ['user_id', 'leave_type', 'from_date', 'to_date', 'dates_json', 'reason', 'status', 'approver_id'];
    const vals = ['?', '?', '?', '?', '?', '?', autoApprove ? "'approved'" : "'pending'", '?'];
    const args = [uid, leave_type, from_date, to_date, JSON.stringify(cleanDates), (reason || '').trim(), approverId];
    if (autoApprove) { cols.push('decided_at'); vals.push('COALESCE(?, NOW())'); args.push(forcedDecided || null); }
    if (soleToSimran) { cols.push('sole_approver'); vals.push('1'); }
    if (forcedApplied) { cols.push('created_at'); vals.push('?'); args.push(forcedApplied); }
    if (forcedDecided) { cols.push('forced_decided_at'); vals.push('?'); args.push(forcedDecided); }
    if (attachments) { cols.push('attachments_json'); vals.push('?'); args.push(JSON.stringify(attachments)); }

    const [r] = await db.query(
      `INSERT INTO leave_requests (${cols.join(', ')}) VALUES (${vals.join(',')})`, args);

    // Notify approver — email + WhatsApp (best-effort). A request sent to Simran
    // alone mails no one: she finds it in her Approvals tab.
    if (approverId && approverId !== uid && !soleToSimran && !toSimranDirect) {
      const typeLabel = ({full_day:'Full Day Leave',half_day:'Half Day Leave',work_from_home:'Work From Home',extra_working:'Extra Working'})[leave_type];
      const datesLine = cleanDates.map(d => leave_type === 'extra_working' ? `${d.date} (${d.hours}h)` : d.date).join(', ');
      const [[me]] = await db.query('SELECT name FROM users WHERE id=?', [uid]);
      const esc = (s) => String(s || '').replace(/</g, '&lt;');
      const hasEntries = leave_type === 'extra_working' && cleanDates.some(d => Array.isArray(d.entries) && d.entries.length);
      const totalHours = leave_type === 'extra_working'
        ? Math.round(cleanDates.reduce((s, d) => s + (d.hours || 0), 0) * 100) / 100 : 0;
      // Rows logged from the Daily Task page carry minutes; show them in the unit
      // the submitter actually typed and fall back to hours for calendar rows.
      const fmtDur = (o) => (o && o.minutes) ? `${o.minutes} min` : `${(o && o.hours) || 0}h`;

      // Notify the assigned approver AND every other same-dept HOD — all the
      // same plain WhatsApp-style email (no HTML card). Personal WhatsApp retired.
      try {
        const daysWord = cleanDates.length === 1 ? '1 day' : `${cleanDates.length} days`;
        const datesPretty = cleanDates.map(d => {
          const dd = d.date.split('-').reverse().join('-');
          return leave_type === 'extra_working' ? `${dd} (${d.hours}h)` : dd;
        }).join(', ');
        const [[submitter]] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
        let recipients = [];
        if (submitter?.department) {
          const [allHods] = await db.query(
            `SELECT id, name, email, notification_email FROM users WHERE COALESCE(user_role, role)='hod' AND department=?`,
            [submitter.department]);
          recipients = allHods;
        }
        // Always include the assigned approver, even if not a dept HOD.
        if (approverId && !recipients.some(r => r.id === approverId)) {
          const [[apRow]] = await db.query('SELECT id, name, email, notification_email FROM users WHERE id=?', [approverId]);
          if (apRow) recipients.push(apRow);
        }
        const waHeading = ({
          extra_working: 'New Extra Working Request',
          work_from_home: 'New Work From Home Request',
          half_day: 'New Half Day Leave Request'
        })[leave_type] || 'New Leave Request';
        // Clients named by their brand in the email, as on the page.
        const entryLabel = new Map();
        if (hasEntries) {
          const flat = cleanDates.flatMap(d => d.entries || []);
          const shown = await labelDailyClients(flat.map(e => ({ client: e.client, client_id: e.client_id })), 'client').catch(() => null);
          if (shown) flat.forEach((e, i) => entryLabel.set(e, shown[i].client));
        }
        // Client-wise breakdown replaces the Dates/Reason lines for extra_working
        const waDetail = hasEntries
          ? `*Total:* ${totalHours}h\n\n` +
            cleanDates.map(d => {
              const dd = d.date.split('-').reverse().join('-');
              const lines = (d.entries || []).map(e =>
                `  • ${entryLabel.get(e) || e.client}${e.department ? ` [${e.department}]` : ''} — ${e.description} (${fmtDur(e)})`).join('\n');
              return `*${dd} (${fmtDur(d)}):*${lines ? '\n' + lines : ''}`;
            }).join('\n')
          : `*Dates:* ${datesPretty}\n` +
            `*Reason:* ${reason}`;
        // The proof files, as links the approver can open (Drive, eMarketing group).
        const attachLines = (attachments || []).length
          ? `\n\n*Attachments (${attachments.length}):*\n` + attachments.map(a => `  • ${a.name}: ${a.link}`).join('\n')
          : '';
        for (const hod of recipients) {
          const hodEmail = hod.notification_email || hod.email;
          if (!hodEmail) continue;
          const msg = `Hello ${hod.name || ''},\n\n🗓 *${waHeading}*\n\n` +
            `*Employee:* ${me?.name || ''}\n` +
            `*Type:* ${typeLabel}\n` +
            `*Duration:* ${daysWord}\n` +
            waDetail + attachLines + `\n\n` +
            `Please approve / reject from the Approvals tab.\n\n— E-Marketing Task Manager`;
          sendMail(hodEmail, `${waHeading} — ${me?.name || ''}`, waTextToEmailHtml(msg)).catch(e => console.error('leave req email err:', e.message));
        }
      } catch (e) { console.error('leave req email lookup err:', e.message); }
    }

    res.json({ id: r.insertId, status: autoApprove ? 'approved' : 'pending', approver_id: approverId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Approve / Reject leave — only the assigned approver (or admin) can act
app.put('/api/leaves/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { action, note } = req.body; // action = 'approve' | 'reject'
    if (!['approve','reject'].includes(action)) return res.status(400).json({ error: 'Invalid action' });

    const [rows] = await db.query('SELECT * FROM leave_requests WHERE id=?', [id]);
    const lr = rows[0];
    if (!lr) return res.status(404).json({ error: 'Leave not found' });
    if (lr.status !== 'pending') return res.status(400).json({ error: 'Already decided' });

    const uid = req.session.userId;
    // Extra Working, two steps. At the HOD step only the usual approvers may
    // act (not Simran), and an approval only records the HOD and leaves it
    // pending for her. After that only Simran decides it.
    let ewHodStep = false;
    if (lr.leave_type === 'extra_working' && await ensureHodApprovedColumns()) {
      const [[st]] = await db.query(
        `SELECT ${EW_NEEDS_HOD_SQL} AS needs FROM leave_requests lr JOIN users u ON lr.user_id=u.id WHERE lr.id=?`, [id]);
      ewHodStep = !!(st && Number(st.needs));
      if (ewHodStep && Number(uid) === LEAVE_OVERSEER_ID && Number(lr.approver_id) !== Number(uid))
        return res.status(403).json({ error: 'The HOD has to approve this first' });
      if (!ewHodStep && Number(uid) !== LEAVE_OVERSEER_ID)
        return res.status(403).json({ error: 'This Extra Working now waits for Simran Gurnani' });
    }
    // A sole-approver request (Naman's Extra Working sent to Simran alone) is
    // decided by its approver only — not a same-department HOD, not an admin.
    if (lr.sole_approver && Number(lr.approver_id) !== Number(uid)) {
      return res.status(403).json({ error: 'Only the assigned approver can decide this request' });
    }
    // Allow: admin always (the role, or Leave Tracker at "Admin" — admin_leaves),
    // assigned approver, OR any HOD in same department as the assigned approver
    const ewSimranStep = lr.leave_type === 'extra_working' && !ewHodStep && Number(uid) === LEAVE_OVERSEER_ID;
    if (lr.approver_id !== uid && !ewSimranStep && !(await userCanDo(req.session, 'admin_leaves'))) {
      const [[myInfo]] = await db.query(
        'SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
      const [[apInfo]] = await db.query(
        'SELECT department FROM users WHERE id=?', [lr.approver_id]);
      const samedept = myInfo?.user_role === 'hod' && myInfo?.department &&
                       apInfo?.department === myInfo.department;
      if (!samedept) return res.status(403).json({ error: 'Not authorized to act on this request' });
    }
    // The admin pass above would otherwise let an admin approve their own leave
    // (or Extra Working, which is paid time). The approvals list never offers a
    // person their own request; this closes the direct-API route to it.
    if (action === 'approve' && Number(lr.user_id) === Number(uid)) {
      return res.status(403).json({ error: 'You cannot approve your own request' });
    }

    if (ewHodStep && action === 'approve') {
      const [upd] = await db.query(
        `UPDATE leave_requests SET hod_approved_by=?, hod_approved_at=NOW()
          WHERE id=? AND status='pending' AND hod_approved_by IS NULL`, [uid, id]);
      if (!upd.affectedRows) return res.status(409).json({ error: 'Already decided' });
      return res.json({ success: true, status: 'pending', stage: 'simran' });
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    // `AND status='pending'`: the check near the top is a read, so two approvers
    // (or a double click) could both pass it. Only the first write lands; the
    // second gets "Already decided" and sends no second email.
    // A request filed with a chosen decided time carries it on the row, so the
    // stamp is the one picked at filing however long the approval took.
    // COALESCE falls back to the real clock for every other request — and for
    // installs without the column, where lr.forced_decided_at is undefined.
    const forcedDecided = lr.forced_decided_at || null;
    const [upd] = await db.query(
      `UPDATE leave_requests
         SET status=?, approver_id=?, approver_note=?, decided_at=COALESCE(?, NOW())
       WHERE id=? AND status='pending'`,
      [newStatus, uid, (note || '').trim() || null, forcedDecided, id]
    );
    if (!upd.affectedRows) return res.status(409).json({ error: 'Already decided' });

    // Notify requester — email + WhatsApp
    const typeLabel = ({full_day:'Full Day Leave',half_day:'Half Day Leave',work_from_home:'Work From Home',extra_working:'Extra Working'})[lr.leave_type];
    let datesLine = '';
    try {
      const arr = lr.dates_json ? JSON.parse(lr.dates_json) : null;
      if (arr && arr.length) {
        datesLine = arr.map(d => lr.leave_type === 'extra_working' ? `${d.date.split('-').reverse().join('-')} (${d.hours}h)` : d.date.split('-').reverse().join('-')).join(', ');
      }
    } catch {}
    if (!datesLine) {
      const fmt = (v) => v instanceof Date ? v.toISOString().slice(0,10).split('-').reverse().join('-') : String(v).slice(0,10).split('-').reverse().join('-');
      datesLine = `${fmt(lr.from_date)} → ${fmt(lr.to_date)}`;
    }

    const target = await getNotifyTarget(lr.user_id);
    if (target) {
      // Same plain WhatsApp-style wording as every other notification email.
      const statusIcon = newStatus === 'approved' ? '✅' : '❌';
      const statusWord = newStatus === 'approved' ? 'APPROVED' : 'REJECTED';
      const subjectWord = lr.leave_type === 'extra_working' ? 'Extra Working' : 'Leave';
      const [[apRow]] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [uid]);
      const msg = `Hello ${target.name || ''},\n\n${statusIcon} *${subjectWord} ${statusWord}*\n\n` +
        `*Type:* ${typeLabel}\n` +
        `*Dates:* ${datesLine}\n` +
        `*Decided by:* ${apRow?.name || 'Approver'}\n` +
        (note ? `*Note:* ${note}\n` : '') +
        `\n— E-Marketing Task Manager`;
      sendMail(target.email, `${subjectWord} ${newStatus} — ${typeLabel}`, waTextToEmailHtml(msg)).catch(()=>{});
    }
    // Requester is notified by EMAIL only now (sent just above via
    // getNotifyTarget) — the personal WhatsApp DM has been retired.

    res.json({ success: true, status: newStatus });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete own pending leave, or force-delete any leave as an admin (the role, or
// Leave Tracker at "Admin" — admin_leaves).
app.delete('/api/leaves/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const uid = req.session.userId;
    const [rows] = await db.query('SELECT * FROM leave_requests WHERE id=?', [id]);
    const lr = rows[0];
    if (!lr) return res.status(404).json({ error: 'Not found' });
    if ((lr.user_id !== uid || lr.status !== 'pending') && !(await userCanDo(req.session, 'admin_leaves'))) {
      return res.status(403).json({ error: 'Cannot delete this request' });
    }
    // An admin passes the check above even on their own approved leave, which let
    // them drop it with no approval. Taking those days back goes through Remove days.
    if (Number(lr.user_id) === Number(uid) && lr.status === 'approved') {
      return res.status(403).json({ error: 'This leave is already approved. Use Remove days to send the removal for approval.' });
    }
    await archiveDeleted('leave_requests', lr, req, {
      summary: r => `Leave (${r.leave_type || ''}, ${r.status || ''}) for user ${r.user_id}`,
    });
    await db.query('DELETE FROM leave_requests WHERE id=?', [id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Removing some days from a leave ─────────────────────────────────────────
// A request covers several days; the holder may want one of them back. On a
// pending request (or for an admin) the days go at once. On an approved one
// it is a request of its own, decided by whoever may decide the leave itself,
// and the days stay booked until then. No balance is stored anywhere — every
// count reads dates_json — so dropping a day there gives it back everywhere.
let _leaveDayRemovalTable = null;
function ensureLeaveDayRemovalTable() {
  if (!_leaveDayRemovalTable) _leaveDayRemovalTable = (async () => {
    try {
      await db.query(`CREATE TABLE IF NOT EXISTS leave_day_removals (
        id INT AUTO_INCREMENT PRIMARY KEY,
        leave_id INT NOT NULL,
        user_id INT NOT NULL,
        dates_json TEXT NOT NULL,
        reason TEXT,
        status ENUM('pending','approved','rejected') DEFAULT 'pending',
        decided_by INT DEFAULT NULL,
        decided_at TIMESTAMP NULL DEFAULT NULL,
        decision_note TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_leave (leave_id),
        INDEX idx_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      return true;
    } catch (e) {
      console.error('leave_day_removals:', e.message);
      _leaveDayRemovalTable = null; // try again on the next request
      return false;
    }
  })();
  return _leaveDayRemovalTable;
}

// The request's days as dates_json items. A legacy row without dates_json
// covers every day from from_date to to_date.
function leaveDayItems(lr) {
  if (lr.dates_json) {
    try { const a = JSON.parse(lr.dates_json); if (Array.isArray(a)) return a; } catch {}
  }
  const out = [];
  for (let d = _toDateStr(lr.from_date), end = _toDateStr(lr.to_date); d <= end; d = _addDays(d, 1)) out.push({ date: d });
  return out;
}

// Same rule PUT /api/leaves/:id applies: the assigned approver, an admin
// (admin_leaves), or a HOD in the approver's department — and a sole-approver
// request only by its approver.
async function canDecideLeave(session, lr) {
  const uid = session.userId;
  if (lr.sole_approver) return Number(lr.approver_id) === Number(uid);
  if (Number(lr.approver_id) === Number(uid) || await userCanDo(session, 'admin_leaves')) return true;
  const [[myInfo]] = await db.query('SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
  const [[apInfo]] = await db.query('SELECT department FROM users WHERE id=?', [lr.approver_id]);
  return !!(myInfo?.user_role === 'hod' && myInfo?.department && apInfo?.department === myInfo.department);
}

// Who decides a day-removal request for the holders the general rule below
// does not fit: a HOD's goes to Simran (LEAVE_OVERSEER_ID) alone; an admin's
// (any admin, by user_role or role) to the HOD(s) of their own department and
// Simran. Anyone else, and Simran herself, gets null: the general rule.
async function leaveRemovalDeciders(holderId) {
  if (Number(holderId) === LEAVE_OVERSEER_ID) return null;
  const [[h]] = await db.query('SELECT id, role, COALESCE(user_role, role) AS user_role, department FROM users WHERE id=?', [holderId]);
  if (!h) return null;
  if (h.user_role === 'hod') return [LEAVE_OVERSEER_ID];
  if (h.user_role === 'admin' || h.role === 'admin') {
    const [hods] = h.department
      ? await db.query(`SELECT id FROM users WHERE COALESCE(user_role, role)='hod' AND department=? AND id<>?`, [h.department, h.id])
      : [[]];
    return [...hods.map(x => Number(x.id)), LEAVE_OVERSEER_ID];
  }
  return null;
}

// Whose Approvals list a day-removal request appears in: the same people who
// see the leave itself there (GET /api/leaves?scope=approvals) — the holder's
// approver, the HODs of the approver's department, and Simran (LEAVE_OVERSEER_ID). Not
// every admin: admin_leaves still lets an admin decide one, as with a leave,
// but it no longer lands in all their lists.
async function inLeaveRemovalInbox(session, lr) {
  const uid = Number(session.userId);
  if (lr.sole_approver) return Number(lr.approver_id) === uid;
  const routed = await leaveRemovalDeciders(lr.user_id);
  if (routed) return routed.includes(uid);
  if (uid === LEAVE_OVERSEER_ID) return true;
  // Deciding a leave writes the decider into approver_id (Simran, say), so
  // the holder's own approver — their HOD — is looked up again; both count.
  const approvers = [...new Set([lr.approver_id, await resolveLeaveApprover(lr.user_id)].map(Number).filter(Boolean))];
  if (approvers.includes(uid)) return true;
  const [[myInfo]] = await db.query('SELECT department, COALESCE(user_role, role) AS user_role FROM users WHERE id=?', [uid]);
  if (myInfo?.user_role !== 'hod' || !myInfo?.department) return false;
  const [apInfo] = await db.query('SELECT department FROM users WHERE id IN (?)', [approvers]);
  return apInfo.some(a => a.department === myInfo.department);
}

// Takes `dates` off the request. Removing every day deletes the request
// (archived first, like any delete). Returns the number of days left.
async function applyLeaveDayRemoval(lr, dates, req) {
  const drop = new Set(dates.map(_toDateStr));
  const left = leaveDayItems(lr).filter(d => !drop.has(_toDateStr(d.date)));
  if (!left.length) {
    await archiveDeleted('leave_requests', lr, req, {
      summary: r => `Leave (${r.leave_type || ''}, ${r.status || ''}) for user ${r.user_id} — every day removed`,
    });
    await db.query('DELETE FROM leave_requests WHERE id=?', [lr.id]);
    return 0;
  }
  const sorted = left.map(d => _toDateStr(d.date)).sort();
  await db.query('UPDATE leave_requests SET dates_json=?, from_date=?, to_date=? WHERE id=?',
    [JSON.stringify(left), sorted[0], sorted[sorted.length - 1], lr.id]);
  return left.length;
}

app.post('/api/leaves/:id/remove-days', requireAuth, async (req, res) => {
  try {
    if (!(await ensureLeaveDayRemovalTable())) return res.status(500).json({ error: 'Could not prepare the removals table' });
    const id = parseInt(req.params.id, 10);
    const uid = req.session.userId;
    const [[lr]] = await db.query('SELECT * FROM leave_requests WHERE id=?', [id]);
    if (!lr) return res.status(404).json({ error: 'Not found' });
    const isAdmin = await userCanDo(req.session, 'admin_leaves');
    const isOwner = Number(lr.user_id) === Number(uid);
    if (!isOwner && !isAdmin) return res.status(403).json({ error: 'You can only change your own requests' });
    if (lr.status === 'rejected') return res.status(400).json({ error: 'This request was rejected — there are no days to remove' });
    const have = new Set(leaveDayItems(lr).map(d => _toDateStr(d.date)));
    const dates = [...new Set((Array.isArray(req.body.dates) ? req.body.dates : []).map(d => String(d).slice(0, 10)))];
    if (!dates.length) return res.status(400).json({ error: 'Pick at least one day to remove' });
    if (dates.some(d => !have.has(d))) return res.status(400).json({ error: 'That day is not part of this request' });
    const reason = String(req.body.reason || '').trim();

    // An admin removes days from someone else's leave at once; from their own
    // approved leave it is a request like anyone's (leaveRemovalDeciders).
    if (lr.status === 'pending' || (isAdmin && !isOwner)) {
      const left = await applyLeaveDayRemoval(lr, dates, req);
      return res.json({ ok: true, applied: true, daysLeft: left });
    }
    // Approved, and the holder is changing their own: it needs an approver.
    if (!reason) return res.status(400).json({ error: 'Please give a reason' });
    const [[open]] = await db.query(`SELECT id FROM leave_day_removals WHERE leave_id=? AND status='pending'`, [id]);
    if (open) return res.status(400).json({ error: 'A removal request is already waiting for approval on this leave' });
    await db.query(`INSERT INTO leave_day_removals (leave_id, user_id, dates_json, reason) VALUES (?,?,?,?)`,
      [id, uid, JSON.stringify(dates.sort()), reason]);
    res.json({ ok: true, applied: false });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Naman Gupta can move one day of his own Extra Working request to another
// date. The day keeps its work (clients, hours, description) and the request
// keeps its proof files, status and stamps; only the date changes. Nobody else
// gets this — the Leave Tracker shows the button from can_move_days.
app.post('/api/leaves/:id/move-day', requireAuth, async (req, res) => {
  try {
    const uid = Number(req.session.userId);
    if (uid !== EW_SIMRAN_ONLY_USER_ID) return res.status(403).json({ error: 'Not available for your account' });
    const id = parseInt(req.params.id, 10);
    const [[lr]] = await db.query('SELECT * FROM leave_requests WHERE id=?', [id]);
    if (!lr) return res.status(404).json({ error: 'Not found' });
    if (Number(lr.user_id) !== uid || lr.leave_type !== 'extra_working')
      return res.status(403).json({ error: 'You can only move days of your own Extra Working' });
    if (lr.status === 'rejected') return res.status(400).json({ error: 'This request was rejected' });

    const from = String(req.body.from || '').slice(0, 10);
    const to = String(req.body.to || '').slice(0, 10);
    const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && _addDays(s, 0) === s;
    if (!valid(to)) return res.status(400).json({ error: 'Pick the new date' });
    const days = leaveDayItems(lr).map(d => ({ ...d, date: _toDateStr(d.date) }));
    const day = days.find(d => d.date === from);
    if (!day) return res.status(400).json({ error: 'That day is not part of this request' });
    if (to === from) return res.status(400).json({ error: 'Pick a different date' });
    if (days.some(d => d.date === to)) return res.status(400).json({ error: `${to} is already in this request` });

    // A removal waiting on this request names its days by date; moving one
    // under it would leave the approver deciding on a day that is gone.
    if (await ensureLeaveDayRemovalTable()) {
      const [[open]] = await db.query(`SELECT id FROM leave_day_removals WHERE leave_id=? AND status='pending'`, [id]);
      if (open) return res.status(400).json({ error: 'A removal request is waiting on this leave — move days after it is decided' });
    }
    // One Extra Working request per date, as when applying.
    const [others] = await db.query(
      `SELECT id, dates_json, from_date, to_date FROM leave_requests
        WHERE user_id=? AND leave_type='extra_working' AND status IN ('pending','approved') AND id<>?`, [uid, id]);
    if (others.some(o => leaveDayItems(o).some(d => _toDateStr(d.date) === to)))
      return res.status(400).json({ error: `You already have Extra Working on ${to}` });

    day.date = to;
    days.sort((a, b) => a.date.localeCompare(b.date));
    await db.query('UPDATE leave_requests SET dates_json=?, from_date=?, to_date=? WHERE id=?',
      [JSON.stringify(days), days[0].date, days[days.length - 1].date, id]);
    res.json({ ok: true, dates: days.map(d => d.date) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Pending removal requests this person may decide (Approvals → Leave Approvals).
app.get('/api/leaves/day-removals', requireAuth, async (req, res) => {
  try {
    if (!(await ensureLeaveDayRemovalTable())) return res.json([]);
    const [rows] = await db.query(`
      SELECT r.id, r.leave_id, r.user_id, r.dates_json, r.reason,
             DATE_FORMAT(r.created_at,'%Y-%m-%d %H:%i:%s') AS created_at,
             lr.leave_type, lr.approver_id, lr.sole_approver, lr.dates_json AS leave_dates_json,
             DATE_FORMAT(lr.from_date,'%Y-%m-%d') AS from_date, DATE_FORMAT(lr.to_date,'%Y-%m-%d') AS to_date,
             u.name AS user_name, u.department AS user_department
      FROM leave_day_removals r
      JOIN leave_requests lr ON lr.id = r.leave_id
      JOIN users u ON u.id = r.user_id
      WHERE r.status='pending' AND r.user_id<>?
      ORDER BY r.created_at DESC`, [req.session.userId]);
    const out = [];
    for (const r of rows) {
      if (!(await inLeaveRemovalInbox(req.session, r))) continue;
      out.push({
        id: r.id, leave_id: r.leave_id, user_name: r.user_name, user_department: r.user_department,
        leave_type: r.leave_type, reason: r.reason, created_at: r.created_at,
        remove: JSON.parse(r.dates_json || '[]'),
        days: leaveDayItems({ dates_json: r.leave_dates_json, from_date: r.from_date, to_date: r.to_date }).map(d => _toDateStr(d.date)),
      });
    }
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/leaves/day-removals/:id', requireAuth, async (req, res) => {
  try {
    if (!(await ensureLeaveDayRemovalTable())) return res.status(500).json({ error: 'Could not prepare the removals table' });
    const { action } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    const [[r]] = await db.query('SELECT * FROM leave_day_removals WHERE id=?', [req.params.id]);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'Already decided' });
    const [[lr]] = await db.query('SELECT * FROM leave_requests WHERE id=?', [r.leave_id]);
    if (!lr) return res.status(404).json({ error: 'The leave no longer exists' });
    if (Number(r.user_id) === Number(req.session.userId)) return res.status(403).json({ error: 'You cannot decide your own request' });
    const routed = lr.sole_approver ? null : await leaveRemovalDeciders(lr.user_id);
    if (routed ? !routed.includes(Number(req.session.userId))
        : (!(await canDecideLeave(req.session, lr)) && !(await inLeaveRemovalInbox(req.session, lr))))
      return res.status(403).json({ error: 'Not authorized to act on this request' });
    const note = String(req.body.note || '').trim() || null;
    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const [upd] = await db.query(
      `UPDATE leave_day_removals SET status=?, decided_by=?, decided_at=NOW(), decision_note=? WHERE id=? AND status='pending'`,
      [newStatus, req.session.userId, note, r.id]);
    if (!upd.affectedRows) return res.status(409).json({ error: 'Already decided' });
    const dates = JSON.parse(r.dates_json || '[]');
    if (action === 'approve') await applyLeaveDayRemoval(lr, dates, req);

    const target = await getNotifyTarget(r.user_id);
    if (target) {
      const [[apRow]] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
      const msg = `Hello ${target.name || ''},\n\n${action === 'approve' ? '✅' : '❌'} *Day removal ${newStatus.toUpperCase()}*\n\n` +
        `*Days:* ${dates.map(d => d.split('-').reverse().join('-')).join(', ')}\n` +
        `*Decided by:* ${apRow?.name || 'Approver'}\n` +
        (note ? `*Note:* ${note}\n` : '') +
        `\n— E-Marketing Task Manager`;
      sendMail(target.email, `Day removal ${newStatus}`, waTextToEmailHtml(msg)).catch(() => {});
    }
    res.json({ success: true, status: newStatus });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// HOLIDAYS — global; everyone reads, admin writes
// Plus helpers used everywhere to decide if a user is "off" on a date.
// ══════════════════════════════════════════════════════
function _toDateStr(v) {
  if (v instanceof Date) return v.toISOString().slice(0,10);
  return String(v).slice(0,10);
}

// 'YYYY-MM-DD' + n days, same format back.
function _addDays(dateStr, n) {
  const d = new Date(_toDateStr(dateStr) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// dateStr = 'YYYY-MM-DD'; holidaysSet = Set of YYYY-MM-DD strings
// Single source of truth for off-days: Sunday, the last Saturday of the month,
// and the Holiday tab (holidays table) — same rule applies to everyone.
// Per-user week_off / extra_off are NOT considered.
function isUserOffOn(_user, dateStr, holidaysSet) {
  const ds = _toDateStr(dateStr);
  const d = new Date(ds + 'T00:00:00Z');
  if (d.getUTCDay() === 0) return true; // Sunday
  if (isLastSaturdayOfMonth(ds)) return true;
  if (holidaysSet && holidaysSet.has(ds)) return true;
  return false;
}

async function loadHolidaysSet() {
  try {
    const [rows] = await db.query('SELECT DATE_FORMAT(holiday_date,"%Y-%m-%d") AS d FROM holidays');
    return new Set(rows.map(r => r.d));
  } catch (e) {
    console.error('loadHolidaysSet error:', e.message);
    return new Set();
  }
}

// Universal "no-message day" guard for all reminder/summary crons.
// Returns { off: true, reason } if today is Sunday IST OR in the holidays table.
// True if the given YYYY-MM-DD is the LAST Saturday of its month — a company
// off day. (Saturday AND the next Saturday falls in a different month.)
function isLastSaturdayOfMonth(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (d.getUTCDay() !== 6) return false; // 6 = Saturday
  const next = new Date(d.getTime() + 7 * 24 * 60 * 60 * 1000);
  return next.getUTCMonth() !== d.getUTCMonth();
}

async function getTodayOffIST() {
  const istNow = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
  const today = istNow.toISOString().split('T')[0];
  const istDay = istNow.getUTCDay(); // 0 = Sunday IST
  if (istDay === 0) return { off: true, reason: 'Sunday — reminders skipped', today };
  // Last Saturday of every month is a company off day.
  if (isLastSaturdayOfMonth(today)) return { off: true, reason: 'Last Saturday of month — reminders skipped', today };
  const holidaysSet = await loadHolidaysSet();
  if (holidaysSet.has(today)) return { off: true, reason: 'Holiday — reminders skipped', today, holidaysSet };
  return { off: false, today, holidaysSet };
}

// User IDs who have filed a leave covering `today` — pending or approved both
// count (only rejected leaves leave the user on the missing-names list).
// extra_working is the OPPOSITE of leave so it's deliberately excluded.
// work_from_home is ALSO excluded — WFH people are still working, so they must
// fill the daily report (and still get task reminders) and should appear in the
// "report not filled" list if they don't.
async function usersOnLeaveSet(today) {
  try {
    const [rows] = await db.query(
      `SELECT user_id, dates_json FROM leave_requests
        WHERE status <> 'rejected'
          AND leave_type IN ('full_day','half_day')
          AND from_date <= ? AND to_date >= ?`,
      [today, today]);
    // A request can list scattered days (dates_json); from/to then only bound
    // them, and the days in between are working days. Without this, leave on
    // the 5th and the 12th kept someone out of the reminders all week.
    // Requests without a list (older ones) cover their whole range.
    const out = new Set();
    for (const r of rows) {
      let days = null;
      try {
        const list = JSON.parse(r.dates_json || 'null');
        if (Array.isArray(list) && list.length) days = list.map(d => String((d && d.date) || d || '').slice(0, 10));
      } catch (e) {}
      if (!days || days.includes(today)) out.add(r.user_id);
    }
    return out;
  } catch (e) {
    console.error('usersOnLeaveSet error:', e.message);
    return new Set();
  }
}

// Find next working day on/after fromDate for a given user (max 60 day lookahead)
// Every date a user is on APPROVED full-day leave, within a window.
// Deliberately stricter than usersOnLeaveSet(), which counts anything not
// rejected — announcing to a client that someone is away on the strength of an
// unapproved request would be wrong. Leave is stored either as a from/to range
// or, when the days are scattered, as a dates_json list; the list wins.
async function approvedLeaveDates(userId, fromYmd, toYmd) {
  const out = new Set();
  try {
    const [rows] = await db.query(
      `SELECT dates_json,
              DATE_FORMAT(from_date,'%Y-%m-%d') AS from_date,
              DATE_FORMAT(to_date,'%Y-%m-%d')   AS to_date
         FROM leave_requests
        WHERE user_id=? AND status='approved' AND leave_type='full_day'
          AND from_date <= ? AND to_date >= ?`, [userId, toYmd, fromYmd]);
    for (const r of rows) {
      let listed = null;
      if (r.dates_json) {
        try { listed = JSON.parse(r.dates_json).map(x => _toDateStr(x.date || x)); } catch { listed = null; }
      }
      if (listed) { listed.forEach(d => out.add(d)); continue; }
      const d = new Date(r.from_date + 'T00:00:00Z');
      const end = new Date(r.to_date + 'T00:00:00Z');
      for (let i = 0; i < 400 && d <= end; i++) {
        out.add(d.toISOString().split('T')[0]);
        d.setUTCDate(d.getUTCDate() + 1);
      }
    }
  } catch (e) { console.error('approvedLeaveDates err:', e.message); }
  return out;
}

// Next day this user actually works: skips Sundays, last-Saturdays, holidays —
// and their own further leave days, so a task due on the 18th of a 18/20 leave
// lands on the 19th, not back on the 20th.
function nextWorkingDayOffLeave(user, fromDateStr, holidaysSet, leaveDates) {
  let ds = _toDateStr(fromDateStr);
  for (let i = 0; i < 60; i++) {
    ds = nextWorkingDay(user, ds, holidaysSet);
    if (!leaveDates || !leaveDates.has(ds)) return ds;
  }
  return ds;
}

function nextWorkingDay(user, fromDateStr, holidaysSet) {
  const d = new Date(_toDateStr(fromDateStr) + 'T00:00:00');
  for (let i = 0; i < 60; i++) {
    d.setDate(d.getDate() + 1);
    const yy = d.getFullYear();
    const mm = String(d.getMonth()+1).padStart(2,'0');
    const dd = String(d.getDate()).padStart(2,'0');
    const ds = `${yy}-${mm}-${dd}`;
    if (!isUserOffOn(user, ds, holidaysSet)) return ds;
  }
  return _toDateStr(fromDateStr); // fallback
}

// Festival theme — one company-wide value in app_settings. Only the people in theme_admin_ids
// (PEOPLE_SETTINGS_BY_ID — Naman Gupta) may change it; being an admin is not enough.
const APP_THEMES = ['normal', 'navratri', 'dussehra', 'holi', 'diwali', 'christmas', 'janmashtami', 'shivratri', 'ganesh', 'ramnavami', 'rakhi', 'mahavir', 'sankranti', 'chhath', 'newyear'];
const APP_THEME_KEY = 'active_theme';

// Auto: with active_theme 'auto' (also what an unset value means) the theme follows this calendar,
// each festival from the first to the last day listed (dates in IST), Normal in between. Lunar
// festivals move every year, so each year is listed (Drik Panchang, New Delhi); add the next year's
// dates before it begins. Navratri's day 1-9 is counted from its first day. Christmas is fixed.
const FESTIVAL_CALENDAR = [
  ['sankranti', '2026-01-13', '2026-01-15'], ['shivratri', '2026-02-14', '2026-02-15'],
  ['holi', '2026-03-02', '2026-03-04'], ['ramnavami', '2026-03-25', '2026-03-26'],
  ['mahavir', '2026-03-30', '2026-03-31'], ['rakhi', '2026-08-27', '2026-08-28'],
  ['janmashtami', '2026-09-03', '2026-09-04'], ['ganesh', '2026-09-14', '2026-09-25'],
  ['navratri', '2026-10-11', '2026-10-19'], ['dussehra', '2026-10-20', '2026-10-20'],
  ['diwali', '2026-11-06', '2026-11-11'], ['chhath', '2026-11-13', '2026-11-16'],
  ['sankranti', '2027-01-14', '2027-01-16'], ['shivratri', '2027-03-05', '2027-03-06'],
  ['holi', '2027-03-20', '2027-03-22'], ['ramnavami', '2027-04-14', '2027-04-15'],
  ['mahavir', '2027-04-18', '2027-04-19'], ['rakhi', '2027-08-16', '2027-08-17'],
  ['janmashtami', '2027-08-24', '2027-08-25'], ['ganesh', '2027-09-04', '2027-09-14'],
  ['navratri', '2027-09-30', '2027-10-08'], ['dussehra', '2027-10-09', '2027-10-09'],
  ['diwali', '2027-10-27', '2027-10-31'], ['chhath', '2027-11-02', '2027-11-05']
];
function festivalDates(year) {
  return FESTIVAL_CALENDAR.filter(f => f[1].startsWith(String(year)))
    .concat([['christmas', year + '-12-24', year + '-12-26'], ['newyear', year + '-12-31', year + '-12-31'], ['newyear', year + '-01-01', year + '-01-02']]);
}
function istToday() { return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); }
// The festival running on a day, and the next one to begin after it: [theme, from, to] or null.
function festivalOn(day) {
  return festivalDates(+day.slice(0, 4)).find(f => day >= f[1] && day <= f[2]) || null;
}
function nextFestival(day) {
  const y = +day.slice(0, 4);
  return festivalDates(y).concat(festivalDates(y + 1)).filter(f => f[1] > day).sort((a, b) => (a[1] < b[1] ? -1 : 1))[0] || null;
}
// What everyone sees today: the owner's own choice, or under Auto the calendar's.
async function readCompanyTheme() {
  const [[row]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [APP_THEME_KEY]);
  const [[nv]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [NAVRATRI_DAY_KEY]);
  const auto = !row || !APP_THEMES.includes(row.value);
  const today = istToday(), fest = festivalOn(today), next = nextFestival(today);
  let navratriDay = nv ? Math.min(9, Math.max(0, parseInt(nv.value, 10) || 0)) : 0;
  if (auto && fest && fest[0] === 'navratri') navratriDay = Math.min(9, Math.round((Date.parse(today) - Date.parse(fest[1])) / 86400000) + 1);
  return { theme: auto ? (fest ? fest[0] : 'normal') : row.value, auto, navratriDay,
           next: next ? { theme: next[0], from: next[1] } : null };
}

app.get('/api/theme', requireAuth, async (req, res) => {
  try {
    const { theme, auto, navratriDay, next } = await readCompanyTheme();
    const canChange = (await readIdSetting('theme_admin_ids')).includes(Number(req.session.userId));
    const [[mine]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [themeOffKey(req)]);
    const mode = mine && mine.value === 'lite' ? 'lite' : mine && mine.value === '1' ? 'off' : 'full';
    const [[msg]] = await db.query('SELECT value FROM app_settings WHERE key_name=?', [FESTIVAL_MESSAGE_KEY]);
    res.json({ theme, auto, next, themes: APP_THEMES, canChange, off: mode === 'off', mode, navratriDay, message: msg ? msg.value : '' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The company's own festival message, shown under each person's festival greeting (core.js
// greetByName). Set by the theme owner in the picker; empty means none.
const FESTIVAL_MESSAGE_KEY = 'festival_message';
app.put('/api/theme/message', requireAuth, async (req, res) => {
  try {
    if (!(await readIdSetting('theme_admin_ids')).includes(Number(req.session.userId)))
      return res.status(403).json({ error: 'Only the theme owner can change the theme' });
    const message = String((req.body && req.body.message) || '').replace(/\s+/g, ' ').trim();
    if (message.length > 160) return res.status(400).json({ error: 'Keep the message to 160 characters' });
    if (message) await db.query('INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [FESTIVAL_MESSAGE_KEY, message]);
    else await db.query('DELETE FROM app_settings WHERE key_name=?', [FESTIVAL_MESSAGE_KEY]);
    res.json({ success: true, message });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Which of the nine days of Navratri the Navratri theme shows (1-9, each a form of the Mata), or 0
// for the general Navratri look. Set by the theme owner in the picker, like the theme itself.
const NAVRATRI_DAY_KEY = 'navratri_day';
app.put('/api/theme/navratri-day', requireAuth, async (req, res) => {
  try {
    if (!(await readIdSetting('theme_admin_ids')).includes(Number(req.session.userId)))
      return res.status(403).json({ error: 'Only the theme owner can change the theme' });
    const day = Number(req.body && req.body.day);
    if (!Number.isInteger(day) || day < 0 || day > 9) return res.status(400).json({ error: 'Day must be 0 to 9' });
    await db.query('INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [NAVRATRI_DAY_KEY, String(day)]);
    res.json({ success: true, day });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Anyone may choose how much of the festival theme they see (the switch on the dashboard): full,
// lite (colours and a light decoration, no figures) or off; everyone else is unaffected. Kept per
// account as theme_off:<user id> = '1' (off) or 'lite'; full deletes it. { off } is still accepted.
function themeOffKey(req) { return 'theme_off:' + Number(req.session.userId); }
app.put('/api/theme/mine', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const mode = ['full', 'lite', 'off'].includes(b.mode) ? b.mode : (b.off ? 'off' : 'full');
    if (mode === 'full') await db.query('DELETE FROM app_settings WHERE key_name=?', [themeOffKey(req)]);
    else await db.query('INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [themeOffKey(req), mode === 'off' ? '1' : 'lite']);
    res.json({ success: true, off: mode === 'off', mode });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The login page shows the festival theme too, before anyone has signed in: only the theme's name
// and the Navratri day, nothing about any user.
app.get('/api/theme/public', async (req, res) => {
  try {
    const { theme, navratriDay } = await readCompanyTheme();
    res.json({ theme, navratriDay });
  } catch (err) { res.json({ theme: 'normal', navratriDay: 0 }); }
});

// { theme: '<festival>' } fixes the theme until the owner picks again; { theme: 'auto' } hands it to
// the festival calendar. Answers with what everyone now sees.
app.put('/api/theme', requireAuth, async (req, res) => {
  try {
    if (!(await readIdSetting('theme_admin_ids')).includes(Number(req.session.userId)))
      return res.status(403).json({ error: 'Only the theme owner can change the theme' });
    const theme = req.body && req.body.theme;
    if (theme !== 'auto' && !APP_THEMES.includes(theme)) return res.status(400).json({ error: 'Unknown theme' });
    await db.query(
      'INSERT INTO app_settings (key_name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)',
      [APP_THEME_KEY, theme]
    );
    res.json({ success: true, ...(await readCompanyTheme()) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// PHONE ATTENDANCE — registering a phone (WebAuthn)
// ══════════════════════════════════════════════════════
// The fingerprint never leaves the handset. What we keep is the phone's public
// key, so a later punch proves "this registered phone, unlocked by whoever the
// phone trusts" — NOT whose finger it was. That is the same assurance a bank
// app gives, and it is weaker than a biometric machine; the approval rule
// below is what keeps it honest.
//
// FIRST phone for a user is active immediately — at rollout nobody has a
// device yet and gating all of them behind an admin would stall the whole
// team on day one. EVERY LATER phone lands as 'pending' and cannot punch
// until an admin approves it (step 5), which is what stops two people
// registering on one handset. A lost phone is revoked, not deleted, so the
// punches it already made keep their audit trail.
const { generateRegistrationOptions, verifyRegistrationResponse } = require('@simplewebauthn/server');

// WebAuthn ties a credential to one exact hostname ("RP ID") and refuses to
// work across origins. We read it from the request rather than hard-coding, so
// localhost, the Vercel preview and the real domain each work — but ONLY over
// https (or localhost), which the browser enforces anyway. Set
// ATTENDANCE_RP_ID when the app is ever served from more than one hostname,
// because a credential registered on one will not verify on the other.
function webauthnContext(req) {
  const origin = req.headers.origin || `https://${req.headers.host}`;
  let rpID;
  try { rpID = new URL(origin).hostname; }
  catch (e) { rpID = (req.headers.host || '').split(':')[0]; }
  return { origin, rpID: process.env.ATTENDANCE_RP_ID || rpID };
}

// Challenges are single-use and short-lived. Clearing the user's older ones
// first means a half-finished attempt (phone put down mid-prompt) cannot be
// replayed later, and keeps the table from growing without bound.
async function issueChallenge(userId, challenge, purpose) {
  await db.query('DELETE FROM webauthn_challenges WHERE user_id=? AND purpose=?', [userId, purpose]);
  await db.query(
    `INSERT INTO webauthn_challenges (user_id, challenge, purpose, expires_at)
     VALUES (?,?,?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
    [userId, challenge, purpose]);
}

// Reads the challenge back and spends it, whatever the verification result —
// a failed attempt must not leave a reusable challenge behind.
async function consumeChallenge(userId, purpose) {
  const [rows] = await db.query(
    `SELECT challenge FROM webauthn_challenges
      WHERE user_id=? AND purpose=? AND expires_at > NOW()
      ORDER BY id DESC LIMIT 1`, [userId, purpose]);
  await db.query('DELETE FROM webauthn_challenges WHERE user_id=? AND purpose=?', [userId, purpose]);
  return rows.length ? rows[0].challenge : null;
}

// Step 1 of registration: the browser asks what kind of credential to make.
app.post('/api/attendance/device/options', requireAuth, async (req, res) => {
  try {
    const { rpID } = webauthnContext(req);
    const [[user]] = await db.query('SELECT id, name, email FROM users WHERE id=?', [req.session.userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Phones already registered are excluded, so tapping "register" twice on
    // the same handset updates nothing and the browser says "already set up"
    // instead of silently creating a second, pending credential the user then
    // has to wait for an admin to approve.
    const [existing] = await db.query(
      `SELECT credential_id, transports FROM webauthn_credentials
        WHERE user_id=? AND status <> 'revoked'`, [req.session.userId]);

    const options = await generateRegistrationOptions({
      rpName: 'E-Marketing MIS',
      rpID,
      userName: user.email,
      userDisplayName: user.name,
      attestationType: 'none',
      excludeCredentials: existing.map(c => ({
        id: c.credential_id,
        transports: c.transports ? c.transports.split(',') : undefined
      })),
      authenticatorSelection: {
        // 'platform' = the fingerprint/face built into THIS phone, not a USB
        // key — and userVerification 'required' is what makes the phone
        // actually ask for the fingerprint instead of just unlocking silently.
        authenticatorAttachment: 'platform',
        residentKey: 'preferred',
        userVerification: 'required'
      }
    });

    await issueChallenge(req.session.userId, options.challenge, 'register');
    res.json(options);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Step 2 of registration: the browser sends back what the phone signed.
app.post('/api/attendance/device/verify', requireAuth, async (req, res) => {
  try {
    const { origin, rpID } = webauthnContext(req);
    const { response, deviceLabel } = req.body || {};
    if (!response) return res.status(400).json({ error: 'response required' });

    const expectedChallenge = await consumeChallenge(req.session.userId, 'register');
    if (!expectedChallenge) return res.status(400).json({ error: 'Challenge expired — please try again' });

    // The library throws for anything malformed, and its messages are written
    // for a developer ("Unexpected registration response type: undefined").
    // The real text goes to the log; the user gets something they can act on.
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true
      });
    } catch (e) {
      console.error('WebAuthn registration failed:', e.message);
      return res.status(400).json({ error: 'Could not verify this phone — please try registering again' });
    }
    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'Could not verify this phone' });
    }

    const cred = verification.registrationInfo.credential;
    const [[{ n }]] = await db.query(
      `SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id=? AND status <> 'revoked'`,
      [req.session.userId]);
    const status = n === 0 ? 'active' : 'pending';

    await db.query(
      `INSERT INTO webauthn_credentials
         (user_id, credential_id, public_key, sign_count, transports, device_label, status, approved_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [req.session.userId,
       cred.id,
       Buffer.from(cred.publicKey).toString('base64url'),
       cred.counter || 0,
       (cred.transports || []).join(','),
       String(deviceLabel || '').slice(0, 120),
       status,
       status === 'active' ? new Date() : null]);

    res.json({
      ok: true,
      status,
      message: status === 'active'
        ? 'Phone registered. You can punch in from this phone now.'
        : 'Phone registered. An admin has to approve it before you can punch from it.'
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// PHONE ATTENDANCE — punching in and out
// ══════════════════════════════════════════════════════
const { generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');

// Minimum gap between two punches. A double-tap, a retried request on a bad
// signal, or the user pressing the button again because nothing seemed to
// happen must not turn one arrival into an in/out pair.
const PUNCH_MIN_GAP_SECONDS = 60;

// Office centre + radius, once an admin sets them. Deliberately absent for
// now: rather than guess from the postal address, the centre is to be derived
// from where real punches actually cluster after a few weeks. While these are
// unset, within_geofence stays NULL — "not measured", which is different from
// "measured and outside".
async function officeGeo() {
  try {
    const [rows] = await db.query(
      `SELECT key_name, value FROM app_settings
        WHERE key_name IN ('office_lat','office_lng','office_radius_m')`);
    const m = Object.fromEntries(rows.map(r => [r.key_name, parseFloat(r.value)]));
    if (!isFinite(m.office_lat) || !isFinite(m.office_lng)) return null;
    return { lat: m.office_lat, lng: m.office_lng, radius: isFinite(m.office_radius_m) ? m.office_radius_m : 150 };
  } catch (e) { return null; }
}

// Straight-line distance in metres. Good enough at office scale — the error
// against a proper geodesic calculation is centimetres over a few hundred
// metres, far below the 20-50 m that phone GPS drifts indoors anyway.
function metresBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Is this user on a work-from-home day? Matches usersOnLeaveSet's reading of
// dates_json (scattered days, older requests covering their whole range) and
// its status rule — anything not rejected counts, because WFH is routinely
// filed late and a pending request still describes where the person is.
async function isWfhOn(userId, dateStr) {
  try {
    const [rows] = await db.query(
      `SELECT dates_json FROM leave_requests
        WHERE user_id=? AND status <> 'rejected' AND leave_type='work_from_home'
          AND from_date <= ? AND to_date >= ?`, [userId, dateStr, dateStr]);
    for (const r of rows) {
      let days = null;
      try {
        const list = JSON.parse(r.dates_json || 'null');
        if (Array.isArray(list) && list.length) days = list.map(d => String((d && d.date) || d || '').slice(0, 10));
      } catch (e) {}
      if (!days || days.includes(dateStr)) return true;
    }
    return false;
  } catch (e) { return false; }
}

// ── WFH work-image proof (Daily Task, 2026-12-14) ──────────────────────────
// Anyone filing Daily Task for a day isWfhOn() says they are on work from
// home for must also attach 3 to 5 work images — the user's own ask, same
// shape as Extra Working's proof files (dmsInitiateResumableUpload, a
// resumable upload in two steps) but its own Drive folder and images only,
// no PDF: this is a photo of work done, not a document.
const WFH_IMG_FOLDER_ID = process.env.WFH_IMAGES_FOLDER_ID || '156YZRFVigVae-bTlSv0FcUvzDv7zOCEZ';
const WFH_IMG_TYPES = { 'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'] };
const WFH_IMG_MIN_FILES = 3, WFH_IMG_MAX_FILES = 5;

function wfhImgFileType(name, mimeType) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  return WFH_IMG_TYPES[mime] && WFH_IMG_TYPES[mime].includes(ext) ? mime : null;
}

// Step 1: a Drive resumable-upload session in the WFH images folder, same
// shape as /api/extra-working/upload-session.
app.post('/api/wfh-work-images/upload-session', requireAuth, async (req, res) => {
  try {
    const { name, mimeType, size } = req.body || {};
    const type = wfhImgFileType(name, mimeType);
    if (!type) return res.status(400).json({ error: 'Only JPG or PNG images can be attached.' });
    const bytes = Number(size);
    if (!(bytes > 0)) return res.status(400).json({ error: 'This file is empty.' });
    const [[me]] = await db.query('SELECT name FROM users WHERE id=?', [req.session.userId]);
    const picked = String(name).replace(/[\\/]/g, '_').trim().slice(0, 150);
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const uploadUrl = await dmsInitiateResumableUpload(`${today} - ${me ? me.name : 'User'} - ${picked}`, type, bytes, WFH_IMG_FOLDER_ID, {
      appProperties: { wfhImgUploadedBy: String(req.session.userId), wfhImgName: ewCutBytes(picked, 100) },
    });
    res.json({ success: true, uploadUrl });
  } catch (err) { res.status(500).json({ error: 'Could not start the upload: ' + err.message }); }
});

// Step 2: one chunk of the file — identical to /api/extra-working/upload-chunk,
// just a separate route so the two features' traffic is never confused.
app.post('/api/wfh-work-images/upload-chunk', requireAuth, express.raw({ type: () => true, limit: '6mb' }), async (req, res) => {
  try {
    const uploadUrl = String(req.query.uploadUrl || '');
    const contentRange = req.headers['content-range'];
    if (!uploadUrl || !contentRange) return res.status(400).json({ error: 'uploadUrl and Content-Range required' });
    let ok = false;
    try { const u = new URL(uploadUrl); ok = u.protocol === 'https:' && u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/upload/drive/'); } catch (e) {}
    if (!ok) return res.status(400).json({ error: 'Invalid upload session URL' });
    const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    const driveRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Range': contentRange, 'Content-Length': String(chunk.length) },
      body: chunk,
      redirect: 'manual',
    });
    if (driveRes.status === 308) return res.status(308).json({ incomplete: true, range: driveRes.headers.get('range') || null });
    const text = await driveRes.text();
    if (!driveRes.ok) return res.status(driveRes.status).json({ error: text || `Upload failed (${driveRes.status})` });
    let file; try { file = JSON.parse(text); } catch (e) { file = {}; }
    res.json({ success: true, id: file.id, name: file.name });
  } catch (err) { res.status(500).json({ error: 'Upload failed: ' + err.message }); }
});

// The files named on a Daily Task submission, checked in Drive: in the WFH
// images folder, not trashed, an allowed type, and uploaded by this same
// person — mirrors ewCheckAttachments exactly.
async function wfhImgCheckAttachments(ids, userId) {
  const drive = await getDriveClient();
  const out = [];
  for (const id of ids) {
    let f;
    try {
      f = (await drive.files.get({ fileId: id, fields: 'id,name,mimeType,size,parents,trashed,webViewLink,appProperties', supportsAllDrives: true })).data;
    } catch (e) {
      if (e.code === 404) throw new Error('A work image could not be found. Please attach it again.');
      throw new Error('Could not check the attached images right now. Please try again.');
    }
    const props = f.appProperties || {};
    if (f.trashed || !(f.parents || []).includes(WFH_IMG_FOLDER_ID) || props.wfhImgUploadedBy !== String(userId) || !WFH_IMG_TYPES[f.mimeType]) {
      throw new Error('A work image is not one you uploaded for this day. Please attach it again.');
    }
    out.push({ id: f.id, name: props.wfhImgName || f.name, mime: f.mimeType, size: Number(f.size) || 0, link: f.webViewLink });
  }
  return out;
}

// One row per (user, day) they were on WFH and filed Daily Task — lazy
// created on first use, same pattern as daily_task_submit_log.
let _dailyTaskWfhImagesTable = null;
function ensureDailyTaskWfhImagesTable() {
  if (!_dailyTaskWfhImagesTable) _dailyTaskWfhImagesTable = (async () => {
    try {
      await db.query(`CREATE TABLE IF NOT EXISTS daily_task_wfh_images (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        entry_date DATE NOT NULL,
        attachments_json TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user_date (user_id, entry_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      return true;
    } catch (e) {
      console.error('daily_task_wfh_images:', e.message);
      _dailyTaskWfhImagesTable = null;
      return false;
    }
  })();
  return _dailyTaskWfhImagesTable;
}

// One row per (user, day) Graphic Design filed Daily Task — lazy created on
// first use, same pattern as the table above.
let _dailyDesignOutputTable = null;
function ensureDailyDesignOutputTable() {
  if (!_dailyDesignOutputTable) _dailyDesignOutputTable = (async () => {
    try {
      await db.query(`CREATE TABLE IF NOT EXISTS daily_design_output (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        entry_date DATE NOT NULL,
        static_count INT NOT NULL DEFAULT 0,
        video_count INT NOT NULL DEFAULT 0,
        carousel_count INT NOT NULL DEFAULT 0,
        quota_met TINYINT(1) NOT NULL DEFAULT 0,
        reason TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user_date (user_id, entry_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      return true;
    } catch (e) {
      console.error('daily_design_output:', e.message);
      _dailyDesignOutputTable = null;
      return false;
    }
  })();
  return _dailyDesignOutputTable;
}

// IST wall-clock, matching every other date in this system.
function istParts() {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return { date: ist.toISOString().slice(0, 10), at: ist.toISOString().slice(0, 19).replace('T', ' ') };
}

// The direction is decided by the SERVER from what is already on record, not
// by the button the user pressed: first punch of the day is 'in', and after
// that it alternates. A phone that sends the wrong direction — stale page,
// replayed request — cannot create an impossible day.
async function nextDirection(userId, dateStr) {
  const [rows] = await db.query(
    `SELECT direction, punch_at FROM attendance_punches
      WHERE user_id=? AND punch_date=? ORDER BY punch_at DESC, id DESC LIMIT 1`,
    [userId, dateStr]);
  if (!rows.length) return { direction: 'in', last: null };
  return { direction: rows[0].direction === 'in' ? 'out' : 'in', last: rows[0] };
}

// Step 1 of a punch: the browser asks for a challenge to sign.
app.post('/api/attendance/punch/options', requireAuth, async (req, res) => {
  try {
    const { rpID } = webauthnContext(req);
    const [creds] = await db.query(
      `SELECT credential_id, transports FROM webauthn_credentials
        WHERE user_id=? AND status='active'`, [req.session.userId]);

    // Separate messages, because the fix is different: register a phone, or
    // go chase an admin.
    if (!creds.length) {
      const [[{ n }]] = await db.query(
        `SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id=? AND status='pending'`,
        [req.session.userId]);
      return res.status(400).json({
        error: n ? 'Your phone is waiting for admin approval' : 'No phone registered yet',
        needsRegistration: !n
      });
    }

    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: creds.map(c => ({
        id: c.credential_id,
        transports: c.transports ? c.transports.split(',') : undefined
      }))
    });
    await issueChallenge(req.session.userId, options.challenge, 'punch');
    res.json(options);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Step 2 of a punch: the signed response comes back and the punch is written.
app.post('/api/attendance/punch/verify', requireAuth, async (req, res) => {
  try {
    const { origin, rpID } = webauthnContext(req);
    const { response, lat, lng, accuracy } = req.body || {};
    if (!response) return res.status(400).json({ error: 'response required' });

    const expectedChallenge = await consumeChallenge(req.session.userId, 'punch');
    if (!expectedChallenge) return res.status(400).json({ error: 'Challenge expired — please try again' });

    const [[cred]] = await db.query(
      `SELECT * FROM webauthn_credentials
        WHERE credential_id=? AND user_id=? AND status='active'`,
      [response.id, req.session.userId]);
    if (!cred) return res.status(400).json({ error: 'This phone is not approved for punching' });

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: cred.credential_id,
          publicKey: Buffer.from(cred.public_key, 'base64url'),
          counter: Number(cred.sign_count) || 0,
          transports: cred.transports ? cred.transports.split(',') : undefined
        }
      });
    } catch (e) {
      console.error('WebAuthn punch failed:', e.message);
      return res.status(400).json({ error: 'Could not verify the fingerprint — please try again' });
    }
    if (!verification.verified) return res.status(400).json({ error: 'Could not verify the fingerprint' });

    const { date, at } = istParts();
    const { direction, last } = await nextDirection(req.session.userId, date);

    // Double-tap guard. Deliberately NOT an error the user has to resolve:
    // their punch is already recorded, so we say so and return the same state.
    if (last) {
      const [[{ gap }]] = await db.query('SELECT TIMESTAMPDIFF(SECOND, ?, ?) AS gap', [last.punch_at, at]);
      if (gap !== null && gap < PUNCH_MIN_GAP_SECONDS) {
        return res.json({
          ok: true, duplicate: true, direction: last.direction,
          message: `Already punched ${last.direction} a moment ago`
        });
      }
    }

    // Location is recorded, never enforced — see the note on officeGeo().
    let within = null, distance = null;
    const geo = await officeGeo();
    if (geo && isFinite(lat) && isFinite(lng)) {
      distance = Math.round(metresBetween(lat, lng, geo.lat, geo.lng));
      within = distance <= geo.radius ? 1 : 0;
    }
    const wfh = await isWfhOn(req.session.userId, date);
    if (wfh) within = null; // a WFH day has no office to be inside of

    await db.query(
      `INSERT INTO attendance_punches
         (user_id, punch_date, punch_at, direction, source, credential_id, device_label,
          lat, lng, accuracy_m, within_geofence, ip, user_agent, created_by)
       VALUES (?,?,?,?,'phone',?,?,?,?,?,?,?,?,?)`,
      [req.session.userId, date, at, direction, cred.credential_id, cred.device_label,
       isFinite(lat) ? lat : null, isFinite(lng) ? lng : null,
       isFinite(accuracy) ? Math.round(accuracy) : null, within,
       (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64),
       String(req.headers['user-agent'] || '').slice(0, 255), req.session.userId]);

    await db.query(
      `UPDATE webauthn_credentials SET sign_count=?, last_used_at=NOW() WHERE id=?`,
      [verification.authenticationInfo?.newCounter ?? cred.sign_count, cred.id]);

    res.json({
      ok: true, direction, punched_at: at, wfh,
      distance_m: distance, within_geofence: within,
      message: direction === 'in' ? 'Punched in' : 'Punched out'
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Today's punches for the caller — what the Attendance page shows, and what
// decides whether the button reads "Punch In" or "Punch Out".
app.get('/api/attendance/today', requireAuth, async (req, res) => {
  try {
    const { date } = istParts();
    const [rows] = await db.query(
      `SELECT id, direction, source, DATE_FORMAT(punch_at,'%H:%i') AS time,
              within_geofence
         FROM attendance_punches
        WHERE user_id=? AND punch_date=? ORDER BY punch_at ASC, id ASC`,
      [req.session.userId, date]);
    const { direction } = await nextDirection(req.session.userId, date);
    res.json({ date, next: direction, punches: rows, wfh: await isWfhOn(req.session.userId, date) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Admin: approving and revoking phones ──────────────
// A phone that nobody approves cannot punch, so this list is the gate that
// makes the whole scheme trustworthy: it is where "two people registered on
// one handset" gets caught. Revoked phones stay in the table — their punches
// have to keep an owner — and are listed separately so a revoke can be undone
// if it was a mistake.
app.get('/api/attendance/admin/devices', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT c.id, c.device_label, c.status, c.user_id,
              u.name AS user_name, COALESCE(u.department,'') AS department,
              DATE_FORMAT(c.created_at,'%Y-%m-%d %H:%i') AS registered_at,
              DATE_FORMAT(c.last_used_at,'%Y-%m-%d %H:%i') AS last_used_at,
              a.name AS approved_by_name,
              (SELECT COUNT(*) FROM attendance_punches p WHERE p.credential_id = c.credential_id) AS punches
         FROM webauthn_credentials c
         JOIN users u ON u.id = c.user_id
         LEFT JOIN users a ON a.id = c.approved_by
        ORDER BY FIELD(c.status,'pending','active','revoked'), c.created_at DESC`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/attendance/admin/devices/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const action = String((req.body || {}).action || '');
    if (!['approve', 'revoke'].includes(action)) return res.status(400).json({ error: 'action must be approve or revoke' });

    const [[cred]] = await db.query('SELECT * FROM webauthn_credentials WHERE id=?', [req.params.id]);
    if (!cred) return res.status(404).json({ error: 'Device not found' });

    if (action === 'approve') {
      await db.query(
        `UPDATE webauthn_credentials SET status='active', approved_by=?, approved_at=NOW() WHERE id=?`,
        [req.session.userId, cred.id]);
    } else {
      // Deliberately not a DELETE: the punches this phone already made must
      // keep pointing at a real credential row.
      await db.query(
        `UPDATE webauthn_credentials SET status='revoked', approved_by=?, approved_at=NOW() WHERE id=?`,
        [req.session.userId, cred.id]);
    }
    res.json({ ok: true, status: action === 'approve' ? 'active' : 'revoked' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The phones this user has registered — drives the "my devices" list.
app.get('/api/attendance/devices', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, device_label, status, transports,
              DATE_FORMAT(created_at,'%Y-%m-%d %H:%i') AS registered_at,
              DATE_FORMAT(last_used_at,'%Y-%m-%d %H:%i') AS last_used_at
         FROM webauthn_credentials
        WHERE user_id=? AND status <> 'revoked'
        ORDER BY id DESC`, [req.session.userId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Biometric sync (Mantra PayTime on the office PC) + the EmpCode → user
// mapping it depends on. POST /api/attendance/sync carries no user login: it
// is authenticated by X-Sync-Key, checked inside the module.
require('./backend/routes/attendance-sync')(app, { db, requireAuth, requireAdmin });

app.get('/api/holidays', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT id, name, DATE_FORMAT(holiday_date,'%Y-%m-%d') AS holiday_date
      FROM holidays ORDER BY holiday_date ASC`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/holidays', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { date, name } = req.body;
    if (!date || !name) return res.status(400).json({ error: 'date and name required' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date format' });

    await db.query(
      'INSERT INTO holidays (holiday_date, name, created_by) VALUES (?,?,?) ' +
      'ON DUPLICATE KEY UPDATE name=VALUES(name)',
      [date, name.trim(), req.session.userId]
    );

    // Cascade: delete checklist tasks on this date + push delegation tasks forward
    const cascade = await cascadeHolidayDate(date, req);
    res.json({ success: true, ...cascade });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk holidays — accepts array of {date, name}
app.post('/api/holidays/bulk', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { holidays } = req.body;
    if (!Array.isArray(holidays) || !holidays.length) return res.status(400).json({ error: 'No holidays provided' });

    let added = 0, skipped = 0, errors = [];
    let cascadeDeleted = 0, cascadePushed = 0;

    for (const h of holidays) {
      const date = (h.date || '').trim();
      const name = (h.name || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name) {
        skipped++; errors.push({ row: h, reason: 'invalid date or empty name' });
        continue;
      }
      try {
        await db.query(
          'INSERT INTO holidays (holiday_date, name, created_by) VALUES (?,?,?) ' +
          'ON DUPLICATE KEY UPDATE name=VALUES(name)',
          [date, name, req.session.userId]
        );
        const c = await cascadeHolidayDate(date, req);
        cascadeDeleted += c.deletedChecklist || 0;
        cascadePushed += c.pushedDelegation || 0;
        added++;
      } catch (e) {
        skipped++; errors.push({ row: h, reason: e.message });
      }
    }

    res.json({ success: true, added, skipped, cascadeDeleted, cascadePushed, errors });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/holidays/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [doomed] = await db.query('SELECT * FROM holidays WHERE id=?', [parseInt(req.params.id, 10)]);
    await archiveDeleted('holidays', doomed, req, { summary: r => `Holiday: ${r.name || ''} (${r.holiday_date || ''})` });
    await db.query('DELETE FROM holidays WHERE id=?', [parseInt(req.params.id, 10)]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// On holiday add: delete checklist tasks on that date + push delegation tasks
async function cascadeHolidayDate(dateStr, req) {
  let deletedChecklist = 0, pushedDelegation = 0;
  try {
    // These rows vanish as a side effect of marking a holiday — the user never
    // explicitly deleted them — so archiving them matters more here, not less.
    const [doomed] = await db.query(
      "SELECT * FROM checklist_tasks WHERE due_date=? AND status='pending'", [dateStr]);
    await archiveDeleted('checklist_tasks', doomed, req, {
      summary: r => `Checklist: ${r.description || ''}`,
      via: 'cascadeHolidayDate',
      reason: `Auto-deleted: ${dateStr} was marked a holiday`,
    });
    const [del] = await db.query("DELETE FROM checklist_tasks WHERE due_date=? AND status='pending'", [dateStr]);
    deletedChecklist = del.affectedRows || 0;
  } catch (e) { console.error('cascade checklist:', e.message); }

  try {
    const holidaysSet = await loadHolidaysSet();
    const [delegationsOnDate] = await db.query(
      "SELECT t.id, t.assigned_to, u.week_off, u.extra_off " +
      "FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id " +
      "WHERE t.due_date=? AND t.status='pending'",
      [dateStr]
    );
    for (const t of delegationsOnDate) {
      const newDate = nextWorkingDay(t, dateStr, holidaysSet);
      await db.query('UPDATE delegation_tasks SET due_date=? WHERE id=?', [newDate, t.id]);
      logTaskActivity({ taskId: t.id, field: 'due_date', oldValue: dateStr, newValue: newDate,
        changedBy: req?.session?.userId, source: 'holiday-cascade',
        note: `${dateStr} marked a holiday` });
      pushedDelegation++;
    }
  } catch (e) { console.error('cascade delegation:', e.message); }

  return { deletedChecklist, pushedDelegation };
}

// ══════════════════════════════════════════════════════
// MEETINGS — scheduler with WhatsApp + Google Meet hooks
// ══════════════════════════════════════════════════════
// All client meeting notifications fan out to this single WhatsApp group.
// User confirmed (2026-05-21) this group is used for every client.
const MEETING_CLIENT_GROUP_ID = process.env.MEETING_CLIENT_GROUP_ID || '120363400573269993@g.us';
// Business hours for slot generation. Sundays + holidays excluded automatically.
const MEETING_BIZ_HOURS = { startHour: 10, endHour: 19, slotMin: 30 };
// Google Workspace user to impersonate for Meet link creation via service-account DWD.
// Leave empty to disable auto-Meet-link (link will be optional manual paste instead).
const MEETING_GMEET_IMPERSONATE = process.env.GOOGLE_MEET_IMPERSONATE_EMAIL || '';

// Build every slot for a given date, mark booked vs free per attendee set.
// Returns: [{ start: 'HH:MM', end: 'HH:MM', booked: bool, busyUserIds: [int] }]
// viewerId — the logged-in user; only meetings involving this user count as
// "booked" so each user's calendar shows their own conflicts only.
async function buildMeetingSlots(dateStr, userIds = [], viewerId = null) {
  const slots = [];
  const { startHour, endHour, slotMin } = MEETING_BIZ_HOURS;
  for (let h = startHour; h < endHour; h++) {
    for (let m = 0; m < 60; m += slotMin) {
      const sh = String(h).padStart(2, '0'), sm = String(m).padStart(2, '0');
      const endMin = m + slotMin;
      const eh = String(endMin >= 60 ? h + 1 : h).padStart(2, '0');
      const em = String(endMin % 60).padStart(2, '0');
      slots.push({ start: `${sh}:${sm}`, end: `${eh}:${em}`, booked: false, busyUserIds: [] });
    }
  }
  const [meetings] = await db.query(
    `SELECT m.id, m.title, TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
            TIME_FORMAT(m.end_time,'%H:%i') AS end_time, m.organizer_id
     FROM meetings m
     WHERE m.meeting_date = ? AND m.status = 'scheduled'`,
    [dateStr]
  );
  // For each requested user, the exact meeting time ranges that make them busy
  // that day — lets the caller say e.g. "Naman busy 9:00–10:00 AM" instead of
  // just flagging a conflict.
  const busyRanges = {};
  if (meetings.length) {
    const mIds = meetings.map(m => m.id);
    const [attendees] = await db.query(
      `SELECT meeting_id, user_id FROM meeting_attendees WHERE meeting_id IN (${mIds.map(()=>'?').join(',')})`,
      mIds
    );
    const attByMtg = {};
    for (const a of attendees) (attByMtg[a.meeting_id] = attByMtg[a.meeting_id] || []).push(a.user_id);
    for (const m of meetings) {
      const involved = new Set([m.organizer_id, ...(attByMtg[m.id] || [])]);
      // A slot is "booked" for the viewer only if the viewer themselves is in
      // this meeting. Others' meetings don't block the viewer's calendar.
      const viewerInvolved = viewerId != null && involved.has(viewerId);
      for (const slot of slots) {
        if (slot.start < m.end_time && slot.end > m.start_time) {
          if (viewerInvolved) slot.booked = true;
          // busyUserIds still records everyone (used for team availability hints
          // in the schedule modal when picking attendees).
          for (const uid of involved) if (!slot.busyUserIds.includes(uid)) slot.busyUserIds.push(uid);
        }
      }
      for (const uid of involved) {
        if (userIds.length && !userIds.includes(uid)) continue;
        (busyRanges[uid] = busyRanges[uid] || []).push({ start: m.start_time, end: m.end_time, title: m.title });
      }
    }
  }
  if (userIds.length) {
    for (const slot of slots) {
      const conflict = slot.busyUserIds.some(uid => userIds.includes(uid));
      slot.conflictForSelection = conflict;
    }
  }
  return { slots, busyRanges };
}

// Try to auto-create a Google Meet link via Calendar API + service-account DWD.
// Returns null on any failure so the caller can fall back to a manual link.
// ── Zoom: a real meeting for the Scheduler ─────────────────────────────
// A Server-to-Server OAuth app on the company's Zoom account ("E-Marketing
// ERP", scope meeting:write:meeting:admin). Meetings are created on the
// account of the user who made that app ("me"). Set ZOOM_ACCOUNT_ID,
// ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET; without them nothing calls Zoom.
// ZOOM_OAUTH_URL / ZOOM_API_URL exist only so local tests can point at a mock.
const ZOOM_OAUTH_URL = process.env.ZOOM_OAUTH_URL || 'https://zoom.us/oauth/token';
const ZOOM_API_URL = process.env.ZOOM_API_URL || 'https://api.zoom.us/v2';
let _zoomToken = null;   // { token, expiresAt } — a token lasts an hour, reused until near the end
function zoomConfigured() {
  return !!(process.env.ZOOM_ACCOUNT_ID && process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET);
}
async function zoomAccessToken() {
  if (_zoomToken && Date.now() < _zoomToken.expiresAt) return _zoomToken.token;
  const basic = Buffer.from(`${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`${ZOOM_OAUTH_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(process.env.ZOOM_ACCOUNT_ID)}`,
    { method: 'POST', headers: { Authorization: `Basic ${basic}` }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`token ${r.status}: ${j.reason || j.error || 'no token'}`);
  _zoomToken = { token: j.access_token, expiresAt: Date.now() + Math.max(60, (j.expires_in || 3600) - 300) * 1000 };
  return j.access_token;
}
// Returns { join_url, id, password } — the link carries the passcode, the id and
// password are for the copied invitation — or null when Zoom is not set up or
// the call fails; the meeting is still saved, only without a link.
// recurring: one "no fixed time" Zoom meeting whose link works on every date.
async function createZoomMeetingLink({ title, agenda, dateStr, startTime, endTime, recurring = false, hostEmail = null }) {
  if (!zoomConfigured()) return null;
  try {
    const toMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
    const duration = Math.max(15, toMin(endTime) - toMin(startTime)) || 30;
    const body = {
      topic: String(title || 'Meeting').slice(0, 200),
      type: recurring ? 3 : 2,
      ...(recurring ? {} : { start_time: `${dateStr}T${startTime}:00`, timezone: 'Asia/Kolkata', duration }),
      agenda: String(agenda || '').slice(0, 2000),
      settings: { join_before_host: true, waiting_room: false },
    };
    // WHOSE meeting it is. Zoom makes the meeting on whichever user the path
    // names, and that user is the host -- the one who can start it, admit
    // people and end it. This used to be "me", the account that owns the
    // Server-to-Server app, so every meeting belonged to that one person no
    // matter who scheduled it.
    //
    // The app's admin scope (meeting:write:meeting:admin) is what lets it
    // create on someone else's behalf, and it reaches only users on the SAME
    // Zoom account. Someone who is not on it -- a new joiner nobody added to
    // Zoom yet -- falls back to "me" below: a meeting with the wrong host is
    // still a meeting, a meeting that was never created is not.
    const send = async who => fetch(`${ZOOM_API_URL}/users/${who}/meetings`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${await zoomAccessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let who = hostEmail ? encodeURIComponent(hostEmail) : 'me';
    let r = await send(who);
    if (r.status === 401) { _zoomToken = null; r = await send(who); }   // token revoked early
    // 404 is Zoom saying it has no such user; 400 covers the "user does not
    // belong to this account" shapes. Either way, try the app's own account
    // rather than leaving the organiser with no link at all.
    if (hostEmail && who !== 'me' && (r.status === 404 || r.status === 400)) {
      console.warn(`  ⚠️ Zoom has no user ${hostEmail} on this account — hosting on the app's own account instead`);
      who = 'me';
      r = await send(who);
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.join_url) throw new Error(`create ${r.status}: ${j.message || 'no join_url'}`);
    console.log(`  🎥 Zoom meeting created (${j.id}) for "${body.topic}" — host: ${who === 'me' ? "the app's own account" : hostEmail}`);
    return { join_url: j.join_url, id: String(j.id || ''), password: String(j.password || '') };
  } catch (err) {
    console.error('  ⚠️ Zoom meeting create failed:', err.message);
    return null;
  }
}

async function createGoogleMeetLink({ title, dateStr, startTime, endTime, attendeeEmails = [] }) {
  if (!MEETING_GMEET_IMPERSONATE || !process.env.GOOGLE_CREDENTIALS) return null;
  try {
    const { google } = require('googleapis');
    const creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    const auth = new google.auth.JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes: ['https://www.googleapis.com/auth/calendar.events'],
      subject: MEETING_GMEET_IMPERSONATE
    });
    await auth.authorize();
    const calendar = google.calendar({ version: 'v3', auth });
    const startIso = `${dateStr}T${startTime}:00+05:30`;
    const endIso   = `${dateStr}T${endTime}:00+05:30`;
    const requestId = `meet-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
    const event = await calendar.events.insert({
      calendarId: 'primary',
      conferenceDataVersion: 1,
      requestBody: {
        summary: title,
        start: { dateTime: startIso, timeZone: 'Asia/Kolkata' },
        end:   { dateTime: endIso,   timeZone: 'Asia/Kolkata' },
        attendees: attendeeEmails.filter(Boolean).map(e => ({ email: e })),
        conferenceData: { createRequest: { requestId, conferenceSolutionKey: { type: 'hangoutsMeet' } } }
      }
    });
    const link = event.data.hangoutLink || event.data.conferenceData?.entryPoints?.[0]?.uri || null;
    return link;
  } catch (err) {
    console.error('  ⚠️ Google Meet auto-create failed:', err.message);
    return null;
  }
}

function _meetingMsgBody(action, meeting, clientName, organizerName, attendeeNames, forClientGroup = false) {
  const fmtDate = d => (d || '').split('-').reverse().join('/');
  const fmtTime12 = t => {
    if (!t) return '';
    const [h, m] = t.split(':').map(Number);
    const period = h < 12 ? 'AM' : 'PM';
    const h12 = h % 12 || 12;
    return m === 0 ? `${h12} ${period}` : `${h12}:${String(m).padStart(2,'0')} ${period}`;
  };
  const headline = action === 'created' ? '📅 *New Meeting Scheduled*'
                 : action === 'rescheduled' ? '🔄 *Meeting Rescheduled*'
                 : action === 'updated' ? '✏️ *Meeting Updated*'
                 : action === 'reminder' ? `⏰ *${fmtTime12(meeting.start_time)} Meeting starts soon!*`
                 : '❌ *Meeting Cancelled*';
  // Client group sees only the essentials — no organizer / team / agenda / client name.
  // Internal DMs (organizer + attendees) get the full context.
  if (forClientGroup) {
    const lines = [
      headline,
      '',
      `*Title:* ${meeting.title}`,
      `*Date:* ${fmtDate(meeting.meeting_date)}`,
      `*Time:* ${fmtTime12(meeting.start_time)} – ${fmtTime12(meeting.end_time)}`
    ];
    if (action !== 'cancelled' && meeting.meet_link) lines.push('', `*Join:* ${meeting.meet_link}`);
    return lines.join('\n');
  }
  const lines = [
    headline,
    '',
    `*Title:* ${meeting.title}`,
    `*Client:* ${clientName || '—'}`,
    `*Date:* ${fmtDate(meeting.meeting_date)}`,
    `*Time:* ${fmtTime12(meeting.start_time)} – ${fmtTime12(meeting.end_time)}`,
    `*Organizer:* ${organizerName || '—'}`
  ];
  if (attendeeNames && attendeeNames.length) lines.push(`*Team:* ${attendeeNames.join(', ')}`);
  if (action !== 'reminder' && meeting.agenda) lines.push('', `*Agenda:* ${meeting.agenda}`);
  if (action !== 'cancelled' && meeting.meet_link) lines.push('', `*Join:* ${meeting.meet_link}`);
  return lines.join('\n');
}

async function sendMeetingNotification(meetingId, action) {
  try {
    const [[m]] = await db.query(
      `SELECT m.id, m.title, m.agenda, m.client_id, m.organizer_id,
              DATE_FORMAT(m.meeting_date,'%Y-%m-%d') AS meeting_date,
              TIME_FORMAT(m.start_time,'%H:%i') AS start_time,
              TIME_FORMAT(m.end_time,'%H:%i')   AS end_time,
              m.meet_link, m.status,
              COALESCE(NULLIF(TRIM(c.brand_name),''), c.name) AS client_name, u.name AS organizer_name
       FROM meetings m
       LEFT JOIN clients c ON m.client_id = c.id
       LEFT JOIN users   u ON m.organizer_id = u.id
       WHERE m.id = ?`, [meetingId]);
    if (!m) return { ok: false, reason: 'meeting not found' };
    const [atts] = await db.query(
      `SELECT u.id, u.name, u.phone FROM meeting_attendees ma
       JOIN users u ON ma.user_id = u.id WHERE ma.meeting_id = ?`, [meetingId]);
    const internalBody = _meetingMsgBody(action, m, m.client_name, m.organizer_name, atts.map(a => a.name), false);
    // Notify only the host (organizer) + attendees by EMAIL now (was WhatsApp) —
    // no client-group fanout. Resolved by user id.
    const targetIds = new Set(atts.map(a => a.id));
    if (m.organizer_id) targetIds.add(m.organizer_id);
    const subjectMap = { created: 'New Meeting Scheduled', rescheduled: 'Meeting Rescheduled', updated: 'Meeting Updated', cancelled: 'Meeting Cancelled', reminder: 'Meeting Reminder' };
    const subject = `${subjectMap[action] || 'Meeting Update'} — ${m.title || ''}`;
    const dmResults = [];
    for (const uid of targetIds) {
      dmResults.push(await emailUserWaText(uid, subject, internalBody));
    }
    return { ok: true, dms: dmResults.filter(Boolean).length };
  } catch (err) {
    console.error('  ⚠️ Meeting notification failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Meetings / Scheduler routes now live in routes/meetings.js. They are handed
// the same instances this file uses rather than re-requiring anything: db has
// the connection-limit retry wrapper on it, and sendMeetingNotification is also
// driven by the pre-meeting reminder cron above. The call sits exactly where
// the routes did, so every binding passed in is in scope at the same point it
// always was.
require('./backend/routes/meetings')(app, {
  db,
  requireAuth,
  userCanDo,
  buildMeetingSlots,
  createGoogleMeetLink,
  createZoomMeetingLink,
  sendMeetingNotification,
  loadHolidaysSet,
  isLastSaturdayOfMonth,
});

// ══════════════════════════════════════════════════════
// DAY PLAN ITEMS — Day-view quick-add ("9am to 10am meeting")
// ══════════════════════════════════════════════════════

app.get('/api/day-plan-items', requireAuth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const fromDate = from || to;
    const toDate = to || from;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'from/to required' });
    const [rows] = await db.query(
      `SELECT * FROM day_plan_items WHERE user_id=? AND item_date BETWEEN ? AND ? ORDER BY start_time`,
      [req.session.userId, fromDate, toDate]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/day-plan-items', requireAuth, async (req, res) => {
  try {
    const { title, item_date, start_time, end_time } = req.body;
    if (!title || !item_date || !start_time || !end_time) {
      return res.status(400).json({ error: 'title, item_date, start_time, end_time required' });
    }
    const [result] = await db.query(
      `INSERT INTO day_plan_items (user_id, item_date, start_time, end_time, title) VALUES (?,?,?,?,?)`,
      [req.session.userId, item_date, start_time, end_time, title]);
    res.json({ ok: true, id: result.insertId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/day-plan-items/:id', requireAuth, async (req, res) => {
  try {
    const [[existing]] = await db.query('SELECT * FROM day_plan_items WHERE id=?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'not found' });
    if (existing.user_id !== req.session.userId && req.session.role !== 'admin') {
      return res.status(403).json({ error: 'only owner or admin can delete' });
    }
    await archiveDeleted('day_plan_items', existing, req, {
      summary: r => `Day plan: ${r.title || ''} (${r.item_date || ''})`,
    });
    await db.query('DELETE FROM day_plan_items WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// INVENTORY MANAGEMENT routes now live in routes/inventory.js. The call sits exactly
// where the routes did, so every binding passed in is in scope at the same
// point it always was.
require('./backend/routes/inventory')(app, {
  db,
  requireAuth,
  userCanDo,
  userCanSee,
  archiveDeleted,
});

// HRM routes now live in routes/hrm.js. The call sits exactly
// where the routes did, so every binding passed in is in scope at the same
// point it always was.
require('./backend/routes/hrm')(app, {
  db,
  requireAuth,
  requireAdmin,
  archiveDeleted,
  userCanSee,
  userCanDo,
  sendMail,
  sendWhatsApp,
  waTextToEmailHtml,
  usersForSetting,
  getDriveClient,
  // The module lives in routes/, so its own __dirname points one level too
  // deep. The offer-letter signature is read from <root>/public/signature.png,
  // so the root is passed in explicitly rather than guessed with '..'.
  appRoot: __dirname,
  createZoomMeetingLink,
});

// Leads Enquiry — four Google Sheet sources, no database. Ported from the
// standalone sales dashboard. Sits here rather than higher up because it needs
// userCanSee/userCanDo, which are defined further down than the Sheets helpers.
// Enquiry Capture — the sales enquiry form inside the app (routes/enquiries.js).
// EMK Credentials — the client credentials sheet, for BA_CREDENTIALS_VIEWER_IDS only.
require('./backend/routes/emk-credentials')(app, {
  requireAuth,
  getSheetsClient,
  viewerIds: BA_CREDENTIALS_VIEWER_IDS,
});

// Salary Calculator / Payroll Register / Attendance Register — a month's pay
// from approved leave, WFH and extra working. Naman always has it
// (SALARY_VIEWER_IDS); anyone else now goes through canSeeSalary(), which
// also honours an Access Control grant (2026-12-12). My Salary (your own
// row) needs neither (2026-12-15, canSeeSalaryFor). Reads leave_requests;
// writes nothing itself, EXCEPT Basic Salary (2026-12-16, ensureBasicSalaryColumn
// below) — everything else is still typed in on the page and never stored.
require('./backend/routes/salary')(app, {
  db,
  requireAuth,
  canSeeSalary,
  canSeeSalaryFor,
  ensureBasicSalaryColumn,
});

// Salary slip download, gated behind Simran Gurnani's approval for everyone
// but an admin (2026-12-14). approverId reuses LEAVE_OVERSEER_ID -- she is
// already the one Extra Working escalates to, same person here.
require('./backend/routes/salary-slip-requests')(app, {
  db,
  requireAuth,
  canSeeSalaryFor,
  approverId: LEAVE_OVERSEER_ID,
  sendMail,
  waTextToEmailHtml,
});

// Leave & WFH Policy — everyone signs it once (routes/leave-policy.js).
// hasSignedPolicy is kept because POST /api/leaves, defined higher up, refuses
// anyone who has not signed. That handler only runs after this line has, so the
// assignment is always in place by the time it is read.
leavePolicy = require('./backend/routes/leave-policy')(app, { db, requireAuth, requireAdmin });

// Compose Email — admins send email from the app, every send logged (routes/compose-mail.js).
require('./backend/routes/compose-mail')(app, {
  db,
  requireAuth,
  requireAdmin,
  sendMail,
  mailFromName: MAIL_FROM_NAME,
});

require('./backend/routes/enquiries')(app, {
  db,
  requireAuth,
  userCanSee,
  userCanDo,
  archiveDeleted,
  getSheetsClient,
});

require('./backend/routes/leads')(app, {
  requireAuth,
  userCanSee,
  userCanDo,
  getSheetsClient,
  extractSpreadsheetId,
  idxToCol,
});

// Task Assistant — rule-based chat box that answers "how many tasks are
// pending for <name>" and "<name>'s MIS score last week" for Admin / HOD / PC.
// No AI; see the file header.
require('./backend/routes/chatbot')(app, {
  db,
  requireAuth,
  requireAdminOrHod,
  userCanSee,
  userCanDo,
  scoreFor,
  istMondayOf,
  addDays,
  weeklyPlanVsActual,
  isUserOffOn,
  loadHolidaysSet,
  canViewComplianceEmployee,
  isPaymentApprover,
  ensureDailyClientIdColumn,
  labelDailyClients,
});

// ══════════════════════════════════════════════════════
// LOGS — deleted-records archive viewer + restore (admin only)
// ══════════════════════════════════════════════════════

// Only rows from these tables can be restored. source_table is written by our
// own code, but it is interpolated straight into SQL below, so it is validated
// against this list rather than trusted. Tables whose rows are meaningless on
// their own (join/child rows re-created by their parent's own flow) are left
// out deliberately.
const RESTORABLE_TABLES = new Set([
  'delegation_tasks', 'checklist_tasks', 'task_subtasks', 'task_comments',
  'users', 'clients', 'client_feedback', 'client_department_folders',
  'dms_external_links', 'leave_requests', 'holidays', 'day_plan_items',
  'inventory_items', 'fms_sheets', 'cc_cards', 'cc_statements',
  'cc_transactions', 'cc_departments', 'pr_cards', 'payment_requests',
  'hrm_candidates', 'client_credentials',
]);

// One delete action archives all its rows in a single INSERT (archiveDeleted),
// so they share the table, the person, the route and the timestamp: that is
// what ties, say, a checklist series delete's rows together for batch restore.
const DELETE_BATCH_SQL = (a, b) =>
  `${a}.source_table = ${b}.source_table AND ${a}.deleted_by <=> ${b}.deleted_by
   AND ${a}.deleted_via = ${b}.deleted_via AND ${a}.deleted_at = ${b}.deleted_at`;

// GET /api/deleted-records — 150 most recent deletes.
// record_data is deliberately omitted: it can carry base64 photos and would
// bloat the list response. Fetch a single row's full JSON via /:id below.
app.get('/api/deleted-records', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT dr.id, dr.source_table, dr.record_id, dr.summary,
             dr.deleted_by, dr.deleted_by_name, dr.deleted_by_role,
             dr.deleted_via, dr.delete_reason,
             -- Format in SQL, not JS: the pool sets no timezone, so mysql2
             -- reads these back in the Node process's tz (UTC on Vercel) while
             -- MySQL wrote them in its own (IST) — the browser then shifts
             -- again, landing +5:30 out. Handing the frontend a ready string
             -- keeps the value exactly as the DB clock recorded it.
             DATE_FORMAT(dr.deleted_at, '%d %b %Y, %h:%i %p') AS deleted_at_fmt,
             DATE_FORMAT(dr.restored_at, '%d %b %Y, %h:%i %p') AS restored_at_fmt,
             dr.restored_at, dr.restored_by,
             ru.name AS restored_by_name,
             CHAR_LENGTH(dr.record_data) AS record_size,
             -- rows still deleted from the same delete action (see DELETE_BATCH_SQL)
             (SELECT COUNT(*) FROM deleted_records b WHERE ${DELETE_BATCH_SQL('b', 'dr')} AND b.restored_at IS NULL) AS batch_open
        FROM deleted_records dr
        LEFT JOIN users ru ON ru.id = dr.restored_by
       ORDER BY dr.id DESC
       LIMIT 150`);
    const restorable = {};
    for (const r of rows) restorable[r.id] = RESTORABLE_TABLES.has(r.source_table);
    res.json({ rows, restorable });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/deleted-records/:id — one row incl. its full JSON snapshot
app.get('/api/deleted-records/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [[rec]] = await db.query(
      `SELECT *,
              DATE_FORMAT(deleted_at, '%d %b %Y, %h:%i %p') AS deleted_at_fmt,
              DATE_FORMAT(restored_at, '%d %b %Y, %h:%i %p') AS restored_at_fmt
         FROM deleted_records WHERE id=?`, [req.params.id]);
    if (!rec) return res.status(404).json({ error: 'Not found' });
    let data = null;
    try { data = JSON.parse(rec.record_data); } catch (e) { /* keep raw below */ }
    res.json({ ...rec, record_data: data, record_data_raw: data ? undefined : rec.record_data });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/deleted-records/:id/restore — put an archived row back.
// Re-inserts with the ORIGINAL id so existing references to it line up again;
// if that id has since been taken, we refuse rather than silently re-home the
// row under a new id and leave every reference pointing at the wrong record.
app.post('/api/deleted-records/:id/restore', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [[rec]] = await db.query('SELECT * FROM deleted_records WHERE id=?', [req.params.id]);
    if (!rec) return res.status(404).json({ error: 'Not found' });
    const r = await restoreDeletedRecord(rec, req.session.userId);
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/deleted-records/:id/batch — every row of the delete action this
// record came from (DELETE_BATCH_SQL), grouped by client for the Logs page's
// "Restore all…" pop-up, so the client the delete was meant for can be left out.
app.get('/api/deleted-records/:id/batch', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [[rec]] = await db.query(
      `SELECT *, DATE_FORMAT(deleted_at, '%d %b %Y, %h:%i %p') AS deleted_at_fmt FROM deleted_records WHERE id=?`, [req.params.id]);
    if (!rec) return res.status(404).json({ error: 'Not found' });
    const [rows] = await db.query(
      `SELECT b.id, b.record_id, b.record_data, b.restored_at FROM deleted_records b, deleted_records r
        WHERE r.id=? AND ${DELETE_BATCH_SQL('b', 'r')} ORDER BY b.id`, [rec.id]);
    const items = rows.map(r => {
      let d = {};
      try { d = JSON.parse(r.record_data) || {}; } catch (e) {}
      const due = typeof d.due_date === 'string' ? d.due_date : '';
      return { id: r.id, record_id: r.record_id, restored: !!r.restored_at,
        client_id: d.client_id ?? null, doer_id: d.assigned_to ?? null,
        // DATE columns were stored as UTC ISO text of a local-midnight Date (see restoreDeletedRecord)
        due: /T\d{2}:\d{2}/.test(due) ? (() => { const x = new Date(due); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; })() : due.slice(0, 10) };
    });
    const ids = (k) => [...new Set(items.map(i => i[k]).filter(v => v != null))];
    const names = async (sql, list) => list.length ? new Map((await db.query(sql, [list]))[0].map(x => [x.id, x.name])) : new Map();
    const clientNames = await names(`SELECT id, COALESCE(NULLIF(TRIM(brand_name),''), name) AS name FROM clients WHERE id IN (?)`, ids('client_id'));
    const doerNames = await names('SELECT id, name FROM users WHERE id IN (?)', ids('doer_id'));
    const groups = new Map();
    for (const i of items) {
      const key = i.client_id == null ? 'none' : String(i.client_id);
      if (!groups.has(key)) groups.set(key, { client_id: i.client_id, client: i.client_id == null ? '' : (clientNames.get(i.client_id) || `Client #${i.client_id}`), rows: [] });
      groups.get(key).rows.push({ ...i, doer: doerNames.get(i.doer_id) || '' });
    }
    res.json({
      summary: rec.summary, deleted_by_name: rec.deleted_by_name, deleted_at_fmt: rec.deleted_at_fmt, reason: rec.delete_reason,
      source_table: rec.source_table, restorable: RESTORABLE_TABLES.has(rec.source_table),
      groups: [...groups.values()].sort((a, b) => a.client.localeCompare(b.client)),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/deleted-records/restore-batch { ids } — restore several archived
// rows, each exactly as the single Restore does; one that cannot be restored
// is reported and the rest still go back.
app.post('/api/deleted-records/restore-batch', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))];
    if (!ids.length) return res.status(400).json({ error: 'Nothing chosen to restore' });
    if (ids.length > 2000) return res.status(400).json({ error: 'Choose at most 2000 records at a time' });
    const [recs] = await db.query('SELECT * FROM deleted_records WHERE id IN (?)', [ids]);
    // One already back (an earlier click that ran past the time limit, say) is
    // counted, not reported as a failure.
    const already = recs.filter(r => r.restored_at).length;
    const r = await restoreDeletedRecords(recs.filter(r => !r.restored_at), req.session.userId);
    res.json({ ok: true, restored: r.restored, already, failed: r.failed });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const restoreClashError = (table, id) =>
  `Cannot restore: ${table} #${id} already exists (that id was reused). Restore it manually if needed.`;

// Put one archived row back. Answers { ok, restored_id, droppedColumns } or
// { error, status }.
async function restoreDeletedRecord(rec, userId) {
    if (rec.restored_at) return { error: 'This record was already restored' };
    if (!RESTORABLE_TABLES.has(rec.source_table)) {
      return { error: `${rec.source_table} rows cannot be restored from here` };
    }
    const [cols] = await db.query('SHOW COLUMNS FROM ??', [rec.source_table]);
    const p = prepareRestore(rec, cols);
    if (p.error) return p;

    if (p.id != null) {
      const [[clash]] = await db.query('SELECT id FROM ?? WHERE id=? LIMIT 1', [rec.source_table, p.id]);
      if (clash) return { status: 409, error: restoreClashError(rec.source_table, p.id) };
    }

    await db.query(
      `INSERT INTO ?? (${p.keys.map(() => '??').join(',')}) VALUES (${p.keys.map(() => '?').join(',')})`,
      [rec.source_table, ...p.keys, ...p.values]);

    await db.query(
      'UPDATE deleted_records SET restored_at=NOW(), restored_by=? WHERE id=?',
      [userId, rec.id]);

    return { ok: true, restored_id: p.id, droppedColumns: p.dropped };
}

// Many archived rows at once, each put back as restoreDeletedRecord would, in
// a few queries: one column read per table, one id check, multi-row INSERTs of
// up to 100 (a chunk that fails is retried row by row, so only the bad row is
// reported), one UPDATE of the archive. One row at a time, a 300-row series
// delete ran past Vercel's 60-second limit. Answers { restored, failed }.
async function restoreDeletedRecords(recs, userId) {
  const failed = [], done = [];
  const fail = (rec, error) => failed.push({ id: rec.id, record_id: rec.record_id, error });
  const byTable = new Map();
  for (const rec of recs) {
    if (!RESTORABLE_TABLES.has(rec.source_table)) { fail(rec, `${rec.source_table} rows cannot be restored from here`); continue; }
    if (!byTable.has(rec.source_table)) byTable.set(rec.source_table, []);
    byTable.get(rec.source_table).push(rec);
  }
  for (const [table, list] of byTable) {
    const [cols] = await db.query('SHOW COLUMNS FROM ??', [table]);
    const ready = [];
    for (const rec of list) {
      const p = prepareRestore(rec, cols);
      if (p.error) fail(rec, p.error); else ready.push({ rec, ...p });
    }
    const taken = new Set();
    const ids = ready.map(x => x.id).filter(v => v != null);
    for (let i = 0; i < ids.length; i += 500) {
      const [rows] = await db.query('SELECT id FROM ?? WHERE id IN (?)', [table, ids.slice(i, i + 500)]);
      rows.forEach(r => taken.add(String(r.id)));
    }
    // Rows that write the same columns go in together.
    const groups = new Map();
    for (const x of ready) {
      if (x.id != null && taken.has(String(x.id))) { fail(x.rec, restoreClashError(table, x.id)); continue; }
      if (x.id != null) taken.add(String(x.id));   // the same id twice in one batch: the first wins
      const sig = x.keys.join(',');
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push(x);
    }
    for (const rows of groups.values()) {
      const keys = rows[0].keys, cols = keys.map(() => '??').join(',');
      for (let i = 0; i < rows.length; i += 100) {
        const chunk = rows.slice(i, i + 100);
        try {
          await db.query(`INSERT INTO ?? (${cols}) VALUES ?`, [table, ...keys, chunk.map(x => x.values)]);
          done.push(...chunk.map(x => x.rec.id));
        } catch (e) {
          for (const x of chunk) {
            try {
              await db.query(`INSERT INTO ?? (${cols}) VALUES (${keys.map(() => '?').join(',')})`, [table, ...keys, ...x.values]);
              done.push(x.rec.id);
            } catch (e2) { fail(x.rec, e2.message); }
          }
        }
      }
    }
  }
  for (let i = 0; i < done.length; i += 500)
    await db.query('UPDATE deleted_records SET restored_at=NOW(), restored_by=? WHERE id IN (?)', [userId, done.slice(i, i + 500)]);
  return { restored: done.length, failed };
}

// What putting one archived row back writes, given its table's columns:
// { keys, values, id, dropped }, or { error } when it cannot go back.
function prepareRestore(rec, cols) {
    let data;
    try { data = JSON.parse(rec.record_data); }
    catch (e) { return { error: 'Archived snapshot is not valid JSON — cannot restore' }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'Archived snapshot is not a row object — cannot restore' };
    }
    if (data.slim) {
      return { error: 'Only the name of this deleted user was kept (past the retention window), so it cannot be restored' };
    }

    // Drop any key that is no longer a real column (the schema may have moved
    // on since the delete), so restore degrades instead of hard-failing.
    const live = new Set(cols.map(c => c.Field));
    const keys = Object.keys(data).filter(k => live.has(k));
    if (!keys.length) return { error: 'No columns from the snapshot still exist — cannot restore' };
    const dropped = Object.keys(data).filter(k => !live.has(k));

    // The snapshot is JSON of what mysql2 returned, so DATE / DATETIME columns
    // came back as Date objects and were stored as UTC ISO text
    // ("2031-01-01T18:30:00.000Z" for a DATE of 2031-01-02 read in IST), which
    // MySQL refuses. mysql2 built those Dates in this process's local time, so
    // the local parts of the parsed value are the original column value.
    const colType = Object.fromEntries(cols.map(c => [c.Field, String(c.Type || '').toLowerCase()]));
    const pad = n => String(n).padStart(2, '0');
    const unIso = (k, v) => {
      const t = colType[k];
      if (typeof v !== 'string' || !/^(date|datetime|timestamp)\b/.test(t) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v)) return v;
      const d = new Date(v);
      if (isNaN(d)) return v;
      const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      return t.startsWith('date') && !t.startsWith('datetime') ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    return { keys, values: keys.map(k => unIso(k, data[k])), id: data.id != null && live.has('id') ? data.id : null, dropped };
}

// How long an archived delete is kept before the purge cron drops it.
const DELETED_RECORDS_RETENTION_DAYS = Number(process.env.DELETED_RECORDS_RETENTION_DAYS) || 60;

// Purge archive rows older than the retention window.
//
// This is the one hard delete in the app with no archive behind it — by
// definition, since this IS the archive. Past the window, a deleted row and
// the record of who deleted it are both gone for good. Owner-approved
// (2026-07-16) as an explicit trade for keeping the table from growing without
// bound (record_data can carry base64 photos).
// Credit card rows are a second exception (2026-12-01): a deleted statement is
// the only copy of that month's Ownership, Department and bill links, and the
// Credit Card page offers to undo the delete, so they are kept for good.
// Deleted users are the exception (2026-10-30): their tasks show the name from
// here (fillDeletedUserNames), so past the window a user row is cut down to
// id, name and email and kept, instead of dropped.
async function purgeDeletedRecords() {
  const days = DELETED_RECORDS_RETENTION_DAYS;
  const [old] = await db.query(
    `SELECT id, record_data FROM deleted_records WHERE source_table='users' AND deleted_at < NOW() - INTERVAL ? DAY
       AND record_data NOT LIKE '{"slim":true%'`, [days]);
  for (const o of old) {
    let d = {}; try { d = JSON.parse(o.record_data) || {}; } catch {}
    await db.query('UPDATE deleted_records SET record_data=? WHERE id=?',
      [JSON.stringify({ slim: true, id: d.id ?? null, name: d.name ?? '', email: d.email ?? '' }), o.id]);
  }
  // Credit card rows are kept for good, like users. A deleted statement is the
  // only copy of that month's Ownership, Department and bill links, and the
  // Credit Card page offers to undo the delete — an offer that quietly stopped
  // being true on the 61st day. Statements are a few rows each, so keeping them
  // costs almost nothing next to losing a year-old month with no warning.
  const KEPT = `source_table NOT IN ('users','cc_cards','cc_statements','cc_transactions')`;
  const [[{ due }]] = await db.query(
    `SELECT COUNT(*) AS due FROM deleted_records WHERE deleted_at < NOW() - INTERVAL ? DAY AND ${KEPT}`, [days]);
  if (!due) return { purged: 0, retentionDays: days };
  const [r] = await db.query(
    `DELETE FROM deleted_records WHERE deleted_at < NOW() - INTERVAL ? DAY AND ${KEPT}`, [days]);
  const purged = r.affectedRows || 0;
  console.log(`purgeDeletedRecords: removed ${purged} archive row(s) older than ${days} days`);
  return { purged, retentionDays: days };
}

app.get('/api/cron/purge-deleted-records', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const expected = `Bearer ${process.env.CRON_SECRET || 'change_me_to_random_secret'}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    res.json({ success: true, ...(await purgeDeletedRecords()) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin manual trigger (for testing / one-off cleanup)
app.post('/api/admin/purge-deleted-records', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await purgeDeletedRecords()) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
// Auth check is handled client-side via /api/me in init() — removing server-side
// requireAuth here prevents app.html from loading if cookie has any timing/domain issue
app.get('/app', (req, res) => res.sendFile(path.join(__dirname, 'public', 'app.html')));
// Each tab has its own address (/app/alltasks, /app/leads; pagePath in core.js).
// They are all the same app.html, which opens the tab the path names.
app.get(/^\/app\/[a-z0-9-]+\/?$/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'app.html')));
// Standalone client portal — separate page so clients don't pull the full
// team-app bundle. Role gate happens client-side in client.html via /api/me.
app.get('/client', (req, res) => res.sendFile(path.join(__dirname, 'public', 'client.html')));

// Last-resort error handler. Without it an error thrown by middleware — an
// upload over multer's size limit, a malformed JSON body — reached Express's
// default handler and came back as an HTML page (with a stack trace outside
// production), which the app's api() could only show as "HTTP 500".
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'File is too large' : `Upload rejected: ${err.message}` });
  }
  const status = Number(err.status || err.statusCode) || 500;
  if (status >= 500) console.error('Unhandled error on', req.method, req.originalUrl, err);
  res.status(status).json({ error: status < 500 && err.expose ? err.message : (status < 500 ? 'Bad request' : 'Something went wrong — please try again') });
});

// ══════════════════════════════════════════════════════
// EXPORT FOR VERCEL (serverless) + LISTEN FOR LOCAL DEV
// ══════════════════════════════════════════════════════
// On Vercel, the platform handles HTTP — we just export the app.
// Locally (and on traditional hosts), we call app.listen().
if (process.env.VERCEL || process.env.NOW_REGION) {
  module.exports = app;
} else {
  app.listen(PORT, () => {
    console.log(`\n  ✦ E-Marketing Task Manager: http://localhost:${PORT}`);
    console.log('');
  });
  module.exports = app;
}