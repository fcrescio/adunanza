// The network remains authoritative for all authenticated content.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => new Response(
      'Adunanza is offline. Reconnect to access the board.',
      {headers: {'Content-Type': 'text/plain; charset=utf-8'}, status: 503})));
  }
});
