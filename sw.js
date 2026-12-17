/* Service worker.

   Static assets (css/js/vendor/icons) are served cache-first and refreshed
   in the background, so opening the app costs no network round-trips once
   it has been visited. The page itself and the /api relay stay network-first
   so a redeploy is picked up on the next load, with the cache as the
   offline fallback.

   The desktop build does not register this. */
/* __BUILD__ is replaced with the build's timestamp by hosting/build-site.*,
   so every deploy gets its own cache and the old one is deleted on activate.
   Unreplaced (source tree, desktop build) it is just part of the name. */
const CACHE = 'ats-resume-builder-v12-__BUILD__';
/* Only the shell is pre-cached. The heavy vendor libraries (docx, pdf.js,
   mammoth - about 2 MB together) are loaded on demand and cached the first
   time they are actually used. */
const ASSETS = [
  './', './index.html', './manifest.webmanifest',
  './css/app.css', './css/resume.css',
  './js/config.js', './js/desktop.js', './js/data.js', './js/parse.js', './js/ai.js', './js/flow.js',
  './js/library.js', './js/editor.js', './js/preview.js', './js/ats.js', './js/tailor.js', './js/review.js', './js/export.js', './js/app.js',
  './icons/icon-192.png', './icons/icon-512.png'
];

self.addEventListener('install', e => {
  // A single missing file must not fail the whole install.
  e.waitUntil(caches.open(CACHE)
    .then(c => Promise.all(ASSETS.map(u => c.add(u).catch(() => {}))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const STATIC = /\/(css|js|vendor|icons)\/|\.(?:css|js|png|svg|woff2?)$/;

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;      // never touch the AI providers
  if (url.pathname.startsWith('/api/')) return;          // the relay is always live

  if (req.mode !== 'navigate' && STATIC.test(url.pathname)) {
    // Cache first: instant, then quietly refresh for the next load.
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => {
      const net = fetch(req).then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
        return res;
      }).catch(() => hit);
      return hit || net;
    }));
    return;
  }

  // The page itself: network first so a redeploy lands, cache as fallback.
  e.respondWith(fetch(req).then(res => {
    if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match('./index.html'))));
});
