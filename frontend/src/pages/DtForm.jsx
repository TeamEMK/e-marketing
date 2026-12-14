// Daily Task → the form: Daily / Extra Working mode, the clock, the entry date,
// the rows (client, department, what was done, minutes; Dup / Del), the total,
// Extra Working's proof files and Submit. Was loadDailyForm … dtSubmitExtra in
// public/js/daily.js, which still loads the clients and departments (handed
// over through dtFormSetReact each time the page opens), checks rows
// (dtCheckRows), sends (dtSubmitSend / dtSubmitExtraSend), keeps the proof
// files (EW_ATTACH.dt in leaves.js) and draws the history (dtLoadHistory).
import { useEffect, useRef, useState } from 'react';
import { api, legacy, css, me, toast } from '../lib/app.js';
import SearchSelect from '../components/SearchSelect.jsx';

const ATTACH_MAX = 5;
// Work-from-home's own proof-of-work images (2026-12-14) — matches
// WFH_IMG_MIN_FILES/WFH_IMG_MAX_FILES in server.js.
const WFH_MIN = 3, WFH_MAX = 5;
// Graphic Design's daily output minimum (2026-12-14): the four combinations
// given ("3 static", "1 video + 1 carousel/video", "2 videos", "2 carousels")
// reduce to one rule — static never combines with anything and needs 3 on
// its own, video and carousel are fully interchangeable past the first item.
const isDesignDept = dept => /^graphic design/i.test(String(dept || '').trim());
const designQuotaMet = (s, v, c) => (Number(s) || 0) >= 3 || ((Number(v) || 0) + (Number(c) || 0)) >= 2;
const DESIGN_TYPES = [{ value: '', label: '--select--' }, { value: 'static', label: 'Static' }, { value: 'video', label: 'Video' }, { value: 'carousel', label: 'Carousel' }];
// Totals for the quota check come from the rows themselves now (type + qty
// per row), not a separate end-of-form count — 2026-12-14, the user's own
// ask: "unko purana format bharne ki need nhi ho... client name, dept, woh
// choose karenge kya kiya — video/static/carousel, qty, drive link,
// description, time", i.e. one deliverable per row instead of a day-level
// summary bolted onto the bottom of the form.
const designTotalsOf = rows => rows.reduce((t, r) => {
  const q = Number(r.qty) || 0;
  if (r.dtype === 'static') t.static += q;
  else if (r.dtype === 'video') t.video += q;
  else if (r.dtype === 'carousel') t.carousel += q;
  return t;
}, { static: 0, video: 0, carousel: 0 });
const ATTACH_BOX = 'display:none;margin:14px 0 4px;padding:14px 16px;border:1px dashed #cbd5e1;border-radius:12px;background:#fff';
// The old form showed / hid its parts by setting style.display; done the same
// way here so the style attributes read the same.
const displayed = (base, value) => el => { if (!el) return; if (base != null) el.setAttribute('style', base); if (value !== undefined) el.style.display = value; };
const two = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const dmy = d => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`;
const clockText = () => { const n = new Date(); return `${dmy(n)} ${two(n.getHours())}:${two(n.getMinutes())}:${two(n.getSeconds())}`; };
// "Today" here must be IST, not the device's own timezone: the server
// (getTodayOffIST, and the 8 PM "report not filled" reminder that reads
// daily_tasks by entry_date) both work out today from server-UTC-time+5.5h,
// entirely independent of anyone's device. Building this from a plain
// `new Date()` instead reads the BROWSER's local calendar date, which
// silently disagrees with the server whenever a device's system timezone
// is not IST -- someone can submit "Today" here and still get read back as
// the wrong date, so they show up on the reminder's "not filled" list
// despite having filled it. Reported three times by different people.
const istDate = offsetDays => { const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000); return new Date(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + offsetDays); };
// Today and yesterday only.
const dateOptions = () => [0, 1].map(i => { const d = istDate(-i); return { value: ymd(d), label: `${i ? 'Yesterday' : 'Today'} (${dmy(d)})` }; });

let rowSeq = 0;
const newRow = (prefill, departments) => {
  // Most rows are for the user's own department; a duplicated row keeps its own (even none).
  const dept = prefill ? prefill.dept : ((me() && me().department) || '');
  return {
    key: ++rowSeq, client: prefill ? prefill.client : '', dept: departments.includes(dept) ? dept : '',
    desc: prefill ? prefill.desc : '', time: prefill ? prefill.time : '',
    // Graphic Design only (dtIsDesign); blank and unused for everyone else.
    dtype: prefill ? prefill.dtype : '', qty: prefill ? prefill.qty : '', link: prefill ? prefill.link : '',
  };
};

export default function DtForm() {
  const [data, setData] = useState(null);          // { clients, departments, opened }
  const [mode, setMode] = useState('daily');
  const [date, setDate] = useState(() => dateOptions()[0].value);
  const [check, setCheck] = useState(null);        // { locked, notice } after the date's check
  const [isWfh, setIsWfh] = useState(false);        // this entry_date is a work-from-home day (Daily mode only)
  const [designReason, setDesignReason] = useState('');  // Graphic Design only, shown when the rows' own totals miss the minimum
  const [rows, setRows] = useState([]);
  const [, setAttachTick] = useState(0);
  const [busyText, setBusyText] = useState(null);  // the submit button while it works
  const [clock, setClock] = useState(clockText);
  const fileIn = useRef(null);
  const wfhFileIn = useRef(null);
  const name = (me() && me().name) || '';

  useEffect(() => { const t = setInterval(() => setClock(clockText()), 1000); return () => clearInterval(t); }, []);

  // Is this date already submitted (daily) / requested (extra)? If not, a fresh row.
  const runCheck = async (m, day, depts) => {
    let locked = false, notice = null;
    if (m === 'extra') {
      await legacy('dtLoadExtraMine');
      const hit = legacy('dtExtraRequestFor', day);
      locked = !!hit;
      if (hit) notice = <>🔒 Extra Working for this date is already submitted — status: <b>{hit.status}</b>.{hit.status === 'pending' ? ' Delete it from Leave Tracker if you need to change it.' : ''}</>;
    } else {
      // The status also carries the filing time, so a reopened page still says
      // when the day was filed, and whether this date is a work-from-home one.
      let filedAt = '';
      try {
        const r = await api('/api/daily-tasks/status?date=' + day);
        locked = !!r.submitted;
        filedAt = r.submitted_at || '';
        setIsWfh(!!r.isWfh);
      } catch (e) { locked = false; setIsWfh(false); }
      if (locked) notice = `🔒 You have already submitted for this date${filedAt ? ` at ${filedAt}` : ''} — entries are now locked.`;
    }
    if (!locked) {
      setRows([newRow(null, depts)]);
      legacy('ewAttachReset', 'dt');
      legacy('ewAttachReset', 'wfh');
      setAttachTick(t => t + 1);
      setDesignReason('');
    }
    setCheck(c => ({ locked, notice: notice !== null ? notice : (c && c.notice) }));
  };

  // Each time the page opens: Daily mode, today, then the check and the history.
  useEffect(() => {
    legacy('dtFormSetReact', async view => {
      setData(view);
      setMode('daily');
      const today = dateOptions()[0].value;
      setDate(today);
      await runCheck('daily', today, view.departments);
      await legacy('dtLoadHistory');
    });
    return () => legacy('dtFormSetReact', null);
  }, []);

  if (!data) return null;
  const depts = data.departments;
  const extra = mode === 'extra';
  const locked = !!(check && check.locked);

  const switchMode = async m => {
    if (m === mode) return;
    setMode(m);
    legacy('dtModeSet', m);
    await runCheck(m, date, depts);
    await legacy('dtLoadHistory');
  };
  const changeDate = d => { setDate(d); runCheck(mode, d, depts); };

  const clientOpts = selected => [{ value: '', label: '--select--' },
    ...(legacy('sortClientsForPicker', data.clients) || [])
      .filter(c => legacy('isActiveClient', c) || String(c.id) === String(selected))
      .map(c => ({ value: String(c.id), label: legacy('clientLabel', c) }))];
  const deptOpts = [{ value: '', label: '--select--' }, ...depts.map(d => ({ value: d, label: d }))];
  const setRow = (key, patch) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)));
  const dup = r => setRows(rs => [...rs, newRow(r, depts)]);
  const del = key => {
    if (rows.length <= 1) return toast('At least 1 row required', 'error');
    setRows(rs => rs.filter(r => r.key !== key));
  };
  const total = rows.reduce((a, r) => { const v = parseInt(r.time) || 0; return v > 0 ? a + v : a; }, 0);
  const files = legacy('ewAttachList', 'dt') || [];
  const wfhFiles = legacy('ewAttachList', 'wfh') || [];
  const showWfhAttach = !extra && isWfh;
  const showDesign = !extra && isDesignDept((me() && me().department));
  const designTotals = showDesign ? designTotalsOf(rows) : null;
  const designMet = showDesign && designQuotaMet(designTotals.static, designTotals.video, designTotals.carousel);

  const submit = async () => {
    if (locked) return toast(extra ? 'Extra Working already submitted for this date' : 'Already submitted for this date', 'error');
    // dtCheckRows should never throw, but if it ever does this used to escape
    // as an unhandled rejection -- no toast, nothing submitted, nothing
    // visibly wrong either, the exact "I pressed Submit and nothing seemed
    // off" symptom reported more than once.
    let read;
    try {
      read = legacy('dtCheckRows', rows.map(r => ({ client: r.client, dept: r.dept, desc: r.desc, time: r.time, dtype: r.dtype, qty: r.qty, link: r.link })), date);
    } catch (e) {
      legacy('dtLogClientEvent', date, 'read_rows_exception', e.message);
      return toast('Submit failed: ' + e.message, 'error');
    }
    if (!read) return;
    if (extra && !files.length) return toast('Attach at least one file (a screenshot or PDF) as proof of the work.', 'error');
    if (showWfhAttach && (wfhFiles.length < WFH_MIN || wfhFiles.length > WFH_MAX)) {
      return toast(`Attach ${WFH_MIN} to ${WFH_MAX} work images — you are on work from home today.`, 'error');
    }
    if (showDesign && !designMet && !designReason.trim()) {
      return toast("Today's output is below the minimum (3 static, or 1 video + 1 carousel/video, or 2 videos, or 2 carousels) — enter a reason.", 'error');
    }
    setBusyText('Submitting...');
    try {
      const ok = extra
        ? await legacy('dtSubmitExtraSend', date, read, t => setBusyText(t))
        : await legacy('dtSubmitSend', date, read, t => setBusyText(t), showWfhAttach, showDesign ? { reason: designReason } : null);
      if (ok) { await runCheck(mode, date, depts); await legacy('dtLoadHistory'); }
    } finally { setBusyText(null); }
  };

  return (
    <>
      <div className="dt-header">
        <div className="dt-header-text">
          <div className="dt-title-row">
            <div className="dt-page-title" id="dtPageTitle">{extra ? 'Extra Working' : 'Daily Task'}</div>
            <div className="dt-mode-switch">
              <button type="button" className={`dt-mode-btn${extra ? '' : ' active'}`} id="dtModeBtnDaily" onClick={() => switchMode('daily')}>📋 Daily Task</button>
              <button type="button" className={`dt-mode-btn${extra ? ' active' : ''}`} id="dtModeBtnExtra" onClick={() => switchMode('extra')}>⚡ Extra Working</button>
            </div>
          </div>
          <div className="dt-page-sub" id="dtPageSub">{extra
            ? 'Log work done outside office hours by client and department. Goes to your HOD for approval.'
            : 'Log the time you spent today by client and department.'}</div>
        </div>
        <div className="dt-topbar">
          <div className="dt-time" id="dtNow">{clock}</div>
          <div className="dt-welcome">Welcome <b id="dtUserName">{name}</b></div>
        </div>
      </div>

      <div className="dt-meta-row">
        <div className="dt-meta-field">
          <label>Entry Date</label>
          <SearchSelect value={date} onChange={changeDate} options={dateOptions()} />
        </div>
        <div className="dt-meta-field">
          <label>Doer</label>
          <input type="text" id="dtDoerName" disabled value={name} readOnly />
        </div>
      </div>

      {/* Already-submitted notice (text swaps with the active mode) */}
      <div id="dtLockedNotice" className="dt-locked" ref={displayed('display:none', check ? (locked ? 'block' : 'none') : undefined)}>
        {check && check.notice ? check.notice : '🔒 You have already submitted for this date — entries are now locked.'}
      </div>

      <div className="dt-table-wrap" id="dtTableWrap" ref={displayed(null, check ? (locked ? 'none' : 'block') : undefined)}>
        <table className="dt-table">
          <thead>
            <tr>
              <th ref={css('width:24%')}>Client Name</th>
              <th ref={css('width:22%')}>Department</th>
              <th>Task Description</th>
              <th ref={css('width:90px')}>Time (min)</th>
              {/* Graphic Design only: a deliverable's type, quantity and Drive link per row. */}
              {showDesign ? <>
                <th ref={css('width:110px')}>Type</th>
                <th ref={css('width:80px')}>Qty</th>
                <th>Drive Link (optional)</th>
              </> : null}
              <th ref={css('width:72px')}>Dup</th>
              <th ref={css('width:72px')}>Del</th>
            </tr>
          </thead>
          <tbody id="dtRowsBody">
            {rows.map(r => (
              <tr key={r.key} className="dt-row">
                <td><SearchSelect className="dt-client" value={r.client} onChange={v => setRow(r.key, { client: v })} options={clientOpts(r.client)} placeholder="--select--" /></td>
                <td><SearchSelect className="dt-dept" value={r.dept} onChange={v => setRow(r.key, { dept: v })} options={deptOpts} placeholder="--select--" /></td>
                {/* spellCheck and lang are spelled out so the browser underlines
                    typos here and offers corrections on right-click, whatever
                    the page or the browser would otherwise default to. */}
                <td><textarea className="dt-desc" placeholder="What did you do?" spellCheck="true" lang="en" value={r.desc} onChange={e => setRow(r.key, { desc: e.target.value })} /></td>
                <td><input type="number" min="1" className="dt-time" placeholder="0" value={r.time} onChange={e => setRow(r.key, { time: e.target.value })} /></td>
                {showDesign ? <>
                  <td><SearchSelect className="dt-type" value={r.dtype} onChange={v => setRow(r.key, { dtype: v })} options={DESIGN_TYPES} placeholder="--select--" /></td>
                  <td><input type="number" min="1" className="dt-qty" placeholder="0" value={r.qty} onChange={e => setRow(r.key, { qty: e.target.value })} /></td>
                  <td><input type="text" className="dt-link" placeholder="Drive link" value={r.link} onChange={e => setRow(r.key, { link: e.target.value })} /></td>
                </> : null}
                <td><button className="dt-row-btn dt-btn-dup" onClick={() => dup(r)}>Dup</button></td>
                <td><button className="dt-row-btn dt-btn-del" onClick={() => del(r.key)}>Del</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="dt-summary">
        <span className="dt-summary-label">Total Duration</span>
        <div>
          <span className="dt-summary-val" id="dtTotalMin">{total}</span><span className="dt-summary-val-suffix">min</span>
        </div>
      </div>

      {/* Extra Working only: proof files, required (EW_ATTACH.dt in leaves.js) */}
      <div id="dtAttachGroup" ref={displayed(ATTACH_BOX, check ? (extra && !locked ? '' : 'none') : undefined)}>
        <div ref={css('font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px')}>Attachments <span ref={css('color:#dc2626')}>*</span>
          {' '}<span ref={css('font-weight:500;text-transform:none;letter-spacing:0;color:#94a3b8')}>JPG, PNG or PDF · 1 to 5 files · proof of the work</span></div>
        <input type="file" id="dtAttachInput" ref={fileIn} accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf" multiple
          onChange={e => { legacy('ewAttachPick', 'dt', e.target); setAttachTick(t => t + 1); }} />
        {/* No id here: leaves.js's ewAttachRender writes into #dtAttachList. */}
        <div>
          {check ? <>
            {files.map((a, i) => (
              <span key={i} ref={css('display:inline-flex;align-items:center;gap:6px;padding:4px 10px;margin:6px 6px 0 0;border:1px solid #e2e8f0;border-radius:999px;background:#f8fafc;font-size:12px')}>
                {`📎 ${a.file.name} `}<span ref={css('color:#94a3b8')}>{legacy('ewAttachSize', a.file.size)}</span>
                <button type="button" title="Remove" ref={css('border:none;background:none;color:#dc2626;cursor:pointer;font-size:13px;padding:0 2px')}
                  onClick={() => { legacy('ewAttachRemove', 'dt', i); setAttachTick(t => t + 1); }}>✕</button>
              </span>
            ))}
            <div ref={css('font-size:11px;color:#94a3b8;margin-top:6px')}>{`${files.length} of ${ATTACH_MAX} files`}</div>
          </> : null}
        </div>
      </div>

      {/* Daily mode on a work-from-home day only: work images, required (EW_ATTACH.wfh in leaves.js) */}
      <div id="dtWfhAttachGroup" ref={displayed(ATTACH_BOX, check ? (showWfhAttach && !locked ? '' : 'none') : undefined)}>
        <div ref={css('font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px')}>Work Images <span ref={css('color:#dc2626')}>*</span>
          {' '}<span ref={css('font-weight:500;text-transform:none;letter-spacing:0;color:#94a3b8')}>{`JPG or PNG · ${WFH_MIN} to ${WFH_MAX} images · proof of today's work from home`}</span></div>
        <input type="file" id="dtWfhAttachInput" ref={wfhFileIn} accept=".jpg,.jpeg,.png,image/jpeg,image/png" multiple
          onChange={e => { legacy('ewAttachPick', 'wfh', e.target); setAttachTick(t => t + 1); }} />
        {/* No id here: leaves.js's ewAttachRender writes into #wfhAttachList. */}
        <div>
          {check ? <>
            {wfhFiles.map((a, i) => (
              <span key={i} ref={css('display:inline-flex;align-items:center;gap:6px;padding:4px 10px;margin:6px 6px 0 0;border:1px solid #e2e8f0;border-radius:999px;background:#f8fafc;font-size:12px')}>
                {`📎 ${a.file.name} `}<span ref={css('color:#94a3b8')}>{legacy('ewAttachSize', a.file.size)}</span>
                <button type="button" title="Remove" ref={css('border:none;background:none;color:#dc2626;cursor:pointer;font-size:13px;padding:0 2px')}
                  onClick={() => { legacy('ewAttachRemove', 'wfh', i); setAttachTick(t => t + 1); }}>✕</button>
              </span>
            ))}
            <div ref={css('font-size:11px;color:#94a3b8;margin-top:6px')}>{`${wfhFiles.length} of ${WFH_MIN}–${WFH_MAX} images`}</div>
          </> : null}
        </div>
      </div>

      {/* Daily mode, Graphic Design department only: a live met/not-met readout
          of the rows' own type+qty totals (computed in designTotals above).
          Not-met reuses .dt-locked (the app's own notice-box look) outright;
          met has no existing class to reuse (.alert.success is a toast,
          display:none until something else shows it) so it's the same
          box shape with .dt-locked's green opposite instead. Once met, the
          reason box itself has nothing to ask for and disappears — only the
          confirmation stays. */}
      <div id="dtDesignGroup" ref={displayed(ATTACH_BOX, check ? (showDesign && !locked ? '' : 'none') : undefined)}>
        {showDesign ? (
          <div className={designMet ? undefined : 'dt-locked'}
            ref={css(designMet ? 'background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;padding:14px 18px;border-radius:10px;font-size:13px;margin-bottom:16px;font-weight:500;display:flex;align-items:center;gap:10px' : 'margin-bottom:16px')}>
            {designMet ? '✅ Today\'s minimum output is met' : '⚠️ Today\'s minimum output is not met yet'}
            {' — '}{`${designTotals.static} static, ${designTotals.video} video, ${designTotals.carousel} carousel`}
          </div>
        ) : null}
        {showDesign && !designMet ? <>
          <div ref={css('font-size:12px;font-weight:700;color:#334155;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px')}>Reason for today's output
            {' '}<span ref={css('font-weight:500;text-transform:none;letter-spacing:0;color:#94a3b8')}>minimum: 3 static, or 1 video + 1 carousel/video, or 2 videos, or 2 carousels — below that, say why</span></div>
          <textarea id="dtDesignReason" placeholder="Why today's output is below the minimum..."
            ref={css('width:100%;min-height:50px;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font:inherit;font-size:13px;color:#1e293b;background-color:#fff;outline:none')}
            value={designReason} onChange={e => setDesignReason(e.target.value)} />
        </> : null}
      </div>

      <div className="dt-actions" id="dtActions" ref={displayed(null, check ? (locked ? 'none' : 'flex') : undefined)}>
        <button className="dt-btn dt-btn-add" onClick={() => setRows(rs => [...rs, newRow(null, depts)])}>+ Add Row</button>
        <button className="dt-btn dt-btn-submit" disabled={busyText !== null} onClick={submit}>
          {busyText !== null ? busyText : extra ? 'Submit for Approval →' : 'Submit All →'}</button>
      </div>
    </>
  );
}
