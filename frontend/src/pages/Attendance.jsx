// Attendance page: punch in / punch out with the phone's own fingerprint,
// today's punch timeline, and registering this phone.
//
// The fingerprint never leaves the handset — WebAuthn hands us a signature
// from a key the phone holds, so a punch proves "this registered phone,
// unlocked by whoever the phone trusts", not whose finger it was.
//
// Two things this page cannot do anything about, so it explains them instead
// of failing silently:
//   • WebAuthn needs https (or localhost). On plain http the browser offers no
//     API at all, so the page says so rather than showing a dead button.
//   • A desktop without a fingerprint reader has no platform authenticator.
//     The register call fails with NotAllowedError and we say what it means.
import { useEffect, useState } from 'react';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import { api, me, toast, css } from '../lib/app.js';

const CARD = 'background:var(--card,#fff);border:1px solid #e2e8f0;border-radius:14px;padding:18px;margin-bottom:16px;';
const MUTED = 'color:#64748b;font-size:13px;';
const BIG_BTN = 'width:100%;max-width:320px;padding:22px;border:none;border-radius:16px;color:#fff;font-size:20px;font-weight:700;cursor:pointer;';
const IN_BTN = BIG_BTN + 'background:linear-gradient(135deg,#16a34a,#15803d);';
const OUT_BTN = BIG_BTN + 'background:linear-gradient(135deg,#ea580c,#c2410c);';
const DEAD_BTN = BIG_BTN + 'background:#94a3b8;cursor:not-allowed;';

// The browser only exposes WebAuthn in a secure context. Checking up front
// keeps us from showing a button whose only possible outcome is an error.
const webauthnReady = () =>
  typeof window.PublicKeyCredential !== 'undefined' && window.isSecureContext;

// Location is recorded, never required: if the user refuses the permission or
// the fix times out, the punch still goes through without coordinates. Six
// seconds, because nobody should stand there waiting for a GPS lock to punch in.
function getLocation() {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve({});
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      () => resolve({}),
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
    );
  });
}

// A rough name for the handset, so "which phone is this?" has an answer in the
// device list. The user can see it before it is saved.
function guessDeviceLabel() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) {
    const m = /Android[^;]*;\s*([^)]+?)\s*(?:Build|\))/i.exec(ua);
    return (m && m[1]) ? m[1].trim().slice(0, 40) : 'Android phone';
  }
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Mac/i.test(ua)) return 'Mac';
  return 'This device';
}

export default function Attendance() {
  const [today, setToday] = useState(null);
  const [devices, setDevices] = useState([]);
  const [busy, setBusy] = useState('');     // 'punch' | 'register' | ''
  const [err, setErr] = useState('');
  const [all, setAll] = useState(null);     // admin: every registered phone
  const [bio, setBio] = useState(null);     // admin: biometric EmpCode → user
  const [staff, setStaff] = useState([]);   // admin: the mapping dropdown (null = failed to load)
  const secure = webauthnReady();
  const isAdmin = (me() || {}).role === 'admin';

  // api() never throws — a failed call comes back as { error }. Every call
  // below checks that before using the result, or a 400 would be rendered as
  // if it were data.
  const load = async () => {
    const [t, d] = await Promise.all([
      api('/api/attendance/today'),
      api('/api/attendance/devices')
    ]);
    if (t && t.error) return setErr(t.error);
    setToday(t);
    setDevices(Array.isArray(d) ? d : []);
    if ((me() || {}).role === 'admin') {
      const [a, b, u] = await Promise.all([
        api('/api/attendance/admin/devices'),
        api('/api/attendance/biometric-employees'),
        api('/api/users')
      ]);
      setAll(Array.isArray(a) ? a : []);
      setBio(Array.isArray(b) ? b : []);
      // A failed /api/users leaves the dropdown with nothing to pick, which
      // looks identical to "everyone is already mapped" — so it is reported
      // rather than swallowed. Hit for real in testing on a fresh database.
      setStaff(Array.isArray(u) ? u : null);
    }
  };

  // Mapping an EmpCode also claims the punches it has already pushed, which is
  // why the count comes back from the server and is worth showing: during the
  // backfill one mapping can adopt a few thousand rows at once.
  const mapEmp = async (empCode, userId) => {
    const r = await api(`/api/attendance/biometric-employees/${empCode}`, 'PUT',
      { user_id: userId === '' ? null : Number(userId) });
    if (r.error) { setErr(r.error); return; }
    toast(userId === ''
      ? `Mapping cleared for ${empCode}`
      : `Mapped${r.claimed ? ` — ${r.claimed} earlier punches claimed` : ''}`, 'success');
    await load();
  };
  useEffect(() => { load(); }, []);

  const decide = async (device, action) => {
    // Revoking is the one that cannot be shrugged off: that phone stops
    // punching the moment this goes through, so it asks first.
    if (action === 'revoke' &&
        !window.confirm(`Revoke ${device.device_label || 'this phone'} for ${device.user_name}? They will not be able to punch from it until they register again.`)) return;
    const r = await api(`/api/attendance/admin/devices/${device.id}`, 'PUT', { action });
    if (r.error) { setErr(r.error); return; }
    toast(action === 'approve' ? 'Phone approved' : 'Phone revoked', 'success');
    await load();
  };

  const registerPhone = async () => {
    setErr(''); setBusy('register');
    try {
      const options = await api('/api/attendance/device/options', 'POST', {});
      if (options.error) { setErr(options.error); return; }
      const response = await startRegistration({ optionsJSON: options });
      const out = await api('/api/attendance/device/verify', 'POST',
        { response, deviceLabel: guessDeviceLabel() });
      if (out.error) { setErr(out.error); return; }
      toast(out.message, 'success');
      await load();
    } catch (e) {
      // The browser's own errors are written for developers; these are the two
      // that actually happen in the field.
      const raw = e && e.message ? e.message : '';
      setErr(
        /NotAllowed/i.test(raw) ? 'Cancelled, or this device has no fingerprint/face unlock set up.'
        : /InvalidState/i.test(raw) ? 'This phone is already registered.'
        : raw || 'Could not register this phone');
    } finally { setBusy(''); }
  };

  const punch = async () => {
    setErr(''); setBusy('punch');
    try {
      const options = await api('/api/attendance/punch/options', 'POST', {});
      if (options.error) { setErr(options.error); return; }
      const response = await startAuthentication({ optionsJSON: options });
      // Asked for only after the fingerprint succeeds, so the permission
      // prompt cannot sit in front of the thing the user came to do.
      const where = await getLocation();
      const out = await api('/api/attendance/punch/verify', 'POST', { response, ...where });
      if (out.error) { setErr(out.error); return; }
      toast(out.message, out.duplicate ? 'info' : 'success');
      await load();
    } catch (e) {
      const raw = e && e.message ? e.message : '';
      setErr(
        /No phone registered/i.test(raw) ? 'Register this phone first (button below).'
        : /NotAllowed/i.test(raw) ? 'Fingerprint cancelled or not recognised.'
        : raw || 'Could not punch');
    } finally { setBusy(''); }
  };

  if (!today && !err) return <div className="empty">Loading…</div>;

  const next = today?.next || 'in';
  const canPunch = devices.some(d => d.status === 'active');
  const punching = busy === 'punch';

  return (
    <div>
      {err ? <div ref={css('background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:12px 14px;border-radius:10px;margin-bottom:14px;font-size:14px')}>{err}</div> : null}

      {!secure ? (
        <div ref={css('background:#fffbeb;border:1px solid #fde68a;color:#92400e;padding:12px 14px;border-radius:10px;margin-bottom:14px;font-size:14px')}>
          Fingerprint punching needs a secure (https) connection. Open the app on its normal web address from your phone.
        </div>
      ) : null}

      <div ref={css(CARD + 'text-align:center')}>
        <div ref={css(MUTED + 'margin-bottom:4px')}>{today?.date}</div>
        <div ref={css('font-size:15px;font-weight:600;margin-bottom:16px')}>
          {next === 'in' ? 'Ready to punch in' : 'You are punched in'}
          {today?.wfh ? <span ref={css('margin-left:8px;background:#eff6ff;color:#1d4ed8;border-radius:999px;padding:2px 10px;font-size:12px')}>Work from home</span> : null}
        </div>

        <button
          ref={css(!secure || !canPunch || punching ? DEAD_BTN : next === 'in' ? IN_BTN : OUT_BTN)}
          disabled={!secure || !canPunch || punching}
          onClick={punch}>
          {punching ? 'Checking fingerprint…' : next === 'in' ? 'Punch In' : 'Punch Out'}
        </button>

        {!canPunch && secure ? (
          <div ref={css(MUTED + 'margin-top:12px')}>
            {devices.some(d => d.status === 'pending')
              ? 'Your phone is registered and waiting for admin approval.'
              : 'Register this phone below to start punching.'}
          </div>
        ) : null}
      </div>

      <div ref={css(CARD)}>
        <div ref={css('font-weight:700;margin-bottom:10px')}>Today</div>
        {!today?.punches?.length ? (
          <div ref={css(MUTED)}>No punches yet today.</div>
        ) : (
          <div>
            {today.punches.map(p => (
              <div key={p.id} ref={css('display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #f1f5f9')}>
                <span ref={css(`width:9px;height:9px;border-radius:50%;background:${p.direction === 'in' ? '#16a34a' : '#ea580c'}`)}></span>
                <span ref={css('font-weight:600;min-width:70px')}>{p.direction === 'in' ? 'Punch In' : 'Punch Out'}</span>
                <span ref={css('font-variant-numeric:tabular-nums')}>{p.time}</span>
                {p.within_geofence === 0
                  ? <span ref={css('margin-left:auto;background:#fff7ed;color:#c2410c;border-radius:999px;padding:2px 10px;font-size:12px')}>Away from office</span>
                  : null}
                {p.source === 'manual'
                  ? <span ref={css('margin-left:auto;background:#f1f5f9;color:#475569;border-radius:999px;padding:2px 10px;font-size:12px')}>Added by admin</span>
                  : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div ref={css(CARD)}>
        <div ref={css('font-weight:700;margin-bottom:4px')}>This phone</div>
        <div ref={css(MUTED + 'margin-bottom:12px')}>
          Your fingerprint stays on your phone — it is never sent to us or stored here.
        </div>

        {devices.length ? (
          <div ref={css('margin-bottom:12px')}>
            {devices.map(d => (
              <div key={d.id} ref={css('display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #f1f5f9;font-size:14px')}>
                <span ref={css('font-weight:600')}>{d.device_label || 'Phone'}</span>
                <span ref={css(d.status === 'active'
                  ? 'background:#f0fdf4;color:#15803d;border-radius:999px;padding:2px 10px;font-size:12px'
                  : 'background:#fffbeb;color:#92400e;border-radius:999px;padding:2px 10px;font-size:12px')}>
                  {d.status === 'active' ? 'Approved' : 'Waiting for approval'}
                </span>
                <span ref={css(MUTED + 'margin-left:auto')}>Added {d.registered_at}</span>
              </div>
            ))}
          </div>
        ) : null}

        <button
          className="btn btn-secondary"
          disabled={!secure || busy === 'register'}
          onClick={registerPhone}>
          {busy === 'register' ? 'Waiting for fingerprint…' : 'Register this phone'}
        </button>
      </div>

      {isAdmin ? <DayAttendance /> : null}
      {isAdmin && all ? <AdminDevices rows={all} onDecide={decide} /> : null}
      {isAdmin && bio ? <BiometricMapping rows={bio} staff={staff} onMap={mapEmp} /> : null}
    </div>
  );
}

// Admin only. One day's attendance for everybody who punched, from the
// machine and from phones alike.
//
// It shows FACTS ONLY — first in, last out, every punch — and deliberately
// says nothing about late / half day / absent. Those mean nothing without
// leave, holidays and week-offs, which is the month-end report's job; a
// half-built verdict here would be believed and wrong. For the same reason it
// lists who DID punch rather than who did not.
function DayAttendance() {
  const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const [date, setDate] = useState(istToday());
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState({});   // which rows show every punch

  const load = async (d) => {
    setErr(''); setData(null);
    const r = await api(`/api/attendance/admin/day?date=${encodeURIComponent(d)}`);
    if (r && r.error) { setErr(r.error); return; }
    setData(r);
  };
  useEffect(() => { load(date); }, [date]);

  return (
    <div ref={css(CARD)}>
      <div ref={css('display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:4px')}>
        <div ref={css('font-weight:700')}>Attendance for the day (admin)</div>
        <span ref={css('margin-left:auto;display:flex;align-items:center;gap:8px')}>
          <input
            type="date"
            className="form-control"
            ref={css('padding:6px 10px;font-size:14px')}
            value={date}
            onChange={e => setDate(e.target.value)} />
          <button className="btn btn-sm btn-secondary" onClick={() => load(date)}>Refresh</button>
        </span>
      </div>
      <div ref={css(MUTED + 'margin-bottom:12px')}>
        Everyone who punched on this date, from the attendance machine and from phones. Times are IST.
      </div>

      {err ? <div ref={css('color:#b91c1c;font-size:13px')}>{err}</div> : null}
      {!data && !err ? <div ref={css(MUTED)}>Loading…</div> : null}

      {data ? (
        !data.people.length ? (
          <div ref={css(MUTED)}>No punches on this date.</div>
        ) : (
          <>
            <div ref={css(MUTED + 'margin-bottom:10px')}>
              {data.people_count} {data.people_count === 1 ? 'person' : 'people'} · {data.total_punches} punches
              {data.unmapped_count ? ` · ${data.unmapped_count} not mapped to a person yet` : ''}
            </div>

            {data.people.map(p => (
              <div key={p.key} ref={css('padding:10px 0;border-bottom:1px solid #f1f5f9;font-size:14px'
                + (p.mapped ? '' : ';background:#fffdf5'))}>
                <div ref={css('display:flex;align-items:center;gap:10px;flex-wrap:wrap')}>
                  <span ref={css('font-weight:600;min-width:150px')}>{p.name}</span>
                  {p.department ? <span ref={css(MUTED)}>{p.department}</span> : null}
                  {!p.mapped ? (
                    <span ref={css('background:#fffbeb;color:#92400e;border-radius:999px;padding:2px 10px;font-size:12px')}>
                      Not mapped
                    </span>
                  ) : null}
                  <span ref={css('margin-left:auto;display:flex;gap:14px;align-items:center')}>
                    <span>
                      <span ref={css(MUTED)}>In </span>
                      <b ref={css(p.first_in ? 'color:#15803d' : 'color:#94a3b8')}>{p.first_in || '—'}</b>
                    </span>
                    <span>
                      <span ref={css(MUTED)}>Out </span>
                      <b ref={css(p.last_out ? 'color:#c2410c' : 'color:#94a3b8')}>{p.last_out || '—'}</b>
                    </span>
                    <button
                      className="btn btn-sm btn-secondary"
                      onClick={() => setOpen(o => ({ ...o, [p.key]: !o[p.key] }))}>
                      {open[p.key] ? 'Hide' : `${p.punches.length} ${p.punches.length === 1 ? 'punch' : 'punches'}`}
                    </button>
                  </span>
                </div>

                {open[p.key] ? (
                  <div ref={css('margin-top:8px;display:flex;gap:8px;flex-wrap:wrap')}>
                    {p.punches.map((x, i) => (
                      <span key={i} ref={css('border:1px solid #e2e8f0;border-radius:999px;padding:3px 10px;font-size:12px;'
                        + (x.direction === 'in' ? 'color:#15803d' : 'color:#c2410c'))}>
                        {x.direction === 'in' ? 'In' : 'Out'} {x.time}
                        <span ref={css(MUTED + 'margin-left:6px')}>{x.source === 'device' ? 'machine' : x.source}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </>
        )
      ) : null}
    </div>
  );
}

// Admin only. The biometric machine sends an EmpCode, not an app user, so
// until someone says which user a code belongs to its punches sit in the table
// with no owner. Unmapped codes are listed first and marked, because that is
// the only thing on this card anyone has to act on — and an unmapped code is
// invisible everywhere else until the month-end report comes up short a person.
function BiometricMapping({ rows, staff, onMap }) {
  const unmapped = rows.filter(r => r.user_id == null);
  // staff === null means the staff list itself could not be loaded. Without it
  // the dropdown has nothing to offer, and an empty dropdown reads as "nobody
  // left to map" — the opposite of the truth — so say so instead.
  const staffBroken = staff === null;
  const people = staffBroken ? [] : staff;

  return (
    <div ref={css(CARD)}>
      <div ref={css('font-weight:700;margin-bottom:4px')}>Biometric employees (admin)</div>
      <div ref={css(MUTED + 'margin-bottom:12px')}>
        The attendance machine identifies people by its own employee code. Point each code at the right
        person here; their earlier punches are claimed at the same time.
      </div>

      {!rows.length ? (
        <div ref={css(MUTED)}>No biometric punches have arrived yet.</div>
      ) : (
        <>
          {staffBroken ? (
            <div ref={css('background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:13px')}>
              The staff list could not be loaded, so there is nobody to choose from. Reload the page; if it
              keeps happening the mapping cannot be changed from here.
            </div>
          ) : null}

          {unmapped.length ? (
            <div ref={css('background:#fffbeb;color:#92400e;border:1px solid #fde68a;border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:13px')}>
              {unmapped.length === 1
                ? '1 code is not mapped to anyone yet. Its punches are stored but belong to nobody.'
                : `${unmapped.length} codes are not mapped to anyone yet. Their punches are stored but belong to nobody.`}
            </div>
          ) : null}

          {rows.map(b => (
            <div key={b.emp_code}
                 ref={css('display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid #f1f5f9;font-size:14px'
                   + (b.user_id == null ? ';background:#fffdf5' : ''))}>
              <span ref={css('font-weight:600;min-width:52px')}>#{b.emp_code}</span>
              <span ref={css('min-width:140px')}>{b.emp_name || <span ref={css(MUTED)}>no name sent</span>}</span>
              {b.user_id == null ? (
                <span ref={css('background:#fffbeb;color:#92400e;border-radius:999px;padding:2px 10px;font-size:12px')}>Not mapped</span>
              ) : null}
              <span ref={css(MUTED)}>{b.punches} punches</span>
              {b.last_seen ? <span ref={css(MUTED)}>last {b.last_seen}</span> : null}
              <span ref={css('margin-left:auto')}>
                <select
                  className="form-control"
                  ref={css('min-width:200px;padding:6px 10px;font-size:14px')}
                  disabled={staffBroken}
                  value={b.user_id == null ? '' : String(b.user_id)}
                  onChange={e => onMap(b.emp_code, e.target.value)}>
                  <option value="">— not mapped —</option>
                  {/* The mapped user is listed even if the staff list no longer
                      carries them (deactivated, say), so the select shows who
                      it points at instead of falling back to "not mapped". */}
                  {b.user_id != null && !people.some(u => u.id === b.user_id) ? (
                    <option value={String(b.user_id)}>{b.user_name || `User #${b.user_id}`}</option>
                  ) : null}
                  {people.map(u => (
                    <option key={u.id} value={String(u.id)}>
                      {u.name}{u.department ? ` · ${u.department}` : ''}
                    </option>
                  ))}
                </select>
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// Admin only. The pending list is the gate that makes phone punching
// trustworthy — it is where "two people registered on one handset" is caught —
// so it sits at the top and the rest is collapsed behind a count.
function AdminDevices({ rows, onDecide }) {
  const [showAll, setShowAll] = useState(false);
  const pending = rows.filter(r => r.status === 'pending');
  const rest = rows.filter(r => r.status !== 'pending');

  const line = (d, actions) => (
    <div key={d.id} ref={css('display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid #f1f5f9;font-size:14px')}>
      <span ref={css('font-weight:600;min-width:140px')}>{d.user_name}</span>
      <span ref={css(MUTED)}>{d.device_label || 'Phone'}{d.department ? ` · ${d.department}` : ''}</span>
      <span ref={css(MUTED)}>Added {d.registered_at}</span>
      {d.punches > 0 ? <span ref={css(MUTED)}>{d.punches} punches</span> : null}
      <span ref={css('margin-left:auto;display:flex;gap:8px;align-items:center')}>
        {d.status === 'active'
          ? <span ref={css('background:#f0fdf4;color:#15803d;border-radius:999px;padding:2px 10px;font-size:12px')}>Approved</span>
          : d.status === 'revoked'
            ? <span ref={css('background:#fef2f2;color:#b91c1c;border-radius:999px;padding:2px 10px;font-size:12px')}>Revoked</span>
            : null}
        {actions}
      </span>
    </div>
  );

  return (
    <div ref={css(CARD)}>
      <div ref={css('font-weight:700;margin-bottom:4px')}>Registered phones (admin)</div>
      <div ref={css(MUTED + 'margin-bottom:12px')}>
        A phone cannot punch until it is approved here. Check that the person really owns it before approving.
      </div>

      {pending.length ? pending.map(d => line(d, (
        <>
          <button className="btn btn-sm btn-primary" onClick={() => onDecide(d, 'approve')}>Approve</button>
          <button className="btn btn-sm btn-secondary" onClick={() => onDecide(d, 'revoke')}>Reject</button>
        </>
      ))) : <div ref={css(MUTED)}>Nothing waiting for approval.</div>}

      {rest.length ? (
        <div ref={css('margin-top:12px')}>
          <button className="btn btn-sm btn-secondary" onClick={() => setShowAll(v => !v)}>
            {showAll ? 'Hide' : `Show ${rest.length} approved / revoked`}
          </button>
          {showAll ? (
            <div ref={css('margin-top:8px')}>
              {rest.map(d => line(d, d.status === 'active'
                ? <button className="btn btn-sm btn-secondary" onClick={() => onDecide(d, 'revoke')}>Revoke</button>
                : <button className="btn btn-sm btn-secondary" onClick={() => onDecide(d, 'approve')}>Re-approve</button>))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
