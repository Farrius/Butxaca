// Offline support. The app is a handful of static files.
// Online, every file comes fresh from the network, so a phone never runs a mix
// of two versions (that broke the app: an old index.html with a new app.js).
// The cached copy is used only when offline or when the network is too slow.
// Bump VERSION on every release (the old cache is deleted on activate).
const VERSION = 'butxaca-v0.9.0';
const NETWORK_TIMEOUT_MS = 4000;
const FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './data/categories.js',
  './data/cloud-config.js',
  './data/cloud.js',
  './data/env.js',
  './data/import.js',
  './data/period.js',
  './data/store.js',
  './data/sync.js',
  './data/vault.js',
  './manifest.webmanifest',
  './icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the browser's HTTP cache, which can still hold files from the previous version.
  event.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// The page asks which version this is, to know whether it needs to reload.
self.addEventListener('message', (event) => {
  if (event.data === 'version') event.ports[0]?.postMessage(VERSION);
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // Staging (…/staging/) is a separate test copy: never serve it from production's cache.
  if (url.pathname.includes('/staging/')) return;
  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(VERSION);
  const fresh = fetch(new Request(req.url, { cache: 'no-cache' })).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  });
  fresh.catch(() => {}); // handled below; avoid an "unhandled rejection" when offline
  // Offline page loads fall back to the cached app; other files only to their own copy.
  const cached = () => cache.match(req, { ignoreSearch: true })
    .then((hit) => hit || (req.mode === 'navigate' ? cache.match('./index.html') : undefined));
  const slow = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS));
  try {
    // Prefer the network; fall back to the cache if it fails or takes too long.
    const res = await Promise.race([fresh, slow.then(() => null)]);
    return res || (await cached()) || (await fresh);
  } catch {
    return (await cached()) || Response.error();
  }
}
