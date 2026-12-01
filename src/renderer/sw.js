// Offline support: the whole app is a handful of static files, so cache them
// on install and serve them cache-first. Bump VERSION on every release so
// phones pick up the new files (the old cache is deleted on activate).
const VERSION = 'butxaca-v0.6.1';
const FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './data/categories.js',
  './data/env.js',
  './data/import.js',
  './data/period.js',
  './data/store.js',
  './manifest.webmanifest',
  './icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // Staging (…/staging/) is a separate test copy: never serve it from production's cache.
  if (url.pathname.includes('/staging/')) return;
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
