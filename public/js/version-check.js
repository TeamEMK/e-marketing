// Polls /api/version (server.js) and offers a reload when it answers with a
// build newer than the one this tab loaded — so a push to TM_branch (preview)
// or a merge to main (production) reaches an already-open tab without anyone
// needing to know to refresh.

(function () {
  var POLL_MS = 3 * 60 * 1000;
  var known = null;

  function showToast() {
    if (document.getElementById('versionUpdateBar')) return;
    var bar = document.createElement('div');
    bar.id = 'versionUpdateBar';
    bar.setAttribute('style',
      'position:fixed;left:50%;transform:translateX(-50%);top:16px;z-index:2147483000;' +
      'display:flex;align-items:center;gap:16px;max-width:calc(100vw - 24px);' +
      'background:#0f172a;color:#fff;border-radius:12px;padding:12px 14px 12px 18px;' +
      "box-shadow:0 10px 30px rgba(0,0,0,.28);font-family:'Inter',system-ui,sans-serif;font-size:13px");

    var textWrap = document.createElement('div');
    textWrap.setAttribute('style', 'display:flex;flex-direction:column;gap:2px;white-space:nowrap');
    var title = document.createElement('span');
    title.textContent = '✨ New version available';
    title.setAttribute('style', 'font-weight:700');
    var subtitle = document.createElement('span');
    subtitle.textContent = 'Tap Update to get the latest';
    subtitle.setAttribute('style', 'color:#94a3b8;font-size:12px');
    textWrap.appendChild(title); textWrap.appendChild(subtitle);

    var go = document.createElement('button');
    go.type = 'button';
    go.textContent = 'Update';
    go.setAttribute('style',
      'background:#e11d48;color:#fff;border:0;border-radius:8px;padding:9px 18px;' +
      'font-size:13px;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap;flex-shrink:0');
    go.onclick = function () { window.location.reload(); };

    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Dismiss');
    close.setAttribute('style',
      'background:none;border:0;color:#94a3b8;cursor:pointer;font-size:15px;padding:4px;line-height:1;flex-shrink:0');
    close.onclick = function () { bar.remove(); };

    bar.appendChild(textWrap); bar.appendChild(go); bar.appendChild(close);
    (document.body || document.documentElement).appendChild(bar);
  }

  function check() {
    fetch('/api/version', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !data.version) return;
        // First check of the tab's life just records the build it is on —
        // nothing to compare against yet.
        if (known === null) { known = data.version; return; }
        if (data.version !== known) showToast();
      })
      .catch(function () { /* offline or mid-deploy — try again next poll */ });
  }

  check();
  setInterval(check, POLL_MS);
})();
