/*
 * Direct Bare v3 client, used by the service worker (sw.js) when the chosen
 * transport is an HTTP Bare endpoint.
 *
 * UV's bare-mux path borrows a MessagePort from an open window, so it stalls as
 * soon as the app page is gone, and media (Range) requests through the backing
 * SharedWorker hang. This client performs the bare v3 request in the service
 * worker itself. It mirrors @tomphttp/bare-client: Host is supplied by the
 * client, oversized headers are split into x-bare-headers-N chunks, and
 * redirects are followed according to the request's redirect mode.
 *
 * This file is a classic script so the service worker can importScripts() it.
 */
(function (root) {
  const NULL_BODY_STATUS = [101, 204, 205, 304];
  const REDIRECT_STATUS = [301, 302, 303, 307, 308];
  const MAX_REDIRECTS = 20;
  const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
  const DEFAULT_BYPASS_HOSTS = ['googlevideo.com'];

  function joinBareHeaders(headers) {
    const output = new Headers(headers);
    const prefix = 'x-bare-headers';
    if (!headers.has(`${prefix}-0`)) return output;

    const joined = [];
    for (const [header, value] of headers) {
      if (!header.startsWith(`${prefix}-`) || !value.startsWith(';')) continue;
      joined[Number.parseInt(header.slice(prefix.length + 1), 10)] = value.slice(1);
      output.delete(header);
    }
    output.set(prefix, joined.join(''));
    return output;
  }

  // Large media is not tunneled through the proxy: the browser is told to fetch
  // the origin URL itself. Only element-loadable media (video, audio, image) is
  // diverted; HTML, scripts, JSON, and fonts stay proxied so rewritten URLs and
  // CORS keep working. maxBytes <= 0 proxies everything.
  //
  // UV rewrites a Location header into a proxied URL again, so size-based
  // redirects carry BYPASS_MARK in the fragment; the service worker recognises
  // the decoded marker and answers with a plain redirect to the clean URL.
  const BYPASS_MARK = '__light_direct';
  const BYPASS_TYPES = /^(video|audio|image)\//;

  function isBypassHost(host, bypassHosts) {
    return bypassHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  function shouldBypass(headersRecord, maxBytes) {
    if (!(maxBytes > 0)) return false;
    const headers = new Headers(headersRecord);
    const type = (headers.get('content-type') || '').toLowerCase();
    if (!BYPASS_TYPES.test(type)) return false;
    const length = Number(headers.get('content-length'));
    return Number.isFinite(length) && length >= maxBytes;
  }

  function bypassResponse(url, { mark = false } = {}) {
    const location = new URL(url.toString());
    if (mark) location.hash = BYPASS_MARK;
    const headers = { location: location.toString(), 'cache-control': 'no-store' };
    const response = new Response(null, { status: 307, statusText: 'Temporary Redirect', headers });
    response.rawHeaders = headers;
    response.finalURL = url.toString();
    return response;
  }

  function createDirectBare(
    endpoint,
    { fetchImpl = (...args) => fetch(...args), maxBytes = DEFAULT_MAX_BYTES, bypassHosts = DEFAULT_BYPASS_HOSTS } = {},
  ) {
    const base = new URL('./v3/', endpoint);
    let cacheKey = 0;

    async function requestOnce(url, method, body, requestHeaders, redirect, signal, depth) {
      // bare-server-node sends the upstream request with setHost:false, so the
      // client has to supply Host itself (servers reject requests without it).
      const outgoing = { ...requestHeaders };
      if ('host' in outgoing) outgoing.host = url.host;
      else outgoing.Host = url.host;

      const outer = await fetchImpl(new URL(`?cache=${(cacheKey += 1)}`, base), {
        method,
        headers: new Headers({ 'x-bare-url': url.toString(), 'x-bare-headers': JSON.stringify(outgoing) }),
        body: body ?? undefined,
        redirect: 'manual',
        credentials: 'omit',
        signal: signal ?? undefined,
      });

      if (!outer.ok) throw new Error(`Bare server responded with HTTP ${outer.status}.`);

      const outerHeaders = joinBareHeaders(outer.headers);
      let status = outer.status;
      let statusText = outer.statusText || '';
      let headersRecord = {};
      const bareStatus = outerHeaders.get('x-bare-status');
      if (bareStatus !== null) status = Number.parseInt(bareStatus, 10);
      const bareStatusText = outerHeaders.get('x-bare-status-text');
      if (bareStatusText !== null) statusText = bareStatusText;
      const bareHeaders = outerHeaders.get('x-bare-headers');
      if (bareHeaders !== null) headersRecord = JSON.parse(bareHeaders);

      if (REDIRECT_STATUS.includes(status) && redirect !== 'manual') {
        outer.body?.cancel?.();
        if (redirect === 'error') throw new TypeError('Failed to fetch');
        const location = new Headers(headersRecord).get('location');
        if (!location || depth >= MAX_REDIRECTS) throw new TypeError('Failed to fetch');
        return requestOnce(new URL(location, url), method, body, requestHeaders, redirect, signal, depth + 1);
      }

      if (shouldBypass(headersRecord, maxBytes)) {
        outer.body?.cancel?.();
        return bypassResponse(url, { mark: true });
      }

      const response = new Response(NULL_BODY_STATUS.includes(status) ? undefined : outer.body, {
        status,
        statusText,
        headers: new Headers(headersRecord),
      });
      response.rawHeaders = headersRecord;
      response.finalURL = url.toString();
      return response;
    }

    return {
      // The same shape as bare-mux's BareClient.fetch, which uv.sw.js expects.
      fetch(url, init = {}) {
        const request = new Request(url, init);
        if (request.url.startsWith('blob:')) return fetchImpl(request);

        const inputHeaders = init.headers || {};
        const headers = inputHeaders instanceof Headers ? Object.fromEntries(inputHeaders) : inputHeaders;
        return requestOnce(
          new URL(request.url),
          init.method || request.method,
          init.body ?? undefined,
          headers,
          init.redirect || request.redirect,
          init.signal,
          0,
        );
      },
      // The service worker checks this before uv.fetch so media CDNs are
      // redirected instead of streamed through the proxy.
      shouldBypassUrl(url) {
        return maxBytes > 0 && isBypassHost(new URL(url).hostname, bypassHosts);
      },
    };
  }

  root.LightUrlBare = { createDirectBare, joinBareHeaders, shouldBypass, isBypassHost, BYPASS_MARK };
})(typeof self !== 'undefined' ? self : globalThis);
