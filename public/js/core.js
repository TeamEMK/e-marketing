// ══════════════════════════════════════════════════════
// DELEGATE BY ME — shows all tasks delegated by the current logged-in user to others
// ══════════════════════════════════════════════════════
let _dbmTasks = [];
let _dbmStatusFilter = 'pending';

async function openDelegateByMeModal() {
  _dbmStatusFilter = 'pending';
  document.querySelectorAll('#delegateByMeModal .tab').forEach(t => t.classList.remove('active'));
  document.getElementById('dbmTabPending').classList.add('active');
  const searchEl = document.getElementById('dbmSearch');
  if (searchEl) searchEl.value = '';
  document.getElementById('delegateByMeModal').classList.add('open');
  document.getElementById('dbmContent').innerHTML = '<div class="empty">Loading…</div>';

  // Fetch delegation tasks only (checklist tasks are mostly self-assigned)
  const data = await api('/api/tasks?type=delegation&mine=1');
  let tasks = [];
  if (data.grouped) {
    data.grouped.forEach(g => g.tasks.forEach(t => tasks.push(t)));
  } else {
    tasks = data.tasks || [];
  }
  // Only tasks assigned by me (assigned_by === ME.id) — server also filters but double-checking client-side
  _dbmTasks = tasks.filter(t => String(t.assigned_by) === String(ME.id));
  renderDbmTable();
}

function filterDbmStatus(status, el) {
  _dbmStatusFilter = status;
  document.querySelectorAll('#delegateByMeModal .tab-group .tab').forEach(t => t.classList.remove('active'));
  el.classList.add('active');
  renderDbmTable();
}

function renderDbmTable() {
  const search = (document.getElementById('dbmSearch')?.value || '').toLowerCase();
  const filtered = _dbmTasks.filter(t => {
    const matchStatus = _dbmStatusFilter === 'all' || t.status === _dbmStatusFilter;
    const matchSearch = !search ||
      (t.description||'').toLowerCase().includes(search) ||
      (t.assignedToName||'').toLowerCase().includes(search) ||
      (t.due_date||'').includes(search) ||
      (t.delegated_on||'').includes(search) ||
      (t.remarks||'').toLowerCase().includes(search);
    return matchStatus && matchSearch;
  });

  if (!filtered.length) {
    document.getElementById('dbmContent').innerHTML =
      `<div class="empty" style="padding:30px;text-align:center;color:#94a3b8">
        ${_dbmStatusFilter === 'pending' ? 'You have not delegated any pending tasks yet' : 'None of your delegated tasks are completed yet'}
      </div>`;
    return;
  }

  const today = new Date().toISOString().split('T')[0];
  const canEdit = canDo('edit_task');
  const canDelete = canDo('delete_task');
  const rows = filtered.map(t => {
    const isOverdue = t.status === 'pending' && t.due_date && t.due_date < today;
    return `<tr>
      <td style="font-size:13px">${esc(t.description||'—')}</td>
      <td style="white-space:nowrap;font-size:13px">${esc(t.assignedToName||'—')}</td>
      <td style="white-space:nowrap;font-size:12px;color:#64748b">${fmtDate(t.delegated_on||'')||'—'}</td>
      <td style="white-space:nowrap;font-size:12px">${fmtDate(t.due_date||'')||'—'}${isOverdue?' <span style="color:#dc2626;font-weight:600;font-size:10px">⏰ Overdue</span>':''}</td>
      <td style="font-size:12px;color:#64748b">${esc(t.remarks||'—')}</td>
      <td><span class="status-badge ${['pending','completed','revised','hold'].includes(t.status)?t.status:'pending'}">${t.status==='revised'?'Revision':t.status.charAt(0).toUpperCase()+t.status.slice(1)}</span></td>
      <td style="white-space:nowrap">
        ${canEdit  ? `<button class="action-btn edit" style="padding:4px 7px" onclick="openEditTask(${t.id},'delegation')" title="Edit">✏️</button>` : ''}
        ${canDelete? `<button class="action-btn delete" style="padding:4px 7px;margin-left:3px" onclick="deleteTask(${t.id},'delegation')" title="Delete">🗑</button>` : ''}
      </td>
    </tr>`;
  }).join('');

  document.getElementById('dbmContent').innerHTML = `
    <div style="border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;background:#fff">
      <div style="overflow-x:auto">
        <table style="width:100%;min-width:600px">
          <thead>
            <tr>
              <th>Task</th><th>Assigned To</th><th>Delegated On</th><th>Due Date</th><th>Remarks</th><th>Status</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div style="padding:8px 12px;background:#f8fafc;border-top:1px solid #f1f5f9;font-size:12px;color:#64748b">
        Total: <strong>${filtered.length}</strong> task(s) delegated by you
      </div>
    </div>`;
}

// ══════════════════════════════════════════════════════
// STATE
// ══════════════════════════════════════════════════════
let ME = null;

// The name a page goes by in the address bar (?page=). Three tabs were renamed
// after their page id was already stored in permissions (Access Control keeps
// 'meetings', 'feedback', 'fms' and the edit_/admin_ keys built on them), so
// the id stays and only the address shows the name on the tab. An old link
// with the id still opens the page.
const PAGE_URL_NAMES = { meetings: 'scheduler', feedback: 'escalation', fms: 'fms-admin' };
function pageToUrl(page) { return PAGE_URL_NAMES[page] || page; }
function pageFromUrl(name) {
  const hit = Object.keys(PAGE_URL_NAMES).find(id => PAGE_URL_NAMES[id] === name);
  return hit || name;
}
// Each page has its own address: /app for the dashboard, /app/<name> for the rest
// (/app/alltasks, /app/scheduler). The server sends app.html for all of them. An
// old link that names the page as ?page=<name> still opens it.
function pagePath(page) { return !page || page === 'dashboard' ? '/app' : '/app/' + pageToUrl(page); }
function pageFromLocation() {
  const m = location.pathname.match(/^\/app\/([a-z0-9-]+)\/?$/);
  const name = m ? m[1] : new URLSearchParams(location.search).get('page');
  return name ? pageFromUrl(name) : null;
}
// The rest of the query string, without the old ?page=.
function pageQuery() {
  const qs = new URLSearchParams(location.search); qs.delete('page');
  const q = qs.toString(); return q ? '?' + q : '';
}
// 'paymentreq' and 'feedback' are in every role's defaults on purpose: the
// Payment Request nav used to be shown to everyone unconditionally, and the
// Feedback nav is granted by /api/feedback/access. Both are now additionally
// gated on canSee(), so they must be present by default or every non-admin
// would lose a page they can reach today. See also the perm_pages_backfill_v1
// migration in server.js, which does the same for already-saved overrides.
// ROLE_DEFAULTS used to live here — a second copy of SERVER_ROLE_DEFAULTS that
// had to be edited in step with it by hand, with only a comment in server.js
// holding the two together. It is gone. The server resolves the cascade once
// and /api/me returns the answer as ME.can; the panel fetches role defaults
// from /api/access/role-defaults. One definition, one file.
//
// Both checks fail closed when ME.can is missing. That is the point: an absent
// answer must not become a guess, or the browser starts deciding again.
function canSee(page) {
  if (!ME || !ME.can) return false;
  if (ME.can.all) return true;
  return ME.can.pages.includes(page);
}

// Departments an admin added before anyone is in them (Users → Departments).
// The department pickers build their lists from users.department and fold
// these in with withExtraDepts(); loaded once at start, refreshed on a change.
let EXTRA_DEPTS = [];
async function deptExtraLoad() {
  const r = await api('/api/departments/extra');
  if (Array.isArray(r)) EXTRA_DEPTS = r;
}
function deptExtraSet(list) { if (Array.isArray(list)) EXTRA_DEPTS = list; }
function withExtraDepts(list) { return [...new Set([...(list || []), ...EXTRA_DEPTS])].sort(); }

function canDo(action) {
  if (!ME || !ME.can) return false;
  if (ME.can.all) return true;
  return ME.can.actions.includes(action);
}

// ── Manpur Task Manager ──────────────────────────────────────────────────
// "Manpur Patrol Pump — Task Manager" is a separate app on its own domain,
// not a page in this one, so the button opens a new tab instead of routing
// through navigate(). Unlike most of our deploys it does NOT send
// X-Frame-Options, so an in-app iframe page is possible if this is ever
// wanted as a real tab rather than a link out.
//
// Gated on name alone. This is presentation only: the URL is public — a
// plain request returns the whole page with no login redirect — so hiding
// the button keeps a dashboard uncluttered for the 36 people it means
// nothing to, and is not a permission boundary. That is why it is not in
// PERM_TREE and not revocable from Access Control; listing it there would
// advertise an enforcement that does not exist.
const MANPUR_TASKS_URL   = 'https://manpur-patrol-pump-task-manager.vercel.app/';
const MANPUR_TASKS_NAMES = ['abhishek jain'];

function canSeeManpurTasks() {
  return !!ME && MANPUR_TASKS_NAMES.includes((ME.name || '').trim().toLowerCase());
}

// loadDashboard() rewrites #dashBtns wholesale, and returns early when the
// stats API fails — so both call this, and it re-adds the button only when
// it is genuinely missing rather than stacking duplicates.
function renderManpurTasksBtn() {
  const wrap = document.getElementById('dashBtns');
  if (!wrap || !canSeeManpurTasks()) return;
  if (typeof _dashBtnsReact === 'function' && _dashBtnsReact({ manpur: MANPUR_TASKS_URL })) return;
  if (document.getElementById('manpurTasksBtn')) return;
  wrap.insertAdjacentHTML('afterbegin',
    `<button id="manpurTasksBtn" class="btn" style="background:#0ea5e9;color:#fff"
       title="Opens the Manpur Patrol Pump task manager in a new tab"
       onclick="window.open('${MANPUR_TASKS_URL}','_blank','noopener')">⛽ Manpur Tasks</button>`);
}

// "BA Credentials" (Business Automation) is no longer a dashboard button. It
// became the sidebar entry #nav-ba-creds on 2026-12-07, so it can be reached
// from any page instead of only the dashboard. The access test did not change:
// /api/me sets ME.canSeeEmkCredentials from BA_CREDENTIALS_VIEWER_IDS
// (server.js), and that one flag still decides, a few lines below in the nav
// visibility block. renderBaCredentialsBtn() and its two callers are gone with
// the button; there is no repaint problem to solve any more, because
// loadDashboard() rewriting #dashBtns can no longer wipe it.

let dashType = 'all';
let tasksType = 'delegation';
let dashChartInst = null;
let dashPerfCharts = { top: null, bottom: null, active: null };
// Holidays now server-backed — loaded fresh each time the holiday modal opens
let holidays = [];
let transferMode = false;
let pendingTransferTaskIds = []; // task IDs that already have pending transfer
// Dashboard date sort: 0=default(API order), 1=asc(oldest first), 2=desc(newest first)
let _dashDateSortState = 0;

// ══════════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════════
// Festival theme: <html data-theme> drives css/themes.css. "normal" removes the
// attribute. The value is cached so the next page load paints it immediately
// (see the inline script in app.html).
function applyAppTheme(theme) {
  const t = /^[a-z]+$/.test(theme || '') ? theme : 'normal';
  if (t === 'normal') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('appTheme', t); } catch (e) {}
  // The amber look moves the dashboard buttons into the top bar; put them back
  // (or move them) to match the theme just applied. amber-ui.js.
  if (typeof amberPlaceHeader === 'function') {
    const active = document.querySelector('.page.active');
    amberPlaceHeader(active ? active.id.replace(/^page-/, '') : 'dashboard');
    // The ring/pie, its legend and the performance lists are drawn for one look
    // or the other; redraw them when the look changes under an open dashboard.
    const wasAmber = window._amberDrawn;
    window._amberDrawn = t === 'normal';
    if (wasAmber !== undefined && wasAmber !== window._amberDrawn && active && active.id === 'page-dashboard' && ME) {
      if (typeof dashTab === 'function') dashTab(dashType, document.querySelector('#dashTypeTabGroup .tab.active'));
      if (typeof loadDashboardPerfCharts === 'function') loadDashboardPerfCharts();
    }
  }
  // Navratri: which day's Mata (data-nv-day, 1-9) the theme shows; none for the general look.
  const root = document.documentElement, day = t === 'navratri' && _nvDay ? String(_nvDay) : null;
  const dayChanged = root.getAttribute('data-nv-day') !== day;
  if (day) root.setAttribute('data-nv-day', day); else root.removeAttribute('data-nv-day');
  try { localStorage.setItem('appNvDay', day || ''); } catch (e) {}
  if (window.ThemeDecor) {
    if (dayChanged && t === 'navratri') ThemeDecor.apply('normal'); // rebuild the decoration for the new day
    ThemeDecor.apply(t); // festival decoration layer, js/themes/
  }
}
let _nvDay = 0;
// Someone who leaves the app open all day still picks up a theme the admin changed:
// on coming back to the tab, re-check at most every 5 minutes.
let _themeCheckedAt = Date.now();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && typeof ME !== 'undefined' && ME && Date.now() - _themeCheckedAt > 300000) loadAppTheme();
});
async function loadAppTheme() {
  _themeCheckedAt = Date.now();
  try {
    const r = await fetch('/api/theme', { credentials: 'include' });
    if (!r.ok) return;
    const t = await r.json();
    _companyTheme = t.theme;
    _themeMode = t.mode || (t.off ? 'off' : 'full');
    _themeOff = _themeMode === 'off';
    _nvDay = t.navratriDay || 0;
    _festMessage = t.message || '';
    if (window.ThemeDecor && ThemeDecor.setLite) ThemeDecor.setLite(_themeMode === 'lite');
    applyAppTheme(_themeOff ? 'normal' : t.theme);
    syncThemeToggle();
    if (!_themeOff) greetByName(t.theme);
    // The Theme tab is for the theme owner(s) only (theme_admin_ids on the server), not every admin.
    if (t.canChange && typeof showThemeTab === 'function') showThemeTab();
  } catch (e) {}
}
// The dashboard switch: each person chooses how much of the festival theme they see — Full, Lite
// (the colours and a light decoration, no figures; for slower computers) or Off. It shows only while
// the company has a festival theme on; with Normal there is nothing to choose.
let _companyTheme = 'normal', _themeOff = false, _themeMode = 'full';
let THEME_TOGGLE_REACT = null, _themeToggleWanted = null;
function themeToggleSetReact(fn) { THEME_TOGGLE_REACT = fn; if (fn && _themeToggleWanted) { const w = _themeToggleWanted; _themeToggleWanted = null; fn(w); } }
function syncThemeToggle() {
  const box = document.getElementById('themeToggle');
  if (!box) return;
  box.style.display = _companyTheme === 'normal' ? 'none' : '';
  // React (frontend/src/pages/ThemeToggle.jsx) draws the buttons when #themeToggle carries
  // data-react; it gets the mode, the sound state (null when the decoration has none) and off.
  if (box.dataset.react) {
    const view = { mode: _themeMode, off: _themeOff, sound: window.ThemeDecor && ThemeDecor.soundOn ? !!ThemeDecor.soundOn() : null };
    if (THEME_TOGGLE_REACT) THEME_TOGGLE_REACT(view);
    else { _themeToggleWanted = view; if (!box._ttMounted) { box._ttMounted = true; emkReactMount('themetoggle', box); } }
    return;
  }
  box.querySelectorAll('button[data-mode]').forEach(b => {
    const on = b.dataset.mode === _themeMode;
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
  });
  const snd = document.getElementById('themeSoundBtn');
  if (snd && window.ThemeDecor && ThemeDecor.soundOn) {
    const on = ThemeDecor.soundOn();
    snd.textContent = on ? '🔊 Sound on' : '🔇 Sound off'; snd.setAttribute('aria-pressed', on); snd.style.display = _themeOff ? 'none' : '';
  }
}
function toggleFestSound() {
  if (!window.ThemeDecor || !ThemeDecor.setSound) return;
  ThemeDecor.setSound(!ThemeDecor.soundOn());
  syncThemeToggle();
}
function useThemeMode(mode) {
  _themeMode = mode; _themeOff = mode === 'off';
  if (window.ThemeDecor && ThemeDecor.setLite) ThemeDecor.setLite(mode === 'lite');
  applyAppTheme(_themeOff ? 'normal' : _companyTheme);
  syncThemeToggle();
}
// Once a session, the festival greets the person by name: "Rahul ji, शुभ दीपावली! 🪔", across the
// top of the page for a few seconds. Not with the theme off, nor under Normal.
// again=true shows it even if already shown this session (the picker, right after a message is saved).
function greetByName(theme, again) {
  const g = window.ThemeDecor && ThemeDecor.greeting && ThemeDecor.greeting(theme);
  const first = ME && ME.name ? String(ME.name).trim().split(/\s+/)[0] : '';
  if (!g || !first) return;
  const key = 'festHello:' + theme;
  try { if (!again && sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (e) {}
  document.querySelectorAll('.fest-name-hello').forEach(x => x.remove());
  const b = document.createElement('div');
  b.className = 'fest-name-hello';
  b.style.background = 'linear-gradient(135deg,' + g.c[0] + ',' + g.c[1] + ')';
  const name = document.createElement('b');
  name.textContent = first + ' ji,';
  const text = document.createElement('span');
  text.textContent = g.t.replace(/!$/, '') + '! ' + g.e;
  b.append(name, ' ', text);
  // the company's own message, if the theme owner has set one, on a second line
  const stay = _festMessage ? 9000 : 6000;
  if (_festMessage) {
    const m = document.createElement('small');
    m.textContent = _festMessage;
    b.appendChild(m);
  }
  document.body.appendChild(b);
  setTimeout(() => b.classList.add('fest-name-out'), stay);
  setTimeout(() => b.remove(), stay + 700);
}
let _festMessage = '';

async function setMyThemeMode(mode) {
  if (mode === _themeMode) return;
  const was = _themeMode;
  useThemeMode(mode);
  const r = await api('/api/theme/mine', 'PUT', { mode });
  if (r && r.error) { showToast(r.error, 'error'); useThemeMode(was); }
}
function setMyThemeOff(off) { return setMyThemeMode(off ? 'off' : 'full'); }

async function init() {
  try {
    // The session is the httpOnly cookie. Clear any token an older version of
    // the login page left in localStorage, where page scripts could read it.
    localStorage.removeItem('authToken');
    const headers = {'Content-Type': 'application/json'};
    const r = await fetch('/api/me', { credentials: 'include', headers });
    if (!r.ok) {
      localStorage.removeItem('authToken');
      // Carry a page's link (/app/inventory, or an old ?page=) across the login
      // round-trip, so a shared link still lands on the right tab for someone
      // who wasn't signed in.
      const next = location.pathname + location.search;
      window.location.replace((location.search || /^\/app\/./.test(location.pathname)) ? '/?next=' + encodeURIComponent(next) : '/');
      return;
    }
    ME = await r.json();
    if (!ME || !ME.id) { window.location.replace('/'); return; }
    // Client logins belong on the dedicated /client page, not the team app.
    if (ME.role === 'client') { window.location.replace('/client'); return; }
    loadAppTheme();
    deptExtraLoad();
    const initials = ME.name.split(' ').map(w=>w[0]).join('').substring(0,2).toUpperCase();
    document.getElementById('sidebarName').textContent = ME.name;
    let roleLabel = ME.role==='admin' ? '👑 Admin' : ME.role==='hod' ? '🏢 HOD' : ME.role==='pc' ? '🖥️ PC' : ME.role==='client' ? '🏢 Client' : '👤 Employee';
    // Team Leader is a tag on top of the role above, not a role of its own
    // (2026-12-15) — shown alongside it here, same sidebar spot, rather than
    // replacing it: the user's own words, "unke naam ke neeche TEAM LEADER
    // add kar sakte hai" (add it, not swap HOD out).
    if (ME.isTeamLeader) roleLabel += ' · 👥 Team Leader';
    document.getElementById('sidebarRole').textContent = roleLabel;
    // The Profile page fills itself from ME when it opens (Profile.jsx).

    setAvatarDisplay(ME.profile_image, initials);

    // Dashboard user-switcher (top-right) — admins, Team Leaders (their own
    // team only, 2026-12-15), or while impersonating, can jump straight into
    // a user's dashboard from here.
    if (ME.role === 'admin' || ME.impersonatedBy || ME.isTeamLeader) buildDashUserSwitcher();

    restoreNavGroupState();

    // Apply nav visibility via canSee() — driven by per-user permissions
    const NAV_MAP = {
      'nav-users':        'users',
      'nav-mis':          'mis',
      'nav-race':         'race',
      'nav-fms':          'fms',
      'nav-clients':      'clients',
      'nav-compliance':   'compliance',
      'nav-hrm':          'hrm',
      'nav-meetings':     'meetings',
      'nav-inventory':    'inventory',
      'nav-dms':          'dms',
      // These five were previously ungated — their sidebar entry was always
      // visible, so a "No Access" grant in the panel silently did nothing.
      // All of them are in every role's defaults, so adding them here changes
      // nothing until an admin actually revokes one.
      'nav-alltasks':     'alltasks',
      'nav-approvals':    'approvals',
      'nav-daily':        'daily',
      'nav-leaves':       'leaves',
      // Leads Enquiry is in no role's defaults, so this hides it for everyone
      // except admin (whose perms resolve to 'all') until Access Control grants
      // it. That is the intended default, not an oversight.
      'nav-leads':        'leads',
      // Enquiry Capture: same as Leads, in no role's defaults.
      'nav-enquiry':      'enquiry',
    };
    for (const [navId, page] of Object.entries(NAV_MAP)) {
      const el = document.getElementById(navId);
      if (el) el.style.display = canSee(page) ? 'flex' : 'none';
    }
    // Credit Cards nav — all admins (full access), plus CC_VIEWERS (read-only)
    const ccNav = document.getElementById('nav-creditcards');
    if (ccNav) ccNav.style.display = (ccCanView() && canSee('creditcards')) ? 'flex' : 'none';
    // Logs nav — admin only, and deliberately not grantable via extra_access /
    // user_permissions: the archive exposes every deleted row app-wide.
    const logsNav = document.getElementById('nav-logs');
    if (logsNav) logsNav.style.display = (ME.role === 'admin' && canSee('logs')) ? 'flex' : 'none';
    // Daily Reports nav — admin only, same shape as Logs. It sat in NAV_MAP on
    // canSee() alone, which let a stale extra_access tick from the Users tab
    // show the page to a plain user whose Access Control row still read
    // "No Access" — the two panels disagreed and the sidebar believed the
    // wrong one. Every endpoint behind this page is requireAdmin anyway.
    const drNav = document.getElementById('nav-dailyreports');
    if (drNav) drNav.style.display = (ME.role === 'admin' && canSee('dailyreports')) ? 'flex' : 'none';
    // BA Credentials nav — ME.canSeeEmkCredentials is set by /api/me from
    // BA_CREDENTIALS_VIEWER_IDS and cannot be granted through Access Control,
    // so this one flag is the whole rule, exactly as for the old button.
    const baNav = document.getElementById('nav-ba-creds');
    if (baNav) baNav.style.display = (ME && ME.canSeeEmkCredentials) ? 'flex' : 'none';
    // Holidays nav — opens the holiday modal rather than a page, so there is no
    // canSee() entry for it. Admin only, matching the top-bar button it replaced
    // (dashboard.js passed holidays: ME.role === 'admin').
    const holNav = document.getElementById('nav-holidays');
    if (holNav) holNav.style.display = ME.role === 'admin' ? 'flex' : 'none';
    // Compose Email nav — admin only, not grantable (routes are requireAdmin).
    const ceNav = document.getElementById('nav-composemail');
    if (ceNav) ceNav.style.display = ME.role === 'admin' ? 'flex' : 'none';
    // Payment Request nav — every role has it in its server-side default, but
    // it is revocable per user from Access Control.
    const prNav = document.getElementById('nav-paymentreq');
    if (prNav) prNav.style.display = canSee('paymentreq') ? 'flex' : 'none';
    // Salary Calculator nav — My Salary needs no grant at all (2026-12-15),
    // so ME.canSeeSalary is always true; stays true while "viewing as" someone
    // too (2026-12-15, reversed again — "switcher se koi bhi admin dekh
    // paaye"), same parity View as Employee gives everywhere else.
    const salNav = document.getElementById('nav-salary');
    if (salNav) salNav.style.display = (ME && ME.canSeeSalary) ? 'flex' : 'none';
    // Payroll Register — the accountant's month-wide sheet, everyone's data,
    // still behind the Access Control grant (ME.canSeeTeamSalary — the
    // VIEWED person's, while impersonating).
    const prNav2 = document.getElementById('nav-payroll');
    if (prNav2) prNav2.style.display = (ME && ME.canSeeTeamSalary) ? 'flex' : 'none';
    // Attendance Register — everyone's day-by-day month view, same grant.
    const arNav = document.getElementById('nav-attendance-register');
    if (arNav) arNav.style.display = (ME && ME.canSeeTeamSalary) ? 'flex' : 'none';
    refreshNavGroupVisibility();

    // Mirror the sidebar into the mobile bottom tab bar, and keep it in sync
    // as later async permission checks (feedback, fms-tasks) toggle nav items.
    initMobileBottomNavSync();

    // Feedback nav — the server decides who is a valid recipient (HOD / fixed
    // recipients); Access Control can only take that away, never grant it, so
    // both checks must pass.
    const fbNav = document.getElementById('nav-feedback');
    if (fbNav) {
      fbNav.style.display = 'none'; // hidden until access confirmed
      api('/api/feedback/access').then(r => {
        if (r && r.canAccess && canSee('feedback')) {
          fbNav.style.display = 'flex';
          // Unseen-escalation count, on the same 30s rhythm as the other badges.
          loadFeedbackBadge();
          if (window._badgeTimerFb) clearInterval(window._badgeTimerFb);
          window._badgeTimerFb = setInterval(loadFeedbackBadge, 30000);
        }
        refreshNavGroupVisibility();
      }).catch(() => {});
    }

    // Manpur Tasks button — painted here so it is on screen before the
    // dashboard stats finish loading, and still there if that call fails.
    renderManpurTasksBtn();

    // Action buttons driven by canDo()
    if (canDo('delete_task')) {
      const bb = document.getElementById('bulkDeleteBtn');
      // React's All Tasks buttons (tasks.js _tasksBtnsReact) take the same display.
      if (typeof _tasksBtnsReact === 'function' && _tasksBtnsReact({ bulk: ME.role === 'admin' ? 'inline-flex' : 'none' })) {}
      else if (bb) bb.style.display = ME.role === 'admin' ? 'inline-flex' : 'none';
    }
    if (canDo('set_plan')) {
      // React's MIS header (MisSetPlan.jsx, in #misHeadRoot) takes the same display.
      const mh = document.getElementById('misHeadRoot');
      if (mh && mh.dataset.react) { window._misSetPlanShow = true; if (window.MIS_SETPLAN_REACT) window.MIS_SETPLAN_REACT(true); else emkReactMount('missetplan', mh); }
      else {
        const sp = document.getElementById('setPlanBtn');
        if (sp) sp.style.display = 'inline-flex';
      }
    }

    // Leave Tracker — team tab for roles with leave oversight
    if (canSee('leaves') && (ME.role === 'admin' || ME.role === 'hod' || ME.role === 'pc' || ME.canViewAllLeaves || canDo('admin_leaves'))) {
      const tTeam = document.getElementById('lvTabTeam');
      if (tTeam) tTeam.style.display = 'flex';
    }

    // FMS Tasks — show if user has fms-tasks permission OR is assigned as a doer
    (async () => {
      const fmsNav = document.getElementById('nav-fms-tasks');
      if (!fmsNav) return;
      if (canSee('fms-tasks')) { fmsNav.style.display = 'flex'; return; }
      try {
        const list = await api('/api/fms-tasks');
        fmsNav.style.display = (Array.isArray(list) && list.length > 0) ? 'flex' : 'none';
      } catch { fmsNav.style.display = 'none'; }
    })();
    setMinDates();
    // Client role: hide everything except the client portal nav + auto-route there.
    // No badges, no Monday check-in, no dashboard loaders for clients.
    if (ME.role === 'client') {
      document.querySelectorAll('.sidebar .nav-item').forEach(n => { n.style.display = 'none'; });
      const cpNav = document.getElementById('nav-client-portal');
      if (cpNav) cpNav.style.display = 'flex';
      // Hide the profile nav too — clients don't need profile management here.
      navigate('client-portal', cpNav);
      return;
    }
    // Restore whichever tab was open before the last refresh, if it's still
    // valid and visible for this user's permissions — else the dashboard
    // (already the default "active" page in the markup) stays put.
    let restored = false;
    try {
      // /app/inventory is a shareable deep link (there is no router — the app
      // is one document and navigate() just swaps .page divs). An explicit
      // link beats the remembered tab, so it is checked first.
      const wanted = pageFromLocation();
      // An old link (?page=inventory, /app?page=meetings, /app/meetings) is
      // rewritten to /app/<the tab's name> in place, without a new history step.
      if (wanted && location.pathname + location.search !== pagePath(wanted) + pageQuery()) {
        try { history.replaceState({ page: wanted }, '', pagePath(wanted) + pageQuery() + location.hash); } catch {}
      }
      const lastPage = wanted || localStorage.getItem('lastPage');
      // Mirror navigate()'s own role guards so a disallowed saved page doesn't
      // silently no-op and leave the (still-default) dashboard without its data loaded.
      // MIS also has to fail the remembered-tab restore when the page is
      // revoked, not just when the role is wrong — otherwise a revoked hod is
      // restored onto MIS, every request 403s, and `restored` stays true so
      // loadDashboard() below never runs. Same condition as requireMisViewer.
      const blocked = (lastPage === 'mis' && !(canSee('mis') && (ME.role === 'admin' || ME.role === 'hod'))) ||
                      (lastPage === 'race' && ME.role !== 'admin') ||
                      (lastPage === 'logs' && ME.role !== 'admin');
      // canSee() too: a deep link is public, so it must not hand someone a page
      // their role would never show them in the nav. This used to read
      // `!wanted || canSee(...)`, which skipped the check entirely for a
      // plain localStorage restore (wanted unset) — exactly the common case,
      // not the rare one — so logging in as a lower-privileged user on a
      // browser where someone else last had an admin-only page open (Users,
      // 2026-12-15, the user's own report) landed straight on it. There is no
      // case where skipping this check is actually safe, deep link or not.
      if (lastPage && lastPage !== 'dashboard' && !blocked
          && (canSee(lastPage) || lastPage === 'profile')
          && document.getElementById('page-' + lastPage)) {
        navigate(lastPage);
        // navigate() turns some pages away by role (Daily Reports, Credit
        // Cards, ...) and leaves the dashboard on screen. That happened when
        // someone signed in on a browser where an admin had left one of those
        // pages open: the dashboard stayed up but never loaded. Only a page
        // that actually opened counts as restored.
        restored = !!document.getElementById('page-' + lastPage)?.classList.contains('active');
      }
    } catch {}
    if (!restored) loadDashboard();
    // loadApprovalBadge refreshes the transfer badge too (it ends with
    // loadTransferBadge), so the transfer count is not fetched on its own —
    // that was a second /api/transfers/count on every load and every tick.
    loadApprovalBadge();
    // Refresh badges every 30 seconds — guard against duplicate intervals on re-init
    if (window._badgeTimer1) clearInterval(window._badgeTimer1);
    if (window._badgeTimer2) clearInterval(window._badgeTimer2);
    window._badgeTimer1 = setInterval(loadApprovalBadge, 30000);
    // New-task popup rides the same 30-second tick, so work delegated while
    // the app is already open surfaces without waiting for a reload. It
    // no-ops while the popup is showing, so the poll cannot stack a copy.
    // Guarded because init() runs from the end of meetings.js, so anything
    // whose <script> tag sits after that one is not defined yet. notify.js
    // is loaded before it for exactly this reason; the guard means a future
    // reorder degrades to "no popup" instead of bouncing everyone to login,
    // which is what init()'s catch does with a ReferenceError.
    if (typeof ntTick === 'function') {
      if (window._badgeTimer3) clearInterval(window._badgeTimer3);
      window._badgeTimer3 = setInterval(ntTick, 30000);
    }
    // Monday weekly check-in — fire-and-forget; modal opens if needed.
    mwMaybeOpen();
    // Same shape: silent. Refreshes the bell and opens the popup if there is
    // something the doer has not been shown yet.
    if (typeof ntTick === 'function') ntTick();
  } catch(e) { console.error('Init error:', e); window.location.replace('/'); }
}

// Pending count on an Approvals page tab. Every tab's badge goes through this,
// so a tab that has no pending items hides its badge instead of showing a 0.
// The Approvals page's tabs are React (frontend/src/pages/ApprTabs.jsx) when #apprTabsRoot
// carries data-react; their markup in app.html is the fallback. View:
// { active, show: { transfer, wa, payment, mdo, invissue }, badges: { <badge id>: count } }.
let APPR_TABS_REACT = null;
const _apprTabsView = { active: 'task', show: {}, badges: {} };
function apprTabsSetReact(fn) { APPR_TABS_REACT = fn; if (fn) fn({ ..._apprTabsView }); }
function _apprTabsReact(patch) {
  const root = document.getElementById('apprTabsRoot');
  if (!root || !root.dataset.react) return false;
  if (patch.active) _apprTabsView.active = patch.active;
  if (patch.show) _apprTabsView.show = { ..._apprTabsView.show, ...patch.show };
  if (patch.badges) _apprTabsView.badges = { ..._apprTabsView.badges, ...patch.badges };
  if (APPR_TABS_REACT) APPR_TABS_REACT({ ..._apprTabsView });
  else if (!root._tabsMounted) { root._tabsMounted = true; emkReactMount('apprtabs', root); }
  return true;
}
// A tab shown for this person (loadApprovals): React's flag, or the old style.display.
function apprShowTab(key, elId) {
  if (_apprTabsReact({ show: { [key]: true } })) return;
  const el = document.getElementById(elId);
  if (el) el.style.display = 'block';
}

function setApprovalTabBadge(id, count) {
  if (_apprTabsReact({ badges: { [id]: Number(count) || 0 } })) return;
  const badge = document.getElementById(id);
  if (!badge) return;
  const n = Number(count) || 0;
  badge.textContent = n;
  badge.style.display = n > 0 ? 'inline-block' : 'none';
}

// The Profile page (React) repaints from ME through this; set while it is mounted.
let PROFILE_REACT = null;
function profileSetReact(fn) { PROFILE_REACT = fn; }

// Set avatar in the sidebar; the Profile page paints its own from ME.
function setAvatarDisplay(imageData, initials) {
  const sidebar = document.getElementById('sidebarAvatar');

  if (imageData) {
    sidebar.style.backgroundImage = `url(${imageData})`;
    sidebar.style.backgroundSize = 'cover';
    sidebar.style.backgroundPosition = 'center';
    sidebar.textContent = '';
  } else {
    sidebar.style.backgroundImage = '';
    sidebar.textContent = initials || '?';
  }
  if (PROFILE_REACT) PROFILE_REACT();
}

// Handle image file selection
function handleProfileImage(event) {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) { showToast('Image size must be under 2MB','error'); return; }

  const reader = new FileReader();
  reader.onload = async (e) => {
    const imageData = e.target.result; // base64
    // Save to DB immediately
    const r = await api('/api/profile/image','POST',{image: imageData});
    if (r.error) { showToast(r.error,'error'); return; }
    ME.profile_image = imageData;
    const initials = ME.name.split(' ').map(w=>w[0]).join('').substring(0,2).toUpperCase();
    setAvatarDisplay(imageData, initials);
    showToast('Profile photo updated!');
  };
  reader.readAsDataURL(file);
}

// Remove profile image
async function removeProfileImage() {
  if (!await appConfirm('Remove profile photo?')) return;
  await api('/api/profile/image','POST',{image: null});
  ME.profile_image = null;
  const initials = ME.name.split(' ').map(w=>w[0]).join('').substring(0,2).toUpperCase();
  setAvatarDisplay(null, initials);
  showToast('Profile photo removed!');
}

function setMinDates() {
  const today = new Date().toISOString().split('T')[0];
  ['dDate','cDate','hDate'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.min = today;
  });
}

// ══════════════════════════════════════════════════════
// NAVIGATION
// ══════════════════════════════════════════════════════
const pageTitles = {dashboard:'Dashboard',alltasks:'All Tasks',approvals:'Approvals',users:'Users',profile:'Profile',mis:'MIS Report',race:'🏁 Race Tracker',fms:'FMS Admin','fms-tasks':'FMS Tasks',daily:'Daily Task Form',clients:'Client Master',compliance:'Compliance Tracker',dailyreports:'Daily Reports',leaves:'Leave Tracker',attendance:'🕒 Attendance',meetings:'📅 Scheduler','client-portal':'🏢 My Portal',inventory:'📦 Inventory',hrm:'👥 HR Portal',dms:'📁 DMS',feedback:'⚠️ Client Escalations',paymentreq:'💳 Payment Request',creditcards:'💳 Credit Card Statement',logs:'🗑 Logs',composemail:'✉️ Compose Email',emkcreds:'🔐 EMK Credentials',leads:'📇 Leads Enquiry',enquiry:'📝 Enquiry Capture',salary:'💰 Salary Calculator',payroll:'🧾 Payroll Register','attendance-register':'📋 Attendance Register'};
