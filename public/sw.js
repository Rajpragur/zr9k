// Minimal SW: enables PWA install. No offline message caching (chat must be live).
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('fetch', e => { /* network-first, pass through */ });
// Push stub: wire VAPID subscription here for real web push (HTTPS required, see README).
self.addEventListener('push', e => {
  const d = e.data ? e.data.json() : { title: 'Raj Chat', body: 'New message' };
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, icon: '/icon.svg' }));
});
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.openWindow('/')); });
