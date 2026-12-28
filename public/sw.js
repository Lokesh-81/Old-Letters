// No letter, session, API response, tokenized link, or authenticated route is cached.
const CACHE = 'old-letters-public-offline-v1';
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.add('/offline.html')));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('old-letters-public-offline-') && k !== CACHE).map(k => caches.delete(k)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request=event.request;
  if(request.method!=='GET'||request.mode!=='navigate'||new URL(request.url).origin!==self.location.origin)return;
  event.respondWith(fetch(request).catch(()=>caches.match('/offline.html').then(response=>response||new Response('Offline. Please reconnect.',{status:503,headers:{'Content-Type':'text/plain'}}))));
});
