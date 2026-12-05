'use strict';
const CACHE = 'astradrop-v6';
const ASSETS = ['/', '/index.html', '/app.js?v=6', '/style.css?v=6', '/manifest.json', '/favicon.svg?v=6', '/icon-192.png?v=6', '/icon-512.png?v=6'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('astradrop-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || event.request.headers?.has('range') || !ASSETS.some(asset => new URL(asset, self.location.origin).pathname === url.pathname)) return;
  event.respondWith((async () => {
    let cache;
    try { cache = await caches.open(CACHE); } catch { /* Cache storage may be unavailable. */ }
    const isAppPage = url.pathname === '/' || url.pathname === '/index.html';
    const key = event.request.mode === 'navigate' && isAppPage ? '/' : event.request;
    try {
      const response = await fetch(event.request, { cache: 'no-store' });
      if (response.ok && cache) {
        try { await cache.put(key, response.clone()); } catch { /* A cache write must not discard a valid response. */ }
      }
      return response;
    } catch {
      try { return await cache?.match(key) || Response.error(); }
      catch { return Response.error(); }
    }
  })());
});
