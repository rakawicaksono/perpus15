/* Service worker sederhana: aplikasi tetap bisa dibuka (tampilan) saat koneksi putus.
   Data /api TIDAK pernah di-cache supaya stok & transaksi selalu terbaru. */
const CACHE = 'sipus-v6';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'public/index.css?v=4', 'public/sipus.css?v=3', 'public/modern.css?v=3',
  'public/index.js?v=4', 'public/sipus.js?v=3', 'public/modern.js?v=3', 'public/boot.js',
  'public/vendor/fonts/fonts.css', 'public/vendor/fontawesome/css/all.min.css', 'public/vendor/js/html5-qrcode.min.js',
  'public/vendor/js/qrcode.min.js', 'public/vendor/js/xlsx.full.min.js', 'public/asset/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.map((u) => c.add(u)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/public/api/')) return;
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((hit) => hit || caches.match('index.html')))
  );
});
