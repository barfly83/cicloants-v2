/* CicloAnts Service Worker: l'app si apre anche con rete scarsa o assente.
 *
 * - /assets/*: file con un'impronta nel nome (index-AbC123.js), che non cambiano mai. Prima la memoria
 *   del telefono, poi la rete: apertura immediata e meno dati consumati.
 * - Pagina e altri file: prima la rete, così si vede sempre l'ultima versione; se la rete non risponde
 *   entro qualche secondo (in bici, in galleria) si usa la copia in memoria.
 * - API, mappe esterne e radio non passano di qui.
 *
 * Il nome della cache lo scrive la build (vite.config.ts) a partire dai file generati: a ogni versione
 * nuova cambia da solo, il browser installa il nuovo service worker e le copie vecchie vengono cancellate.
 */
const CACHE_NAME = 'cicloants-v2-shell-__BUILD_ID__';
const NETWORK_TIMEOUT_MS = 4000;
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './fonts/schwa-Regular.woff2',
  './fonts/schwa-Bold.woff2',
  // I file con impronta di questa versione (li elenca la build): l'app funziona offline già dal primo avvio
  /*__ASSETS__*/
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function remember(req, res) {
  if (res && res.ok) {
    const clone = res.clone();
    caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
  }
  return res;
}

/** File con impronta: prima la memoria, poi la rete. */
function cacheFirst(req) {
  return caches.match(req).then((cached) => cached || fetch(req).then((res) => remember(req, res)));
}

/** Pagina e altri file: prima la rete, ma se tarda o manca si usa la copia in memoria. */
function networkFirst(req) {
  const fromNetwork = fetch(req).then((res) => remember(req, res));
  const fallback = () =>
    caches.match(req).then((cached) => cached || (req.mode === 'navigate' ? caches.match('./index.html') : undefined));
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (res) => {
      if (!done && res) {
        done = true;
        resolve(res);
      }
    };
    // Rete lenta: dopo qualche secondo, se c'è una copia in memoria si usa quella
    const timer = setTimeout(() => fallback().then(finish), NETWORK_TIMEOUT_MS);
    fromNetwork
      .then((res) => {
        clearTimeout(timer);
        finish(res);
      })
      .catch(() => {
        clearTimeout(timer);
        fallback().then((cached) => (cached ? finish(cached) : !done && reject(new Error('offline'))));
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(url.pathname.includes('/assets/') ? cacheFirst(req) : networkFirst(req));
});
