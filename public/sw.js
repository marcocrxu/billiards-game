// Lightweight service worker enabling desktop PWA installation without interfering with live WebSockets
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Pass through directly to network to ensure fresh multiplayer state & code
  if (event.request.method !== 'GET') return;
});
