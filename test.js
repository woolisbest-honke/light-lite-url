import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';
import { client as wispClient } from '@mercuryworkshop/wisp-js/client';
import { JSDOM } from 'jsdom';
import { WebSocketServer } from 'ws';
import {
  createLogger,
  createProxyGuard,
  createServer,
  DEPLOYMENT_SELF_HOSTED,
  DEPLOYMENT_STATIC,
  describeTarget,
  hashDirectory,
  installHeaderSanitizer,
  installProcessGuards,
  isNetworkError,
  loadConfig,
  normalizeDeployTag,
  resolveDeployTag,
  resolveWispRelays,
  sanitizeHeaders,
  sanitizeHeaderValue,
  tagAssetUrl,
  tagFromSecret,
  tagServiceWorkerSource,
  tagUvConfigSource,
} from './index.js';
import WispBareTransport, {
  applyAccent,
  applyBackground,
  applyCloak,
  applyTheme,
  BARE_TRANSPORT_MODULE,
  buildProxiedUrl,
  buildTransportPlan,
  CLOAK_PRESETS,
  codec,
  connectTransport,
  createSettingsStore,
  createWispBareTransport,
  DEFAULT_SETTINGS,
  DEFAULT_WISP_RELAYS,
  describeKey,
  getActiveTransport,
  initOmnibox,
  initSettingsPanel,
  initTheme,
  migrate,
  normalizeBareUrl,
  verifyBareEndpoint,
  verifyWispEndpoint,
  normalizeWispUrl,
  resolveBareEndpoint,
  resolveCloak,
  resolveWispEndpoint,
  resolveStorageKey,
  resolveTarget,
  resolveTheme,
  SEARCH_ENGINES,
  setBareTransport,
  setWispTransport,
  SETTINGS_KEY_META,
  shouldAutoOpenSettings,
  STORAGE_KEY,
  TRANSPORT_BARE,
  TRANSPORT_REASON_LABELS,
  TRANSPORT_WISP,
  UV_PREFIX,
  WISP_TRANSPORT_MODULE,
} from './public/app.js';
import { createBareHttpTransport } from './public/bare-transport.js';

// --- Deployment cache tags ---

{
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

  describe('deploy tag', () => {
    test('accepts only URL-safe tags', () => {
      assert.equal(normalizeDeployTag('abc123'), 'abc123');
      assert.equal(normalizeDeployTag('  v2-rc_1  '), 'v2-rc_1');
      assert.equal(normalizeDeployTag(''), null);
      assert.equal(normalizeDeployTag('has space'), null);
      assert.equal(normalizeDeployTag('quote"mark'), null);
      assert.equal(normalizeDeployTag('<script>'), null);
      assert.equal(normalizeDeployTag('x'.repeat(33)), null);
      assert.equal(normalizeDeployTag(42), null);
      assert.equal(normalizeDeployTag(undefined), null);
    });

    test('hashes a secret instead of publishing it', () => {
      const tag = tagFromSecret('super-secret-value');
      assert.match(tag, /^[0-9a-f]{7}$/);
      assert.equal(tag, tagFromSecret('super-secret-value'));
      assert.notEqual(tag, tagFromSecret('another-secret'));
      assert.ok(!tag.includes('super'));
      assert.equal(tagFromSecret(''), null);
      assert.equal(tagFromSecret(undefined), null);
    });

    test('hashes a directory deterministically and notices content changes', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-url-tag-'));
      try {
        fs.writeFileSync(path.join(dir, 'a.js'), 'one');
        fs.mkdirSync(path.join(dir, 'nested'));
        fs.writeFileSync(path.join(dir, 'nested', 'b.js'), 'two');

        const first = hashDirectory(dir);
        assert.match(first, /^[0-9a-f]{7}$/);
        assert.equal(hashDirectory(dir), first);

        const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'light-url-tag-copy-'));
        const changed = fs.mkdtempSync(path.join(os.tmpdir(), 'light-url-tag-changed-'));
        try {
          fs.cpSync(dir, copy, { recursive: true });
          fs.cpSync(dir, changed, { recursive: true });
          fs.writeFileSync(path.join(changed, 'nested', 'b.js'), 'three');
          assert.equal(hashDirectory(copy), first);
          assert.notEqual(hashDirectory(changed), first);
        } finally {
          fs.rmSync(copy, { recursive: true, force: true });
          fs.rmSync(changed, { recursive: true, force: true });
        }

        assert.equal(hashDirectory(path.join(dir, 'missing')), null);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('prefers DEPLOY_TAG, then a hashed DEPLOY_SECRET, then the vendored files', () => {
      assert.equal(resolveDeployTag({ env: { DEPLOY_TAG: 'release-7' } }), 'release-7');
      assert.equal(resolveDeployTag({ env: { DEPLOY_SECRET: 'shh' } }), tagFromSecret('shh'));
      assert.equal(
        resolveDeployTag({ env: { DEPLOY_TAG: 'release-7', DEPLOY_SECRET: 'shh' } }),
        'release-7',
        'an explicit tag wins over the secret',
      );
      assert.equal(resolveDeployTag({ env: { DEPLOY_TAG: 'bad tag', DEPLOY_SECRET: 'shh' } }), tagFromSecret('shh'));

      const uvDir = path.join(publicDir, 'uv');
      const fromFiles = resolveDeployTag({ env: {}, uvDir });
      assert.match(fromFiles, /^[0-9a-f]{7}$/);
      assert.equal(resolveDeployTag({ env: {}, uvDir }), fromFiles);
    });

    test('tags asset urls without breaking their shape', () => {
      assert.equal(tagAssetUrl('/uv/uv.bundle.js', 'abc'), '/uv/uv.bundle.js?v=abc');
      assert.equal(tagAssetUrl('/uv/uv.bundle.js?x=1', 'abc'), '/uv/uv.bundle.js?x=1&v=abc');
      assert.equal(tagAssetUrl('/uv/uv.bundle.js?v=abc', 'abc'), '/uv/uv.bundle.js?v=abc');
      assert.equal(tagAssetUrl('https://cdn.example/uv.bundle.js', 'abc'), 'https://cdn.example/uv.bundle.js');
      assert.equal(tagAssetUrl('uv.bundle.js', 'abc'), 'uv.bundle.js');
      assert.equal(tagAssetUrl('/uv/uv.bundle.js', null), '/uv/uv.bundle.js');
      assert.equal(tagAssetUrl('/uv/uv.bundle.js', 'bad tag'), '/uv/uv.bundle.js');
      assert.equal(tagAssetUrl(undefined, 'abc'), undefined);
    });

    test('tags the uv.config.js assets but leaves the prefix alone', () => {
      const source = fs.readFileSync(path.join(publicDir, 'uv', 'uv.config.js'), 'utf8');
      const tagged = tagUvConfigSource(source, 'abc123');

      for (const asset of ['handler', 'client', 'bundle', 'config', 'sw']) {
        assert.match(tagged, new RegExp(`${asset}: '/uv/[^']+\\?v=abc123'`), `${asset} should be tagged`);
      }
      assert.match(tagged, /prefix: '\/uv\/service\/'/, 'the service-worker scope must stay exact');
      assert.doesNotMatch(tagged, /bare:/, 'Ultraviolet v3 gets its endpoint from bare-mux, not from uv.config.js');
      assert.doesNotMatch(tagged, /service\/\?v=/);

      assert.equal(tagUvConfigSource(tagged, 'abc123'), tagged);
      assert.equal(tagUvConfigSource(source, null), source);
    });

    test('tags every /uv/ script the service worker imports', () => {
      const source = fs.readFileSync(path.join(publicDir, 'uv', 'sw.js'), 'utf8');
      const tagged = tagServiceWorkerSource(source, 'abc123');

      assert.match(tagged, /importScripts\('\/uv\/uv\.bundle\.js\?v=abc123'\)/);
      assert.match(tagged, /importScripts\('\/uv\/uv\.config\.js\?v=abc123'\)/);
      assert.doesNotMatch(tagged, /bare-config/, 'the runtime Bare endpoint store is gone in v3');
      assert.match(tagged, /'\/uv\/uv\.sw\.js\?v=abc123'/, 'the fallback behind `||` is tagged too');
      assert.equal(tagServiceWorkerSource(tagged, 'abc123'), tagged);
      assert.equal(tagServiceWorkerSource(source, null), source);
    });
  });
}

// --- Static deployment ---

{
  const root = path.dirname(fileURLToPath(import.meta.url));
  const dist = path.join(root, 'dist');

  function build(env) {
    return spawnSync(process.execPath, ['index.js', '--build-static'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, VERCEL: '1', ...env },
    });
  }

  function readDistConfig() {
    return JSON.parse(fs.readFileSync(path.join(dist, 'api', 'config.json'), 'utf8'));
  }

  test('the Vercel deployment is static files only and still supports overrides', () => {
    const vercelConfig = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
    assert.equal(vercelConfig.installCommand, 'npm ci --no-audit --no-fund');
    assert.equal(vercelConfig.buildCommand, 'npm run build:static');
    assert.equal(vercelConfig.outputDirectory, 'dist');

    // Nothing runs on Vercel: no functions, no rewrites into one.
    assert.equal(vercelConfig.functions, undefined, 'a static deployment declares no functions');
    assert.ok(
      vercelConfig.rewrites.every(({ destination }) => !destination.includes('proxy')),
      'no rewrite may point at a serverless function',
    );
    assert.ok(!fs.existsSync(path.join(root, 'api', 'proxy.js')), 'the function entry is gone');
    assert.ok(
      vercelConfig.rewrites.some(
        ({ source, destination }) => source === '/api/config' && destination === '/api/config.json',
      ),
    );
    assert.ok(
      vercelConfig.rewrites.some(({ source, destination }) => source === '/settings' && destination === '/index.html'),
    );

    const wasmHeaders = vercelConfig.headers.find(({ source }) => source === '/libcurl/libcurl.wasm')?.headers;
    assert.ok(wasmHeaders?.some(({ key, value }) => key === 'Content-Type' && value === 'application/wasm'));
    assert.ok(
      vercelConfig.headers.every(({ source }) => source !== '/uv/uv.bare-config.js'),
      'the runtime Bare endpoint store no longer exists',
    );

    try {
      const sameOrigin = build({ BARE_URL: '', WISP_ENABLED: 'false', BARE_ENABLED: '' });
      assert.equal(sameOrigin.status, 0, sameOrigin.stderr);
      assert.match(sameOrigin.stdout, /Static frontend built in dist\/ \(Bare: \/bare\/ \(same origin\)/);
      assert.match(sameOrigin.stdout, /relays: [1-9]/, 'the public relay fallback keeps this build usable');
      assert.equal(
        sameOrigin.stderr,
        '',
        'relays are on by default, so a same-origin BARE_URL is not a dead end any more',
      );
      const uvConfig = fs.readFileSync(path.join(dist, 'uv', 'uv.config.js'), 'utf8');
      assert.doesNotMatch(uvConfig, /bare:/, 'Ultraviolet v3 takes its endpoint from bare-mux');
      const config = readDistConfig();
      assert.equal(config.bareEnabled, true);
      assert.equal(config.barePrefix, '/bare/');
      assert.equal(config.bareUrl, '/bare/');
      assert.equal(config.wispEnabled, false);
      assert.equal(config.deployment, DEPLOYMENT_STATIC, 'the builder records the deployment kind');
      assert.deepEqual(config.wispRelays, [...DEFAULT_WISP_RELAYS], 'the relay list ships with the build');
      // The Wisp client always ships, so the browser can be pointed at an
      // externally hosted relay from the settings panel without a rebuild.
      assert.ok(fs.existsSync(path.join(dist, 'baremux', 'index.mjs')));
      assert.ok(fs.existsSync(path.join(dist, 'libcurl', 'libcurl.wasm')));
      assert.ok(fs.existsSync(path.join(dist, 'wisp-client', 'wisp-client.mjs')));
      assert.ok(fs.existsSync(path.join(dist, 'index.html')));
      assert.ok(fs.existsSync(path.join(dist, 'app.js')), 'the unified browser and worker module must ship');
      assert.ok(
        fs.existsSync(path.join(dist, 'bare-transport.js')),
        'an HTTP Bare server is reached through this bare-mux transport',
      );
      assert.ok(
        fs.existsSync(path.join(dist, 'bare-client', 'index.js')),
        'the Bare client the transport wraps must ship too',
      );
      assert.ok(
        fs.existsSync(path.join(dist, 'assets', 'css', 'main.css')),
        'the legacy stylesheet must remain available',
      );
      const builtHtml = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
      const inlineStyles = /<style id="app-styles">([\s\S]*?)<\/style>/.exec(builtHtml)?.[1];
      assert.ok(inlineStyles, 'the stylesheet is embedded in the page');
      assert.equal(fs.readFileSync(path.join(dist, 'assets', 'css', 'main.css'), 'utf8'), inlineStyles);
      assert.ok(fs.existsSync(path.join(dist, 'favicon.svg')), 'the favicon must ship with the static build');

      assert.match(config.deployTag, /^[0-9a-f]{7}$/);
      const builtSw = fs.readFileSync(path.join(dist, 'uv', 'sw.js'), 'utf8');
      for (const asset of ['uv.bundle.js', 'uv.config.js', 'uv.sw.js']) {
        assert.ok(builtSw.includes(`/uv/${asset}?v=${config.deployTag}`), `sw.js should tag ${asset}`);
      }
      assert.ok(uvConfig.includes(`'/uv/uv.handler.js?v=${config.deployTag}'`), 'handler should carry the tag');
      assert.ok(uvConfig.includes(`'/uv/uv.client.js?v=${config.deployTag}'`), 'client should carry the tag');
      assert.ok(uvConfig.includes("prefix: '/uv/service/'"), 'the service-worker scope stays untagged');

      const external = build({
        BARE_URL: 'https://bare.example.test/bare',
        WISP_ENABLED: 'true',
        WISP_URL: '',
      });
      assert.equal(external.status, 0, external.stderr);
      assert.equal(
        readDistConfig().bareUrl,
        'https://bare.example.test/bare/',
        'the frontend learns the endpoint from config.json, not from uv.config.js',
      );
      assert.equal(external.stderr, '', 'an absolute BARE_URL is a complete static deployment');
      const externalConfig = readDistConfig();
      assert.equal(externalConfig.bareUrl, 'https://bare.example.test/bare/');
      assert.equal(externalConfig.wispEnabled, true);
      assert.equal(externalConfig.wispUrl, 'wss://bare.example.test/wisp/');
      for (const asset of [
        ['baremux', 'index.mjs'],
        ['baremux', 'worker.js'],
        ['baremux', 'LICENSE'],
        ['libcurl', 'libcurl.mjs'],
        ['libcurl', 'libcurl.wasm'],
        ['libcurl', 'LICENSE'],
        ['wisp-client', 'wisp-client.mjs'],
        ['wisp-client', 'LICENSE'],
        ['bare-client', 'index.js'],
        ['bare-client', 'LICENSE'],
      ]) {
        assert.ok(fs.existsSync(path.join(dist, ...asset)), `${asset.join('/')} should be copied`);
      }

      const relative = build({ BARE_URL: '/bare/', WISP_ENABLED: 'false' });
      assert.equal(relative.status, 0, relative.stderr);
      assert.equal(readDistConfig().bareUrl, '/bare/');

      const wrongRelative = build({ BARE_URL: '/proxy/', WISP_ENABLED: 'false' });
      assert.notEqual(wrongRelative.status, 0);
      assert.match(wrongRelative.stderr, /A relative BARE_URL must match BARE_PREFIX \(\/bare\/\)/);

      const insecure = build({ BARE_URL: 'http://bare.example.test/bare/', WISP_ENABLED: 'false' });
      assert.notEqual(insecure.status, 0);
      assert.match(insecure.stderr, /must use https/);

      const wispOnly = build({
        BARE_ENABLED: 'false',
        BARE_URL: '',
        WISP_ENABLED: 'true',
        WISP_URL: 'wss://relay.example.test/wisp/',
      });
      assert.equal(wispOnly.status, 0, wispOnly.stderr);
      const wispOnlyConfig = readDistConfig();
      assert.equal(wispOnlyConfig.bareEnabled, false);
      assert.equal(wispOnlyConfig.bareUrl, null, 'nothing is baked in when Bare is disabled');
      assert.equal(wispOnlyConfig.wispUrl, 'wss://relay.example.test/wisp/');

      const sameOriginWisp = build({
        BARE_ENABLED: 'false',
        BARE_URL: '',
        WISP_ENABLED: 'true',
        WISP_URL: '',
      });
      assert.equal(sameOriginWisp.status, 0, sameOriginWisp.stderr);
      assert.equal(readDistConfig().wispUrl, null);

      // A static build has no Wisp of its own, so WISP_URL on its own
      // must be enough to point the frontend at another server.
      const relayOnly = build({
        BARE_ENABLED: 'false',
        BARE_URL: '',
        WISP_ENABLED: '',
        WISP_URL: 'wss://mine.example/wisp/',
      });
      assert.equal(relayOnly.status, 0, relayOnly.stderr);
      const relayConfig = readDistConfig();
      assert.equal(relayConfig.wispEnabled, true, 'a configured relay is a usable transport');
      assert.equal(relayConfig.wispUrl, 'wss://mine.example/wisp/');

      const pinned = build({ BARE_ENABLED: '', BARE_URL: '', WISP_ENABLED: 'false', DEPLOY_TAG: 'release-9' });
      assert.equal(pinned.status, 0, pinned.stderr);
      assert.equal(readDistConfig().deployTag, 'release-9');
      assert.ok(
        fs.readFileSync(path.join(dist, 'uv', 'sw.js'), 'utf8').includes('/uv/uv.bundle.js?v=release-9'),
        'the pinned tag should be used',
      );
      assert.ok(
        fs.readFileSync(path.join(dist, 'uv', 'uv.config.js'), 'utf8').includes("sw: '/uv/uv.sw.js?v=release-9'"),
      );

      const local = spawnSync(process.execPath, ['index.js', '--build-static'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, VERCEL: undefined, BARE_URL: '', WISP_ENABLED: 'false' },
      });
      assert.equal(local.status, 0, local.stderr);
      assert.equal(readDistConfig().bareUrl, '/bare/', 'a local build keeps the same-origin endpoint');
    } finally {
      fs.rmSync(dist, { recursive: true, force: true });
    }
  });

  test('importing the server module does not start a server or build', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./index.js')"], {
      cwd: root,
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  });

  test('executing the unified entrypoint starts and stops the server', { timeout: 10000 }, async () => {
    const child = spawn(process.execPath, ['index.js'], {
      cwd: root,
      env: {
        ...process.env,
        PORT: '0',
        HOST: '127.0.0.1',
        LOG_LEVEL: 'info',
        PUBLIC_DIR: path.join(root, 'public'),
        BARE_ENABLED: 'true',
        WISP_ENABLED: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    let output = '';
    try {
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not listen in time\n${output}`)), 5000);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`server exited before listening: ${code}\n${output}`));
        });
        child.stdout.on('data', (data) => {
          output += data;
          const match = /local\s+http:\/\/localhost:(\d+)/.exec(output);
          if (match) {
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        });
        child.stderr.on('data', (data) => (output += data));
      });
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'ok');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const result = await exited;
      // Windows にはシグナルがなく、kill() は強制終了になる（ハンドラは走らない）
      const expected = process.platform === 'win32' ? { code: null, signal: 'SIGTERM' } : { code: 0, signal: null };
      assert.deepEqual(result, expected, output);
    }
  });

  test('the static build does not implicitly load a .env file', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'light-url-build-'));
    try {
      // This would be rejected on Vercel if the builder loaded .env itself.
      fs.writeFileSync(path.join(cwd, '.env'), 'BARE_URL=http://insecure.example/bare/\n');
      const result = spawnSync(process.execPath, [path.join(root, 'index.js'), '--build-static'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, VERCEL: '1', BARE_URL: undefined, WISP_ENABLED: 'false' },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readDistConfig().bareUrl, '/bare/', 'the .env file was not loaded by the builder');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(dist, { recursive: true, force: true });
    }
  });
}

// --- Frontend ---

describe('frontend', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.join(here, 'public');
  const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const uvConfigSource = fs.readFileSync(path.join(publicDir, 'uv', 'uv.config.js'), 'utf8');

  class MemoryStorage {
    #data = new Map();
    get length() {
      return this.#data.size;
    }
    getItem(key) {
      return this.#data.has(key) ? this.#data.get(key) : null;
    }
    setItem(key, value) {
      this.#data.set(key, String(value));
    }
    removeItem(key) {
      this.#data.delete(key);
    }
    clear() {
      this.#data.clear();
    }
  }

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
        },
      },
      configurable: true,
      writable: true,
    });

    return { window, document: window.document };
  }

  const globalNames = ['window', 'document', 'HTMLElement', 'requestAnimationFrame', 'navigator'];
  const originalGlobals = new Map(globalNames.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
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

  describe('codec', () => {
    test('round-trips a URL', () => {
      const url = 'https://example.com/a/b?c=d&e=f';
      assert.equal(codec.decode(`${codec.encode(url)}/`), url);
    });

    test('matches the XOR codec Ultraviolet uses (odd indices XOR 2)', () => {
      const expected = ['a', 'b', 'c', 'd']
        .map((char, index) => (index % 2 ? String.fromCharCode(char.charCodeAt(0) ^ 2) : char))
        .join('');
      assert.equal(codec.encode('abcd'), encodeURIComponent(expected));
    });

    test('produces byte-identical output to the vendored Ultraviolet codec', () => {
      const bundle = fs.readFileSync(path.join(publicDir, 'uv', 'uv.bundle.js'), 'utf8');
      const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url: 'http://localhost:8080/',
        runScripts: 'dangerously',
      });
      // v3 bundles bare-mux, whose module scope names worker APIs JSDOM lacks.
      // Only the codec is under test here, so empty shells are enough.
      for (const name of ['MessagePort', 'MessageChannel', 'SharedWorker', 'BroadcastChannel']) {
        if (dom.window[name] === undefined) dom.window[name] = class {};
      }
      dom.window.eval(bundle);

      const uvCodec = dom.window.Ultraviolet?.codec?.xor;
      assert.ok(uvCodec, 'expected the Ultraviolet bundle to expose codec.xor');

      const urls = [
        'https://example.com/',
        'https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC',
        'https://search.test/q?a=1&b=2#frag',
      ];

      for (const url of urls) {
        assert.equal(codec.encode(url), uvCodec.encode(url), `encode mismatch for ${url}`);
        assert.equal(
          codec.decode(uvCodec.encode(url)),
          uvCodec.decode(uvCodec.encode(url)),
          `decode mismatch for ${url}`,
        );
      }
    });
  });

  describe('resolveTarget', () => {
    const cases = [
      ['https://example.com/x?y=1', 'https://example.com/x?y=1'],
      ['http://example.com', 'http://example.com/'],
      ['example.com', 'https://example.com/'],
      ['example.com/path/', 'https://example.com/path/'],
      ['sub.example.co.uk/a/b', 'https://sub.example.co.uk/a/b'],
      ['192.168.1.10:8080', 'http://192.168.1.10:8080/'],
      ['localhost:3000', 'http://localhost:3000/'],
      ['  example.com  ', 'https://example.com/'],
      ['', ''],
      ['what is a proxy', 'https://duckduckgo.com/?q=what%20is%20a%20proxy'],
      ['100% sure', 'https://duckduckgo.com/?q=100%25%20sure'],
    ];

    for (const [input, expected] of cases) {
      test(`${JSON.stringify(input)} → ${expected}`, () => {
        assert.equal(resolveTarget(input), expected);
      });
    }

    test('honours the selected search engine', () => {
      assert.equal(resolveTarget('cats', 'google'), 'https://www.google.com/search?q=cats');
      assert.equal(resolveTarget('cats', 'bing'), 'https://www.bing.com/search?q=cats');
      assert.equal(resolveTarget('cats', 'unknown-engine'), SEARCH_ENGINES.duckduckgo.template.replace('%s', 'cats'));
    });
  });

  describe('buildProxiedUrl', () => {
    test('prefixes the encoded target', () => {
      assert.equal(buildProxiedUrl('https://example.com/'), `${UV_PREFIX}${codec.encode('https://example.com/')}`);
    });

    test('returns an empty string for empty input', () => {
      assert.equal(buildProxiedUrl(''), '');
    });

    test('the published prefix matches public/uv/uv.config.js', () => {
      const declared = /prefix:\s*'([^']+)'/.exec(uvConfigSource)?.[1];
      assert.equal(declared, UV_PREFIX);
    });
  });

  describe('settings store', () => {
    test('starts from defaults and persists patches', () => {
      const storage = new MemoryStorage();
      const store = createSettingsStore(storage);

      assert.deepEqual(store.get(), DEFAULT_SETTINGS);

      store.set({ theme: 'light' });
      assert.equal(store.get().theme, 'light');
      assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).theme, 'light');
    });

    test('merges nested patches without dropping siblings', () => {
      const store = createSettingsStore(new MemoryStorage());
      store.set({ background: { mode: 'image' } });
      assert.equal(store.get().background.mode, 'image');
      assert.equal(store.get().background.blur, 0);
    });

    test('notifies subscribers with the new and previous settings', () => {
      const store = createSettingsStore(new MemoryStorage());
      const seen = [];
      store.subscribe((next, previous) => seen.push([next.theme, previous.theme]));

      store.set({ theme: 'light' });
      store.set({ theme: 'light' });

      assert.deepEqual(seen, [['light', 'dark']]);
    });

    test('reset() restores defaults and clears storage', () => {
      const storage = new MemoryStorage();
      const store = createSettingsStore(storage);
      store.set({ theme: 'light', accent: '#000000' });

      store.reset();

      assert.deepEqual(store.get(), DEFAULT_SETTINGS);
      assert.equal(storage.getItem(STORAGE_KEY), null);
    });

    test('migrates v1 keys and drops them', () => {
      const storage = new MemoryStorage();
      storage.setItem('themeColor', '#ff5c8a');
      storage.setItem('backgroundToggle', 'false');
      storage.setItem('backgroundImage', 'url("data:image/png;base64,AAAA")');

      const store = createSettingsStore(storage);

      assert.equal(store.get().accent, '#ff5c8a');
      assert.equal(store.get().theme, 'light');
      assert.equal(store.get().background.mode, 'image');
      assert.equal(store.get().background.image, 'data:image/png;base64,AAAA');
      assert.equal(storage.getItem('themeColor'), null);
      assert.equal(storage.getItem('backgroundImage'), null);
    });

    test('honours a renamed storage key (two deployments on one origin)', () => {
      const storage = new MemoryStorage();
      const a = createSettingsStore(storage, { storageKey: 'proxy-a:settings:v2' });
      const b = createSettingsStore(storage, { storageKey: 'proxy-b:settings:v2' });

      a.set({ theme: 'light' });
      assert.equal(a.get().theme, 'light');
      assert.equal(b.get().theme, DEFAULT_SETTINGS.theme, "the other deployment's settings stay untouched");
      assert.equal(a.storageKey, 'proxy-a:settings:v2');
      assert.ok(storage.getItem('proxy-a:settings:v2'));
      assert.equal(storage.getItem(STORAGE_KEY), null);
    });

    test('migrate() ignores a garbage payload', () => {
      const settings = migrate({ theme: 'nonsense', version: 2 });
      assert.equal(settings.theme, 'nonsense');
      assert.equal(settings.cloak.preset, 'none');
    });
  });

  describe('wisp endpoint', () => {
    test('normalizes ws/wss relays and rejects everything else', () => {
      assert.equal(normalizeWispUrl('wss://relay.example/wisp'), 'wss://relay.example/wisp/');
      assert.equal(normalizeWispUrl('  wss://relay.example/wisp/  '), 'wss://relay.example/wisp/');
      assert.equal(normalizeWispUrl('ws://127.0.0.1:8080/wisp/'), 'ws://127.0.0.1:8080/wisp/');
      assert.equal(normalizeWispUrl('https://relay.example/wisp/'), null);
      assert.equal(normalizeWispUrl('wss://relay.example/wisp/?token=1'), null);
      assert.equal(normalizeWispUrl('wss://user:pass@relay.example/wisp/'), null);
      assert.equal(normalizeWispUrl('not a url'), null);
      assert.equal(normalizeWispUrl(''), null);
      assert.equal(normalizeWispUrl(undefined), null);
    });

    test('prefers the chosen relay, then the advertised one, then this origin', () => {
      const location = { protocol: 'https:', host: 'app.example' };

      assert.equal(
        resolveWispEndpoint(
          { wispEnabled: true, wispUrl: 'wss://server.example/wisp/' },
          { wispUrl: 'wss://mine.example/wisp', location },
        ),
        'wss://mine.example/wisp/',
        'an explicit relay wins over the deployment default',
      );
      assert.equal(
        resolveWispEndpoint({ wispEnabled: true, wispUrl: 'wss://server.example/wisp/' }, { location }),
        'wss://server.example/wisp/',
      );
      assert.equal(
        resolveWispEndpoint({ wispEnabled: true, wispPrefix: '/custom-wisp/' }, { location }),
        'wss://app.example/custom-wisp/',
      );
      assert.equal(resolveWispEndpoint({ wispEnabled: false }, { location }), null);
      assert.equal(
        resolveWispEndpoint(null, { wispUrl: 'wss://mine.example/wisp/', location }),
        'wss://mine.example/wisp/',
        'a relay works even when the deployment has no Wisp at all',
      );
    });
  });

  describe('bare endpoint', () => {
    test('normalizes http(s) endpoints and rejects everything else', () => {
      assert.equal(normalizeBareUrl('https://mine.example/bare'), 'https://mine.example/bare/');
      assert.equal(normalizeBareUrl('  https://mine.example/bare/?x=1#frag  '), 'https://mine.example/bare/');
      assert.equal(normalizeBareUrl('http://127.0.0.1:8080/bare/'), 'http://127.0.0.1:8080/bare/');
      assert.equal(normalizeBareUrl('/bare/'), null, 'a relative path cannot be handed to the worker');
      assert.equal(normalizeBareUrl('wss://mine.example/wisp/'), null);
      assert.equal(normalizeBareUrl('https://user:pass@mine.example/bare/'), null);
      assert.equal(normalizeBareUrl('not a url'), null);
      assert.equal(normalizeBareUrl(''), null);
      assert.equal(normalizeBareUrl(undefined), null);
    });

    test('prefers the chosen server, then the baked one, then this origin', () => {
      const location = { protocol: 'https:', host: 'app.vercel.app' };
      const staticInfo = { deployment: DEPLOYMENT_STATIC, bareEnabled: true, barePrefix: '/bare/', bareUrl: '/bare/' };

      assert.equal(
        resolveBareEndpoint(staticInfo, { bareUrl: 'https://mine.example/bare', location }),
        'https://mine.example/bare/',
        'an explicit server wins over whatever the build baked in',
      );
      assert.equal(
        resolveBareEndpoint({ ...staticInfo, bareUrl: 'https://baked.example/bare/' }, { location }),
        'https://baked.example/bare/',
      );
      assert.equal(
        resolveBareEndpoint(staticInfo, { location }),
        null,
        'a static host serves no Bare server, so a relative path is not an endpoint',
      );
      // A self-hosted /api/config.json advertises the mount point, not a full URL.
      assert.equal(
        resolveBareEndpoint(
          { deployment: DEPLOYMENT_SELF_HOSTED, bareEnabled: true, barePrefix: '/proxy/' },
          { location },
        ),
        'https://app.vercel.app/proxy/',
      );
      assert.equal(resolveBareEndpoint({ ...staticInfo, bareEnabled: false }, { location }), null);
      assert.equal(
        resolveBareEndpoint({ deployment: DEPLOYMENT_SELF_HOSTED, bareEnabled: true }, { location }),
        'https://app.vercel.app/bare/',
        'a self-hosted deployment uses its own origin',
      );
      assert.equal(resolveBareEndpoint(null, { location: undefined }), null);
    });

    test('reads the manifest of a real Bare server', async () => {
      const server = http.createServer((req, res) => {
        if (req.url === '/bare/') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ versions: ['v3'], ip_address: true }));
          return;
        }
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<html>static 404</html>');
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const manifest = await verifyBareEndpoint(`${base}/bare/`);
        assert.deepEqual(manifest.versions, ['v3']);

        // What a Vercel deployment without BARE_URL actually hits.
        await assert.rejects(() => verifyBareEndpoint(`${base}/bare/missing/`), /HTTP 404/);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('theme', () => {
    test('resolveTheme falls back to dark for system without a media engine', () => {
      assert.equal(resolveTheme('dark'), 'dark');
      assert.equal(resolveTheme('light'), 'light');
      assert.equal(resolveTheme('system', undefined), 'dark');
      assert.equal(
        resolveTheme('system', () => ({ matches: true })),
        'light',
      );
    });

    test('initTheme writes the theme, accent and background to the DOM', () => {
      const store = createSettingsStore(new MemoryStorage());
      const dispose = initTheme(store, { doc: ctx.document });
      const root = ctx.document.documentElement;
      const layer = ctx.document.querySelector('[data-backdrop-image]');

      assert.equal(root.dataset.theme, 'dark');
      assert.equal(root.dataset.background, 'aurora');
      assert.equal(root.style.getPropertyValue('--accent'), '#7c5cff');

      store.set({ theme: 'light', accent: '#ff5c8a' });
      assert.equal(root.dataset.theme, 'light');
      assert.equal(root.style.getPropertyValue('--accent'), '#ff5c8a');
      assert.equal(root.querySelector('meta[name="theme-color"]').content, '#ff5c8a');

      store.set({ background: { mode: 'image', image: 'https://example.com/bg.jpg', blur: 6 } });
      assert.equal(root.dataset.background, 'image');
      assert.match(layer.style.backgroundImage, /bg\.jpg/);
      assert.equal(layer.style.filter, 'blur(6px) scale(1.05)');

      store.set({ background: { mode: 'none' } });
      assert.equal(root.dataset.background, 'none');
      assert.equal(layer.style.backgroundImage, '');

      dispose();
      store.set({ theme: 'dark' });
      assert.equal(root.dataset.theme, 'light', 'after dispose the DOM is no longer updated');
    });

    test('rejects an invalid stored accent colour', () => {
      const root = ctx.document.documentElement;
      applyTheme(root, { theme: 'dark' });
      applyAccent(root, { accent: 'not-a-colour' });
      assert.equal(root.style.getPropertyValue('--accent'), '#7c5cff');
      applyBackground(ctx.document, { mode: 'bogus' });
      assert.equal(root.dataset.background, 'aurora');
    });
  });

  describe('cloaking', () => {
    test('resolveCloak returns the preset payload', () => {
      const settings = { cloak: { preset: 'classroom', action: 'cloak', url: '' } };
      const cloak = resolveCloak(settings);

      assert.equal(cloak.enabled, true);
      assert.equal(cloak.title, CLOAK_PRESETS.classroom.title);
      assert.equal(cloak.url, CLOAK_PRESETS.classroom.url);
    });

    test('resolveCloak supports custom titles', () => {
      const cloak = resolveCloak({ cloak: { preset: 'custom', title: 'テスト', icon: 'https://x.test/i.ico' } });
      assert.equal(cloak.enabled, true);
      assert.equal(cloak.title, 'テスト');
      assert.equal(cloak.icon, 'https://x.test/i.ico');
    });

    test('applyCloak retitles the document and restores the original', () => {
      ctx.document.title = 'Light-URL';
      const settings = { cloak: { preset: 'docs', action: 'cloak', url: '' } };

      applyCloak(ctx.document, settings);
      assert.equal(ctx.document.title, 'Google ドキュメント');
      assert.equal(ctx.document.querySelector('link[rel="icon"]').href, CLOAK_PRESETS.docs.icon);

      applyCloak(ctx.document, { cloak: { preset: 'none' } });
      assert.equal(ctx.document.title, 'Light-URL');
      assert.equal(ctx.document.querySelector('link[rel="icon"]').href, 'http://localhost:8080/favicon.svg');
    });

    test('describeKey stores the event code plus a short label', () => {
      assert.deepEqual(describeKey({ code: 'Backquote', key: '`' }), { code: 'Backquote', label: '`' });
      assert.deepEqual(describeKey({ code: 'F5', key: 'F5' }), { code: 'F5', label: 'F5' });
      assert.deepEqual(describeKey({ code: '', key: 'Shift' }), { code: 'KeyShift', label: 'Shift' });
    });
  });

  describe('omnibox wiring', () => {
    function setup({ settings = {}, isReady = () => true } = {}) {
      const store = createSettingsStore(new MemoryStorage());
      store.set(settings);
      const navigated = [];
      const statuses = [];

      initOmnibox({
        form: ctx.document.getElementById('omnibox-form'),
        input: ctx.document.getElementById('omnibox-input'),
        engineSelect: ctx.document.getElementById('engine-select'),
        store,
        navigate: (url, options) => navigated.push({ url, options }),
        onStatus: (message) => statuses.push(message),
        isReady,
      });

      return { store, navigated, statuses };
    }

    function submit(value) {
      const input = ctx.document.getElementById('omnibox-input');
      input.value = value;
      ctx.document
        .getElementById('omnibox-form')
        .dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
    }

    test('populates the engine dropdown from the registry', () => {
      setup();
      const options = [...ctx.document.querySelectorAll('#engine-select option')].map((option) => option.value);
      assert.deepEqual(options, Object.keys(SEARCH_ENGINES));
      assert.equal(ctx.document.getElementById('engine-select').value, 'duckduckgo');
    });

    test('submitting a domain navigates to the proxied URL', () => {
      const { navigated } = setup();
      submit('example.com');

      assert.equal(navigated.length, 1);
      assert.equal(navigated[0].url, `${UV_PREFIX}${codec.encode('https://example.com/')}`);
      assert.equal(navigated[0].options.newTab, false);
    });

    test('does not navigate until the service worker and transport are ready', () => {
      const { navigated, statuses } = setup({ isReady: () => false });
      submit('example.com');
      assert.equal(navigated.length, 0);
      assert.match(statuses.at(-1), /準備/);
    });

    test('submitting a query goes through the search engine', () => {
      const { navigated } = setup({ settings: { searchEngine: 'google' } });
      submit('hello world');

      assert.equal(navigated[0].url, `${UV_PREFIX}${codec.encode('https://www.google.com/search?q=hello%20world')}`);
    });

    test('openInNewTab is forwarded to the navigator', () => {
      const { navigated } = setup({ settings: { openInNewTab: true } });
      submit('example.org');
      assert.equal(navigated[0].options.newTab, true);
    });

    test('empty input warns instead of navigating', () => {
      const { navigated, statuses } = setup();
      submit('   ');
      assert.equal(navigated.length, 0);
      assert.match(statuses.at(-1), /入力/);
    });

    test('changing the dropdown persists the engine', () => {
      const { store } = setup();
      const select = ctx.document.getElementById('engine-select');
      select.value = 'startpage';
      select.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
      assert.equal(store.get().searchEngine, 'startpage');
    });
  });

  describe('settings panel', () => {
    function setup() {
      const store = createSettingsStore(new MemoryStorage());
      const sheet = ctx.document.getElementById('settings-sheet');
      const scrim = ctx.document.getElementById('settings-scrim');
      const toggleButton = ctx.document.querySelector('[data-action="settings"]');
      const toasts = [];

      const panel = initSettingsPanel({
        store,
        sheet,
        scrim,
        toggleButton,
        doc: ctx.document,
        onToast: (message, options) => toasts.push({ message, options }),
      });

      return { store, sheet, scrim, toggleButton, panel, toasts };
    }

    const click = (selector, root = ctx.document) =>
      root.querySelector(selector).dispatchEvent(new ctx.window.Event('click', { bubbles: true }));
    const change = (selector, value, root = ctx.document) => {
      const element = root.querySelector(selector);
      if (element.type === 'checkbox' || element.type === 'radio') element.checked = Boolean(value);
      else element.value = value;
      element.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
    };

    test('toggles the sheet open and closed', () => {
      const { sheet, scrim, toggleButton } = setup();

      assert.equal(sheet.dataset.open, undefined);
      click('[data-action="settings"]');
      assert.equal(sheet.dataset.open, 'true');
      assert.equal(sheet.getAttribute('aria-hidden'), 'false');
      assert.equal(scrim.hidden, false);
      assert.equal(toggleButton.getAttribute('aria-expanded'), 'true');

      click('#settings-scrim');
      assert.equal(sheet.dataset.open, 'false');
      assert.equal(scrim.hidden, true);
    });

    test('theme radios write to the store', () => {
      const { store, sheet } = setup();
      change('input[name="theme"][value="light"]', true, sheet);
      assert.equal(store.get().theme, 'light');
    });

    test('swatches and the colour input set the accent', () => {
      const { store, sheet } = setup();
      click('[data-accent="#33d6ff"]', sheet);
      assert.equal(store.get().accent, '#33d6ff');
      assert.equal(sheet.querySelector('[data-accent="#33d6ff"]').getAttribute('aria-pressed'), 'true');

      change('#accent-custom', '#123456', sheet);
      assert.equal(store.get().accent, '#123456');
    });

    test('background mode toggles the dependent fields', () => {
      const { store, sheet } = setup();
      assert.equal(sheet.querySelector('[data-requires="image"]').hidden, true);

      change('input[name="background-mode"][value="image"]', true, sheet);
      assert.equal(store.get().background.mode, 'image');
      assert.equal(sheet.querySelector('[data-requires="image"]').hidden, false);
    });

    test('background URL rejects non-http input', () => {
      const { store, sheet, toasts } = setup();
      change('#bg-url', 'javascript:alert(1)', sheet);
      assert.equal(store.get().background.image, '');
      assert.equal(toasts.at(-1).options.type, 'error');

      change('#bg-url', 'https://example.com/bg.png', sheet);
      assert.equal(store.get().background.image, 'https://example.com/bg.png');
    });

    test('blur slider updates the store', () => {
      const { store, sheet } = setup();
      const slider = sheet.querySelector('#bg-blur');
      slider.value = '12';
      slider.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
      assert.equal(store.get().background.blur, 12);
      assert.equal(sheet.querySelector('#bg-blur-out').value, '12px');
    });

    test('search settings persist', () => {
      const { store, sheet } = setup();
      change('#search-engine-setting', 'wikipedia', sheet);
      assert.equal(store.get().searchEngine, 'wikipedia');

      change('#open-new-tab', true, sheet);
      assert.equal(store.get().openInNewTab, true);
    });

    test('cloak controls persist and reveal custom fields only for custom', () => {
      const { store, sheet } = setup();

      change('#cloak-preset', 'desmos', sheet);
      assert.equal(store.get().cloak.preset, 'desmos');
      assert.equal(sheet.querySelector('[data-requires-cloak="custom"]').hidden, true);

      change('#cloak-preset', 'custom', sheet);
      assert.equal(sheet.querySelector('[data-requires-cloak="custom"]').hidden, false);

      const title = sheet.querySelector('#cloak-title');
      title.value = 'テスト';
      title.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
      assert.equal(store.get().cloak.title, 'テスト');

      change('#cloak-action', 'redirect', sheet);
      assert.equal(sheet.querySelector('[data-requires-action="redirect"]').hidden, false);

      change('#cloak-on-blur', true, sheet);
      assert.equal(store.get().cloak.onWindowBlur, true);
    });

    test('saves a Wisp relay, rejects bad schemes and can be cleared', () => {
      const { store, sheet, toasts } = setup();

      change('#wisp-url', 'wss://mine.example/wisp', sheet);
      assert.equal(store.get().wispUrl, 'wss://mine.example/wisp/');
      assert.equal(sheet.querySelector('#wisp-url').value, 'wss://mine.example/wisp/');
      assert.equal(toasts.at(-1).options.type, 'success');

      change('#wisp-url', 'https://mine.example/wisp/', sheet);
      assert.equal(store.get().wispUrl, 'wss://mine.example/wisp/', 'only ws/wss relays are accepted');
      assert.equal(sheet.querySelector('#wisp-url').value, 'wss://mine.example/wisp/', 'the input is restored');
      assert.equal(toasts.at(-1).options.type, 'error');

      change('#wisp-url', '', sheet);
      assert.equal(store.get().wispUrl, '');
      assert.match(sheet.querySelector('#wisp-status').textContent, /選び直します/);
    });

    test('the public relay fallback can be switched off', () => {
      const { store, sheet, toasts } = setup();

      assert.equal(sheet.querySelector('#relays-toggle').checked, true, 'on by default');

      change('#relays-toggle', false, sheet);
      assert.equal(store.get().usePublicRelays, false);
      assert.match(toasts.at(-1).message, /公開リレーを使わない/);

      change('#relays-toggle', true, sheet);
      assert.equal(store.get().usePublicRelays, true);
      assert.match(toasts.at(-1).message, /公開リレーへの切り替えを許可/);

      // A setting saved elsewhere is mirrored back into the switch.
      store.set({ usePublicRelays: false });
      assert.equal(sheet.querySelector('#relays-toggle').checked, false);
    });

    test('mirrors a relay saved elsewhere into the input', () => {
      const { store, sheet } = setup();
      store.set({ wispUrl: 'wss://other.example/wisp/' });
      assert.equal(sheet.querySelector('#wisp-url').value, 'wss://other.example/wisp/');
    });

    test('the connection test refuses an empty relay', () => {
      const { sheet, toasts } = setup();
      click('#wisp-test', sheet);
      assert.equal(toasts.at(-1).options.type, 'error');
    });

    test('saves a Bare server, rejects non-http URLs and can be cleared', () => {
      const { store, sheet, toasts } = setup();

      change('#bare-url', 'https://mine.example/bare', sheet);
      assert.equal(store.get().bareUrl, 'https://mine.example/bare/');
      assert.equal(sheet.querySelector('#bare-url').value, 'https://mine.example/bare/');
      assert.equal(toasts.at(-1).options.type, 'success');
      assert.match(sheet.querySelector('#bare-status').textContent, /切り替えています/);

      change('#bare-url', 'wss://mine.example/wisp/', sheet);
      assert.equal(store.get().bareUrl, 'https://mine.example/bare/', 'only http(s) endpoints are accepted');
      assert.equal(sheet.querySelector('#bare-url').value, 'https://mine.example/bare/', 'the input is restored');
      assert.equal(toasts.at(-1).options.type, 'error');

      change('#bare-url', '', sheet);
      assert.equal(store.get().bareUrl, '');
      assert.match(sheet.querySelector('#bare-status').textContent, /解除/);
    });

    test('mirrors a Bare server saved elsewhere into the input', () => {
      const { store, sheet } = setup();
      store.set({ bareUrl: 'https://other.example/bare/' });
      assert.equal(sheet.querySelector('#bare-url').value, 'https://other.example/bare/');
    });

    test('the Bare connection test refuses an empty endpoint', () => {
      const { sheet, toasts } = setup();
      click('#bare-test', sheet);
      assert.equal(toasts.at(-1).options.type, 'error');
    });

    test('reset restores the defaults', () => {
      const { store, sheet } = setup();
      store.set({ theme: 'light', accent: '#000000', searchEngine: 'bing' });

      click('#reset-settings', sheet);

      assert.deepEqual(store.get(), DEFAULT_SETTINGS);
      assert.equal(sheet.querySelector('input[name="theme"][value="dark"]').checked, true);
      assert.equal(sheet.querySelector('#search-engine-setting').value, 'duckduckgo');
    });

    test('deep links decide whether the sheet opens on load', () => {
      assert.equal(shouldAutoOpenSettings({ hash: '#settings' }), true);
      assert.equal(shouldAutoOpenSettings({ pathname: '/settings' }), true);
      assert.equal(shouldAutoOpenSettings({ pathname: '/', hash: '' }), false);
      assert.equal(shouldAutoOpenSettings({}), false);
    });

    test('Escape closes the sheet', () => {
      const { sheet, panel } = setup();
      panel.setOpen(true);

      ctx.document.dispatchEvent(new ctx.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.equal(sheet.dataset.open, 'false');
    });
  });

  describe('markup / script contract', () => {
    test('every id and data-action the scripts query exists in index.html', () => {
      const sources = [fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8')];

      const ids = new Set();
      const actions = new Set();

      for (const source of sources) {
        for (const match of source.matchAll(/\$\$?\(\s*'#([\w-]+)'/g)) ids.add(match[1]);
        for (const match of source.matchAll(/\$\$?\(\s*'\[data-action="([\w-]+)"\]'/g)) actions.add(match[1]);
      }

      assert.ok(ids.size > 10, 'expected to find a meaningful set of ids to check');

      for (const id of ids) {
        assert.ok(ctx.document.getElementById(id), `index.html is missing #${id}`);
      }
      for (const action of actions) {
        assert.ok(
          ctx.document.querySelector(`[data-action="${action}"]`),
          `index.html is missing [data-action="${action}"]`,
        );
      }
    });

    test('the inline theme script uses the same storage key as the store', () => {
      const metaName = /<meta name="([\w-]+)" content="light-url:settings:v2"/.exec(indexHtml)?.[1];
      assert.equal(metaName, SETTINGS_KEY_META);

      const inlineMetaSelector = /meta\[name="([\w-]+)"\]/.exec(indexHtml)?.[1];
      assert.equal(inlineMetaSelector, SETTINGS_KEY_META);

      const inlineDefault = /const settingsKey =[\s\S]*?\|\| '([^']+)'/.exec(indexHtml)?.[1];
      assert.equal(inlineDefault, STORAGE_KEY);
    });

    test('resolveStorageKey prefers the meta tag and rejects unsafe keys', () => {
      const doc = (content) => ({
        querySelector: () => (content === undefined ? null : { getAttribute: () => content }),
      });

      assert.equal(resolveStorageKey(ctx.document), STORAGE_KEY);

      assert.equal(resolveStorageKey(doc('proxy-a:settings:v2')), 'proxy-a:settings:v2');
      assert.equal(resolveStorageKey(doc('proxy-b:settings:v2'), 'ignored:key'), 'proxy-b:settings:v2');

      assert.equal(resolveStorageKey(doc(undefined), 'from-global'), 'from-global');

      assert.equal(resolveStorageKey(doc('bad key with spaces')), STORAGE_KEY);
      assert.equal(resolveStorageKey(doc('')), STORAGE_KEY);
      assert.equal(resolveStorageKey({}, 42), STORAGE_KEY);
    });

    test('the page includes its styles and loads the unified module', () => {
      assert.ok(fs.existsSync(path.join(publicDir, 'app.js')));
      assert.match(indexHtml, /<script type="module" src="\/app\.js">/);
      const styles = ctx.document.querySelector('#app-styles');
      assert.ok(styles, 'the page includes the consolidated stylesheet');
      assert.match(styles.textContent, /\.hero\s*\{/);
      assert.match(styles.textContent, /@media/);
    });
  });

  describe('app entrypoint', () => {
    test('boots every module against the real index.html', async () => {
      await import('./public/app.js?boot-test');

      if (!ctx.document.getElementById('engine-select').options.length) {
        ctx.document.dispatchEvent(new ctx.window.Event('DOMContentLoaded'));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      const { document } = ctx;

      assert.equal(document.getElementById('engine-select').options.length, Object.keys(SEARCH_ENGINES).length);

      assert.equal(document.documentElement.dataset.theme, 'dark');
      assert.equal(document.documentElement.dataset.background, 'aurora');
      assert.equal(document.documentElement.style.getPropertyValue('--accent'), '#7c5cff');

      assert.equal(document.title, 'Light-URL');

      const sheet = document.getElementById('settings-sheet');
      document
        .querySelector('[data-action="settings"]')
        .dispatchEvent(new ctx.window.Event('click', { bubbles: true }));
      assert.equal(sheet.dataset.open, 'true');
      document
        .querySelector('[data-action="close-settings"]')
        .dispatchEvent(new ctx.window.Event('click', { bubbles: true }));
      assert.equal(sheet.dataset.open, 'false');

      assert.equal(document.getElementById('app-version').textContent, 'Light-URL');
    });
  });
});

// --- Proxy guards ---

{
  const logger = createLogger('silent');

  function fakeResponse() {
    const res = new EventEmitter();
    res.headersSent = false;
    res.writableEnded = false;
    res.headers = {};
    res.body = '';
    res.destroyed = false;

    res.writeHead = (statusCode, statusMessage, headers) => {
      const bag = typeof statusMessage === 'object' && statusMessage !== null ? statusMessage : headers;
      res.statusCode = statusCode;
      if (typeof statusMessage === 'string') res.statusMessage = statusMessage;
      Object.assign(res.headers, bag ?? {});
      res.headersSent = true;
      for (const value of Object.values(res.headers)) {
        for (const entry of Array.isArray(value) ? value : [value]) {
          assert.doesNotMatch(String(entry), /[\x00-\x08\x0a-\x1f\x7f]/, 'no control characters reach writeHead');
        }
      }
      return res;
    };
    res.setHeader = (name, value) => {
      res.headers[name] = value;
      return res;
    };
    res.appendHeader = res.setHeader;
    res.end = (chunk) => {
      if (chunk !== undefined) res.body += String(chunk);
      res.writableEnded = true;
      res.emit('finish');
      return res;
    };
    res.destroy = (error) => {
      res.destroyed = true;
      if (error) res.destroyError = error;
    };
    return res;
  }

  function fakeRequest({ url = '/bare/v3/', headers = {} } = {}) {
    return {
      method: 'GET',
      url,
      headers,
      socket: {
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      },
    };
  }

  function fakeSocket() {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    return socket;
  }

  describe('header sanitizing', () => {
    test('strips control characters and re-encodes non-latin values', () => {
      assert.equal(sanitizeHeaderValue('plain/ascii; charset=utf-8'), 'plain/ascii; charset=utf-8');
      assert.equal(sanitizeHeaderValue('a\u0000b\u0007c'), 'abc');
      assert.equal(sanitizeHeaderValue('line\r\ninjected: 1'), 'lineinjected: 1');
      const encoded = sanitizeHeaderValue('日本語.txt');
      assert.equal(encoded, Buffer.from('日本語.txt', 'utf8').toString('latin1'));
      assert.match(encoded, /^[\x80-\uffff]+\.txt$/);

      assert.equal(sanitizeHeaderValue(42), 42);
      assert.equal(sanitizeHeaderValue(undefined), undefined);
    });

    test('sanitizes objects, pair arrays and repeated values', () => {
      let changes = 0;
      const headers = sanitizeHeaders(
        {
          'content-disposition': 'inline; filename="a\u0000b.txt"',
          'set-cookie': ['ok=1', 'bad\u0001=2'],
          'content-length': 12,
        },
        () => changes++,
      );

      assert.equal(headers['content-disposition'], 'inline; filename="ab.txt"');
      assert.deepEqual(headers['set-cookie'], ['ok=1', 'bad=2']);
      assert.equal(headers['content-length'], 12);
      assert.equal(changes, 2);

      const pairs = sanitizeHeaders([
        ['x-ok', 'fine'],
        ['x-bad', 'a\u0000b'],
      ]);
      assert.deepEqual(pairs, [
        ['x-ok', 'fine'],
        ['x-bad', 'ab'],
      ]);

      assert.equal(sanitizeHeaders(undefined), undefined);
    });

    test('patches writeHead for every overload and restores it afterwards', () => {
      const res = fakeResponse();
      const original = res.writeHead;
      const stats = { sanitizedHeaders: 0 };
      const restore = installHeaderSanitizer(res, stats);

      res.writeHead(200, 'OK', { 'content-disposition': 'attachment; filename="a\u0000b"' });
      assert.equal(res.headers['content-disposition'], 'attachment; filename="ab"');
      assert.equal(stats.sanitizedHeaders, 1);

      res.writeHead(204, { 'x-note': 'clean' });
      assert.equal(res.headers['x-note'], 'clean');

      res.writeHead(500);
      assert.equal(res.statusCode, 500);

      const restoredSetHeader = res.setHeader;
      restore();
      assert.equal(res.writeHead, original);
      assert.notEqual(res.setHeader, restoredSetHeader);
    });
  });

  describe('error classification', () => {
    test('recognises network failures', () => {
      for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ERR_INVALID_CHAR', 'UND_ERR_SOCKET', 'ENOTFOUND']) {
        assert.equal(isNetworkError(Object.assign(new Error('x'), { code })), true, code);
      }
      assert.equal(isNetworkError(new Error('fetch failed')), true);
      assert.equal(isNetworkError(new Error('other side closed')), true);
      assert.equal(isNetworkError(new TypeError("Cannot read properties of undefined (reading 'x')")), false);
      assert.equal(isNetworkError(new Error('The session has been destroyed')), false);
      assert.equal(isNetworkError(null), false);
      assert.equal(isNetworkError('ECONNRESET'), false);
    });

    test('installs the process guard at most once', () => {
      assert.equal(installProcessGuards(logger), true);
      assert.equal(installProcessGuards(logger), false);
    });
  });

  describe('destination logging', () => {
    test('reads the bare url, then the legacy host/path headers, then the request url', () => {
      assert.equal(
        describeTarget(fakeRequest({ headers: { 'x-bare-url': 'https://example.com/a?b=1' } })),
        'https://example.com/a?b=1',
      );
      assert.equal(
        describeTarget(fakeRequest({ headers: { 'x-bare-host': 'example.com', 'x-bare-path': '/x' } })),
        'https://example.com/x',
      );
      assert.equal(describeTarget(fakeRequest({ url: '/bare/v1/' })), '/bare/v1/');
      assert.equal(describeTarget(fakeRequest({ url: '' })), null);
      assert.equal(describeTarget({}), null);
    });
  });

  describe('request guard', () => {
    test('counts a successful proxy request', async () => {
      const guard = createProxyGuard({ logger });
      const res = fakeResponse();
      const req = fakeRequest();

      guard.handleRequest(
        {
          routeRequest: async (_req, response) => {
            response.writeHead(200, { 'content-type': 'text/plain' });
            response.end('ok');
          },
        },
        req,
        res,
      );

      await new Promise((resolve) => res.once('finish', resolve));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, 'ok');
      assert.deepEqual(guard.stats(), {
        requests: 1,
        upgrades: 0,
        errors: 0,
        stuck: 0,
        sanitizedHeaders: 0,
      });
    });

    test('turns a rejected routeRequest into a 502 instead of an unhandled rejection', async () => {
      const guard = createProxyGuard({ logger });
      const res = fakeResponse();
      const req = fakeRequest({ headers: { 'x-bare-url': 'https://broken.example/' } });

      guard.handleRequest(
        {
          routeRequest: async () => {
            throw new Error('socket hang up');
          },
        },
        req,
        res,
      );

      await new Promise((resolve) => res.once('finish', resolve));
      assert.equal(res.statusCode, 502);
      assert.match(res.headers['content-type'], /application\/json/);
      assert.equal(JSON.parse(res.body).code, 'PROXY_REQUEST_FAILED');
      assert.equal(guard.stats().errors, 1);
    });

    test('drops the connection when the failure happens mid-body', async () => {
      const guard = createProxyGuard({ logger });
      const res = fakeResponse();
      res.headersSent = true;

      guard.handleRequest(
        {
          routeRequest: async () => {
            throw new Error('aborted');
          },
        },
        fakeRequest(),
        res,
      );

      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(res.destroyed, true);
      assert.equal(guard.stats().errors, 1);
    });

    test('does not double-count an error that surfaces after the response settled', async () => {
      const guard = createProxyGuard({ logger });
      const res = fakeResponse();
      res.writableEnded = true;

      guard.handleRequest(
        {
          routeRequest: async () => {
            throw new Error('Cannot write headers after they are sent to the client');
          },
        },
        fakeRequest(),
        res,
      );

      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(guard.stats().errors, 0);
      assert.equal(res.destroyed, false);
    });

    test('answers 504 and frees the socket when a destination never responds', async () => {
      const guard = createProxyGuard({ logger, stuckTimeoutMs: 20 });
      const res = fakeResponse();
      const req = fakeRequest({ headers: { 'x-bare-url': 'https://slow.example/' } });

      guard.handleRequest({ routeRequest: () => new Promise(() => {}) }, req, res);

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(res.statusCode, 504);
      assert.equal(JSON.parse(res.body).code, 'PROXY_TIMEOUT');
      assert.equal(guard.stats().stuck, 1);
      assert.equal(req.socket.destroyed, true);
    });

    test('leaves slow-but-alive destinations alone when the watchdog is off', async () => {
      const guard = createProxyGuard({ logger, stuckTimeoutMs: 0 });
      const res = fakeResponse();
      guard.handleRequest({ routeRequest: () => new Promise(() => {}) }, fakeRequest(), res);

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(res.headersSent, false);
      assert.equal(guard.stats().stuck, 0);
    });

    test('contains upgrade failures and socket errors', async () => {
      const guard = createProxyGuard({ logger });

      const socket = fakeSocket();
      guard.handleUpgrade(
        {
          routeUpgrade: async () => {
            throw new Error('ECONNRESET');
          },
        },
        fakeRequest(),
        socket,
        Buffer.alloc(0),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(socket.destroyed, true);
      assert.equal(guard.stats().upgrades, 1);
      assert.equal(guard.stats().errors, 1);

      const second = fakeSocket();
      guard.handleUpgrade({ routeUpgrade: async () => {} }, fakeRequest(), second, Buffer.alloc(0));
      second.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      assert.equal(second.destroyed, true);
      assert.equal(guard.stats().errors, 1, 'a routine reset is not counted as a proxy failure');

      const third = fakeSocket();
      guard.handleUpgrade({ routeUpgrade: async () => {} }, fakeRequest(), third, Buffer.alloc(0));
      third.emit('error', new TypeError('boom'));
      assert.equal(third.destroyed, true);
      assert.equal(guard.stats().errors, 2);
    });
  });
}

// --- Server and config ---

{
  const logger = createLogger('silent');

  describe('config', () => {
    test('falls back to sane defaults', () => {
      const config = loadConfig({});
      assert.equal(config.port, 8080);
      assert.equal(config.host, '0.0.0.0');
      assert.equal(config.barePrefix, '/bare/');
      assert.equal(config.bareEnabled, true);
      assert.equal(config.bareMaxRequestsPerIp, 600);
      assert.equal(config.bareBlockLocal, true);
      assert.equal(config.wispEnabled, false);
      assert.equal(config.wispPrefix, '/wisp/');
      assert.equal(config.wispUrl, null);
      assert.equal(config.wispMaxConnections, 32);
      assert.equal(config.logLevel, 'info');
      assert.equal(config.proxyStuckTimeout, 180);
      assert.equal(config.proxyMaxBytes, 10 * 1024 * 1024, '10 MiB is the default direct-fetch threshold');
      assert.match(config.deployTag, /^[0-9a-f]{7}$/);
      assert.match(config.publicDir, /public$/);
    });

    test('reads overrides from the environment', () => {
      const config = loadConfig({
        PORT: '3001',
        HOST: '127.0.0.1',
        BARE_PREFIX: 'proxy-bare',
        BARE_ENABLED: 'false',
        BARE_MAX_REQUESTS_PER_IP: '250',
        BARE_BLOCK_LOCAL: 'false',
        WISP_ENABLED: 'false',
        WISP_PREFIX: '/relay/',
        WISP_URL: 'wss://relay.example.test/wisp',
        WISP_MAX_CONNECTIONS: '10',
        TRUST_PROXY: 'true',
        COMPRESS: 'false',
        STATIC_MAX_AGE: '60',
        LOG_LEVEL: 'debug',
        SHUTDOWN_TIMEOUT: '2',
        PROXY_STUCK_TIMEOUT: '45',
        PROXY_MAX_BYTES: '5242880',
        DEPLOY_TAG: 'release-42',
      });

      assert.equal(config.port, 3001);
      assert.equal(config.host, '127.0.0.1');
      assert.equal(config.barePrefix, '/proxy-bare/');
      assert.equal(config.bareEnabled, false);
      assert.equal(config.bareMaxRequestsPerIp, 250);
      assert.equal(config.bareBlockLocal, false);
      assert.equal(config.wispEnabled, false);
      assert.equal(config.wispPrefix, '/relay/');
      assert.equal(config.wispUrl, 'wss://relay.example.test/wisp/');
      assert.equal(config.wispMaxConnections, 10);
      assert.equal(config.trustProxy, true);
      assert.equal(config.compress, false);
      assert.equal(config.staticMaxAge, 60);
      assert.equal(config.proxyStuckTimeout, 45);
      assert.equal(config.proxyMaxBytes, 5242880);
      assert.equal(config.deployTag, 'release-42');
      assert.equal(config.logLevel, 'debug');
      assert.equal(config.shutdownTimeout, 2);
    });

    test('ignores malformed and out-of-range numbers', () => {
      const config = loadConfig({ PORT: 'not-a-port', STATIC_MAX_AGE: '', SHUTDOWN_TIMEOUT: '-2' });
      assert.equal(config.port, 8080);
      assert.equal(config.staticMaxAge, 3600);
      assert.equal(config.shutdownTimeout, 10);
      assert.equal(config.bareMaxRequestsPerIp, 600);
      assert.equal(config.bareBlockLocal, true);
      assert.equal(loadConfig({ PORT: '65536' }).port, 8080);
    });

    test('PROXY_MAX_BYTES=0 proxies everything; invalid values keep the default', () => {
      assert.equal(loadConfig({ PROXY_MAX_BYTES: '0' }).proxyMaxBytes, 0);
      assert.equal(loadConfig({ PROXY_MAX_BYTES: '-5' }).proxyMaxBytes, 10 * 1024 * 1024);
      assert.equal(loadConfig({ PROXY_MAX_BYTES: 'abc' }).proxyMaxBytes, 10 * 1024 * 1024);
      assert.equal(loadConfig({ PROXY_MAX_BYTES: '1048576' }).proxyMaxBytes, 1048576);
    });

    test('the self-hosted server always runs the enhanced profile', () => {
      // VERCEL is only ever set on Vercel, and Vercel no longer runs Node at all:
      // the built frontend is static, so this config always describes a server.
      const config = loadConfig({
        VERCEL: '1',
        WISP_ENABLED: 'true',
        WISP_URL: 'wss://relay.example.test/wisp/',
      });
      assert.equal(config.wispEnabled, true, 'a Node process can host the Wisp endpoint');
      assert.equal(config.wispUrl, 'wss://relay.example.test/wisp/', 'an external relay is still parsed');

      assert.equal(loadConfig({ WISP_ENABLED: 'true' }).wispEnabled, true);
      assert.equal(loadConfig({}).wispEnabled, false, 'Wisp stays opt-in');
    });

    test('normalizes the bare prefix and falls back on invalid log levels', () => {
      const config = loadConfig({ BARE_PREFIX: '///edge///', LOG_LEVEL: 'verbose' });
      assert.equal(config.barePrefix, '/edge/');
      assert.equal(config.logLevel, 'info');
      assert.equal(loadConfig({ BARE_PREFIX: '../private' }).barePrefix, '/bare/');
    });
  });

  describe('http server', () => {
    let server;
    let baseUrl;

    before(async () => {
      const config = loadConfig({
        PORT: '0',
        LOG_LEVEL: 'silent',
        STATIC_MAX_AGE: '60',
        WISP_ENABLED: 'true',
      });
      server = createServer({ config, logger });
      await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await server.shutdown();
    });

    test('serves the front-end at /', async () => {
      const response = await fetch(`${baseUrl}/`);
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /text\/html/);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('cache-control'), 'no-cache');
      assert.equal(response.headers.get('permissions-policy'), null);
      assert.ok(body.includes('id="omnibox-form"'), 'index.html should render the omnibox');
      assert.ok(body.includes('/app.js'), 'index.html should load the module entrypoint');
    });

    test('applies conservative Wisp destination and stream limits', () => {
      assert.equal(wisp.options.wisp_version, 2);
      assert.equal(wisp.options.allow_tcp_streams, true);
      assert.equal(wisp.options.allow_udp_streams, false);
      assert.equal(wisp.options.allow_direct_ip, false);
      assert.equal(wisp.options.allow_private_ips, false);
      assert.equal(wisp.options.allow_loopback_ips, false);
      assert.deepEqual(wisp.options.port_whitelist, [80, 443]);
      assert.equal(wisp.options.stream_limit_total, 32);
      assert.equal(wisp.options.stream_limit_per_host, 8);
    });

    test('exposes /healthz', async () => {
      const response = await fetch(`${baseUrl}/healthz`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.status, 'ok');
      assert.equal(typeof body.uptimeSeconds, 'number');
      assert.equal(body.bareServer.enabled, true);
      assert.equal(body.bareServer.prefix, '/bare/');
      assert.equal(body.deployment, 'self-hosted');
      assert.equal(body.wispServer.enabled, true);
      assert.equal(body.wispServer.prefix, '/wisp/');
      assert.equal(body.wispServer.maxConnections, 32);
      assert.match(body.deployTag, /^[0-9a-f]{7}$/);
      assert.equal(typeof body.proxy.requests, 'number');
      assert.equal(typeof body.proxy.stuck, 'number');
      assert.equal(typeof body.proxy.errors, 'number');
      assert.equal(response.headers.get('cache-control'), 'no-store');
    });

    test('exposes /api/config for the browser', async () => {
      const response = await fetch(`${baseUrl}/api/config`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.name, 'Light-URL');
      assert.equal(body.deployment, 'self-hosted');
      assert.equal(body.barePrefix, '/bare/');
      assert.equal(body.bareEnabled, true);
      assert.equal(body.wispEnabled, true);
      assert.equal(body.wispPrefix, '/wisp/');
      assert.equal(body.proxyMaxBytes, 10 * 1024 * 1024);
      assert.deepEqual(body.wispRelays, [...DEFAULT_WISP_RELAYS], 'the browser learns the relay fallback list');
      assert.match(body.version, /^\d+\.\d+\.\d+/);
      assert.match(body.deployTag, /^[0-9a-f]{7}$/);
      assert.match(response.headers.get('cache-control'), /s-maxage=300/);
    });

    test('serves the favicon', async () => {
      const response = await fetch(`${baseUrl}/favicon.svg`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /svg/);
    });

    test('serves the combined browser and worker module with caching', async () => {
      const response = await fetch(`${baseUrl}/app.js`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /javascript/);
      assert.match(response.headers.get('cache-control') ?? '', /max-age=60/);
      const source = await response.text();
      assert.match(source, /export default createWispBareTransport\(\)/);
      assert.match(source, /WISP_TRANSPORT_MODULE = '\/app\.js'/);
      assert.match(source, /BARE_TRANSPORT_MODULE = '\/bare-transport\.js'/);
      assert.match(source, /mux\.setTransport\(WISP_TRANSPORT_MODULE/);
    });

    test('serves static assets with caching', async () => {
      const css = await fetch(`${baseUrl}/assets/css/main.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get('cache-control') ?? '', /max-age=60/);
      assert.ok(css.headers.get('etag'), 'static responses should include an ETag validator');
      const page = await (await fetch(`${baseUrl}/`)).text();
      assert.equal(await css.text(), /<style id="app-styles">([\s\S]*?)<\/style>/.exec(page)?.[1]);

      const uvConfig = await fetch(`${baseUrl}/uv/uv.config.js`);
      assert.equal(uvConfig.status, 200);
      assert.equal(uvConfig.headers.get('cache-control'), 'no-cache');
      assert.ok((await uvConfig.text()).includes("prefix: '/uv/service/'"));

      const mux = await fetch(`${baseUrl}/baremux/index.mjs`, { method: 'HEAD' });
      assert.equal(mux.status, 200);
      assert.match(mux.headers.get('content-type') ?? '', /javascript/);

      const libcurlModule = await fetch(`${baseUrl}/libcurl/libcurl.mjs`, { method: 'HEAD' });
      assert.equal(libcurlModule.status, 200);
      assert.match(libcurlModule.headers.get('content-type') ?? '', /javascript/);

      const libcurlWasm = await fetch(`${baseUrl}/libcurl/libcurl.wasm`, { method: 'HEAD' });
      assert.equal(libcurlWasm.status, 200);
      assert.match(libcurlWasm.headers.get('content-type') ?? '', /application\/wasm/);

      const wispClient = await fetch(`${baseUrl}/wisp-client/wisp-client.mjs`, { method: 'HEAD' });
      assert.equal(wispClient.status, 200);
      assert.match(wispClient.headers.get('content-type') ?? '', /javascript/);

      // Ultraviolet v3 reaches an HTTP Bare server through this pair.
      const bareTransport = await fetch(`${baseUrl}/bare-transport.js`, { method: 'HEAD' });
      assert.equal(bareTransport.status, 200);
      assert.match(bareTransport.headers.get('content-type') ?? '', /javascript/);

      const bareClient = await fetch(`${baseUrl}/bare-client/index.js`);
      assert.equal(bareClient.status, 200);
      assert.match(bareClient.headers.get('content-type') ?? '', /javascript/);
      assert.match(await bareClient.text(), /class BareClient|BareClient as|export \{/, 'the real client is served');

      const refused = await fetch(`${baseUrl}/bare-client/package.json`);
      assert.equal(refused.status, 404, 'only the listed assets are served');
    });

    test('never caches the service worker scripts, but does cache the bundle', async () => {
      const sw = await fetch(`${baseUrl}/uv/sw.js`);
      assert.equal(sw.status, 200);
      assert.equal(sw.headers.get('cache-control'), 'no-cache');
      assert.match(sw.headers.get('content-type') ?? '', /javascript/);

      const bundle = await fetch(`${baseUrl}/uv/uv.bundle.js`);
      assert.equal(bundle.status, 200);
      assert.match(bundle.headers.get('cache-control') ?? '', /immutable/);
    });

    test('compresses the UV bundle and preserves HTTP caching and ranges', async () => {
      const url = `${baseUrl}/uv/uv.bundle.js`;
      const gzip = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(gzip.headers.get('content-encoding'), 'gzip');
      assert.match(gzip.headers.get('vary'), /accept-encoding/i);
      const body = await gzip.text();
      const etag = gzip.headers.get('etag');
      assert.ok(etag);
      const status = await new Promise((resolve, reject) => {
        http
          .get(url, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': etag } }, (response) => {
            response.resume();
            resolve(response.statusCode);
          })
          .on('error', reject);
      });
      assert.equal(status, 304);
      const identity = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(identity.headers.get('content-encoding'), null);
      assert.equal(await identity.text(), body);
      const range = await fetch(url, { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-19' } });
      assert.equal(range.status, 206);
      assert.equal((await range.arrayBuffer()).byteLength, 20);
      const disabled = await fetch(url, { headers: { 'Accept-Encoding': 'gzip', 'x-no-compression': '1' } });
      assert.equal(disabled.headers.get('content-encoding'), null);
    });

    test('stamps the deployment tag on the bootstrap assets (Rammerhead v1.3.1)', async () => {
      const { deployTag } = await (await fetch(`${baseUrl}/api/config`)).json();
      assert.ok(deployTag, 'a deployment always has a tag');

      const sw = await (await fetch(`${baseUrl}/uv/sw.js`)).text();
      for (const asset of ['uv.bundle.js', 'uv.config.js', 'uv.sw.js']) {
        assert.ok(sw.includes(`/uv/${asset}?v=${deployTag}`), `${asset} should carry the tag`);
      }

      const configSource = await (await fetch(`${baseUrl}/uv/uv.config.js`)).text();
      for (const asset of ['uv.handler.js', 'uv.client.js', 'uv.bundle.js', 'uv.config.js', 'uv.sw.js']) {
        assert.ok(configSource.includes(`/uv/${asset}?v=${deployTag}`), `${asset} should carry the tag`);
      }
      assert.ok(configSource.includes("prefix: '/uv/service/'"));
      assert.ok(!configSource.includes('bare:'), 'v3 config carries no Bare endpoint');

      const changed = resolveDeployTag({ env: { DEPLOY_TAG: 'another-deploy' } });
      assert.notEqual(changed, deployTag);
    });

    test('a deployment can pin its own cache tag', async () => {
      const pinned = createServer({
        config: loadConfig({ PORT: '0', LOG_LEVEL: 'silent', DEPLOY_TAG: 'release-42' }),
        logger,
        installCrashGuards: false,
      });
      await new Promise((resolve) => pinned.listen({ port: 0, host: '127.0.0.1' }, resolve));
      try {
        const url = `http://127.0.0.1:${pinned.address().port}`;
        const sw = await (await fetch(`${url}/uv/sw.js`)).text();
        assert.match(sw, /\/uv\/uv\.bundle\.js\?v=release-42/);
        const health = await (await fetch(`${url}/healthz`)).json();
        assert.equal(health.deployTag, 'release-42');
      } finally {
        await pinned.shutdown();
      }
    });

    test('404s are JSON under /api and HTML elsewhere', async () => {
      const api = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(api.status, 404);
      assert.match(api.headers.get('content-type'), /application\/json/);

      const page = await fetch(`${baseUrl}/nope`);
      assert.equal(page.status, 404);
      assert.match(page.headers.get('content-type'), /text\/html/);
      assert.ok((await page.text()).includes('404'));
    });

    test('Wisp endpoint requires a WebSocket and accepts an upgrade', async () => {
      const plainRequest = await fetch(`${baseUrl}/wisp/`);
      assert.equal(plainRequest.status, 426);
      assert.equal(await plainRequest.text(), 'Wisp requires a WebSocket upgrade.');

      const socket = net.createConnection({ host: '127.0.0.1', port: server.address().port });
      let responseText = '';
      try {
        await new Promise((resolve, reject) => {
          socket.setTimeout(3000, () => reject(new Error('Wisp websocket handshake timed out')));
          socket.once('error', reject);
          socket.once('connect', () => {
            socket.write(
              'GET /wisp/ HTTP/1.1\r\n' +
                `Host: 127.0.0.1:${server.address().port}\r\n` +
                'Upgrade: websocket\r\n' +
                'Connection: Upgrade\r\n' +
                'Sec-WebSocket-Version: 13\r\n' +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
            );
          });
          socket.on('data', (chunk) => {
            responseText += chunk.toString('latin1');
            if (responseText.includes('\r\n\r\n')) resolve();
          });
        });
        assert.match(responseText, /^HTTP\/1\.1 101 Switching Protocols/i);
      } finally {
        socket.destroy();
      }
    });

    test('completes a Wisp v2 client handshake', async () => {
      const endpoint = `${baseUrl.replace(/^http/, 'ws')}/wisp/`;
      const connection = new wispClient.ClientConnection(endpoint);
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Wisp protocol handshake timed out')), 3000);
          connection.onopen = () => {
            clearTimeout(timeout);
            resolve();
          };
          connection.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('Wisp protocol handshake failed'));
          };
        });
        assert.equal(connection.connected, true);
      } finally {
        connection.close();
      }
    });

    test('routes the bare prefix to the bare server, not to Express', async () => {
      const response = await fetch(`${baseUrl}/bare/v1/`, { method: 'GET' });
      const text = await response.text();

      assert.notEqual(response.status, 404);
      assert.match(text, /"code"|bad request|Invalid/i);

      for (let i = 0; i < 12; i += 1) {
        const asset = await fetch(`${baseUrl}/bare/v1/`);
        assert.notEqual(asset.status, 429);
      }
    });

    test('answers the Bare manifest cross-origin so a static frontend can use it', async () => {
      // This is what makes the Vercel deployment work: the CDN serves the files and
      // Ultraviolet talks to a Bare server on another origin.
      const response = await fetch(`${baseUrl}/bare/`, { headers: { origin: 'https://app.vercel.app' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), '*');
      const manifest = await response.json();
      assert.ok(manifest.versions.includes('v3'), 'the manifest advertises Bare v3');

      const preflight = await fetch(`${baseUrl}/bare/v3/`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.vercel.app',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'x-bare-url,x-bare-headers',
        },
      });
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-bare|\*/i);
    });

    test('shuts down cleanly', async () => {
      const config = loadConfig({ LOG_LEVEL: 'silent' });
      const disposable = createServer({ config, logger });
      await new Promise((resolve) => disposable.listen({ port: 0, host: '127.0.0.1' }, resolve));
      const firstShutdown = disposable.shutdown();
      const secondShutdown = disposable.shutdown();
      assert.equal(firstShutdown, secondShutdown);
      await Promise.all([firstShutdown, secondShutdown]);
      assert.equal(disposable.listening, false);
    });
  });

  describe('proxy guard against a real bare server', () => {
    let server;
    let baseUrl;
    let destination;
    let destinationPort;
    let hangingDestination;
    let hangingPort;

    const reply = (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'inline; filename="ok.txt"' });
      res.end('hello from destination');
    };

    before(async () => {
      destination = http.createServer(reply);
      await new Promise((resolve) => destination.listen(0, '127.0.0.1', resolve));
      destinationPort = destination.address().port;

      hangingDestination = http.createServer(() => {});
      await new Promise((resolve) => hangingDestination.listen(0, '127.0.0.1', resolve));
      hangingPort = hangingDestination.address().port;

      const config = loadConfig({
        PORT: '0',
        LOG_LEVEL: 'silent',
        BARE_BLOCK_LOCAL: 'false',
        PROXY_STUCK_TIMEOUT: '1',
      });
      server = createServer({ config, logger });
      await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await server.shutdown();
      hangingDestination.closeAllConnections?.();
      destination.closeAllConnections?.();
      await new Promise((resolve) => hangingDestination.close(resolve));
      await new Promise((resolve) => destination.close(resolve));
    });

    const bare = (port, path = '/path?q=1') =>
      fetch(`${baseUrl}/bare/v3/`, {
        headers: {
          'x-bare-url': `http://127.0.0.1:${port}${path}`,
          'x-bare-headers': JSON.stringify({ host: `127.0.0.1:${port}` }),
        },
      });

    test('still proxies a healthy destination', async () => {
      const response = await bare(destinationPort);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-bare-status'), '200');
      assert.equal(await response.text(), 'hello from destination');
    });

    test('proxies a destination whose response headers exceed 16 KiB', async () => {
      // YouTube answers with headers larger than Node's default limit; without
      // installLargeHeaderLimit() the upstream fetch dies with "Header overflow".
      const bigHeaders = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-large': 'a'.repeat(24 * 1024) });
        res.end('large headers ok');
      });
      await new Promise((resolve) => bigHeaders.listen(0, '127.0.0.1', resolve));
      try {
        const result = await new Promise((resolve, reject) => {
          const req = http.request(`http://127.0.0.1:${bigHeaders.address().port}/`, (res) => {
            let text = '';
            res.on('data', (chunk) => (text += chunk));
            res.on('end', () => resolve({ status: res.statusCode, size: res.headers['x-large']?.length, text }));
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(result.status, 200);
        assert.equal(result.size, 24 * 1024);
        assert.equal(result.text, 'large headers ok');
      } finally {
        bigHeaders.closeAllConnections?.();
        await new Promise((resolve) => bigHeaders.close(resolve));
      }
    });

    test('answers 504 instead of hanging on a silent destination', async () => {
      const started = Date.now();
      const response = await bare(hangingPort);

      assert.equal(response.status, 504);
      assert.equal(JSON.parse(await response.text()).code, 'PROXY_TIMEOUT');
      assert.ok(Date.now() - started >= 900, 'the watchdog should have waited for its timeout');
      assert.ok(Date.now() - started < 10_000, 'the watchdog should have fired promptly');
      assert.equal(server.proxyGuard.stats().stuck, 1);
    });

    test('keeps serving after a destination refuses the connection', async () => {
      const refused = await bare(1);
      assert.equal(refused.status, 500);
      assert.match(await refused.text(), /CONNECTION_REFUSED|UNKNOWN/);

      const health = await (await fetch(`${baseUrl}/healthz`)).json();
      assert.equal(typeof health.proxy.requests, 'number');
      assert.ok(health.proxy.requests >= 2);
      assert.equal(health.proxy.stuck, 1, 'the refused connection is not a stuck request');

      const recovered = await bare(destinationPort);
      assert.equal(recovered.status, 200);
    });
  });
}

test('a custom PUBLIC_DIR can override the embedded favicon and stylesheet', async () => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-url-public-'));
  const cssDir = path.join(publicDir, 'assets', 'css');
  fs.mkdirSync(cssDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>Custom</title>');
  fs.writeFileSync(path.join(publicDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(path.join(cssDir, 'main.css'), 'body { color: red; }');

  const config = loadConfig({ PUBLIC_DIR: publicDir, PORT: '0', BARE_ENABLED: 'false' });
  const server = createServer({ config, logger: createLogger('silent'), installCrashGuards: false });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    assert.equal(
      await (await fetch(`${baseUrl}/favicon.svg`)).text(),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    assert.equal(await (await fetch(`${baseUrl}/assets/css/main.css`)).text(), 'body { color: red; }');
    assert.match(await (await fetch(`${baseUrl}/`)).text(), /<title>Custom<\/title>/);
  } finally {
    await server.shutdown();
    fs.rmSync(publicDir, { recursive: true, force: true });
  }
});

// --- Transports ---

// Ultraviolet v3 has no Bare endpoint of its own: the page installs a bare-mux
// transport. These tests cover which endpoints get tried, in what order, and that
// both transports really carry traffic.
{
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
  const logger = createLogger('silent');

  function fakeConnection() {
    const calls = [];
    return {
      calls,
      async setTransport(module, args) {
        calls.push({ module, args });
      },
      async getTransport() {
        return calls.at(-1)?.module ?? '';
      },
    };
  }

  async function startHttpServer(handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      port: server.address().port,
      server,
      async close() {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  }

  function manifestReply(req, res) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ versions: ['v3'], ip_address: true }));
  }

  async function bodyText(body) {
    if (typeof body === 'string') return body;
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
    // Depending on what the browser can transfer, the body is a stream or a buffer.
    if (body && typeof body.getReader === 'function') return await new Response(body).text();
    return String(body);
  }

  describe('resolveWispRelays', () => {
    test('publishes the built-in relays by default', () => {
      assert.deepEqual(resolveWispRelays({}), [...DEFAULT_WISP_RELAYS]);
      assert.ok(DEFAULT_WISP_RELAYS.length >= 4, 'a static deployment needs choices to fail over to');
      for (const relay of DEFAULT_WISP_RELAYS) {
        assert.equal(normalizeWispUrl(relay), relay, `${relay} must already be normalized`);
      }
    });

    test('WISP_RELAYS replaces the list and WISP_RELAYS_ENABLED=false empties it', () => {
      assert.deepEqual(resolveWispRelays({ WISP_RELAYS: 'wss://a.example/wisp, wss://b.example' }), [
        'wss://a.example/wisp/',
        'wss://b.example/',
      ]);
      assert.deepEqual(resolveWispRelays({ WISP_RELAYS_ENABLED: 'false' }), []);
      assert.deepEqual(resolveWispRelays({ WISP_RELAYS_ENABLED: 'false', WISP_RELAYS: 'wss://a.example/' }), []);
      // Junk and duplicates never reach the browser.
      assert.deepEqual(
        resolveWispRelays({ WISP_RELAYS: 'https://a.example/, wss://a.example/wisp/, wss://a.example/wisp, nope' }),
        ['wss://a.example/wisp/'],
      );
      assert.deepEqual(resolveWispRelays({ WISP_RELAYS: '   ' }), [...DEFAULT_WISP_RELAYS], 'blank keeps the defaults');
    });

    test('loadConfig hands the relays to the frontend', () => {
      assert.deepEqual(loadConfig({ PORT: '0', WISP_RELAYS: 'wss://relay.example/wisp/' }).wispRelays, [
        'wss://relay.example/wisp/',
      ]);
      assert.deepEqual(loadConfig({ PORT: '0', WISP_RELAYS_ENABLED: 'false' }).wispRelays, []);
      assert.deepEqual(loadConfig({ PORT: '0' }).wispRelays, [...DEFAULT_WISP_RELAYS]);
    });
  });

  describe('buildTransportPlan', () => {
    const location = { protocol: 'https:', host: 'app.example' };

    test('a self-hosted deployment tries its own servers before any relay', () => {
      const info = {
        deployment: DEPLOYMENT_SELF_HOSTED,
        bareEnabled: true,
        barePrefix: '/bare/',
        wispEnabled: true,
        wispPrefix: '/wisp/',
        wispUrl: null,
        wispRelays: ['wss://relay-a.example/', 'wss://relay-b.example/'],
      };

      assert.deepEqual(buildTransportPlan(info, { location }), [
        { kind: TRANSPORT_WISP, url: 'wss://app.example/wisp/', reason: 'deployment' },
        { kind: TRANSPORT_BARE, url: 'https://app.example/bare/', reason: 'deployment' },
        { kind: TRANSPORT_WISP, url: 'wss://relay-a.example/', reason: 'relay' },
        { kind: TRANSPORT_WISP, url: 'wss://relay-b.example/', reason: 'relay' },
      ]);
    });

    test('a static deployment has nothing of its own, so the relays carry it', () => {
      const info = {
        deployment: DEPLOYMENT_STATIC,
        bareEnabled: true,
        barePrefix: '/bare/',
        bareUrl: '/bare/',
        wispEnabled: false,
        wispUrl: null,
        wispRelays: ['wss://relay-a.example/'],
      };

      assert.deepEqual(
        buildTransportPlan(info, { location }),
        [{ kind: TRANSPORT_WISP, url: 'wss://relay-a.example/', reason: 'relay' }],
        'a same-origin /bare/ answers nothing on a static host',
      );

      const baked = buildTransportPlan({ ...info, bareUrl: 'https://mine.example/bare/' }, { location });
      assert.deepEqual(baked[0], { kind: TRANSPORT_BARE, url: 'https://mine.example/bare/', reason: 'deployment' });
      assert.deepEqual(baked[1], { kind: TRANSPORT_WISP, url: 'wss://relay-a.example/', reason: 'relay' });
    });

    test('what you typed wins, and an endpoint is only tried once', () => {
      const info = {
        deployment: DEPLOYMENT_SELF_HOSTED,
        bareEnabled: true,
        barePrefix: '/bare/',
        wispEnabled: true,
        wispPrefix: '/wisp/',
        wispUrl: 'wss://server.example/wisp/',
        wispRelays: ['wss://server.example/wisp/', 'wss://relay.example/'],
      };

      const plan = buildTransportPlan(info, {
        wispUrl: 'wss://mine.example/wisp',
        bareUrl: 'https://mine.example/bare',
        location,
      });

      assert.deepEqual(
        plan.map((candidate) => `${candidate.kind} ${candidate.url} ${candidate.reason}`),
        [
          'wisp wss://mine.example/wisp/ setting',
          'bare https://mine.example/bare/ setting',
          'wisp wss://server.example/wisp/ deployment',
          'bare https://app.example/bare/ deployment',
          'wisp wss://relay.example/ relay',
        ],
        'the relay that equals the advertised server is not tried twice',
      );
    });

    test('the relay fallback can be switched off or replaced', () => {
      const info = { deployment: DEPLOYMENT_STATIC, bareEnabled: true, bareUrl: '/bare/', wispEnabled: false };

      assert.deepEqual(buildTransportPlan(info, { usePublicRelays: false, location }), []);
      assert.deepEqual(buildTransportPlan(info, { relays: ['wss://only.example/wisp'], location }), [
        { kind: TRANSPORT_WISP, url: 'wss://only.example/wisp/', reason: 'relay' },
      ]);
      assert.deepEqual(buildTransportPlan(info, { relays: [], location }), [], 'an empty list means no relays');
      assert.ok(
        buildTransportPlan(null, { location }).length > DEFAULT_WISP_RELAYS.length,
        'without config.json the same origin and the built-in list still apply',
      );
    });
  });

  describe('connectTransport', () => {
    test('walks the plan until an endpoint answers and installs it in bare-mux', async () => {
      const dead = await startHttpServer((req, res) => {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<html>static 404</html>');
      });
      const alive = await startHttpServer(manifestReply);

      try {
        const connection = fakeConnection();
        const progress = [];
        const plan = [
          { kind: TRANSPORT_BARE, url: `${dead.url}/bare/`, reason: 'deployment' },
          { kind: TRANSPORT_WISP, url: 'wss://dead-relay.example/wisp/', reason: 'relay' },
          { kind: TRANSPORT_BARE, url: `${alive.url}/bare/`, reason: 'relay' },
        ];

        const active = await connectTransport(plan, {
          connection,
          onProgress: (candidate, tried) => progress.push([candidate.url, tried]),
          verifyWisp: async () => {
            throw new Error('relay unreachable');
          },
        });

        assert.equal(active.kind, TRANSPORT_BARE);
        assert.equal(active.url, `${alive.url}/bare/`);
        assert.equal(active.module, BARE_TRANSPORT_MODULE);
        assert.deepEqual(active.versions, ['v3']);
        assert.equal(active.reason, 'relay');
        assert.deepEqual(
          active.failures.map((failure) => failure.url),
          [`${dead.url}/bare/`, 'wss://dead-relay.example/wisp/'],
        );
        assert.match(active.failures[0].error, /HTTP 404/);
        assert.equal(active.failures[1].error, 'relay unreachable');
        assert.deepEqual(
          progress.map(([, tried]) => tried),
          [0, 1, 2],
          'the UI is told how many endpoints were skipped',
        );
        assert.deepEqual(connection.calls, [{ module: BARE_TRANSPORT_MODULE, args: [{ bare: `${alive.url}/bare/` }] }]);
        assert.equal(await getActiveTransport({ connection }), BARE_TRANSPORT_MODULE);
      } finally {
        await dead.close();
        await alive.close();
      }
    });

    test('installs the libcurl transport when a Wisp relay answers', async () => {
      const connection = fakeConnection();
      const active = await connectTransport(
        [{ kind: TRANSPORT_WISP, url: 'wss://relay.example/wisp/', reason: 'relay' }],
        { connection, verifyWisp: async () => {} },
      );

      assert.equal(active.module, WISP_TRANSPORT_MODULE);
      assert.deepEqual(connection.calls, [
        {
          module: WISP_TRANSPORT_MODULE,
          args: [{ wisp: 'wss://relay.example/wisp/', wasm: '/libcurl/libcurl.wasm', connections: [24, 20, 4] }],
        },
      ]);
    });

    test('answers null when every endpoint fails', async () => {
      const connection = fakeConnection();
      const active = await connectTransport(
        [{ kind: TRANSPORT_WISP, url: 'wss://dead.example/wisp/', reason: 'relay' }],
        {
          connection,
          verifyWisp: async () => {
            throw new Error('nope');
          },
        },
      );

      assert.equal(active, null);
      assert.deepEqual(connection.calls, [], 'nothing is installed when nothing answers');
      assert.equal(await getActiveTransport({ connection }), null);
    });

    test('probes a real Wisp server with the shipped client', { timeout: 20_000 }, async () => {
      const config = loadConfig({ PORT: '0', LOG_LEVEL: 'silent', WISP_ENABLED: 'true', BARE_ENABLED: 'false' });
      const server = createServer({ config, logger });
      await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
      const endpoint = `ws://127.0.0.1:${server.address().port}/wisp/`;

      try {
        const connection = fakeConnection();
        const active = await connectTransport([{ kind: TRANSPORT_WISP, url: endpoint, reason: 'deployment' }], {
          connection,
          verifyWisp: (url) => verifyWispEndpoint(url, { loadClient: async () => wispClient }),
        });

        assert.equal(active?.url, endpoint, 'the handshake against our own Wisp server must succeed');
        assert.deepEqual(active.failures, []);
      } finally {
        await server.shutdown();
      }
    });
  });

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
      return { calls, create: (endpoint, options) => sandbox.LightUrlBare.createDirectBare(endpoint, options) };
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

    test('redirects files at or above maxBytes to the origin', async () => {
      const { create } = loadClient(async (url, init) => {
        const target = init.headers.get('x-bare-url');
        if (target.endsWith('/big.bin')) {
          return bareReply({
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(20 * 1024 * 1024) },
          });
        }
        if (target.endsWith('/movie.mp4')) {
          return bareReply({ status: 200, headers: { 'content-type': 'video/mp4' } });
        }
        return bareReply(
          { status: 200, headers: { 'content-type': 'text/html', 'content-length': String(20 * 1024 * 1024) } },
          '<html></html>',
        );
      });
      const client = create('http://bare.test/bare/');

      const big = await client.fetch('https://example.com/big.bin');
      assert.equal(big.status, 307);
      assert.equal(big.headers.get('location'), 'https://example.com/big.bin#__light_direct');

      const movie = await client.fetch('https://example.com/movie.mp4');
      assert.equal(movie.status, 200, 'a short stream without a length stays proxied');
      assert.equal(movie.headers.get('location'), null);

      const page = await client.fetch('https://example.com/page');
      assert.equal(page.status, 200, 'large HTML stays proxied so its URLs keep working');
      assert.equal(await page.text(), '<html></html>');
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
  });

  describe('bare-transport.js', () => {
    let upstream;
    let server;
    let bareUrl;

    before(async () => {
      upstream = await startHttpServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': req.url });
        res.end(`hello from ${req.url}`);
      });

      const config = loadConfig({ PORT: '0', LOG_LEVEL: 'silent', BARE_BLOCK_LOCAL: 'false' });
      server = createServer({ config, logger });
      await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
      bareUrl = `http://127.0.0.1:${server.address().port}/bare/`;
    });

    after(async () => {
      await server.shutdown();
      await upstream.close();
    });

    test('is the default-exported transport class bare-mux loads', async () => {
      const module = await import('./public/bare-transport.js?contract');
      assert.equal(typeof module.default, 'function', 'bare-mux imports `{ default }` from the module path');

      const transport = new module.default();
      assert.equal(transport.ready, false);
      assert.deepEqual(transport.meta(), {});
      await assert.rejects(transport.init(), /Bare server URL is required/);
    });

    test('carries a request through a real Bare server', { timeout: 20_000 }, async () => {
      const Transport = createBareHttpTransport(() => import('@tomphttp/bare-client'));
      const transport = new Transport({ bare: bareUrl });
      assert.equal(transport.ready, false, 'the client is built on demand');

      await transport.init();
      await transport.init();
      assert.equal(transport.ready, true, 'init is shared and repeatable');

      const target = new URL(`${upstream.url}/page?q=1`);
      const response = await transport.request(target, 'GET', null, { 'x-from': 'test' }, undefined);

      assert.equal(response.status, 200);
      assert.match(String(response.headers['x-upstream']), /\/page\?q=1/);
      assert.match(await bodyText(response.body), /hello from \/page\?q=1/);
    });

    test('buffers a ReadableStream request body before sending', { timeout: 20_000 }, async () => {
      // bare-mux hands request bodies over as streams; a streaming POST must not
      // be passed straight to fetch() (Chrome rejects it inside a SharedWorker).
      const echo = await startHttpServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(`method=${req.method} body=${body}`);
        });
      });
      try {
        const Transport = createBareHttpTransport(() => import('@tomphttp/bare-client'));
        const transport = new Transport({ bare: bareUrl });
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('streamed payload'));
            controller.close();
          },
        });

        const response = await transport.request(
          new URL(`${echo.url}/post`),
          'POST',
          stream,
          { 'content-type': 'text/plain' },
          undefined,
        );

        assert.equal(response.status, 200);
        assert.match(await bodyText(response.body), /method=POST body=streamed payload/);
      } finally {
        await echo.close();
      }
    });

    test('bridges a WebSocket through the same server', { timeout: 30_000 }, async () => {
      const wsUpstream = http.createServer();
      const sockets = new WebSocketServer({ server: wsUpstream });
      sockets.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${data}`)));
      await new Promise((resolve) => wsUpstream.listen(0, '127.0.0.1', resolve));

      try {
        const Transport = createBareHttpTransport(() => import('@tomphttp/bare-client'));
        const transport = new Transport({ bare: bareUrl });
        await transport.init();

        let resolveOpen;
        let resolveMessage;
        const opened = new Promise((resolve) => (resolveOpen = resolve));
        const message = new Promise((resolve) => (resolveMessage = resolve));
        const errors = [];
        const closed = [];

        const [send, close] = transport.connect(
          new URL(`ws://127.0.0.1:${wsUpstream.address().port}/socket`),
          [],
          { 'user-agent': 'node-test' },
          () => resolveOpen(),
          (data) => resolveMessage(typeof data === 'string' ? data : new TextDecoder().decode(data)),
          (code) => closed.push(code),
          (error) => errors.push(error),
        );

        const race = (promise, label) =>
          Promise.race([
            promise,
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error(`${label} timed out (errors: ${errors.join('; ') || 'none'})`)),
                10_000,
              ),
            ),
          ]);

        await race(opened, 'the proxied WebSocket');
        send('hello');
        assert.equal(await race(message, 'the first message'), 'echo:hello');

        close();
        assert.deepEqual(errors, []);
        assert.ok(closed.length <= 1);
      } finally {
        sockets.close();
        wsUpstream.closeAllConnections?.();
        await new Promise((resolve) => wsUpstream.close(resolve));
      }
    });

    test('reports a server that is not there and stays retryable', async () => {
      const Transport = createBareHttpTransport(() => import('@tomphttp/bare-client'));
      const transport = new Transport({ bare: 'http://127.0.0.1:1/bare/' });

      await assert.rejects(transport.init(), /fetch/i);
      assert.equal(transport.ready, false);
      assert.equal(transport.client, null, 'a failed init does not keep a broken client');
    });

    test('ships with the Bare client it wraps', () => {
      assert.ok(fs.existsSync(path.join(publicDir, 'bare-transport.js')));
      assert.ok(
        fs.existsSync(
          path.join(path.dirname(publicDir), 'node_modules', '@tomphttp', 'bare-client', 'dist', 'index.js'),
        ),
        '@tomphttp/bare-client must be installed to be served at /bare-client/index.js',
      );
    });
  });
}

// --- Wisp transport ---

{
  function createMockLibcurl() {
    const calls = [];
    class Session {
      set_connections(...limits) {
        calls.push(['limits', ...limits]);
      }

      async fetch(url, options) {
        calls.push(['fetch', url, options]);
        return {
          body: 'response body',
          raw_headers: [
            ['content-type', 'text/plain'],
            ['set-cookie', 'first=1'],
            ['set-cookie', 'second=2'],
          ],
          headers: {},
          status: 201,
          statusText: 'Created',
        };
      }
    }

    class Socket {
      constructor(url, protocols, options) {
        Object.assign(this, { url, protocols, options, protocol: protocols[0] || '' });
        calls.push(['socket', url, protocols, options, this]);
      }

      send(data) {
        calls.push(['send', data]);
      }

      close() {
        calls.push(['close']);
      }
    }

    return {
      calls,
      libcurl: {
        set_websocket: (url) => calls.push(['wisp', url]),
        load_wasm: async (url) => calls.push(['wasm', url]),
        HTTPSession: Session,
        WebSocket: Socket,
      },
    };
  }

  describe('Wisp BareMux transport adapter', () => {
    test('exports a transport that can be loaded in a worker without a document', { timeout: 5000 }, async () => {
      assert.equal(typeof WispBareTransport, 'function');
      const worker = new Worker(
        `const { parentPort, workerData } = require('node:worker_threads');
         import(workerData).then(({ default: Transport }) => {
           const instance = new Transport({ wisp: 'wss://relay.example.test/wisp/' });
           parentPort.postMessage({ document: typeof document, ready: instance.ready, init: typeof instance.init });
         }).catch((error) => { throw error; });`,
        { eval: true, workerData: new URL('./public/app.js', import.meta.url).href },
      );
      try {
        const [message] = await once(worker, 'message');
        assert.deepEqual(message, { document: 'undefined', ready: false, init: 'function' });
      } finally {
        await worker.terminate();
      }
    });

    test('shares initialization and can retry after a failed load', async () => {
      const { calls, libcurl } = createMockLibcurl();
      let attempts = 0;
      const loadWasm = libcurl.load_wasm;
      libcurl.load_wasm = async (url) => {
        if (++attempts === 1) throw new Error('temporary failure');
        await new Promise((resolve) => setImmediate(resolve));
        await loadWasm(url);
      };
      const Transport = createWispBareTransport(libcurl);
      const transport = new Transport({ wisp: 'wss://relay.example.test/wisp/' });
      assert.deepEqual(calls, [], 'initialization is lazy');
      await assert.rejects(transport.init(), /temporary failure/);
      await Promise.all([transport.init(), transport.init()]);
      assert.equal(attempts, 2);
      assert.equal(transport.ready, true);
      assert.equal(calls.filter(([kind]) => kind === 'wasm').length, 1);
    });

    test('initializes libcurl.js with Wisp and a conservative connection pool', async () => {
      const { calls, libcurl } = createMockLibcurl();
      const Transport = createWispBareTransport(libcurl);
      const transport = new Transport({
        wisp: 'wss://relay.example.test/wisp/',
        wasm: '/libcurl/libcurl.wasm',
        connections: [24, 20, 4],
      });

      await transport.init();
      await transport.init();

      assert.equal(transport.ready, true);
      assert.deepEqual(calls, [
        ['wisp', 'wss://relay.example.test/wisp/'],
        ['wasm', '/libcurl/libcurl.wasm'],
        ['limits', 24, 20, 4],
      ]);
    });

    test('adapts fetch requests and preserves repeated response headers', async () => {
      const { calls, libcurl } = createMockLibcurl();
      const Transport = createWispBareTransport(libcurl);
      const transport = new Transport({ wisp: 'wss://relay.example.test/wisp/' });
      const requestBody = new Blob(['upload']);

      const response = await transport.request(
        new URL('https://example.test/path'),
        'POST',
        requestBody,
        { 'x-test': ['one', 'two'] },
        undefined,
      );

      assert.equal(response.body, 'response body');
      assert.equal(response.status, 201);
      assert.equal(response.statusText, 'Created');
      assert.deepEqual(response.headers, {
        'content-type': 'text/plain',
        'set-cookie': ['first=1', 'second=2'],
      });
      assert.deepEqual(calls.at(-1), [
        'fetch',
        'https://example.test/path',
        {
          method: 'POST',
          body: requestBody,
          headers: { 'x-test': 'one, two' },
          signal: undefined,
          redirect: 'manual',
        },
      ]);
    });

    test('adapts WebSocket callbacks and closes through libcurl.js', async () => {
      const { calls, libcurl } = createMockLibcurl();
      const Transport = createWispBareTransport(libcurl);
      const transport = new Transport({ wisp: 'wss://relay.example.test/wisp/' });
      await transport.init();
      const opened = [];
      const received = [];
      const closed = [];
      const failures = [];
      const [send, close] = transport.connect(
        new URL('wss://example.test/socket'),
        ['chat'],
        { authorization: 'token' },
        (protocol) => opened.push(protocol),
        (data) => received.push(data),
        (code, reason) => closed.push([code, reason]),
        (error) => failures.push(error),
      );

      const socketCall = calls.find((call) => call[0] === 'socket');
      assert.equal(socketCall[1], 'wss://example.test/socket');
      assert.deepEqual(socketCall[3], { headers: { authorization: 'token' } });
      const socket = socketCall[4];
      socket.onopen();
      socket.onmessage({ data: 'reply' });
      socket.onclose({ code: 1006, reason: 'disconnected' });
      send('hello');
      close();
      assert.ok(calls.some((call) => call[0] === 'send' && call[1] === 'hello'));
      assert.ok(calls.some((call) => call[0] === 'close'));
      assert.deepEqual(opened, ['chat']);
      assert.deepEqual(received, ['reply']);
      assert.deepEqual(closed, [[1006, 'disconnected']]);
      assert.deepEqual(failures, []);
    });

    test('requires an endpoint before initializing', async () => {
      const { libcurl } = createMockLibcurl();
      const Transport = createWispBareTransport(libcurl);
      await assert.rejects(new Transport().init(), /WISP_URL is required/);
    });
  });
}
