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
      const a = await api('/api/attendance/admin/devices');
      setAll(Array.isArray(a) ? a : []);
    }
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

      {isAdmin && all ? <AdminDevices rows={all} onDecide={decide} /> : null}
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
