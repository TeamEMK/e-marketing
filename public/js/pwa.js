// Registers the service worker, which is what lets a phone browser offer to
// install the ERP to the home screen. Loaded by both the login page and the
// app, because people land on the login page first and that is where the offer
// is most useful.
//
// The worker itself (public/sw.js) caches nothing — see the note at the top of
// that file. Registering it changes nothing a user can see except that Chrome
// starts offering the install.

(function () {
  if ('serviceWorker' in navigator) {
    // Registration is not urgent and competes with the page's own first paint,
    // so it waits for load.
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .then(function (reg) {
          // A worker already installed from an earlier visit keeps running until
          // it is replaced; asking for an update check on every load means a fix
          // to sw.js reaches phones on their next visit rather than in a day.
          if (reg.update) reg.update();
        })
        .catch(function (err) {
          // Never fatal: without it the app works exactly as before, only the
          // install offer is missing.
          console.warn('Service worker registration failed:', err && err.message);
        });
    });
  }

  // ── The Install button ──────────────────────────────────────────────────
  //
  // Chrome fires beforeinstallprompt when it would have shown its own offer.
  // Taking it over means the button sits where people will see it, in the app's
  // own colours, instead of a browser banner they swipe away.
  //
  // The button draws itself, so no page needs markup for it. It appears only
  // when the browser says the app can be installed — never as a dead button.
  var HIDE_KEY = 'pwaInstallHiddenUntil';
  var deferred = null;

  // Already installed: running from the home-screen icon, in its own window.
  function installed() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
      || window.navigator.standalone === true;
  }
  function hiddenByUser() {
    try { return Number(localStorage.getItem(HIDE_KEY) || 0) > Date.now(); } catch (e) { return false; }
  }
  function hideFor(days) {
    try { localStorage.setItem(HIDE_KEY, String(Date.now() + days * 864e5)); } catch (e) {}
  }
  // iPhone and iPad never fire beforeinstallprompt — Safari has no API for it,
  // and installing is a manual Share → "Add to Home Screen". So those get the
  // steps written out instead of a button that cannot do anything.
  function isIosSafari() {
    var ua = navigator.userAgent || '';
    var ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    return ios && !/CriOS|FxiOS|EdgiOS/.test(ua);
  }

  // Both of these read the DOM rather than a variable of our own. Keeping the
  // state in a closure meant that if anything else took the element away, we
  // still believed it was showing and never offered again — a bar that can
  // never come back is worse than one drawn twice.
  function current() { return document.getElementById('pwaInstallBar'); }
  function remove() { var b = current(); if (b && b.parentNode) b.parentNode.removeChild(b); }

  function show(onInstall, label, note) {
    if (current() || installed() || hiddenByUser()) return;
    var bar = document.createElement('div');
    bar.id = 'pwaInstallBar';
    bar.setAttribute('style',
      'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483000;' +
      'display:flex;align-items:center;gap:12px;max-width:calc(100vw - 24px);' +
      'background:#0f172a;color:#fff;border-radius:999px;padding:10px 10px 10px 18px;' +
      "box-shadow:0 10px 30px rgba(0,0,0,.28);font-family:'Inter',system-ui,sans-serif;font-size:13px");

    var text = document.createElement('span');
    text.textContent = note;
    text.setAttribute('style', 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis');

    var go = document.createElement('button');
    go.type = 'button';
    go.textContent = label;
    go.setAttribute('style',
      'background:#F39C12;color:#fff;border:0;border-radius:999px;padding:8px 18px;' +
      'font-size:13px;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap');
    go.onclick = onInstall;

    var no = document.createElement('button');
    no.type = 'button';
    no.setAttribute('aria-label', 'Not now');
    no.textContent = '×';
    no.setAttribute('style',
      'background:transparent;color:#94a3b8;border:0;font-size:20px;line-height:1;' +
      'cursor:pointer;padding:0 8px;font-family:inherit');
    // Dismissed, not refused for ever: it comes back in a fortnight, in case
    // someone taps it away before they understand what it is.
    no.onclick = function () { hideFor(14); remove(); };

    bar.appendChild(text); bar.appendChild(go); bar.appendChild(no);
    (document.body || document.documentElement).appendChild(bar);
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    // Without this Chrome shows its own banner and our button would be a second
    // offer for the same thing.
    e.preventDefault();
    deferred = e;
    show(function () {
      var ev = deferred;
      deferred = null;
      remove();
      if (!ev) return;
      ev.prompt();
      // Declining is not a refusal for ever either; the browser simply will not
      // fire the event again this visit.
      ev.userChoice && ev.userChoice.then(function (r) {
        if (r && r.outcome !== 'accepted') hideFor(14);
      });
    }, 'Install', 'Add the ERP to your home screen');
  });

  // Installed from our button or the browser's own menu — the offer is done.
  window.addEventListener('appinstalled', function () { deferred = null; remove(); });

  if (isIosSafari()) {
    window.addEventListener('load', function () {
      show(function () {
        remove();
        // Safari gives no prompt to call, so this is the whole instruction.
        alert('To install:\n\n1. Tap the Share button at the bottom of Safari\n2. Choose "Add to Home Screen"\n3. Tap Add\n\nThe ERP will then open from your home screen like an app.');
      }, 'How', 'Add the ERP to your home screen');
    });
  }
})();
