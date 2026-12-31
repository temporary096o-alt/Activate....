/* CowAgent Console PWA Service Worker
   - Precaches core shell icons, styles, fonts, and manifest for instant startup.
   - Serves cached console navigation shell when offline while keeping all live
     API endpoints, SSE streams (/stream, /api/logs), and auth endpoints Network-Only.
   - Leaves remote instance routing (/instance-sw.js + cow-instance CacheStorage) untouched. */

const CACHE_VERSION = 'v2';
const SHELL_CACHE = `cowagent-shell-${CACHE_VERSION}`;
const RUNTIME_CACHE = `cowagent-assets-${CACHE_VERSION}`;
const PRESERVE_PREFIX = 'cow-instance';

const CORE_PRECACHE_URLS = [
    '/manifest.webmanifest',
    '/pwa-192x192.png',
    '/pwa-512x512.png',
    '/pwa-maskable-512x512.png',
    '/apple-touch-icon.png',
    '/icon.svg',
    '/assets/favicon.ico',
    '/assets/logo.jpg',
    '/assets/css/base.css',
    '/assets/css/components.css',
    '/assets/css/chat.css',
    '/assets/vendor/fontawesome/css/all.min.css',
    '/assets/vendor/fonts/inter/inter.css',
    '/assets/vendor/tailwind/tailwind.min.js',
    '/assets/js/core/pwa.js',
];

const NETWORK_ONLY_PREFIXES = [
    '/api/',
    '/auth/',
    '/downloads/',
    '/.well-known/',
    '/uploads/',
    '/preview/',
    '/share/',
    '/v1/',
];

const NETWORK_ONLY_EXACT = new Set([
    '/message',
    '/stream',
    '/poll',
    '/cancel',
    '/config',
    '/upload',
    '/sw.js',
    '/instance-sw.js',
]);

function isNetworkOnlyPath(pathname) {
    if (NETWORK_ONLY_EXACT.has(pathname)) return true;
    return NETWORK_ONLY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isFreshAssetPath(pathname) {
    return pathname.startsWith('/assets/js/') || pathname.startsWith('/assets/css/');
}

function buildOfflineHtml() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#35a85b" />
  <title>CowAgent Console — Offline</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: system-ui, -apple-system, sans-serif;
      background: #111111; color: #e2e8f0; padding: 24px;
    }
    .card {
      max-width: 380px; width: 100%; background: #1a1a1a; border: 1px solid rgba(255,255,255,0.1);
      border-radius: 16px; padding: 28px 24px; text-align: center;
      box-shadow: 0 20px 45px rgba(0,0,0,0.4);
    }
    img { width: 64px; height: 64px; border-radius: 16px; margin-bottom: 14px; }
    h1 { font-size: 18px; margin: 0 0 8px; color: #fff; }
    p { font-size: 14px; line-height: 1.5; color: #94a3b8; margin: 0 0 20px; }
    button {
      background: #35a85b; color: #fff; border: 0; border-radius: 10px;
      padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer;
    }
    button:hover { background: #2d924e; }
  </style>
</head>
<body>
  <div class="card">
    <img src="/pwa-192x192.png" alt="CowAgent" />
    <h1>You are offline</h1>
    <p>CowAgent Console cannot reach the server right now. Check your connection and retry to resume live agent chat and MCP tasks.</p>
    <button onclick="location.reload()">Retry Connection</button>
  </div>
</body>
</html>`;
}

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil((async () => {
        const cache = await caches.open(RUNTIME_CACHE);
        await Promise.allSettled(
            CORE_PRECACHE_URLS.map(async (url) => {
                const res = await fetch(url, { cache: 'reload' });
                if (res && res.ok) {
                    await cache.put(url, res);
                }
            })
        );
    })());
});

self.addEventListener('activate', (event) => {
    const valid = new Set([SHELL_CACHE, RUNTIME_CACHE]);
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys.map((key) => {
                if (key.startsWith(PRESERVE_PREFIX) || valid.has(key)) return Promise.resolve();
                return caches.delete(key);
            })
        );
        await self.clients.claim();
    })());
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

async function handleNavigation(req) {
    const shellCache = await caches.open(SHELL_CACHE);
    try {
        const networkRes = await fetch(req);
        if (networkRes && networkRes.ok) {
            const ct = networkRes.headers.get('content-type') || '';
            if (ct.includes('text/html')) {
                const clone = networkRes.clone();
                shellCache.put('/', clone.clone()).catch(() => {});
                shellCache.put(req, clone).catch(() => {});
            }
        }
        return networkRes;
    } catch (_) {
        const cachedPage = (await shellCache.match(req)) || (await shellCache.match('/'));
        if (cachedPage) return cachedPage;
        return new Response(buildOfflineHtml(), {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
    }
}

async function networkFirstAsset(req) {
    const cache = await caches.open(RUNTIME_CACHE);
    try {
        const res = await fetch(req);
        if (res && res.ok) {
            cache.put(req, res.clone()).catch(() => {});
        }
        return res;
    } catch (_) {
        const cached = await cache.match(req);
        if (cached) return cached;
        return Response.error();
    }
}

async function staleWhileRevalidateAsset(req) {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(req);
    const networkPromise = fetch(req)
        .then((res) => {
            if (res && res.ok) {
                cache.put(req, res.clone()).catch(() => {});
            }
            return res;
        })
        .catch(() => null);

    if (cached) {
        return cached;
    }
    const netRes = await networkPromise;
    return netRes || Response.error();
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    const accept = req.headers.get('accept') || '';
    if (accept.includes('text/event-stream')) return;
    if (isNetworkOnlyPath(url.pathname)) return;

    if (req.mode === 'navigate') {
        event.respondWith(handleNavigation(req));
        return;
    }

    if (isFreshAssetPath(url.pathname)) {
        event.respondWith(networkFirstAsset(req));
        return;
    }

    event.respondWith(staleWhileRevalidateAsset(req));
});
