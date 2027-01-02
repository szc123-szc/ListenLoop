/**
 * ListenLoop Mobile PWA Service Worker (Phase 8)
 *
 * Offline-First Strategy:
 * - Pre-caches the entire mobile app shell & shared core engines on install.
 * - Lazily caches ../data/dict.json & ../data/phrases.json on first use (Cache-First),
 *   so mobile review works 100% offline even on airplanes / subways.
 * - Never intercepts external LLM API requests (only same-origin GET assets).
 */

const CACHE_NAME = 'listenloop-pwa-v0.8.0';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './shim.js',
  './manifest.webmanifest',
  './icon.svg',
  '../icons/icon128.png',
  '../src/subtitle-parser.js',
  '../src/dict-service.js',
  '../src/fsrs.js',
  '../src/vocab-store.js',
  '../src/review-engine.js',
  '../src/ai-service.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('listenloop-pwa-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Only handle same-origin requests; never touch external APIs (Gemini, DeepSeek, etc.)
  if (url.origin !== self.location.origin) return;

  // Large static dictionary files: Cache-First (download once, use forever offline)
  if (url.pathname.endsWith('/data/dict.json') || url.pathname.endsWith('/data/phrases.json')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // App shell & JS/CSS: Network-First with Cache fallback (always fresh when online, instant offline fallback)
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});
