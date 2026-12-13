/*global UVServiceWorker,__uv$config*/
/*
 * Service worker entry (Ultraviolet v3, lite build).
 *
 * Every proxied request is answered by an HTTP Bare v3 server directly from
 * this worker. There is no bare-mux SharedWorker and no Wisp transport, so the
 * worker does not depend on an open page to keep a connection alive.
 */
importScripts('/uv/uv.bundle.js');
importScripts('/uv/uv.config.js');
importScripts(__uv$config.sw || '/uv/uv.sw.js');
importScripts('/uv/direct-bare.js');

const CONFIG_KEY = 'transport';

let direct = null;

function applyTransportConfig(config) {
  direct =
    config && config.kind === 'bare' && config.endpoint
      ? self.LightUrlBare.createDirectBare(config.endpoint, { maxBytes: config.maxBytes })
      : null;
}

function openConfigDb() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('light-url-sw', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function readTransportConfig() {
  try {
    const db = await openConfigDb();
    return await new Promise((resolve) => {
      const request = db.transaction('kv', 'readonly').objectStore('kv').get(CONFIG_KEY);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function writeTransportConfig(config) {
  try {
    const db = await openConfigDb();
    db.transaction('kv', 'readwrite').objectStore('kv').put(config, CONFIG_KEY);
  } catch {
    // Persistence is only a convenience when a proxied tab is restored.
  }
}

const uv = new UVServiceWorker();

// This build has no transport that can carry a WebSocket upgrade. Fail fast so
// a site sees `error`/`close` instead of a socket that never connects.
class UnsupportedWebSocket extends EventTarget {
  constructor(url) {
    super();
    this.url = String(url);
    this.protocol = '';
    this.readyState = 3;
    this.binaryType = 'arraybuffer';
    queueMicrotask(() => {
      this.dispatchEvent(new Event('error'));
      this.dispatchEvent(
        new CloseEvent('close', {
          code: 1006,
          reason: 'WebSocket is not supported in this build.',
          wasClean: false,
        }),
      );
    });
  }

  send() {}
  close() {}
}

uv.bareClient = {
  fetch(url, init) {
    if (!direct) return Promise.reject(new Error('The Bare endpoint is not configured.'));
    return direct.fetch(url, init);
  },
  // Kept for Ultraviolet's client, which expects this shape synchronously.
  createWebSocket(url) {
    return new UnsupportedWebSocket(url);
  },
};

// A restored proxied tab can issue requests before the page has posted its
// transport again, so the handler waits for the stored config once.
const configReady = readTransportConfig().then(applyTransportConfig);

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'light-url-transport') return;
  applyTransportConfig(event.data);
  void writeTransportConfig(event.data);
  event.ports?.[0]?.postMessage({ ok: true });
});

// --- Routing ---

function decodeSource(requestUrl) {
  const prefix = location.origin + (__uv$config.prefix || '/uv/service/');
  if (!requestUrl.startsWith(prefix)) return null;
  try {
    return new URL(__uv$config.decodeUrl(requestUrl.slice(prefix.length)));
  } catch {
    return null;
  }
}

function directRedirect(url) {
  return new Response(null, {
    status: 307,
    statusText: 'Temporary Redirect',
    headers: { location: url.toString(), 'cache-control': 'no-store' },
  });
}

// Media CDNs are embedded directly when the browser is loading a media element
// (<video>/<audio> need no CORS); MSE fetches (YouTube SABR) stay proxied
// because googlevideo does not answer their CORS preflight. Responses that were
// too large to proxy come back as a marked redirect (UV would re-proxy a plain
// Location). Both are answered here, before uv.fetch.
function directResponse(event) {
  if (!direct?.shouldBypassUrl) return null;
  const source = decodeSource(event.request.url);
  if (!source) return null;
  if (source.hash === `#${self.LightUrlBare.BYPASS_MARK}`) {
    const clean = new URL(source.toString());
    clean.hash = '';
    return directRedirect(clean);
  }
  const destination = event.request.destination;
  if (direct.shouldBypassUrl(source) && (destination === 'video' || destination === 'audio')) {
    return directRedirect(source);
  }
  return null;
}

function unavailableResponse(event) {
  if (event.request.destination === 'document' || event.request.destination === 'iframe') {
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>Bare 未設定</title>' +
        '<body style="font-family:system-ui;padding:3rem;text-align:center">' +
        '<h1>接続先がありません</h1><p>Light-URL の設定 → 接続 で Bare サーバーを指定してください。</p>',
      {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      },
    );
  }
  return new Response(null, { status: 503, statusText: 'Bare endpoint not configured' });
}

async function handleRequest(event) {
  await configReady;

  if (!uv.route(event)) {
    return await fetch(event.request);
  }

  const redirect = directResponse(event);
  if (redirect) return redirect;
  if (!direct) return unavailableResponse(event);
  return await uv.fetch(event);
}

self.addEventListener('fetch', (event) => {
  event.respondWith(handleRequest(event));
});
