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
      'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483000;' +
      'display:flex;align-items:center;gap:12px;max-width:calc(100vw - 24px);' +
      'background:#0f172a;color:#fff;border-radius:999px;padding:10px 10px 10px 18px;' +
      "box-shadow:0 10px 30px rgba(0,0,0,.28);font-family:'Inter',system-ui,sans-serif;font-size:13px");

    var text = document.createElement('span');
    text.textContent = 'A new version is available';
    text.setAttribute('style', 'white-space:nowrap');

    var go = document.createElement('button');
    go.type = 'button';
    go.textContent = 'Reload';
    go.setAttribute('style',
      'background:#F39C12;color:#fff;border:0;border-radius:999px;padding:8px 18px;' +
      'font-size:13px;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap');
    go.onclick = function () { window.location.reload(); };

    bar.appendChild(text); bar.appendChild(go);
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
