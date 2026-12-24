// VibeMachine service worker (task 85, SPEC §14): makes the web UI installable and gives it an offline shell.
// - Never touches the API or the event stream: `/api/*` and non-GET requests go straight to the network (except the
//   share target's POST /share, below). So do requests that are no static file (a path without a file extension that
//   is no navigation), `only-if-cached` and range requests: the worker does not answer them at all (VM-2177: a fetch of
//   an app path went through the static file cache and failed with ERR_CACHE_MISS). `route()` decides.
// - Navigations: network first; offline, the cached app shell (index.html) loads and says the master is unreachable.
// - Hashed bundles (`/assets/*`) are immutable: cache first, kept to the newest ASSETS_MAX entries.
// - Other static files (icons, fonts, manifest): stale while revalidate.
// - A request the worker answers and cannot serve (cache error, a failed read) goes to the network as it is.
// Web Push (task 86): `push` shows the master's notification, a click opens (or focuses) its deep link; an open app
// window routes there itself without a reload (task VM-935). Inbox items
// carry up to two answer buttons (task 488): pressing one POSTs its signed one-time answer link and shows the result.
// Share target (task VM-1780): the manifest's `share_target` POSTs what another app shares (title, text, url, images)
// to `/share`; the worker keeps it in the SHARE cache (`/__share/<id>` + one entry per file) and redirects to the
// app's `/share?id=<id>` sheet, which reads it back and drops it once sent. Shares older than a day are pruned.
// BUILD is stamped by the web build (task VM-343, vite.config.ts): every build is a new service worker, which installs
// and takes over at once (skipWaiting + clients.claim) with a fresh shell cache. Hashed assets keep their cache.
const BUILD = '__VIBEM_WEB_BUILD__';
const SHELL = `vibem-shell-${BUILD}`;
const ASSETS = 'vibem-assets-v2';
const ASSETS_MAX = 120;
const SHARE = 'vibem-share';
// The most files a message can ever take (`ATTACHMENT_MAX_FILES`, the top of `attachments.max_files`; sw.test.ts keeps
// them equal). The sheet applies the configured limit; what is cut here is counted in `left_out` (VM-2717).
const SHARE_MAX_FILES = 20;
const SHARE_TTL_MS = 24 * 60 * 60 * 1000;
const PRECACHE = ['/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('vibem-') && k !== SHELL && k !== ASSETS && k !== SHARE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function trim(cache, max) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(k);
}

async function navigation(request) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(request);
    if (res.ok && (res.headers.get('content-type') ?? '').startsWith('text/html')) await cache.put('/', res.clone());
    return res;
  } catch {
    return (await cache.match('/')) ?? Response.error();
  }
}

async function asset(request) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) {
    await cache.put(request, res.clone());
    void trim(cache, ASSETS_MAX);
  }
  return res;
}

async function staticFile(request) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(request);
  const fresh = fetch(request)
    .then(async (res) => {
      if (res.ok) await cache.put(request, res.clone());
      return res;
    })
    .catch(() => undefined);
  const res = hit ?? (await fresh);
  if (!res) throw new Error('static file unreachable');
  return res;
}

const formText = (form, name) => {
  const v = form.get(name);
  return typeof v === 'string' ? v.slice(0, 20000) : '';
};

async function pruneShares(cache, now) {
  for (const req of await cache.keys()) {
    const id = new URL(req.url).pathname.split('/')[2] || '';
    const at = parseInt(id.split('-')[0], 36);
    if (!(now - at < SHARE_TTL_MS)) await cache.delete(req);
  }
}

async function share(request) {
  const back = (q) => Response.redirect(new URL(`/share?${q}`, self.location.origin).href, 303);
  try {
    const form = await request.formData();
    const cache = await caches.open(SHARE);
    const now = Date.now();
    await pruneShares(cache, now);
    const id = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const sent = form.getAll('files').filter((f) => typeof f !== 'string');
    // A form without a file still sends one nameless empty part: nothing was left out then.
    const empty = sent.filter((f) => f.size === 0 && f.name).length;
    const filled = sent.filter((f) => f.size > 0);
    const files = filled.slice(0, SHARE_MAX_FILES);
    await Promise.all(
      files.map((f, i) =>
        cache.put(
          `/__share/${id}/${i}`,
          new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }),
        ),
      ),
    );
    const meta = {
      title: formText(form, 'title'),
      text: formText(form, 'text'),
      url: formText(form, 'url'),
      files: files.map((f) => ({ name: f.name || '', type: f.type || '' })),
      left_out: { over: filled.length - files.length, empty },
    };
    await cache.put(
      `/__share/${id}`,
      new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }),
    );
    return back(`id=${id}`);
  } catch {
    return back('failed=1');
  }
}

/** Static files the worker caches outside `/assets/`: a file name with one of these extensions. */
const STATIC_FILE = /\.(?:svg|png|ico|webp|jpe?g|gif|woff2?|ttf|otf|webmanifest|json|txt|css|js)$/i;

/**
 * How the worker answers a request (VM-2177): `share`, `navigation`, `asset`, `static`, or null = not at all (the
 * browser fetches it from the network as if there were no worker). Only same-origin GETs of the app shell, the hashed
 * bundles and static files are answered; never `/api/*`, the worker itself, app paths fetched as data, or requests the
 * browser must serve itself (`only-if-cached`, ranges).
 */
function route(request) {
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (request.method === 'POST' && url.pathname === '/share') return 'share';
  if (request.method !== 'GET') return null;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return null;
  if (request.cache === 'only-if-cached' || request.headers.has('range')) return null;
  if (request.mode === 'navigate') return 'navigation';
  if (url.pathname.startsWith('/assets/')) return 'asset';
  if (STATIC_FILE.test(url.pathname)) return 'static';
  return null;
}

const HANDLERS = { share, navigation, asset, static: staticFile };

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const kind = route(request);
  if (!kind) return;
  // The share target reads the body: nothing to fall back to. Every other answer falls back to the network.
  if (kind === 'share') return event.respondWith(share(request));
  event.respondWith(HANDLERS[kind](request).catch(() => fetch(request)));
});

self.addEventListener('push', (event) => {
  let data;
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'VibeMachine', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'VibeMachine', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      requireInteraction: data.urgency === 'high',
      icon: '/icons/icon-192.png',
      badge: '/icons/maskable-192.png',
      data: { url: data.url || '/', actions: Array.isArray(data.actions) ? data.actions : [] },
      ...(Array.isArray(data.actions) && data.actions.length
        ? { actions: data.actions.map((a) => ({ action: a.action, title: a.title })) }
        : {}),
    }),
  );
});

async function answer(notification, button) {
  let message;
  try {
    const res = await fetch(new URL(button.url, self.location.origin).href, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    message = body.message || (res.ok ? 'Answered.' : `Failed (${res.status}).`);
  } catch {
    message = 'VibeMachine is unreachable — answer in the app.';
  }
  await self.registration.showNotification(notification.title, {
    body: message,
    tag: notification.tag || undefined,
    icon: '/icons/icon-192.png',
    badge: '/icons/maskable-192.png',
    data: { url: notification.data?.url || '/', actions: [] },
  });
}

function routed(client, url) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1000);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    try {
      client.postMessage({ type: 'vibem:navigate', url }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const button = event.action && (event.notification.data?.actions || []).find((a) => a.action === event.action);
  if (button) return event.waitUntil(answer(event.notification, button));
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      const open = list.find((c) => new URL(c.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        // The running app routes there itself, without a reload (task VM-935: the inbox opens the card in its
        // group); a window that does not answer within a second (an old build, a page without the app) is navigated.
        if (await routed(open, target)) return;
        return open.navigate(target);
      }
      return self.clients.openWindow(target);
    }),
  );
});
