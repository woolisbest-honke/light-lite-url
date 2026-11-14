/*global UVServiceWorker,__uv$config*/
/*
 * Service worker entry (Ultraviolet v3).
 *
 * v3 does not carry a Bare endpoint in its config. Every request that belongs to
 * the proxy is handed to bare-mux, whose SharedWorker holds the transport the
 * page installed — Wisp + libcurl, or an HTTP Bare server. So all this file has
 * to decide is which requests belong to the proxy.
 *
 * An HTTP Bare endpoint is handled here directly instead of through bare-mux:
 * the bare-mux path borrows a MessagePort from an open window, so it stalls
 * whenever the app page is gone, and media (Range) requests through the
 * SharedWorker were hanging as well. Wisp stays on bare-mux.
 */
importScripts('/uv/uv.bundle.js');
importScripts('/uv/uv.config.js');
importScripts(__uv$config.sw || '/uv/uv.sw.js');
importScripts('/uv/direct-bare.js');

const CONFIG_KEY = 'transport';

// --- Transport selection ---

let direct = null;
let swBareMux = null;

function applyTransportConfig(config) {
  direct =
    config && config.kind === 'bare' && config.endpoint
      ? self.LightUrlBare.createDirectBare(config.endpoint)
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
swBareMux = uv.bareClient;
uv.bareClient = {
  fetch(url, init) {
    return direct ? direct.fetch(url, init) : swBareMux.fetch(url, init);
  },
  createWebSocket(...args) {
    return swBareMux.createWebSocket(...args);
  },
};

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'light-url-transport') return;
  applyTransportConfig(event.data);
  void writeTransportConfig(event.data);
  event.ports?.[0]?.postMessage({ ok: true });
});

void readTransportConfig().then(applyTransportConfig);

// --- Routing ---

async function handleRequest(event) {
  if (uv.route(event)) return await uv.fetch(event);
  return await fetch(event.request);
}

self.addEventListener('fetch', (event) => {
  event.respondWith(handleRequest(event));
});
