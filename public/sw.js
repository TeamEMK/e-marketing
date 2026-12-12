// Service worker — the only reason it exists is that Chrome will not offer to
// install a site without one. It deliberately caches NOTHING.
//
// Why no caching: every script in this app is loaded with a ?v= stamp that we
// bump by hand, and people have already been bitten by browsers holding on to
// an old copy. A caching service worker outlives a hard refresh and can serve a
// stale page for weeks; that is a far worse problem than the one it would
// solve. So every request goes to the network exactly as it would without it.
//
// The one thing it does add: when the phone is offline and the person taps the
// installed icon, they get a plain page saying so instead of the browser's
// dinosaur. That page is written here, not cached from the site, so there is
// nothing to go stale.

const VERSION = '2026-12-05';

// Take over straight away rather than waiting for every tab to close, so a
// replacement is never more than a reload behind.
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // Nothing is cached, but an older build of this worker may have cached
    // something before this rule existed. Clear anything it left.
    const names = await caches.keys();
    await Promise.all(names.map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Offline</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       font-family:'Inter',system-ui,sans-serif;background:#f1f5f9;color:#0f172a;padding:24px}
  .card{background:#fff;border-radius:16px;padding:32px 28px;max-width:360px;text-align:center;
        box-shadow:0 10px 30px rgba(0,0,0,.08)}
  h1{font-size:18px;margin:0 0 8px}
  p{font-size:14px;color:#64748b;margin:0 0 20px;line-height:1.5}
  button{background:#F39C12;color:#fff;border:0;border-radius:8px;padding:10px 22px;
         font-size:14px;font-weight:600;cursor:pointer;font-family:inherit}
</style></head>
<body><div class="card">
  <h1>You are offline</h1>
  <p>The ERP needs a connection. Check your mobile data or Wi-Fi, then try again.</p>
  <button onclick="location.reload()">Try again</button>
</div></body></html>`;

// A fetch handler has to exist for the install prompt to be offered. This one
// lets everything through untouched; it only steps in when a page navigation
// fails because the device is offline.
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).catch(() =>
      new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
  );
});
