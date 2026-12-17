/* Sleep Moore admin service worker: shows phone alerts sent by the `notify` edge function and opens
   the dashboard on tap. It caches nothing, so the admin always loads fresh. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let m = { title: 'Sleep Moore', body: '', url: '/admin/', tag: 'admin' };
  try { m = { ...m, ...e.data.json() }; } catch { /* plain text or empty */ }
  e.waitUntil(self.registration.showNotification(m.title, {
    body: m.body, tag: m.tag, icon: '/admin/icon-192.png', badge: '/admin/icon-192.png', data: { url: m.url },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/admin/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => w.url.startsWith(self.location.origin + '/admin/'));
    if (open) { await open.navigate(url); return open.focus(); }
    return self.clients.openWindow(url);
  })());
});
