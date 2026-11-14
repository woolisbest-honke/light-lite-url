// A bare-mux transport for a plain HTTP Bare server (Bare v3).
//
// Ultraviolet v3 always goes through bare-mux, so a Bare endpoint is no longer a
// `bare:` entry in uv.config.js — it is a transport. This module is what
// `connection.setTransport('/bare-transport.js', [{ bare: url }])` loads inside
// the bare-mux SharedWorker. Wisp deployments use the libcurl transport in
// app.js instead; this one is for a self-hosted server (or any BARE_URL).
//
// The client is imported lazily so this module can also be loaded in Node tests,
// where `/bare-client/index.js` does not exist.
export function createBareHttpTransport(loadClient = () => import('/bare-client/index.js')) {
  // MessagePort can only carry a ReadableStream where the browser supports
  // transferring it; otherwise the body has to be buffered.
  let transferableStreams;
  function canTransferStreams() {
    if (transferableStreams !== undefined) return transferableStreams;
    try {
      const channel = new MessageChannel();
      channel.port1.postMessage(new ReadableStream(), [new ReadableStream()]);
      transferableStreams = true;
    } catch {
      transferableStreams = false;
    }
    return transferableStreams;
  }

  function toHeaderRecord(headers = {}) {
    if (headers instanceof Headers) return Object.fromEntries(headers.entries());
    if (Array.isArray(headers)) {
      const out = {};
      for (const entry of headers) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const name = String(entry[0]).toLowerCase();
        const value = String(entry[1]);
        out[name] = Object.hasOwn(out, name) ? [].concat(out[name], value) : value;
      }
      return out;
    }
    const out = {};
    for (const [name, value] of Object.entries(headers)) {
      out[name.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
    }
    return out;
  }

  return class BareHttpTransport {
    constructor(options = {}) {
      this.options = options;
      this.loadClient = loadClient;
      this.ready = false;
      this.initPromise = null;
      this.client = null;
    }

    async init() {
      if (this.ready) return;
      if (this.initPromise) return this.initPromise;
      if (!this.options.bare) throw new Error('A Bare server URL is required to initialize this transport.');

      this.initPromise = (async () => {
        // Fetching the manifest up front does two things: it proves the server
        // answers, and it leaves the client ready for createWebSocket(), which
        // refuses to run before the manifest is known.
        const bareClient = await this.loadClient();
        this.client = await bareClient.createBareClient(this.options.bare);
        this.ready = true;
      })();

      try {
        await this.initPromise;
      } catch (error) {
        this.initPromise = null;
        throw error;
      }
    }

    async request(remote, method, body, headers, signal) {
      await this.init();
      // bare-mux hands the body over as a transferred ReadableStream. Chrome's
      // fetch() rejects such a body from a SharedWorker ("Failed to fetch", or
      // "duplex member must be specified"), so buffer it first; request bodies
      // are small compared to the range-fetched media this transport streams.
      if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
        body = await new Response(body).arrayBuffer();
      }
      const response = await this.client.fetch(remote.href, {
        method,
        body: body ?? undefined,
        headers: toHeaderRecord(headers),
        signal: signal ?? undefined,
        redirect: 'manual',
      });

      return {
        body: canTransferStreams() && response.body ? response.body : await response.arrayBuffer(),
        headers: response.rawHeaders ?? toHeaderRecord(response.headers),
        status: response.status,
        statusText: response.statusText || '',
      };
    }

    connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
      let socket;
      try {
        if (!this.ready) throw new Error('The Bare transport is not initialized.');
        socket = this.client.createWebSocket(url.href, protocols, { headers: toHeaderRecord(requestHeaders) });
        socket.binaryType = 'arraybuffer';
        socket.addEventListener('open', () => onopen(socket.protocol || ''));
        socket.addEventListener('message', (event) => onmessage(event.data));
        socket.addEventListener('close', (event) => onclose(event.code || 1000, event.reason || ''));
        socket.addEventListener('error', () => onerror('Bare WebSocket connection failed.'));
      } catch (error) {
        queueMicrotask(() => onerror(error instanceof Error ? error.message : String(error)));
      }

      return [(data) => socket?.send(data), () => socket?.close()];
    }

    meta() {
      return {};
    }
  };
}

export default createBareHttpTransport();
