/*global UVServiceWorker,__uv$config*/
/*
 * Service worker entry (Ultraviolet v3).
 *
 * v3 does not carry a Bare endpoint in its config. Every request that belongs to
 * the proxy is handed to bare-mux, whose SharedWorker holds the transport the
 * page installed — Wisp + libcurl, or an HTTP Bare server. So all this file has
 * to decide is which requests belong to the proxy.
 */
importScripts('/uv/uv.bundle.js');
importScripts('/uv/uv.config.js');
importScripts(__uv$config.sw || '/uv/uv.sw.js');

const uv = new UVServiceWorker();

async function handleRequest(event) {
  if (uv.route(event)) return await uv.fetch(event);
  return await fetch(event.request);
}

self.addEventListener('fetch', (event) => {
  event.respondWith(handleRequest(event));
});
