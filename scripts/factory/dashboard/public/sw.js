/* global dashboardName */
// The dashboard's service worker: it shows a phone alert for a new "Needs you"
// item and opens the dashboard when the alert is tapped. It caches nothing.
self.addEventListener('push', (event) => {
  let message;
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = {};
  }
  event.waitUntil(
    self.registration.showNotification(message.title || dashboardName, {
      body: message.body || '',
      tag: message.tag || 'factory',
      icon: '/assets/icon-192.png',
      badge: '/assets/icon-192.png',
      data: { url: message.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only the dashboard's own pages are opened.
  const target = new URL(
    event.notification.data?.url || '/',
    self.location.origin,
  );
  const url = target.origin === self.location.origin ? target.href : '/';
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windows) => {
        for (const client of windows)
          if ('focus' in client) {
            client.navigate(url);
            return client.focus();
          }
        return self.clients.openWindow(url);
      }),
  );
});
