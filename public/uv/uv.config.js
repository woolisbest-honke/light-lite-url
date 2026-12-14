/*global Ultraviolet*/
// Ultraviolet v3 has no `bare` endpoint in this config: the service worker
// answers proxied requests with its own Bare v3 client (public/uv/direct-bare.js).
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

// The bundled Ultraviolet.BareClient is bare-mux: constructing it without a
// bare-mux worker path throws, and uv.handler.js rethrows before installing any
// page hooks. The service worker answers requests itself, so replace the class
// with a stub that builds synchronously and fails WebSockets fast.
(function patchBareClient(UV) {
  if (!UV || UV.__lightUrlBareClient) return;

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

  class DirectBareClient {
    createWebSocket(url) {
      return new UnsupportedWebSocket(url);
    }
    fetch() {
      return Promise.reject(new Error('Proxied requests are answered by the service worker.'));
    }
  }
  DirectBareClient.__lightUrlBareClient = true;
  UV.BareClient = DirectBareClient;
})(self.Ultraviolet);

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
