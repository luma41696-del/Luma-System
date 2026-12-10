/**
 * The service worker that makes the site installable on a phone.
 *
 * Network first, always: a deploy has to reach everyone on their next load
 * (the headers already ask for that), so the cache is only a fallback for
 * when there is no connection — the shell and its files still open, and the
 * page says what it can. Nothing from Firebase or the api/ path is touched: data is
 * live or it is not shown.
 *
 * Push notifications are firebase-messaging-sw.js's job, under its own scope.
 */

const CACHE = 'luma-shell-v2';

/**
 * Everything is addressed relative to where this worker is served from, so
 * the same file works at the root of a laptop server and under /system/ on
 * the live site.
 */
const BASE = new URL('./', self.location).pathname;
const at = (file) => new URL(file, self.location).href;

const SHELL = [
  'dashboard.html',
  'index.html',
  'manifest.webmanifest',
  'assets/pwa/icon-192.png',
  'assets/fonts/Cairo-Regular.ttf',
  'assets/fonts/Cairo-Bold.ttf'
].map(at);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('luma-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/** Same-origin files the app is made of — never data, never the API. */
function isAppFile(url) {
  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.startsWith(BASE)) return false;
  if (url.pathname.startsWith(`${BASE}api/`)) return false;
  return url.pathname === BASE || /\.(html|js|css|png|jpg|svg|ttf|woff2?|webmanifest)$/.test(url.pathname);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!isAppFile(url)) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    } catch (err) {
      const cached = await caches.match(request, { ignoreSearch: request.mode === 'navigate' });
      if (cached) return cached;
      if (request.mode === 'navigate') {
        const shell = await caches.match(at('dashboard.html'));
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
