// Minimal SW: enables PWA install. No offline message caching (chat must be live).
// Bump VERSION on every frontend deploy so phones pick up new CSS/JS:
// new SW bytes -> install -> skipWaiting -> old caches purged -> clients claimed.
// index.html also cache-busts assets with ?v=<VERSION number>.
const VERSION = 'zr9k-v14';
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)));
  await clients.claim();
})()));
self.addEventListener('fetch', e => {
  // Network-first pass-through; never serve stale app shell/CSS/JS from cache.
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin &&
      (e.request.mode === 'navigate' || /\.(?:css|js|html)$/.test(url.pathname))) {
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).catch(() => fetch(e.request)));
  }
});
// Push stub: wire VAPID subscription here for real web push (HTTPS required, see README).
self.addEventListener('push', e => {
  const d = e.data ? e.data.json() : { title: 'Raj Chat', body: 'New message' };
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, icon: '/icon.svg' }));
});
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.openWindow('/')); });
