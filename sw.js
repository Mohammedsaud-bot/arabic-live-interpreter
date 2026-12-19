/* Service worker: يخزّن ملفات الواجهة ليفتح التطبيق من الشاشة الرئيسية.
   الترجمة والتعرف على الصوت يحتاجان إنترنت، ولا يتم تخزينهما. */
const CACHE = 'interpreter-shell-v2';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './js/cloud.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  // ملفات الموقع فقط. أي خدمة خارجية (الترجمة، الخطوط، خدمة الذكاء الاصطناعي) تمر مباشرة دون تدخل.
  if (new URL(req.url).origin !== self.location.origin) return;

  // الشبكة أولًا حتى تظهر التحديثات، والنسخة المخزنة عند انقطاع الاتصال
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});
