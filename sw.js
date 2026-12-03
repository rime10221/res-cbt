// 오프라인 지원(갈래와 같은 방식): 앱 파일은 캐시 우선 + 백그라운드 갱신.
// Google API·Drive(문제 팩)는 다른 출처라, shared/(공유 문제팩)는 따로 저장하므로 건드리지 않는다 — 문제 팩은 앱이 IndexedDB에 따로 저장.
// CACHE 이름의 버전은 tools/build_web.py가 빌드할 때마다 바꾼다.
const CACHE = 'res-cbt-37eaec077b';
const ASSETS = [
  './', 'index.html', 'style.css', 'app.js', 'gdrive.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // 공유 문제팩(shared/)은 앱이 IndexedDB에 따로 저장하므로 캐시하지 않음
  if (url.pathname.includes('/shared/')) return;
  e.respondWith(
    caches.open(CACHE).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request, { cache: 'no-cache' }).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }),
  );
});
