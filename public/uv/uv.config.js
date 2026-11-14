/*global Ultraviolet*/
// Ultraviolet v3 has no `bare` endpoint here: the worker asks bare-mux for
// whatever transport the page installed (Wisp + libcurl, or an HTTP Bare
// server). See public/app.js for how the transport is chosen.
self.__uv$config = {
  prefix: '/uv/service/',
  encodeUrl: Ultraviolet.codec.xor.encode,
  decodeUrl: Ultraviolet.codec.xor.decode,
  handler: '/uv/uv.handler.js',
  client: '/uv/uv.client.js',
  bundle: '/uv/uv.bundle.js',
  config: '/uv/uv.config.js',
  sw: '/uv/uv.sw.js',
};

// UV dispatches WebSocket events as `onopen(event)` on an internal record, so
// handlers see the record as `this`. Sites like slither.io call `this.close()`
// inside onopen and crash. Bind handlers to the emulated socket instead.
// This file runs after uv.client.js and before uv.handler.js on every proxied
// page, which makes it a safe place to wrap the client.
(function patchWebSocketHandlers(UVClient) {
  if (!UVClient || UVClient.__lightUrlPatched) return;

  class PatchedUVClient extends UVClient {
    constructor(...args) {
      super(...args);
      const ws = this.websocket;
      if (!ws || typeof ws.overrideWebSocket !== 'function') return;
      const original = ws.overrideWebSocket;
      ws.overrideWebSocket = function overrideWebSocket(transport) {
        const result = original.call(this, transport);
        for (const type of ['open', 'message', 'close', 'error']) {
          const sockets = this.socketmap;
          this.ctx.overrideDescriptor(this.wsProto, `on${type}`, {
            get: (target, socket) => sockets.get(socket)?.[`on${type}`],
            set: (target, socket, args) => {
              const record = sockets.get(socket);
              if (!record) return;
              record[`on${type}`] = typeof args[0] === 'function' ? args[0].bind(socket) : args[0];
            },
          });
        }
        return result;
      };
    }
  }
  PatchedUVClient.__lightUrlPatched = true;
  self.UVClient = PatchedUVClient;
})(self.UVClient);
