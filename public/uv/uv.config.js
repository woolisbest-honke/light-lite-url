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
