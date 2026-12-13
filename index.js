import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { hostname, networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants } from 'node:zlib';
import { createBareServer } from '@tomphttp/bare-server-node';
import compression from 'compression';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const isStaticBuild = isEntrypoint && process.argv[2] === '--build-static';

// The static builder previously read its environment directly; only the server loads .env.
if (!isStaticBuild) dotenv.config({ quiet: true });

// --- Deployment profiles ---

// Two profiles, and nothing in between:
//
//   static      Vercel and other static hosts. `npm run build:static` publishes
//               `dist/` (Ultraviolet + the service worker) and the host serves
//               files only. No Node runtime, so no Bare server: the frontend
//               talks to a Bare endpoint on a server you run, either baked in
//               with BARE_URL or chosen in the 接続 panel.
//   self-hosted Node, Docker, Render, Railway, … The same process serves the
//               frontend and mounts the Bare server (`BARE_ENABLED`), plus
//               crash guards, compression and graceful shutdown.
export const DEPLOYMENT_SELF_HOSTED = 'self-hosted';
export const DEPLOYMENT_STATIC = 'static';

// --- Deployment cache tags ---

// Cache-tag approach adapted from Rammerhead v1.3.1.

export const TAG_PARAM = 'v';

const VALID_TAG = /^[A-Za-z0-9_-]{1,32}$/;

const directoryHashes = new Map();

export function normalizeDeployTag(value) {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  return VALID_TAG.test(tag) ? tag : null;
}

export function tagFromSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim()) return null;
  return createHash('sha256').update(`cache-tag|${secret.trim()}`).digest('hex').slice(0, 7);
}

function listFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(filePath));
    else if (entry.isFile()) files.push(filePath);
  }
  return files;
}

export function hashDirectory(dir) {
  if (directoryHashes.has(dir)) return directoryHashes.get(dir);

  let digest = null;
  try {
    const hash = createHash('sha256');
    for (const file of listFiles(dir)) {
      hash.update(path.relative(dir, file));
      hash.update('\0');
      hash.update(fs.readFileSync(file));
      hash.update('\0');
    }
    digest = hash.digest('hex').slice(0, 7);
  } catch {
    digest = null;
  }

  directoryHashes.set(dir, digest);
  return digest;
}

export function resolveDeployTag({ env = process.env, uvDir } = {}) {
  return (
    normalizeDeployTag(env.DEPLOY_TAG) ?? tagFromSecret(env.DEPLOY_SECRET) ?? (uvDir ? hashDirectory(uvDir) : null)
  );
}

export function tagAssetUrl(url, tag) {
  if (!normalizeDeployTag(tag) || typeof url !== 'string' || !url) return url;
  if (!url.startsWith('/')) return url;
  if (new RegExp(`[?&]${TAG_PARAM}=`).test(url)) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${TAG_PARAM}=${tag}`;
}

export function tagUvConfigSource(source, tag) {
  if (!normalizeDeployTag(tag) || typeof source !== 'string') return source;
  return source.replace(
    /(\b(?:handler|client|bundle|config|sw)\s*:\s*)(['"])([^'"]*)\2/g,
    (_match, prefix, quote, url) => `${prefix}${quote}${tagAssetUrl(url, tag)}${quote}`,
  );
}

export function tagServiceWorkerSource(source, tag) {
  if (!normalizeDeployTag(tag) || typeof source !== 'string') return source;
  return source.replace(/(['"])(\/uv\/[^'"]*)\1/g, (_match, quote, url) => `${quote}${tagAssetUrl(url, tag)}${quote}`);
}

// --- Configuration ---

const DEFAULTS = {
  PORT: '8080',
  HOST: '0.0.0.0',
  PUBLIC_DIR: path.join(projectRoot, 'public'),
  BARE_PREFIX: '/bare/',
  BARE_ENABLED: 'true',
  BARE_BLOCK_LOCAL: 'true',
  BARE_MAX_REQUESTS_PER_IP: '600',
  CORS_ORIGIN: '*',
  TRUST_PROXY: 'false',
  COMPRESS: 'true',
  STATIC_MAX_AGE: '3600',
  LOG_LEVEL: 'info',
  SHUTDOWN_TIMEOUT: '10',
  APP_NAME: 'Light-URL',
  PROXY_STUCK_TIMEOUT: '180',
  // Responses at least this large are handed to the browser as a redirect to
  // the origin instead of being streamed through the proxy. 0 proxies everything.
  PROXY_MAX_BYTES: '10485760',
};

function readString(env, key) {
  const value = env[key];
  return value === undefined || value === '' ? DEFAULTS[key] : String(value);
}

function readInt(env, key, fallback = DEFAULTS[key]) {
  const raw = env[key];
  if (raw === undefined || raw === '') return Number.parseInt(fallback, 10);
  if (!/^-?\d+$/.test(String(raw))) return Number.parseInt(fallback, 10);
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.parseInt(fallback, 10);
}

function readBool(env, key) {
  return !['false', '0', 'no', 'off'].includes(readString(env, key).toLowerCase());
}

function normalizePrefix(value, fallback) {
  const segments = String(value).split('/').filter(Boolean);
  if (!segments.length || segments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) return fallback;
  return `/${segments.join('/')}/`;
}

export function loadConfig(env = process.env) {
  const requestedPort = readInt(env, 'PORT');
  const requestedMaxAge = readInt(env, 'STATIC_MAX_AGE', '3600');
  const requestedBareLimit = readInt(env, 'BARE_MAX_REQUESTS_PER_IP', '600');
  const requestedShutdownTimeout = readInt(env, 'SHUTDOWN_TIMEOUT', '10');
  const requestedStuckTimeout = readInt(env, 'PROXY_STUCK_TIMEOUT', '180');
  const requestedProxyMaxBytes = readInt(env, 'PROXY_MAX_BYTES', '10485760');
  const logLevel = readString(env, 'LOG_LEVEL').toLowerCase();
  const publicDir = path.resolve(readString(env, 'PUBLIC_DIR'));

  return {
    port: requestedPort >= 0 && requestedPort <= 65535 ? requestedPort : 8080,
    host: readString(env, 'HOST'),
    publicDir,
    barePrefix: normalizePrefix(readString(env, 'BARE_PREFIX'), '/bare/'),
    bareEnabled: readBool(env, 'BARE_ENABLED'),
    bareBlockLocal: readBool(env, 'BARE_BLOCK_LOCAL'),
    bareMaxRequestsPerIp: requestedBareLimit >= 1 && requestedBareLimit <= 1_000_000 ? requestedBareLimit : 600,
    corsOrigin: readString(env, 'CORS_ORIGIN'),
    trustProxy: readBool(env, 'TRUST_PROXY'),
    compress: readBool(env, 'COMPRESS'),
    staticMaxAge: requestedMaxAge >= 0 && requestedMaxAge <= 31_536_000 ? requestedMaxAge : 3600,
    logLevel: ['silent', 'error', 'warn', 'info', 'debug'].includes(logLevel) ? logLevel : 'info',
    shutdownTimeout: requestedShutdownTimeout > 0 ? requestedShutdownTimeout : 10,
    proxyStuckTimeout: requestedStuckTimeout >= 0 && requestedStuckTimeout <= 3600 ? requestedStuckTimeout : 180,
    proxyMaxBytes: requestedProxyMaxBytes >= 0 ? requestedProxyMaxBytes : 10485760,
    deployTag: resolveDeployTag({ env, uvDir: path.join(publicDir, 'uv') }),
    appName: readString(env, 'APP_NAME'),
    version: process.env.npm_package_version ?? '3.0.0',
  };
}

export const config = loadConfig();

// --- Logging ---

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const emit = (lvl, args) => {
    if (LEVELS[lvl] > threshold) return;
    const stamp = new Date().toISOString();
    const stream = lvl === 'error' || lvl === 'warn' ? console.error : console.log;
    stream(`[${stamp}] ${lvl.toUpperCase().padEnd(5)} light-url:`, ...args);
  };

  return {
    level,
    error: (...args) => emit('error', args),
    warn: (...args) => emit('warn', args),
    info: (...args) => emit('info', args),
    debug: (...args) => emit('debug', args),
  };
}

// --- Proxy and network guards ---

// Network and header guards adapted from Rammerhead v1.3.1.

const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_CHAR',
  'ERR_INVALID_HTTP_TOKEN',
  'ERR_INVALID_PROTOCOL',
  'ERR_STREAM_PREMATURE_CLOSE',
  'HPE_INVALID_HEADER_TOKEN',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const NETWORK_ERROR_MESSAGE =
  /ECONNABORTED|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ERR_INVALID_|NGHTTP2_|aborted|other side closed|socket hang up|terminated|fetch failed/i;

const INVALID_HEADER_CHARS = /[^\t\x20-\x7e\x80-\xff]/;
const CONTROL_HEADER_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/g;

// Node's default 16 KiB header limit rejects large sites (YouTube sends far
// bigger response headers), and a proxied request then dies with
// "Parse Error: Header overflow". bare-server-node calls node:http(s).request
// directly without an option to raise the limit, so the limit is lifted here.
export const MAX_HTTP_HEADER_SIZE = 64 * 1024;

export function installLargeHeaderLimit(maxHeaderSize = MAX_HTTP_HEADER_SIZE) {
  for (const module of [http, https]) {
    if (module.request.enlargedHeaders) continue;
    const original = module.request;
    const patched = function requestWithLargeHeaders(...args) {
      if (typeof args[0] === 'string' || args[0] instanceof URL) {
        if (args.length === 1) args.push({ maxHeaderSize });
        else if (typeof args[1] === 'function') args.splice(1, 0, { maxHeaderSize });
        else args[1] = args[1] && typeof args[1] === 'object' ? { maxHeaderSize, ...args[1] } : { maxHeaderSize };
      } else if (args[0] && typeof args[0] === 'object') {
        args[0] = { maxHeaderSize, ...args[0] };
      }
      return original.apply(this, args);
    };
    patched.enlargedHeaders = true;
    module.request = patched;
  }
}

export function isNetworkError(error) {
  if (!error || typeof error !== 'object') return false;
  if (typeof error.code === 'string' && NETWORK_ERROR_CODES.has(error.code)) return true;
  if (typeof error.message === 'string' && NETWORK_ERROR_MESSAGE.test(error.message)) return true;
  return false;
}

export function sanitizeHeaderValue(value) {
  if (typeof value !== 'string' || !INVALID_HEADER_CHARS.test(value)) return value;
  return Buffer.from(value.replace(CONTROL_HEADER_CHARS, ''), 'utf8').toString('latin1');
}

function mapHeaderValue(value, onChange) {
  if (Array.isArray(value)) return value.map((entry) => mapHeaderValue(entry, onChange));
  const sanitized = sanitizeHeaderValue(value);
  if (sanitized !== value) onChange();
  return sanitized;
}

export function sanitizeHeaders(headers, onChange = () => {}) {
  if (!headers || typeof headers !== 'object') return headers;
  if (Array.isArray(headers)) {
    return headers.map((pair) => {
      if (!Array.isArray(pair) || pair.length < 2) return pair;
      return [pair[0], mapHeaderValue(pair[1], onChange)];
    });
  }

  const sanitized = {};
  for (const name of Object.keys(headers)) sanitized[name] = mapHeaderValue(headers[name], onChange);
  return sanitized;
}

export function installHeaderSanitizer(res, stats) {
  const originalWriteHead = res.writeHead;
  const originalSetHeader = res.setHeader;
  const originalAppendHeader = res.appendHeader;

  const onChange = () => {
    if (stats) stats.sanitizedHeaders += 1;
  };

  res.writeHead = function writeHeadWithSanitizedHeaders(statusCode, statusMessage, headers) {
    if (statusMessage === undefined || statusMessage === null || typeof statusMessage === 'string') {
      return originalWriteHead.call(this, statusCode, statusMessage, sanitizeHeaders(headers, onChange));
    }
    return originalWriteHead.call(this, statusCode, sanitizeHeaders(statusMessage, onChange));
  };

  if (typeof originalSetHeader === 'function') {
    res.setHeader = function setHeaderSanitized(name, value) {
      return originalSetHeader.call(this, name, mapHeaderValue(value, onChange));
    };
  }
  if (typeof originalAppendHeader === 'function') {
    res.appendHeader = function appendHeaderSanitized(name, value) {
      return originalAppendHeader.call(this, name, mapHeaderValue(value, onChange));
    };
  }

  return () => {
    res.writeHead = originalWriteHead;
    if (typeof originalSetHeader === 'function') res.setHeader = originalSetHeader;
    if (typeof originalAppendHeader === 'function') res.appendHeader = originalAppendHeader;
  };
}

function trimTarget(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.length > 120 ? `${value.slice(0, 120)}…` : value;
  return trimmed || null;
}

export function describeTarget(req) {
  const headers = req?.headers ?? {};
  const url = headers['x-bare-url'];
  if (typeof url === 'string' && url) return trimTarget(url);

  const host = headers['x-bare-host'];
  if (typeof host === 'string' && host) {
    const path = typeof headers['x-bare-path'] === 'string' ? headers['x-bare-path'] : '/';
    return trimTarget(`${headers['x-bare-protocol'] ?? 'https:'}//${host}${path}`);
  }

  return trimTarget(req?.url ?? '');
}

function writeProxyError(res, status, code, message) {
  const body = JSON.stringify({ code, id: `error.${code}`, message });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function createProxyGuard({ logger, stuckTimeoutMs = 0 }) {
  const stats = { requests: 0, upgrades: 0, errors: 0, stuck: 0, sanitizedHeaders: 0 };

  const failRequest = (req, res, error) => {
    const target = `${req?.method ?? '?'} ${describeTarget(req) ?? '?'}`;

    if (res.writableEnded || res.destroyed) {
      logger.debug(`ignoring error from a settled proxy request (${target}): ${error?.message ?? error}`);
      return;
    }

    stats.errors += 1;
    if (res.headersSent) {
      logger.warn(`proxy response aborted mid-body (${target}):`, error?.message ?? error);
      res.destroy?.(error);
      return;
    }

    logger.error(`proxy request failed (${target}):`, error?.stack ?? error);
    try {
      writeProxyError(res, 502, 'PROXY_REQUEST_FAILED', 'The proxy could not complete this request.');
    } catch {
      res.destroy?.(error);
    }
  };

  return {
    stats: () => ({ ...stats }),

    handleRequest(bareServer, req, res) {
      stats.requests += 1;
      const restoreHeaders = installHeaderSanitizer(res, stats);

      let released = false;
      let timer = null;
      const release = () => {
        if (released) return;
        released = true;
        if (timer) clearTimeout(timer);
        restoreHeaders();
      };
      res.once('finish', release);
      res.once('close', release);

      if (stuckTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (res.headersSent || res.writableEnded) return;
          stats.stuck += 1;
          logger.warn(
            `stuck request: no response after ${stuckTimeoutMs / 1000}s from ${describeTarget(req) ?? 'destination'}`,
          );
          try {
            writeProxyError(res, 504, 'PROXY_TIMEOUT', 'The destination did not respond in time.');
          } catch {}
          req?.socket?.destroy();
        }, stuckTimeoutMs);
        timer.unref?.();
      }

      Promise.resolve()
        .then(() => bareServer.routeRequest(req, res))
        .catch((error) => failRequest(req, res, error));
    },

    handleUpgrade(bareServer, req, socket, head) {
      stats.upgrades += 1;
      socket.once('error', (error) => {
        const message = `${req?.method ?? '?'} ${describeTarget(req) ?? '?'}: ${error?.message ?? error}`;
        if (isNetworkError(error)) {
          logger.debug('proxy socket closed with an error:', message);
        } else {
          stats.errors += 1;
          logger.warn('proxy socket error:', message);
        }
        socket.destroy();
      });

      Promise.resolve()
        .then(() => bareServer.routeUpgrade(req, socket, head))
        .catch((error) => {
          stats.errors += 1;
          logger.error(
            `proxy upgrade failed (${req?.method ?? '?'} ${describeTarget(req) ?? '?'}):`,
            error?.stack ?? error,
          );
          socket.destroy();
        });
    },
  };
}

let processGuardsInstalled = false;

export function installProcessGuards(logger) {
  if (processGuardsInstalled) return false;
  processGuardsInstalled = true;

  process.on('uncaughtException', (error, origin) => {
    if (!isNetworkError(error)) throw error;
    logger.error(`avoided crash (${origin}): ${error?.message ?? error}`);
    if (error?.stack) logger.debug(error.stack.split('\n').slice(1, 6).join('\n'));
  });

  return true;
}

// --- HTTP application ---

// Re-read on every navigation: they decide where Ultraviolet connects, so a stale
// copy would keep pointing at an old endpoint after an upgrade.
const NO_CACHE_UV_FILES = new Set(['sw.js', 'uv.sw.js', 'uv.config.js']);
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#33d6ff"/>
  </linearGradient></defs>
  <rect width="64" height="64" rx="16" fill="url(#g)"/>
  <path d="M34 12 20 38h9l-3 14 18-27h-10z" fill="#fff"/>
</svg>`;

function inlinePageStyles(html) {
  return /<style\s+id=["']app-styles["']\s*>([\s\S]*?)<\/style>/i.exec(html)?.[1] ?? null;
}

// A CSP would block the scripts injected into proxied pages.
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.removeHeader('X-Powered-By');
  next();
}

export function createApp({ config, logger = createLogger(config.logLevel) }) {
  const app = express();
  const startedAt = Date.now();

  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  if (config.compress) {
    app.use(
      compression({
        level: zlibConstants.Z_BEST_SPEED,
        threshold: 1024,
        filter: (req, res) => {
          if (req.headers['x-no-compression']) return false;
          return compression.filter(req, res);
        },
      }),
    );
  }

  app.use(securityHeaders);
  app.use(cors({ origin: config.corsOrigin }));

  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const uptimeSeconds = Math.round((Date.now() - startedAt) / 1000);
    res.status(200).json({
      status: 'ok',
      name: config.appName,
      version: config.version,
      deployment: DEPLOYMENT_SELF_HOSTED,
      uptimeSeconds,
      node: process.version,
      bareServer: config.bareEnabled ? { enabled: true, prefix: config.barePrefix } : { enabled: false },
      deployTag: config.deployTag,
      proxy: app.locals.proxyStats?.() ?? null,
      memoryRssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });
  });

  // `/api/config.json` is what the static build publishes, so one URL works on both deployments.
  app.get(['/api/config', '/api/config.json'], (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=60');
    res.json({
      name: config.appName,
      version: config.version,
      deployment: DEPLOYMENT_SELF_HOSTED,
      barePrefix: config.barePrefix,
      bareEnabled: config.bareEnabled,
      proxyMaxBytes: config.proxyMaxBytes,
      deployTag: config.deployTag,
    });
  });

  app.use(
    '/assets',
    express.static(path.join(config.publicDir, 'assets'), {
      maxAge: config.staticMaxAge * 1000,
      extensions: false,
    }),
  );
  if (config.deployTag) {
    const uvDir = path.join(config.publicDir, 'uv');
    const transformed = new Map();
    const bootstrap = (file, transform) => (req, res, next) => {
      if (!transformed.has(file)) {
        let source;
        try {
          source = transform(fs.readFileSync(path.join(uvDir, file), 'utf8'));
        } catch (error) {
          next(error);
          return;
        }
        transformed.set(file, source);
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.send(transformed.get(file));
    };

    app.get(
      '/uv/sw.js',
      bootstrap('sw.js', (source) => tagServiceWorkerSource(source, config.deployTag)),
    );
    app.get(
      '/uv/uv.config.js',
      bootstrap('uv.config.js', (source) => tagUvConfigSource(source, config.deployTag)),
    );
  }

  app.use(
    '/uv',
    express.static(path.join(config.publicDir, 'uv'), {
      maxAge: 60 * 60 * 1000 * 24 * 7,
      immutable: true,
      setHeaders: (res, filePath) => {
        // The bootstrap scripts are re-read on every navigation so an upgrade or a
        // deploy tag takes effect immediately.
        if (NO_CACHE_UV_FILES.has(path.basename(filePath))) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );
  app.use(
    express.static(config.publicDir, {
      index: false,
      maxAge: config.staticMaxAge * 1000,
    }),
  );

  const indexHtml = path.join(config.publicDir, 'index.html');

  // Keep the old stylesheet URL available to previously loaded pages.
  let pageStyles;
  app.get('/assets/css/main.css', (req, res, next) => {
    try {
      if (pageStyles === undefined) pageStyles = inlinePageStyles(fs.readFileSync(indexHtml, 'utf8'));
      if (pageStyles === null) return next();
      res.setHeader('Cache-Control', `public, max-age=${config.staticMaxAge}`);
      res.type('text/css').send(pageStyles);
    } catch (error) {
      next(error);
    }
  });

  // A custom PUBLIC_DIR may still provide its own favicon through express.static above.
  app.get('/favicon.svg', (req, res) => {
    res.setHeader('Cache-Control', `public, max-age=${config.staticMaxAge}`);
    res.type('image/svg+xml').send(faviconSvg);
  });

  // Proxied pages rarely declare an icon for this origin, so browsers ask for
  // /favicon.ico and log a 404 on every page.
  app.get('/favicon.ico', (req, res) => {
    res.setHeader('Cache-Control', `public, max-age=${config.staticMaxAge}`);
    res.status(204).end();
  });

  app.get(['/', '/settings'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexHtml);
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith(config.barePrefix)) {
      res.status(404).json({ error: 'Not Found', path: req.path });
      return;
    }
    res
      .status(404)
      .type('html')
      .send(
        `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>404 — ${config.appName}</title></head>` +
          `<body style="font-family:system-ui,sans-serif;padding:3rem;text-align:center">` +
          `<h1>404</h1><p>このページは見つかりませんでした。</p>` +
          `<p><a href="/">トップページへ戻る</a></p></body></html>`,
      );
  });

  app.use((err, req, res, next) => {
    logger.error('unhandled request error:', err);
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({
      error: status === 500 ? 'Internal Server Error' : err.message,
    });
  });

  app.locals.logger = logger;
  return app;
}

// --- Bare server ---

export function createProxyServer({ config, logger, app, barePrefix = config.barePrefix, installCrashGuards = true }) {
  installLargeHeaderLimit();
  const server = http.createServer({ maxHeaderSize: MAX_HTTP_HEADER_SIZE });
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;

  if (installCrashGuards && installProcessGuards(logger)) {
    logger.debug('installed process-level proxy crash guards');
  }

  const guard = createProxyGuard({ logger, stuckTimeoutMs: config.proxyStuckTimeout * 1000 });
  app.locals.proxyStats = guard.stats;

  const bareServer = config.bareEnabled
    ? createBareServer(barePrefix, {
        logErrors: false,
        // Prevent access to private services unless explicitly enabled.
        blockLocal: config.bareBlockLocal,
        connectionLimiter: {
          maxConnectionsPerIP: config.bareMaxRequestsPerIp,
          windowDuration: 60,
          blockDuration: 60,
        },
      })
    : null;

  server.on('request', (req, res) => {
    if (logger.level === 'debug') {
      const started = process.hrtime.bigint();
      const proxied = bareServer?.shouldRoute(req) ? describeTarget(req) : null;
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const target = proxied ? ` → ${proxied}` : '';
        logger.debug(`${req.method} ${req.url}${target} → ${res.statusCode} (${ms.toFixed(1)}ms)`);
      });
    }

    if (bareServer?.shouldRoute(req)) {
      if (!config.trustProxy) {
        // Do not let clients spoof the IP used by Bare's limiter.
        delete req.headers['x-forwarded-for'];
        delete req.headers['x-real-ip'];
      }
      guard.handleRequest(bareServer, req, res);
      return;
    }
    app(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    if (bareServer?.shouldRoute(req)) {
      if (!config.trustProxy) {
        delete req.headers['x-forwarded-for'];
        delete req.headers['x-real-ip'];
      }
      guard.handleUpgrade(bareServer, req, socket, head);
      return;
    }
    socket.end();
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    logger.debug('client error:', err.message);
  });

  server.bareServer = bareServer;
  server.proxyGuard = guard;
  return server;
}

export function createServer({
  config,
  logger = createLogger(config.logLevel),
  installSignalHandlers = false,
  installCrashGuards = true,
}) {
  const app = createApp({ config, logger });
  const server = createProxyServer({ config, logger, app, installCrashGuards });

  if (!server.bareServer) {
    logger.warn('Bare is disabled — proxy services are unavailable');
  }

  server.on('listening', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    logger.info(`${config.appName} v${config.version} listening on:`);
    logger.info(`  local    http://localhost:${address.port}`);
    logger.info(`  hostname http://${hostname()}:${address.port}`);
    for (const url of lanUrls(address.port)) logger.info(`  network  ${url}`);
    if (server.bareServer) logger.info(`  bare     ${config.barePrefix} (mounted)`);
  });

  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    logger.info('shutting down…');

    shutdownPromise = new Promise((resolve) => {
      const forceExit = setTimeout(() => {
        logger.warn('graceful shutdown timed out, forcing exit');
        server.bareServer?.close();
        resolve();
        process.exit(1);
      }, config.shutdownTimeout * 1000);
      forceExit.unref();

      server.close(() => {
        server.bareServer?.close();
        clearTimeout(forceExit);
        resolve();
      });
      server.closeIdleConnections?.();
    });

    return shutdownPromise;
  };

  if (installSignalHandlers) {
    const onSignal = (signal) => {
      logger.info(`${signal} received`);
      shutdown().then(() => process.exit(0));
    };
    process.once('SIGINT', () => onSignal('SIGINT'));
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    process.on('unhandledRejection', (reason) => logger.error('unhandled rejection:', reason));
  }

  server.shutdown = shutdown;
  return server;
}

function lanUrls(port) {
  const urls = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      urls.push(entry.family === 'IPv6' ? `http://[${entry.address}]:${port}` : `http://${entry.address}:${port}`);
    }
  }
  return urls;
}

// --- Static deployment build ---

export function buildStatic() {
  const root = projectRoot;
  const sourceDir = path.join(root, 'public');
  const outputDir = path.join(root, 'dist');
  const bareUrl = process.env.BARE_URL?.trim();
  const envProxyMaxBytes = process.env.PROXY_MAX_BYTES;
  const parsedProxyMaxBytes =
    envProxyMaxBytes === undefined || envProxyMaxBytes === '' ? 10485760 : Number.parseInt(envProxyMaxBytes, 10);
  const proxyMaxBytes =
    Number.isSafeInteger(parsedProxyMaxBytes) && parsedProxyMaxBytes >= 0 ? parsedProxyMaxBytes : 10485760;

  function normalizePrefix(value, fallback) {
    const segments = String(value || fallback)
      .split('/')
      .filter(Boolean);
    if (!segments.length || segments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
      throw new Error(`Invalid URL prefix: ${value}`);
    }
    return `/${segments.join('/')}/`;
  }

  function validateBareUrl(value, defaultPrefix) {
    if (!value) return defaultPrefix;

    if (value.startsWith('/')) {
      if (value.startsWith('//') || value.includes('\\') || value.includes('?') || value.includes('#')) {
        throw new Error('A relative BARE_URL must be a plain root-relative path.');
      }
      const normalized = normalizePrefix(value, defaultPrefix);
      if (normalized !== defaultPrefix) {
        throw new Error(
          `A relative BARE_URL must match BARE_PREFIX (${defaultPrefix}). Remove BARE_URL to use it, ` +
            'or set the absolute https:// URL of an external Bare backend.',
        );
      }
      return normalized;
    }

    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error('BARE_URL must be a relative path or an absolute http(s) URL.');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('BARE_URL must be an http(s) URL without credentials, query, or fragment.');
    }
    if (url.protocol !== 'https:') {
      throw new Error('BARE_URL must use https:// for an external backend.');
    }
    url.pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
    return url.toString();
  }

  const bareDisabled = ['false', '0', 'no', 'off'].includes((process.env.BARE_ENABLED ?? 'true').toLowerCase());
  const barePathPrefix = normalizePrefix(process.env.BARE_PREFIX, '/bare/');
  const resolvedBareUrl = validateBareUrl(bareUrl, barePathPrefix);
  const barePrefix = new URL(resolvedBareUrl, 'https://light-url.invalid').pathname;
  const bareEnabled = !bareDisabled;
  const sameOriginBare = bareEnabled && !bareUrl && resolvedBareUrl.startsWith('/');
  const packageInfo = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.cpSync(sourceDir, outputDir, { recursive: true });

  // Publish the embedded favicon and the legacy stylesheet URL as static files.
  const faviconPath = path.join(outputDir, 'favicon.svg');
  if (!fs.existsSync(faviconPath)) fs.writeFileSync(faviconPath, faviconSvg);
  const cssPath = path.join(outputDir, 'assets', 'css', 'main.css');
  const pageStyles = inlinePageStyles(fs.readFileSync(path.join(outputDir, 'index.html'), 'utf8'));
  if (pageStyles !== null && !fs.existsSync(cssPath)) {
    fs.mkdirSync(path.dirname(cssPath), { recursive: true });
    fs.writeFileSync(cssPath, pageStyles);
  }

  // Ultraviolet v3 reaches the Bare server directly from its service worker;
  // there are no transport workers or libcurl assets to ship.
  const uvConfigPath = path.join(outputDir, 'uv', 'uv.config.js');
  const deployTag = resolveDeployTag({ env: process.env, uvDir: path.join(sourceDir, 'uv') });
  fs.writeFileSync(uvConfigPath, tagUvConfigSource(fs.readFileSync(uvConfigPath, 'utf8'), deployTag));
  const swPath = path.join(outputDir, 'uv', 'sw.js');
  fs.writeFileSync(swPath, tagServiceWorkerSource(fs.readFileSync(swPath, 'utf8'), deployTag));

  fs.mkdirSync(path.join(outputDir, 'api'), { recursive: true });
  fs.writeFileSync(
    path.join(outputDir, 'api', 'config.json'),
    `${JSON.stringify(
      {
        name: process.env.APP_NAME || 'Light-URL',
        version: packageInfo.version,
        deployment: DEPLOYMENT_STATIC,
        barePrefix,
        bareEnabled,
        // What the service worker was baked with. A static host cannot serve
        // Bare itself, so the 接続 panel may point it somewhere else at runtime.
        bareUrl: bareEnabled ? resolvedBareUrl : null,
        proxyMaxBytes,
        deployTag,
      },
      null,
      2,
    )}\n`,
  );

  const bareTarget = bareDisabled ? 'disabled' : sameOriginBare ? `${resolvedBareUrl} (same origin)` : resolvedBareUrl;
  console.log(`Static frontend built in dist/ (Bare: ${bareTarget}; cache tag: ${deployTag ?? 'none'})`);

  // Vercel and friends only serve files. Without an absolute BARE_URL this
  // origin answers nothing, so the site asks for one in 設定 → 接続.
  if (sameOriginBare) {
    console.warn(
      'This static build has no Bare server of its own. Set BARE_URL=https://your-server.example/bare/ ' +
        'at build time, or use ?bare= / 設定 → 接続 in the browser.',
    );
  }
}

// Importing this module from tests must not start a server.
if (isEntrypoint) {
  if (isStaticBuild) buildStatic();
  else createServer({ config, installSignalHandlers: true }).listen({ port: config.port, host: config.host });
}
