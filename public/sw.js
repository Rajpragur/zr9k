// Minimal SW: enables PWA install. No offline message caching (chat must be live).
// Bump VERSION on every frontend deploy so phones pick up new CSS/JS:
// new SW bytes -> install -> skipWaiting -> old caches purged -> clients claimed.
// index.html also cache-busts assets with ?v=<VERSION number>.
const VERSION = 'zr9k-v17';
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
// Web Push (VAPID, RFC 8291 payloads from push.js). iPhone: works in the
// Home Screen PWA on iOS 16.4+ after the user enables notifications.
self.addEventListener('push', e => {
  let d = { title: 'Raj Chat', body: 'New message' };
  try { if (e.data) d = { ...d, ...e.data.json() }; } catch {}
  e.waitUntil((async () => {
    // Already looking at the app: the live UI shows it, no banner needed.
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.some(w => w.visibilityState === 'visible')) return;
    // Unique tag per message (server sends msg-<sender>-<id>): a shared
    // tag made iOS silently replace the on-screen banner, so follow-up
    // messages never banner-ed while one was visible. Unique tags stack
    // (iOS groups them under the app) and each one banners; renotify
    // covers any same-tag repeat. Fallback tag is unique too, never a
    // constant that would collapse unrelated pushes.
    await self.registration.showNotification(d.title, {
      body: d.body, icon: '/icon.svg', badge: '/icon.svg',
      tag: d.tag || ('raj-chat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)),
      renotify: d.renotify !== false, silent: false,
      timestamp: d.timestamp || Date.now(),
      data: { url: d.url || '/', peer: d.peer || null },
    });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil((async () => {
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w) { try { await w.navigate(url); } catch {} return w.focus(); }
    }
    return clients.openWindow(url);
  })());
});
// Push service rotated the subscription: re-subscribe and tell the page to
// re-register it with the server (page holds the session cookie).
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const sub = await self.registration.pushManager.subscribe(
        e.oldSubscription?.options || { userVisibleOnly: true });
      const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) w.postMessage({ type: 'push-resubscribe', subscription: sub.toJSON() });
    } catch {}
  })());
});
