// --- Settings ---

export const STORAGE_KEY = 'light-url:settings:v2';

export const DEFAULT_SETTINGS = Object.freeze({
  version: 2,
  theme: 'dark',
  searchEngine: 'duckduckgo',
  openInNewTab: false,
  // Empty means "use the Bare server this deployment advertises".
  bareUrl: '',
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only the lite settings survive a load: older builds stored appearance and
// transport options here, and they are simply dropped.
export function sanitizeSettings(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    version: 2,
    theme: ['dark', 'light', 'system'].includes(source.theme) ? source.theme : 'dark',
    searchEngine: typeof source.searchEngine === 'string' ? source.searchEngine : 'duckduckgo',
    openInNewTab: source.openInNewTab === true,
    bareUrl: typeof source.bareUrl === 'string' ? source.bareUrl : '',
  };
}

export function createSettingsStore(storage = globalThis.localStorage, { storageKey } = {}) {
  const listeners = new Set();
  const key = storageKey ?? STORAGE_KEY;

  function readRaw() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  let current = sanitizeSettings(readRaw());

  function notify(previous) {
    for (const listener of [...listeners]) {
      try {
        listener(current, previous);
      } catch (error) {
        console.error('[light-url] settings listener failed:', error);
      }
    }
  }

  const store = {
    storageKey: key,

    get() {
      return current;
    },

    set(patch) {
      const previous = current;
      const next = sanitizeSettings({ ...current, ...patch });
      if (JSON.stringify(next) === JSON.stringify(previous)) return current;
      current = next;
      try {
        storage?.setItem(key, JSON.stringify(current));
      } catch (error) {
        console.warn('[light-url] unable to persist settings:', error);
      }
      notify(previous);
      return current;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    reset() {
      const previous = current;
      current = { ...DEFAULT_SETTINGS };
      try {
        storage?.removeItem(key);
      } catch {}
      notify(previous);
      return current;
    },
  };

  return store;
}

// --- Appearance ---

export function resolveTheme(theme, media = globalThis.matchMedia) {
  if (theme !== 'system') return theme === 'light' ? 'light' : 'dark';
  try {
    return media?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(root, settings) {
  root.dataset.theme = resolveTheme(settings.theme);
  root.style.colorScheme = root.dataset.theme;
}

export function initTheme(store, { doc = document } = {}) {
  const apply = (settings) => applyTheme(doc.documentElement, settings);
  apply(store.get());

  const unsubscribe = store.subscribe(apply);

  let mediaQuery;
  const onSystemChange = () => {
    if (store.get().theme === 'system') applyTheme(doc.documentElement, store.get());
  };
  try {
    mediaQuery = globalThis.matchMedia?.('(prefers-color-scheme: light)');
    mediaQuery?.addEventListener?.('change', onSystemChange);
  } catch {}

  return () => {
    unsubscribe();
    mediaQuery?.removeEventListener?.('change', onSystemChange);
  };
}

// --- Address and search ---

const XOR_KEY = 2;

function xor(input) {
  return String(input)
    .split('')
    .map((char, index) => (index % 2 ? String.fromCharCode(char.charCodeAt(0) ^ XOR_KEY) : char))
    .join('');
}

export const codec = {
  encode: (value) => encodeURIComponent(xor(value)),
  decode: (value) => xor(decodeURIComponent(String(value).replace(/\/$/, ''))),
};

export const SEARCH_ENGINES = {
  duckduckgo: { name: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  google: { name: 'Google', template: 'https://www.google.com/search?q=%s' },
  bing: { name: 'Bing', template: 'https://www.bing.com/search?q=%s' },
  startpage: { name: 'Startpage', template: 'https://www.startpage.com/sp/search?query=%s' },
  brave: { name: 'Brave Search', template: 'https://search.brave.com/search?q=%s' },
  wikipedia: { name: 'Wikipedia', template: 'https://ja.wikipedia.org/w/index.php?search=%s' },
};

export const DEFAULT_ENGINE = 'duckduckgo';

export const UV_PREFIX = '/uv/service/';

export function resolveTarget(input, engineKey = DEFAULT_ENGINE) {
  const value = String(input ?? '').trim();
  if (!value) return '';

  const engine = SEARCH_ENGINES[engineKey] ?? SEARCH_ENGINES[DEFAULT_ENGINE];
  const asSearch = () => engine.template.replace('%s', encodeURIComponent(value));

  if (/^https?:\/\//i.test(value)) return new URL(value).href;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;

  const hostLike = /^[^\s/?#]+\.[a-z]{2,}(?:[/?#].*)?$/i;
  if (hostLike.test(value)) {
    try {
      return new URL(`https://${value}`).href;
    } catch {
      return asSearch();
    }
  }

  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(value) || /^localhost(:\d+)?(\/.*)?$/i.test(value)) {
    return new URL(`http://${value}`).href;
  }

  return asSearch();
}

export function buildProxiedUrl(target, prefix = UV_PREFIX, encode = codec.encode) {
  if (!target) return '';
  return `${prefix}${encode(target)}`;
}

export function initOmnibox({ form, input, engineSelect, store, navigate, onStatus, isReady = () => true }) {
  const go =
    navigate ??
    ((url, { newTab } = {}) => {
      if (newTab) globalThis.open(url, '_blank', 'noopener');
      else globalThis.location.href = url;
    });

  const status = onStatus ?? (() => {});

  engineSelect.innerHTML = '';
  for (const [key, engine] of Object.entries(SEARCH_ENGINES)) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = engine.name;
    engineSelect.append(option);
  }
  engineSelect.value = store.get().searchEngine;

  store.subscribe((settings) => {
    if (settings.searchEngine !== engineSelect.value) engineSelect.value = settings.searchEngine;
  });

  engineSelect.addEventListener('change', () => {
    store.set({ searchEngine: engineSelect.value });
    input.focus();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!isReady()) {
      status('Bare 接続を準備しています。少し待ってからもう一度お試しください。');
      return;
    }
    const settings = store.get();
    const target = resolveTarget(input.value, settings.searchEngine);

    if (!target) {
      status('検索語またはURLを入力してください。');
      input.focus();
      return;
    }

    const prefix = globalThis.__uv$config?.prefix ?? UV_PREFIX;
    const proxied = buildProxiedUrl(target, prefix);

    if (!('serviceWorker' in navigator)) {
      status('このブラウザはService Workerに対応していないため、プロキシを利用できません。');
      return;
    }

    status(`${new URL(target).hostname} を開いています…`);
    go(proxied, { newTab: Boolean(settings.openInNewTab) });
  });

  input.addEventListener('input', () => {
    if (input.value.trim()) status('');
  });

  return { resolveTarget, buildProxiedUrl };
}

export async function registerServiceWorker({ swFile = '/uv/sw.js', scope = '/uv/service/' } = {}) {
  if (!('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.register(swFile, { scope });
  // The page itself lives outside the worker's scope, so `controller` and
  // `navigator.serviceWorker.ready` stay unresolved here. Poll the registration
  // instead: it becomes active without controlling this page.
  const deadline = Date.now() + 5000;
  while (!registration.active && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return registration;
}

// --- Bare endpoint ---

// Only an absolute http(s) endpoint is usable from a static deployment: a
// relative path would point back at a host that serves no Bare server.
export function normalizeBareUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (url.username || url.password) return null;

  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url.toString();
}

function sameOrigin(prefix, location, protocol) {
  const host = location?.host;
  if (!host || typeof prefix !== 'string' || !prefix.startsWith('/')) return null;
  const scheme = protocol ?? (location.protocol === 'https:' ? 'wss:' : 'ws:');
  return `${scheme}//${host}${prefix}`;
}

// Priority: a URL the user set wins, then the endpoint this deployment
// advertises. A static host has no Bare of its own, so it depends on the first.
export function resolveBareEndpoint(info, { bareUrl = '', location = globalThis.location } = {}) {
  const override = normalizeBareUrl(bareUrl);
  if (override) return override;
  if (info?.bareEnabled === false) return null;

  const configured = normalizeBareUrl(info?.bareUrl);
  if (configured) return configured;
  if (info?.deployment === 'static') return null;

  const prefix = typeof info?.barePrefix === 'string' && info.barePrefix.startsWith('/') ? info.barePrefix : '/bare/';
  const scheme = location?.protocol === 'http:' ? 'http:' : 'https:';
  return normalizeBareUrl(sameOrigin(prefix, location, scheme));
}

// A Bare server answers its own root with a manifest. Reaching it also proves
// CORS allows this origin, which a static deployment depends on.
export async function verifyBareEndpoint(endpoint) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    if (error?.name === 'AbortError') throw new Error('Bare サーバーが応答しませんでした（タイムアウト）。');
    throw new Error('Bare サーバーに到達できませんでした。URL・CORS・証明書を確認してください。');
  }
  clearTimeout(timer);

  if (!response.ok) throw new Error(`Bare サーバーが HTTP ${response.status} を返しました。`);

  const manifest = await response.json().catch(() => null);
  if (!Array.isArray(manifest?.versions) || !manifest.versions.length) {
    throw new Error(
      'Bare のマニフェストを読み取れませんでした。URL が Bare サーバーのプレフィックスか確認してください。',
    );
  }
  return manifest;
}

// --- Notifications ---

export function createToaster(container, { timeout = 2800 } = {}) {
  const stack = container;

  function show(message, { type = 'info', duration = timeout } = {}) {
    if (!stack) return () => {};

    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    toast.textContent = message;
    stack.append(toast);

    requestAnimationFrame(() => toast.classList.add('toast--visible'));

    const dismiss = () => {
      toast.classList.remove('toast--visible');
      toast.addEventListener('transitionend', () => toast.remove(), { once: true });
      setTimeout(() => toast.remove(), 400);
    };

    const timer = setTimeout(dismiss, duration);
    toast.addEventListener('click', () => {
      clearTimeout(timer);
      dismiss();
    });

    return dismiss;
  }

  return {
    show,
    info: (message, options) => show(message, { ...options, type: 'info' }),
    success: (message, options) => show(message, { ...options, type: 'success' }),
    error: (message, options) => show(message, { ...options, type: 'error' }),
  };
}

// --- Settings panel ---

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export function shouldAutoOpenSettings({ hash = '', pathname = '/' } = {}) {
  return hash === '#settings' || pathname === '/settings';
}

function fillSelect(select, entries, currentValue) {
  select.innerHTML = '';
  for (const [value, label] of entries) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.value = currentValue;
}

export function initSettingsPanel({ store, sheet, scrim, toggleButton, doc = document, onToast = () => {} }) {
  fillSelect(
    $('#search-engine-setting', sheet),
    Object.entries(SEARCH_ENGINES).map(([key, engine]) => [key, engine.name]),
    store.get().searchEngine,
  );

  const sync = (settings) => {
    const themeInput = $(`input[name="theme"][value="${settings.theme}"]`, sheet);
    if (themeInput) themeInput.checked = true;

    const engine = $('#search-engine-setting', sheet);
    if (engine) engine.value = settings.searchEngine;

    const newTab = $('#open-new-tab', sheet);
    if (newTab) newTab.checked = Boolean(settings.openInNewTab);

    const bareInput = $('#bare-url', sheet);
    if (bareInput && sheet?.ownerDocument?.activeElement !== bareInput) {
      bareInput.value = settings.bareUrl ?? '';
    }
  };

  sync(store.get());
  const unsubscribe = store.subscribe(sync);

  $$('input[name="theme"]', sheet).forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) store.set({ theme: input.value });
    });
  });

  $('#search-engine-setting', sheet)?.addEventListener('change', (event) => {
    store.set({ searchEngine: event.target.value });
  });

  $('#open-new-tab', sheet)?.addEventListener('change', (event) => {
    store.set({ openInNewTab: event.target.checked });
  });

  const setBareStatus = (text, tone = '') => {
    const status = $('#bare-status', sheet);
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  $('#bare-url', sheet)?.addEventListener('change', (event) => {
    const raw = event.target.value.trim();
    if (!raw) {
      event.target.value = '';
      store.set({ bareUrl: '' });
      setBareStatus('解除しました。接続先を選び直します…', 'pending');
      onToast('Bare サーバーの指定を解除しました');
      return;
    }

    const normalized = normalizeBareUrl(raw);
    if (!normalized) {
      event.target.value = store.get().bareUrl ?? '';
      setBareStatus('URL が不正です。http(s):// の絶対 URL を入力してください。', 'error');
      onToast('http:// または https:// で始まる URL を入力してください', { type: 'error' });
      return;
    }

    event.target.value = normalized;
    store.set({ bareUrl: normalized });
    setBareStatus('接続先を切り替えています…', 'pending');
    onToast('Bare サーバーを保存しました', { type: 'success' });
  });

  $('#bare-test', sheet)?.addEventListener('click', async () => {
    const target = normalizeBareUrl($('#bare-url', sheet)?.value ?? '');
    if (!target) {
      onToast('http:// または https:// で始まる URL を入力してください', { type: 'error' });
      return;
    }

    setBareStatus(`接続を確認中: ${target}`, 'pending');
    try {
      const manifest = await verifyBareEndpoint(target);
      setBareStatus(`接続できました: ${target}（Bare ${manifest.versions.join(' / ')}）`, 'ok');
      onToast('Bare サーバーに接続できました', { type: 'success' });
    } catch (error) {
      setBareStatus(`接続できません: ${error?.message ?? error}`, 'error');
      onToast('Bare サーバーに接続できませんでした', { type: 'error' });
    }
  });

  $('#reset-settings', sheet)?.addEventListener('click', () => {
    store.reset();
    onToast('設定をリセットしました', { type: 'success' });
  });

  const setOpen = (open) => {
    sheet.dataset.open = String(open);
    sheet.setAttribute('aria-hidden', String(!open));
    if (scrim) scrim.hidden = !open;
    toggleButton?.setAttribute('aria-expanded', String(open));
    doc.body.classList.toggle('sheet-open', open);
  };

  const isOpen = () => sheet.dataset.open === 'true';

  toggleButton?.addEventListener('click', () => setOpen(!isOpen()));
  scrim?.addEventListener('click', () => setOpen(false));
  $('[data-action="close-settings"]', sheet)?.addEventListener('click', () => setOpen(false));

  const onKeydown = (event) => {
    if (event.key === 'Escape' && isOpen()) {
      setOpen(false);
      toggleButton?.focus();
    }
    if (event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      setOpen(!isOpen());
    }
  };
  doc.addEventListener('keydown', onKeydown);

  return {
    setOpen,
    isOpen,
    dispose() {
      unsubscribe();
      doc.removeEventListener('keydown', onKeydown);
    },
  };
}

// --- Application bootstrap ---

async function loadServerInfo() {
  try {
    // The server serves both names; the static build only ships the .json file.
    const response = await fetch('/api/config.json', { headers: { accept: 'application/json' } });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function boot() {
  const store = createSettingsStore();
  let proxyReady = false;
  const toaster = createToaster($('#toast-stack'));

  const query = new URLSearchParams(window.location.search);
  // `?bare=https://your-server.example/bare/` lets a static deployment point at
  // a server it does not run itself.
  const sharedBare = normalizeBareUrl(query.get('bare'));
  if (sharedBare) {
    store.set({ bareUrl: sharedBare });
    toaster.info('Bare サーバーを URL から設定しました');
  }

  initTheme(store);

  initOmnibox({
    form: $('#omnibox-form'),
    input: $('#omnibox-input'),
    engineSelect: $('#engine-select'),
    store,
    isReady: () => proxyReady,
    onStatus: (message) => {
      const status = $('#omnibox-status');
      if (status) status.textContent = message;
    },
  });

  const panel = initSettingsPanel({
    store,
    sheet: $('#settings-sheet'),
    scrim: $('#settings-scrim'),
    toggleButton: $('[data-action="settings"]'),
    doc: document,
    onToast: (message, options) => toaster.show(message, options),
  });

  if (shouldAutoOpenSettings(window.location)) panel.setOpen(true);
  else $('#omnibox-input')?.focus({ preventScroll: true });

  let serverInfo = null;
  let swRegistration = null;

  const setBareStatus = (text, tone = '') => {
    const status = $('#bare-status');
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  function postTransportConfig(endpoint) {
    const worker = swRegistration?.active ?? swRegistration?.waiting ?? swRegistration?.installing;
    if (!worker) return false;
    worker.postMessage({
      type: 'light-url-transport',
      kind: endpoint ? 'bare' : 'none',
      endpoint: endpoint ?? null,
      // undefined keeps the service worker default (10 MiB); 0 proxies everything.
      maxBytes: Number.isSafeInteger(serverInfo?.proxyMaxBytes) ? serverInfo.proxyMaxBytes : undefined,
    });
    return true;
  }

  // The service worker handles Bare itself, so it only needs the endpoint that
  // answered. There is no transport worker to keep alive or re-check.
  async function configure() {
    const endpoint = resolveBareEndpoint(serverInfo, { bareUrl: store.get().bareUrl });
    if (!endpoint) {
      proxyReady = false;
      setBareStatus('接続先がありません。Bare サーバーの URL を設定してください。', 'error');
      return null;
    }

    setBareStatus(`接続を確認中: ${endpoint}`, 'pending');
    let manifest;
    try {
      manifest = await verifyBareEndpoint(endpoint);
    } catch (error) {
      proxyReady = false;
      setBareStatus(`接続できません: ${error?.message ?? error}`, 'error');
      return null;
    }

    if (!postTransportConfig(endpoint)) {
      proxyReady = false;
      setBareStatus('Service Worker が有効になっていません。再読み込みしてください。', 'error');
      return null;
    }
    proxyReady = true;
    setBareStatus(`接続済み: ${endpoint}（Bare ${manifest.versions.join(' / ')}）`, 'ok');
    console.info('[light-url] bare transport ready:', endpoint);
    return { endpoint, manifest };
  }

  let lastBareUrl = store.get().bareUrl;
  store.subscribe((settings) => {
    if (settings.bareUrl === lastBareUrl) return;
    lastBareUrl = settings.bareUrl;
    void (async () => {
      const active = await configure();
      if (active) toaster.success('Bare サーバーに接続しました');
      else toaster.error('Bare サーバーに接続できませんでした。URL を確認してください。');
    })();
  });

  void (async () => {
    serverInfo = await loadServerInfo();
    const badge = $('#app-version');
    if (badge) badge.textContent = serverInfo ? `${serverInfo.name} v${serverInfo.version}` : 'Light-URL';

    if (!('serviceWorker' in navigator)) {
      toaster.error('Service Worker を利用できません。プロキシは動作しません。');
      return;
    }

    try {
      swRegistration = await registerServiceWorker({ scope: globalThis.__uv$config?.prefix ?? UV_PREFIX });
    } catch (error) {
      console.error('[light-url] service worker registration failed:', error);
      toaster.error('Service Worker の登録に失敗しました。HTTPSまたはlocalhostで開いていますか？');
      return;
    }

    console.info('[light-url] service worker ready');
    const active = await configure();
    if (!active) {
      toaster.error(
        serverInfo?.deployment === 'static'
          ? 'Bare サーバーが見つかりません。設定 → 接続 で URL を指定してください。'
          : 'Bare サーバーに接続できません。設定 → 接続 を確認してください。',
      );
    }
  })();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
