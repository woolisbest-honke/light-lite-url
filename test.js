import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import {
  buildStatic,
  createLogger,
  createServer,
  DEPLOYMENT_SELF_HOSTED,
  DEPLOYMENT_STATIC,
  describeTarget,
  hashDirectory,
  installHeaderSanitizer,
  isNetworkError,
  loadConfig,
  normalizeDeployTag,
  resolveDeployTag,
  sanitizeHeaderValue,
  sanitizeHeaders,
  tagAssetUrl,
  tagFromSecret,
  tagServiceWorkerSource,
  tagUvConfigSource,
} from './index.js';
import {
  applyTheme,
  buildProxiedUrl,
  codec,
  createSettingsStore,
  createToaster,
  DEFAULT_SETTINGS,
  initOmnibox,
  initSettingsPanel,
  initTheme,
  normalizeBareUrl,
  registerServiceWorker,
  resolveBareEndpoint,
  resolveTarget,
  resolveTheme,
  sanitizeSettings,
  SEARCH_ENGINES,
  shouldAutoOpenSettings,
  STORAGE_KEY,
  UV_PREFIX,
  verifyBareEndpoint,
} from './public/app.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const distDir = path.join(here, 'dist');
const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const uvConfigSource = fs.readFileSync(path.join(publicDir, 'uv', 'uv.config.js'), 'utf8');

function makeMemoryStorage() {
  const data = new Map();
  return {
    get length() {
      return data.size;
    },
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
  };
}

function withEnv(vars, fn) {
  const previous = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// --- Deployment cache tags ---

describe('deploy tag', () => {
  test('accepts only URL-safe tags', () => {
    assert.equal(normalizeDeployTag('abc123'), 'abc123');
    assert.equal(normalizeDeployTag('  v2-rc_1  '), 'v2-rc_1');
    assert.equal(normalizeDeployTag(''), null);
    assert.equal(normalizeDeployTag('has space'), null);
    assert.equal(normalizeDeployTag('<script>'), null);
    assert.equal(normalizeDeployTag('x'.repeat(33)), null);
    assert.equal(normalizeDeployTag(42), null);
    assert.equal(normalizeDeployTag(undefined), null);
  });

  test('derives a stable tag from a secret', () => {
    assert.equal(tagFromSecret('shared-secret'), tagFromSecret('shared-secret'));
    assert.match(tagFromSecret('shared-secret'), /^[0-9a-f]{7}$/);
    assert.equal(tagFromSecret(''), null);
    assert.equal(tagFromSecret(undefined), null);
  });

  test('prefers DEPLOY_TAG, then DEPLOY_SECRET, then the uv directory hash', () => {
    const uvDir = path.join(publicDir, 'uv');
    const dirTag = hashDirectory(uvDir);
    assert.match(dirTag, /^[0-9a-f]{7}$/);
    assert.equal(resolveDeployTag({ env: {}, uvDir }), dirTag);
    assert.equal(resolveDeployTag({ env: { DEPLOY_SECRET: 's' }, uvDir }), tagFromSecret('s'));
    assert.equal(resolveDeployTag({ env: { DEPLOY_TAG: 'fixed', DEPLOY_SECRET: 's' }, uvDir }), 'fixed');
  });

  test('tags only local asset URLs', () => {
    assert.equal(tagAssetUrl('/app.js', 'abc'), '/app.js?v=abc');
    assert.equal(tagAssetUrl('/app.js?x=1', 'abc'), '/app.js?x=1&v=abc');
    assert.equal(tagAssetUrl('/app.js?v=old', 'abc'), '/app.js?v=old');
    assert.equal(tagAssetUrl('https://cdn.test/app.js', 'abc'), 'https://cdn.test/app.js');
    assert.equal(tagAssetUrl('/app.js', null), '/app.js');
    assert.equal(tagAssetUrl('/app.js', 'bad tag'), '/app.js');
  });

  test('rewrites the UV config and service worker imports', () => {
    const uv = tagUvConfigSource(uvConfigSource, 'abc');
    assert.match(uv, /handler: '\/uv\/uv\.handler\.js\?v=abc'/);
    assert.match(uv, /sw: '\/uv\/uv\.sw\.js\?v=abc'/);

    const sw = tagServiceWorkerSource(
      "importScripts('/uv/uv.bundle.js');\nimportScripts('/uv/direct-bare.js');",
      'abc',
    );
    assert.match(sw, /'\/uv\/uv\.bundle\.js\?v=abc'/);
    assert.match(sw, /'\/uv\/direct-bare\.js\?v=abc'/);
  });
});

// --- Config ---

describe('config', () => {
  test('defaults are the self-hosted lite profile', () => {
    const config = loadConfig({});
    assert.equal(config.port, 8080);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.bareEnabled, true);
    assert.equal(config.barePrefix, '/bare/');
    assert.equal(config.bareBlockLocal, true);
    assert.equal(config.proxyMaxBytes, 10 * 1024 * 1024);
    assert.equal(config.corsOrigin, '*');
    assert.equal(config.compress, true);
    assert.match(config.deployTag, /^[0-9a-f]{7}$/);
    assert.equal('wispEnabled' in config, false);
    assert.equal('wispUrl' in config, false);
  });

  test('validates bare and proxy settings', () => {
    assert.equal(loadConfig({ BARE_ENABLED: 'false' }).bareEnabled, false);
    assert.equal(loadConfig({ BARE_BLOCK_LOCAL: '0' }).bareBlockLocal, false);
    assert.equal(loadConfig({ PROXY_MAX_BYTES: '0' }).proxyMaxBytes, 0);
    assert.equal(loadConfig({ PROXY_MAX_BYTES: '-1' }).proxyMaxBytes, 10 * 1024 * 1024);
    assert.equal(loadConfig({ PROXY_MAX_BYTES: 'nope' }).proxyMaxBytes, 10 * 1024 * 1024);
    assert.equal(loadConfig({ BARE_PREFIX: '../evil/' }).barePrefix, '/bare/');
    assert.equal(loadConfig({ BARE_PREFIX: '/x-bare/' }).barePrefix, '/x-bare/');
  });
});

// --- Static build ---

describe('static build', () => {
  before(() => {
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  after(() => {
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  test('publishes only the lite frontend and an absolute BARE_URL', () => {
    const result = withEnv({ BARE_URL: 'https://bare.example.test/bare/', BARE_ENABLED: 'true' }, () => buildStatic());
    assert.equal(result, undefined);

    for (const file of [
      'index.html',
      'app.js',
      'uv/sw.js',
      'uv/direct-bare.js',
      'uv/uv.bundle.js',
      'api/config.json',
    ]) {
      assert.ok(fs.existsSync(path.join(distDir, file)), `${file} should be published`);
    }
    for (const dir of ['baremux', 'libcurl', 'wisp-client', 'bare-client']) {
      assert.equal(fs.existsSync(path.join(distDir, dir)), false, `${dir}/ must not be published`);
    }

    const config = JSON.parse(fs.readFileSync(path.join(distDir, 'api/config.json'), 'utf8'));
    assert.equal(config.deployment, DEPLOYMENT_STATIC);
    assert.equal(config.bareEnabled, true);
    assert.equal(config.barePrefix, '/bare/');
    assert.equal(config.bareUrl, 'https://bare.example.test/bare/');
    assert.equal(config.proxyMaxBytes, 10 * 1024 * 1024);
    assert.equal('wispUrl' in config, false);
    assert.equal('wispRelays' in config, false);

    const sw = fs.readFileSync(path.join(distDir, 'uv', 'sw.js'), 'utf8');
    const uvConfig = fs.readFileSync(path.join(distDir, 'uv', 'uv.config.js'), 'utf8');
    assert.match(sw, /\?v=[0-9a-f]{7}/);
    assert.match(uvConfig, /\?v=[0-9a-f]{7}/);
  });

  test('keeps a same-origin prefix but warns when no BARE_URL is set', () => {
    const warnings = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (message) => warnings.push(String(message));
    console.log = () => {};
    try {
      withEnv({ BARE_URL: undefined }, () => buildStatic());
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }

    const config = JSON.parse(fs.readFileSync(path.join(distDir, 'api/config.json'), 'utf8'));
    assert.equal(config.bareUrl, '/bare/');
    assert.ok(warnings.some((line) => line.includes('no Bare server of its own')));
  });

  test('rejects an external http:// or malformed BARE_URL', () => {
    assert.throws(() => withEnv({ BARE_URL: 'http://bare.example/bare/' }, () => buildStatic()), /https:\/\//);
    assert.throws(() => withEnv({ BARE_URL: 'not a url' }, () => buildStatic()), /BARE_URL/);
  });

  test('the CLI writes the same output', () => {
    const result = spawnSync(process.execPath, ['index.js', '--build-static'], {
      cwd: here,
      env: { ...process.env, BARE_URL: 'https://bare.example.test/bare/' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Static frontend built/);
    assert.ok(fs.existsSync(path.join(distDir, 'uv', 'sw.js')));
  });
});

// --- Server helpers ---

function listen(server) {
  return new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, () => resolve(server.address().port)));
}

async function startApplication(env = {}) {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    LOG_LEVEL: 'silent',
    BARE_BLOCK_LOCAL: 'false',
    ...env,
  });
  const logger = createLogger('silent');
  const server = createServer({ config, logger, installCrashGuards: false });
  await listen(server);
  return { server, config, base: `http://127.0.0.1:${server.address().port}` };
}

function bareFetch(base, target, { method = 'GET', headers = {} } = {}) {
  const bareHeaders = { Host: new URL(target).host, ...headers };
  return fetch(new URL('v3/?cache=1', `${base}/bare/`), {
    method,
    headers: new Headers({
      'x-bare-url': target,
      'x-bare-headers': JSON.stringify(bareHeaders),
    }),
  });
}

function bareFetchRaw(base, target, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL('v3/?cache=1', `${base}/bare/`);
    const request = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        // Node's fetch defaults to a 16 KiB header limit; Bare forwards the
        // upstream headers as one large x-bare-headers field.
        maxHeaderSize: 256 * 1024,
        headers: {
          'x-bare-url': target,
          'x-bare-headers': JSON.stringify({ Host: new URL(target).host, ...headers }),
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end();
  });
}

// --- HTTP application and Bare ---

describe('http server', () => {
  let server;
  let base;
  let upstream;
  let upstreamBase;
  const sockets = new Set();

  before(async () => {
    upstream = http.createServer((req, res) => {
      if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'yes' });
        res.end('hello from destination');
        return;
      }
      if (req.url === '/bigheaders') {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-huge': 'h'.repeat(32 * 1024) });
        res.end('large headers are fine');
        return;
      }
      if (req.url === '/stuck') {
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    });
    upstream.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    upstreamBase = `http://127.0.0.1:${await listen(upstream)}`;
    ({ server, base } = await startApplication({ PROXY_STUCK_TIMEOUT: '1' }));
  });

  after(async () => {
    await server.shutdown();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  });

  test('serves the lite frontend', async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-cache/);
    const html = await response.text();
    assert.match(html, /id="omnibox-form"/);
    assert.match(html, /src="\/app\.js"/);
    assert.doesNotMatch(html, /wisp|libcurl|baremux|cloak/i);
  });

  test('serves /settings with the same page', async () => {
    const response = await fetch(`${base}/settings`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /id="settings-sheet"/);
  });

  test('reports health without a Wisp server', async () => {
    const response = await fetch(`${base}/healthz`);
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.deployment, DEPLOYMENT_SELF_HOSTED);
    assert.deepEqual(health.bareServer, { enabled: true, prefix: '/bare/' });
    assert.equal('wispServer' in health, false);
  });

  test('advertises the Bare endpoint and proxy limit', async () => {
    const response = await fetch(`${base}/api/config`);
    const config = await response.json();
    assert.equal(config.name, 'Light-URL');
    assert.equal(config.version, '3.0.0');
    assert.equal(config.barePrefix, '/bare/');
    assert.equal(config.bareEnabled, true);
    assert.equal(config.proxyMaxBytes, 10 * 1024 * 1024);
    assert.equal('wispPrefix' in config, false);
    assert.equal('wispRelays' in config, false);
  });

  test('applies security headers', async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  });

  test('returns 404 for removed transport assets and unknown paths', async () => {
    for (const asset of ['/libcurl/libcurl.wasm', '/baremux/index.mjs', '/wisp-client/wisp-client.mjs', '/wisp/']) {
      const response = await fetch(`${base}${asset}`);
      assert.equal(response.status, 404, asset);
    }
    const api = await fetch(`${base}/api/nope`);
    assert.equal(api.status, 404);
    assert.match(api.headers.get('content-type'), /application\/json/);
  });

  test('mounts a Bare v3 manifest', async () => {
    const response = await fetch(`${base}/bare/`);
    assert.equal(response.status, 200);
    const manifest = await response.json();
    assert.ok(manifest.versions.includes('v3'));
  });

  test('proxies a destination through Bare', async () => {
    const response = await bareFetch(base, `${upstreamBase}/plain`);
    assert.equal(response.status, 200);
    const bareHeaders = JSON.parse(response.headers.get('x-bare-headers') || '{}');
    assert.equal(bareHeaders['x-upstream'], 'yes');
    assert.equal(await response.text(), 'hello from destination');
  });

  test('lifts the 16 KiB response header limit for large sites', async () => {
    const response = await bareFetchRaw(base, `${upstreamBase}/bigheaders`);
    assert.equal(response.status, 200);
    assert.equal(response.body, 'large headers are fine');
  });

  test('answers 504 when the destination never responds', async () => {
    const started = Date.now();
    const response = await bareFetch(base, `${upstreamBase}/stuck`);
    assert.equal(response.status, 504);
    assert.ok(Date.now() - started >= 900, 'the stuck watchdog should wait about a second');
  });
});

describe('bare disabled', () => {
  let server;
  let base;

  before(async () => {
    ({ server, base } = await startApplication({ BARE_ENABLED: 'false' }));
  });

  after(async () => {
    await server.shutdown();
  });

  test('reports the disabled server and answers 404 at the prefix', async () => {
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.deepEqual(health.bareServer, { enabled: false });
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(config.bareEnabled, false);
    const response = await fetch(`${base}/bare/`);
    assert.equal(response.status, 404);
  });
});

describe('local network blocking', () => {
  let server;
  let base;
  let upstream;
  let upstreamBase;

  before(async () => {
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('local');
    });
    upstreamBase = `http://127.0.0.1:${await listen(upstream)}`;
    ({ server, base } = await startApplication({ BARE_BLOCK_LOCAL: 'true' }));
  });

  after(async () => {
    await server.shutdown();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
  });

  test('refuses a private destination unless it is explicitly allowed', async () => {
    const response = await bareFetch(base, `${upstreamBase}/`);
    assert.ok(response.status >= 400, `expected a refusal, got ${response.status}`);
  });
});

// --- Header and error helpers ---

describe('header sanitizing', () => {
  test('removes control characters from header values', () => {
    assert.equal(sanitizeHeaderValue('plain'), 'plain');
    assert.equal(sanitizeHeaderValue('a\u0000b\u000ac'), 'abc');
    assert.equal(sanitizeHeaderValue(42), 42);
  });

  test('sanitizes object and array header forms', () => {
    let changes = 0;
    const object = sanitizeHeaders({ 'x-a': 'ok', 'x-b': 'bad\u0000value' }, () => {
      changes += 1;
    });
    assert.equal(object['x-a'], 'ok');
    assert.equal(object['x-b'], 'badvalue');
    assert.equal(changes, 1);

    const array = sanitizeHeaders(
      [
        ['x-a', 'ok'],
        ['x-b', 'bad\u0001value'],
      ],
      () => {},
    );
    assert.deepEqual(array, [
      ['x-a', 'ok'],
      ['x-b', 'badvalue'],
    ]);
  });

  test('wraps response writers so late headers are sanitized', () => {
    const calls = [];
    const res = {
      headers: {},
      writeHead(...args) {
        calls.push(args);
      },
      setHeader(name, value) {
        calls.push([name, value]);
      },
      appendHeader(name, value) {
        calls.push([name, value]);
      },
    };
    const stats = { sanitizedHeaders: 0 };
    const restore = installHeaderSanitizer(res, stats);

    res.setHeader('x-bad', 'a\u0000b');
    res.writeHead(200, { 'x-bad': 'c\u0000d' });
    assert.equal(calls[0][1], 'ab');
    assert.equal(calls[1][1]['x-bad'], 'cd');
    assert.equal(stats.sanitizedHeaders, 2);
    assert.equal(typeof restore, 'function');
  });
});

describe('error classification', () => {
  test('recognises network failures', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'ENOTFOUND']) {
      assert.equal(isNetworkError({ code }), true, code);
    }
    assert.equal(isNetworkError({ message: 'fetch failed' }), true);
    assert.equal(isNetworkError({ message: 'other side closed' }), true);
    assert.equal(isNetworkError(new Error('syntax error')), false);
    assert.equal(isNetworkError(null), false);
  });

  test('describes the destination from Bare headers and truncates it', () => {
    assert.equal(describeTarget({ headers: { 'x-bare-url': 'https://example.com/x' } }), 'https://example.com/x');
    assert.equal(
      describeTarget({ headers: { 'x-bare-host': 'example.com', 'x-bare-path': '/p', 'x-bare-protocol': 'https:' } }),
      'https://example.com/p',
    );
    const long = `https://example.com/${'a'.repeat(200)}`;
    assert.equal(describeTarget({ headers: { 'x-bare-url': long } }).length, 121);
  });
});

// --- Frontend ---

describe('frontend', () => {
  const globalNames = ['window', 'document', 'HTMLElement', 'requestAnimationFrame', 'navigator'];
  const originalGlobals = new Map(globalNames.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));

  function makeDom() {
    const dom = new JSDOM(indexHtml, { url: 'http://localhost:8080/', pretendToBeVisual: true });
    const { window } = dom;

    Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLElement', { value: window.HTMLElement, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb) => setTimeout(() => cb(Date.now()), 0),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'node-test',
        serviceWorker: {
          controller: { scriptURL: UV_PREFIX },
          register: async () => ({ scope: UV_PREFIX }),
          addEventListener: () => {},
          ready: Promise.resolve({ active: { postMessage: () => {} } }),
        },
      },
      configurable: true,
      writable: true,
    });

    return { window, document: window.document };
  }

  let ctx;
  beforeEach(() => {
    ctx = makeDom();
  });
  afterEach(() => ctx?.window.close());
  after(() => {
    for (const [name, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });

  describe('settings store', () => {
    test('starts from defaults and persists patches', () => {
      const storage = makeMemoryStorage();
      const store = createSettingsStore(storage);
      assert.deepEqual(store.get(), DEFAULT_SETTINGS);

      store.set({ theme: 'light', openInNewTab: true });
      assert.equal(store.get().theme, 'light');
      assert.equal(store.get().openInNewTab, true);
      assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).theme, 'light');
    });

    test('drops settings the lite build no longer has', () => {
      const settings = sanitizeSettings({
        theme: 'bogus',
        searchEngine: 'google',
        openInNewTab: 'yes',
        bareUrl: 'https://bare.test/bare/',
        accent: '#fff',
        cloak: { preset: 'docs' },
      });
      assert.deepEqual(settings, {
        version: 2,
        theme: 'dark',
        searchEngine: 'google',
        openInNewTab: false,
        bareUrl: 'https://bare.test/bare/',
      });
    });

    test('notifies subscribers and resets', () => {
      const storage = makeMemoryStorage();
      storage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, theme: 'light' }));
      const store = createSettingsStore(storage);
      assert.equal(store.get().theme, 'light');

      const seen = [];
      const unsubscribe = store.subscribe((settings) => seen.push(settings.theme));
      store.set({ theme: 'dark' });
      store.set({ theme: 'dark' });
      assert.deepEqual(seen, ['dark'], 'unchanged patches do not notify');
      unsubscribe();

      store.reset();
      assert.deepEqual(store.get(), DEFAULT_SETTINGS);
      assert.equal(storage.getItem(STORAGE_KEY), null);
    });
  });

  describe('theme', () => {
    test('resolves and applies a theme', () => {
      assert.equal(resolveTheme('light'), 'light');
      assert.equal(resolveTheme('bogus'), 'dark');
      applyTheme(ctx.document.documentElement, { theme: 'light' });
      assert.equal(ctx.document.documentElement.dataset.theme, 'light');

      const store = createSettingsStore(makeMemoryStorage());
      initTheme(store, { doc: ctx.document });
      store.set({ theme: 'dark' });
      assert.equal(ctx.document.documentElement.dataset.theme, 'dark');
    });
  });

  describe('codec', () => {
    test('round-trips a URL', () => {
      const url = 'https://example.com/a/b?c=d&e=f';
      assert.equal(codec.decode(`${codec.encode(url)}/`), url);
    });

    test('matches the opaque XOR Ultraviolet uses', () => {
      const expected = ['a', 'b', 'c', 'd']
        .map((char, index) => (index % 2 ? String.fromCharCode(char.charCodeAt(0) ^ 2) : char))
        .join('');
      assert.equal(codec.encode('abcd'), encodeURIComponent(expected));
    });
  });

  describe('resolveTarget', () => {
    const cases = [
      ['https://example.com/x?y=1', 'https://example.com/x?y=1'],
      ['http://example.com', 'http://example.com/'],
      ['example.com', 'https://example.com/'],
      ['example.com/path/', 'https://example.com/path/'],
      ['192.168.1.10:8080', 'http://192.168.1.10:8080/'],
      ['localhost:3000', 'http://localhost:3000/'],
      ['  example.com  ', 'https://example.com/'],
      ['', ''],
      ['what is a proxy', 'https://duckduckgo.com/?q=what%20is%20a%20proxy'],
    ];

    for (const [input, expected] of cases) {
      test(`${JSON.stringify(input)} → ${expected}`, () => {
        assert.equal(resolveTarget(input), expected);
      });
    }

    test('honours the selected search engine', () => {
      assert.equal(resolveTarget('cats', 'google'), 'https://www.google.com/search?q=cats');
      assert.equal(resolveTarget('cats', 'unknown-engine'), SEARCH_ENGINES.duckduckgo.template.replace('%s', 'cats'));
    });
  });

  describe('proxied URL', () => {
    test('prefixes the encoded target', () => {
      assert.equal(buildProxiedUrl('https://example.com/'), `${UV_PREFIX}${codec.encode('https://example.com/')}`);
      assert.equal(buildProxiedUrl(''), '');
    });

    test('the published prefix matches uv.config.js', () => {
      assert.equal(/prefix:\s*'([^']+)'/.exec(uvConfigSource)?.[1], UV_PREFIX);
    });
  });

  describe('bare endpoint', () => {
    test('normalizes absolute http(s) endpoints', () => {
      assert.equal(normalizeBareUrl('https://bare.example/bare'), 'https://bare.example/bare/');
      assert.equal(normalizeBareUrl('  https://bare.example/bare/?token=1#x  '), 'https://bare.example/bare/');
      assert.equal(normalizeBareUrl('wss://relay.example/wisp/'), null);
      assert.equal(normalizeBareUrl('https://user:pass@bare.example/bare/'), null);
      assert.equal(normalizeBareUrl(''), null);
    });

    test('prefers the setting, then the deployment endpoint', () => {
      const location = { protocol: 'https:', host: 'app.example' };
      assert.equal(
        resolveBareEndpoint({ bareEnabled: true, barePrefix: '/bare/' }, { bareUrl: 'https://mine/bare', location }),
        'https://mine/bare/',
      );
      assert.equal(
        resolveBareEndpoint({ bareEnabled: true, barePrefix: '/bare/' }, { location }),
        'https://app.example/bare/',
      );
      assert.equal(
        resolveBareEndpoint({ deployment: 'static', bareUrl: 'https://static-bare/bare/' }, { location }),
        'https://static-bare/bare/',
      );
      assert.equal(resolveBareEndpoint({ deployment: 'static' }, { location }), null);
      assert.equal(
        resolveBareEndpoint({ bareEnabled: false }, { bareUrl: 'https://mine/bare', location }),
        'https://mine/bare/',
        'an explicit URL still wins',
      );
    });

    test('accepts a manifest and reports failures', async () => {
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = async () =>
          new Response(JSON.stringify({ versions: ['v3'], language: 'NodeJS' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        const manifest = await verifyBareEndpoint('https://bare.example/bare/');
        assert.deepEqual(manifest.versions, ['v3']);

        globalThis.fetch = async () => new Response('nope', { status: 500 });
        await assert.rejects(verifyBareEndpoint('https://bare.example/'), /HTTP 500/);

        globalThis.fetch = async () => new Response('{}', { status: 200 });
        await assert.rejects(verifyBareEndpoint('https://bare.example/'), /マニフェスト/);

        globalThis.fetch = async () => {
          throw new TypeError('fetch failed');
        };
        await assert.rejects(verifyBareEndpoint('https://bare.example/'), /到達できません/);

        globalThis.fetch = async () => {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        };
        await assert.rejects(verifyBareEndpoint('https://bare.example/'), /タイムアウト/);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('omnibox', () => {
    function setup({ ready = false } = {}) {
      const store = createSettingsStore(makeMemoryStorage());
      const navigations = [];
      const form = ctx.document.getElementById('omnibox-form');
      const input = ctx.document.getElementById('omnibox-input');
      const engineSelect = ctx.document.getElementById('engine-select');
      let isReady = ready;

      initOmnibox({
        form,
        input,
        engineSelect,
        store,
        isReady: () => isReady,
        navigate: (url, options) => navigations.push({ url, options }),
        onStatus: (message) => {
          ctx.document.getElementById('omnibox-status').textContent = message;
        },
      });

      return {
        store,
        form,
        input,
        engineSelect,
        navigations,
        setReady: (value) => {
          isReady = value;
        },
        submit: () => form.dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true })),
        change: () => engineSelect.dispatchEvent(new ctx.window.Event('change', { bubbles: true })),
      };
    }

    test('blocks navigation until the Bare connection is ready', () => {
      const ui = setup({ ready: false });
      ui.input.value = 'example.com';
      ui.submit();
      assert.equal(ui.navigations.length, 0);
      assert.match(ctx.document.getElementById('omnibox-status').textContent, /準備/);
    });

    test('navigates through the service worker prefix', () => {
      const ui = setup({ ready: true });
      ui.input.value = 'example.com';
      ui.submit();
      assert.deepEqual(ui.navigations, [
        { url: `${UV_PREFIX}${codec.encode('https://example.com/')}`, options: { newTab: false } },
      ]);

      ui.store.set({ openInNewTab: true });
      ui.submit();
      assert.equal(ui.navigations.at(-1).options.newTab, true);
    });

    test('persists the search engine choice', () => {
      const ui = setup({ ready: true });
      ui.engineSelect.value = 'google';
      ui.change();
      assert.equal(ui.store.get().searchEngine, 'google');
    });
  });

  describe('settings panel', () => {
    function setup() {
      const store = createSettingsStore(makeMemoryStorage());
      const sheet = ctx.document.getElementById('settings-sheet');
      const scrim = ctx.document.getElementById('settings-scrim');
      const toggle = ctx.document.querySelector('[data-action="settings"]');
      const toasts = [];
      const panel = initSettingsPanel({
        store,
        sheet,
        scrim,
        toggleButton: toggle,
        doc: ctx.document,
        onToast: (message) => toasts.push(message),
      });
      return { store, sheet, scrim, toggle, panel, toasts };
    }

    const change = (selector, value) => {
      const element = ctx.document.querySelector(selector);
      element.value = value;
      element.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
    };

    test('opens and closes the sheet', () => {
      const ui = setup();
      ui.panel.setOpen(true);
      assert.equal(ui.sheet.dataset.open, 'true');
      assert.equal(ui.scrim.hidden, false);
      assert.equal(ui.toggle.getAttribute('aria-expanded'), 'true');
      ui.panel.setOpen(false);
      assert.equal(ui.sheet.dataset.open, 'false');
      assert.equal(ui.scrim.hidden, true);
    });

    test('saves theme, search engine, and new-tab behaviour', () => {
      const ui = setup();
      const light = ctx.document.querySelector('input[name="theme"][value="light"]');
      light.checked = true;
      light.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
      assert.equal(ui.store.get().theme, 'light');

      change('#search-engine-setting', 'bing');
      assert.equal(ui.store.get().searchEngine, 'bing');

      const newTab = ctx.document.getElementById('open-new-tab');
      newTab.checked = true;
      newTab.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
      assert.equal(ui.store.get().openInNewTab, true);
    });

    test('normalizes a Bare URL and restores invalid input', () => {
      const ui = setup();
      change('#bare-url', 'https://bare.example/bare');
      assert.equal(ui.store.get().bareUrl, 'https://bare.example/bare/');
      assert.equal(ctx.document.getElementById('bare-url').value, 'https://bare.example/bare/');

      change('#bare-url', 'wss://relay.example/wisp/');
      assert.equal(ui.store.get().bareUrl, 'https://bare.example/bare/', 'the previous value stays');
      assert.equal(ctx.document.getElementById('bare-url').value, 'https://bare.example/bare/');
      assert.match(ctx.document.getElementById('bare-status').textContent, /不正/);

      change('#bare-url', '');
      assert.equal(ui.store.get().bareUrl, '');
      assert.match(ctx.document.getElementById('bare-status').textContent, /解除/);
    });

    test('resets saved settings', () => {
      const ui = setup();
      ui.store.set({ theme: 'light', bareUrl: 'https://bare.example/bare/' });
      ctx.document.getElementById('reset-settings').click();
      assert.deepEqual(ui.store.get(), DEFAULT_SETTINGS);
      assert.ok(ui.toasts.some((message) => message.includes('リセット')));
    });
  });

  describe('markup', () => {
    test('keeps the lite contract and drops removed controls', () => {
      for (const id of [
        'omnibox-form',
        'omnibox-input',
        'engine-select',
        'settings-sheet',
        'bare-url',
        'bare-status',
      ]) {
        assert.ok(ctx.document.getElementById(id), id);
      }
      for (const id of ['wisp-url', 'wisp-status', 'relays-toggle', 'cloak-preset', 'bg-file', 'accent-custom']) {
        assert.equal(ctx.document.getElementById(id), null, `${id} should be gone`);
      }
      assert.equal(ctx.document.querySelector('meta[name="light-url-settings-key"]'), null);
      assert.ok(ctx.document.querySelector('style#app-styles'));
    });

    test('auto-opens for the settings path and hash', () => {
      assert.equal(shouldAutoOpenSettings({ pathname: '/settings' }), true);
      assert.equal(shouldAutoOpenSettings({ hash: '#settings' }), true);
      assert.equal(shouldAutoOpenSettings({ pathname: '/' }), false);
    });
  });

  describe('toasts', () => {
    test('stacks and types messages', () => {
      const container = ctx.document.getElementById('toast-stack');
      const toaster = createToaster(container, { timeout: 10_000 });
      toaster.error('broken');
      const toast = container.querySelector('.toast--error');
      assert.ok(toast);
      assert.equal(toast.textContent, 'broken');
      assert.equal(toast.getAttribute('role'), 'alert');
    });
  });
});

// --- Service worker registration ---

describe('service worker registration', () => {
  test('waits for activation even though the page is outside the worker scope', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let active = null;
    const registration = {
      scope: '/uv/service/',
      get active() {
        return active;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        serviceWorker: {
          // Resolves only for a page the worker controls, which the root page is not.
          ready: new Promise(() => {}),
          register: async () => {
            setTimeout(() => {
              active = { state: 'activated' };
            }, 20);
            return registration;
          },
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const result = await registerServiceWorker({ scope: '/uv/service/' });
      assert.equal(result, registration);
      assert.deepEqual(result.active, { state: 'activated' });
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
      else delete globalThis.navigator;
    }
  });
});

// --- Direct Bare client ---

describe('direct bare client (service worker)', () => {
  const source = fs.readFileSync(path.join(publicDir, 'uv', 'direct-bare.js'), 'utf8');

  function loadClient(impl) {
    const calls = [];
    const sandbox = {
      URL,
      Headers,
      Response,
      Request,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return impl(url, init);
      },
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(source, sandbox);
    return { calls, sandbox, create: (endpoint, options) => sandbox.LightUrlBare.createDirectBare(endpoint, options) };
  }

  const bareReply = (fields, body = '') =>
    new Response(body, {
      status: 200,
      headers: {
        'x-bare-status': String(fields.status),
        'x-bare-status-text': fields.statusText ?? '',
        'x-bare-headers': JSON.stringify(fields.headers ?? {}),
      },
    });

  test('sends Host (bare-server-node needs it from the client)', async () => {
    const { calls, create } = loadClient(async () =>
      bareReply({ status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const response = await create('http://bare.test/bare/').fetch('https://example.com/page?q=1', {
      headers: { accept: 'text/html' },
    });

    const sent = JSON.parse(calls[0].init.headers.get('x-bare-headers'));
    assert.equal(sent.Host, 'example.com');
    assert.equal(sent.accept, 'text/html');
    assert.equal(calls[0].init.headers.get('x-bare-url'), 'https://example.com/page?q=1');
    assert.match(calls[0].url, /^http:\/\/bare\.test\/bare\/v3\/\?cache=\d+$/);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html');
    assert.equal(response.finalURL, 'https://example.com/page?q=1');
  });

  test('joins split x-bare-headers chunks', async () => {
    const { create } = loadClient(async () => {
      const headers = new Headers({ 'x-bare-status': '404' });
      headers.set('x-bare-headers-0', ';{"content-type":"text/plain"');
      headers.set('x-bare-headers-1', ';,"x-test":"yes"}');
      return new Response('', { status: 200, headers });
    });

    const response = await create('http://bare.test/bare/').fetch('https://example.com/missing');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('content-type'), 'text/plain');
    assert.equal(response.headers.get('x-test'), 'yes');
  });

  test('follows redirects when asked, and stops when manual', async () => {
    const { calls, create } = loadClient(async () => {
      if (calls.at(-1).init.headers.get('x-bare-url').endsWith('/start')) {
        return bareReply({ status: 302, headers: { location: 'https://example.com/final' } });
      }
      return bareReply({ status: 200, headers: { 'content-type': 'text/plain' } }, 'final body');
    });
    const client = create('http://bare.test/bare/');

    const followed = await client.fetch('https://example.com/start', { redirect: 'follow' });
    assert.equal(followed.status, 200);
    assert.equal(await followed.text(), 'final body');
    assert.equal(calls[1].init.headers.get('x-bare-url'), 'https://example.com/final');

    const manual = await client.fetch('https://example.com/start', { redirect: 'manual' });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get('location'), 'https://example.com/final');
  });

  test('flags media CDNs for direct embedding', () => {
    const { create } = loadClient(async () => bareReply({ status: 200 }));
    const client = create('http://bare.test/bare/');

    assert.equal(client.shouldBypassUrl('https://rr1---sn-x.googlevideo.com/videoplayback?id=1'), true);
    assert.equal(client.shouldBypassUrl('https://example.com/page'), false);
    assert.equal(
      create('http://bare.test/bare/', { maxBytes: 0 }).shouldBypassUrl('https://rr1---sn-x.googlevideo.com/x'),
      false,
      'PROXY_MAX_BYTES=0 embeds nothing directly',
    );
  });

  test('redirects only large element-loadable media to the origin', async () => {
    const length = String(20 * 1024 * 1024);
    const { create } = loadClient(async (url, init) => {
      const target = init.headers.get('x-bare-url');
      const type = target.endsWith('.mp4')
        ? 'video/mp4'
        : target.endsWith('.png')
          ? 'image/png'
          : target.endsWith('.mp3')
            ? 'audio/mpeg'
            : target.endsWith('.json')
              ? 'application/json'
              : target.endsWith('.bin')
                ? 'application/octet-stream'
                : 'text/html';
      return bareReply({ status: 200, headers: { 'content-type': type, 'content-length': length } }, 'data');
    });
    const client = create('http://bare.test/bare/');

    for (const name of ['movie.mp4', 'pic.png', 'sound.mp3']) {
      const response = await client.fetch(`https://example.com/${name}`);
      assert.equal(response.status, 307, name);
      assert.equal(response.headers.get('location'), `https://example.com/${name}#__light_direct`);
    }

    for (const name of ['big.json', 'big.bin', 'page']) {
      const response = await client.fetch(`https://example.com/${name}`);
      assert.equal(response.status, 200, `${name} must stay proxied`);
      assert.equal(response.headers.get('location'), null);
      assert.equal(await response.text(), 'data');
    }
  });

  test('maxBytes 0 proxies everything, including googlevideo', async () => {
    const { calls, create } = loadClient(async () =>
      bareReply({ status: 200, headers: { 'content-type': 'video/mp4' } }, 'data'),
    );
    const client = create('http://bare.test/bare/', { maxBytes: 0 });

    const response = await client.fetch('https://rr1---sn-x.googlevideo.com/videoplayback?id=1');
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'data');
    assert.equal(calls.length, 1);
  });

  test('exposes the bypass decision helper', () => {
    const { sandbox } = loadClient(async () => bareReply({ status: 200 }));
    const { shouldBypass } = sandbox.LightUrlBare;
    assert.equal(shouldBypass({ 'content-type': 'image/png', 'content-length': '20000000' }, 10 * 1024 * 1024), true);
    assert.equal(shouldBypass({ 'content-type': 'text/html', 'content-length': '20000000' }, 10 * 1024 * 1024), false);
    assert.equal(
      shouldBypass({ 'content-type': 'image/png', 'content-length': '20000000' }, 0),
      false,
      '0 disables the bypass',
    );
  });
});

// --- Lite build contract ---

describe('lite build contract', () => {
  test('the service worker talks to Bare directly', () => {
    const sw = fs.readFileSync(path.join(publicDir, 'uv', 'sw.js'), 'utf8');
    assert.match(sw, /importScripts\('\/uv\/direct-bare\.js'\)/);
    assert.match(sw, /await configReady/);
    assert.match(sw, /class UnsupportedWebSocket/);
    assert.doesNotMatch(sw, /baremux\/|libcurl|\/wisp\//i);
    assert.equal(fs.existsSync(path.join(publicDir, 'bare-transport.js')), false);
  });

  test('uv.config.js swaps the bare-mux BareClient for a synchronous stub', async () => {
    class FakeEvent {
      constructor(type) {
        this.type = type;
      }
    }
    class FakeCloseEvent extends FakeEvent {
      constructor(type, init = {}) {
        super(type);
        Object.assign(this, init);
      }
    }
    class FakeEventTarget {
      constructor() {
        this.listeners = new Map();
      }
      addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
      }
      dispatchEvent(event) {
        for (const listener of this.listeners.get(event.type) ?? []) listener(event);
        return true;
      }
    }
    const sandbox = {
      Ultraviolet: { codec: { xor: { encode: String, decode: String } } },
      EventTarget: FakeEventTarget,
      Event: FakeEvent,
      CloseEvent: FakeCloseEvent,
      queueMicrotask,
      console,
    };
    sandbox.self = sandbox;
    vm.runInNewContext(uvConfigSource, sandbox);

    const BareClient = sandbox.Ultraviolet.BareClient;
    assert.notEqual(BareClient, undefined);
    // Constructing the bundled class needs bare-mux's localStorage path and throws.
    const client = new BareClient();
    const socket = client.createWebSocket('wss://example.test/socket');
    assert.equal(socket.readyState, 3);

    const events = [];
    socket.addEventListener('error', (event) => events.push(event.type));
    socket.addEventListener('close', (event) => events.push(`${event.type}:${event.code}`));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(events, ['error', 'close:1006']);
    socket.send('ignored');
    socket.close();

    await assert.rejects(client.fetch('https://example.test/'), /service worker/i);
  });

  test('the package ships only Bare dependencies', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '3.0.0');
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
      '@tomphttp/bare-server-node',
      'compression',
      'cors',
      'dotenv',
      'express',
    ]);
    for (const name of [
      '@mercuryworkshop/bare-mux',
      '@mercuryworkshop/wisp-js',
      '@tomphttp/bare-client',
      'libcurl.js',
    ]) {
      assert.equal(name in pkg.dependencies, false, name);
    }
    assert.equal('ws' in pkg.devDependencies, false);
  });

  test('the page loads only the lite frontend', () => {
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    assert.doesNotMatch(html, /libcurl|baremux|wisp/i);
  });
});
