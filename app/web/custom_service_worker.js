// Pi Tether web push service worker.
//
// Variant: custom-MAIN. This single SW is registered by the Flutter
// bootstrap (index.html inlines `serviceWorkerSettings.serviceWorkerUrl`)
// instead of the stock flutter_service_worker.js, so exactly ONE worker
// exists at scope '/' — no `/notify/` scoped fallback, no
// `Service-Worker-Allowed` header needed from the relay.
// Verified against Flutter 3.50.1 local SDK: service_worker_loader.js
// accepts a custom `serviceWorkerUrl` (deprecated path — the loader
// prints a deprecation warning and waits for activation; the Flutter
// bootstrap SW itself is being removed upstream anyway, so our own
// worker here is the long-lived one).
//
// Wire contract (relay /push/*):
//   push payload: {"title":"Pi Tether","body":"...","tag":"peer:<id>"}
'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload;
  try {
    payload = event.data ? JSON.parse(event.data.text()) : {};
  } catch {
    payload = {};
  }
  const title = payload.title || 'Pi Tether';
  const options = {
    body: payload.body || '',
    tag: payload.tag || 'pitether',
  };
  const showing = self.registration.showNotification(title, options);
  // Echo every push to all clients ('push-received') — harness assertion
  // hook. Best-effort: a client that closed mid-echo must not fail the
  // notification itself.
  const echo = self.clients
    .matchAll()
    .then((clients) => {
      for (const client of clients) {
        client.postMessage({ type: 'push-received', payload: payload });
      }
    })
    .catch(() => {});
  event.waitUntil(Promise.all([showing, echo]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Open the selected peer/room; Preferences restores the epk:room target.
  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window' });
      for (const client of clientList) {
        if ('focus' in client) {
          await client.focus();
          if ('navigate' in client) {
            await client.navigate('/chat');
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow('/chat');
      }
    })()
  );
});

// Harness liveness: postMessage({type:'ping'}) → {type:'pong'}.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'ping') {
    event.ports?.[0]?.postMessage({ type: 'pong' });
  }
});
