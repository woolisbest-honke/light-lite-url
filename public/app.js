// --- Settings store ---

export const STORAGE_KEY = 'light-url:settings:v2';

// Storage-key isolation adapted from Rammerhead v1.3.1.
export const SETTINGS_KEY_META = 'light-url-settings-key';

const VALID_STORAGE_KEY = /^[A-Za-z0-9:._-]{1,64}$/;

export function resolveStorageKey(doc = globalThis.document, fallback = globalThis.__LIGHT_URL_SETTINGS_KEY) {
  const fromMeta = doc?.querySelector?.(`meta[name="${SETTINGS_KEY_META}"]`)?.getAttribute?.('content');
  const candidate = typeof fromMeta === 'string' ? fromMeta : typeof fallback === 'string' ? fallback : '';
  return VALID_STORAGE_KEY.test(candidate.trim()) ? candidate.trim() : STORAGE_KEY;
}

export const DEFAULT_SETTINGS = Object.freeze({
  version: 2,
  theme: 'dark',
  accent: '#7c5cff',
  background: {
    mode: 'aurora',
    image: '',
    blur: 0,
  },
  searchEngine: 'duckduckgo',
  openInNewTab: false,
  // Empty means "use whatever this deployment advertises".
  bareUrl: '',
  wispUrl: '',
  // Last resort for a deployment with no server of its own (a bare static host).
  usePublicRelays: true,
  cloak: {
    preset: 'none',
    title: '',
    icon: '',
    action: 'cloak',
    url: 'https://classroom.google.com/',
    onWindowBlur: false,
    panicKey: null,
  },
});

const LEGACY_KEYS = ['themeColor', 'shadowColor', 'shadowColor2', 'backgroundToggle', 'backgroundImage'];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

export function migrate(raw, storage) {
  let settings = isPlainObject(raw) ? deepMerge(DEFAULT_SETTINGS, raw) : { ...DEFAULT_SETTINGS };

  if (!isPlainObject(raw) || raw.version !== 2) {
    const read = (key) => {
      try {
        return storage?.getItem?.(key) ?? null;
      } catch {
        return null;
      }
    };

    const legacyAccent = read('themeColor');
    if (typeof legacyAccent === 'string' && /^#[0-9a-f]{6}$/i.test(legacyAccent)) settings.accent = legacyAccent;

    const legacyToggle = read('backgroundToggle');
    if (legacyToggle !== null) settings.theme = legacyToggle === 'true' ? 'dark' : 'light';

    const legacyImage = read('backgroundImage');
    if (typeof legacyImage === 'string' && legacyImage.startsWith('url(')) {
      settings.background = {
        ...settings.background,
        mode: 'image',
        image: legacyImage.slice(4, -1).replace(/^["']|["']$/g, ''),
      };
    }

    for (const key of LEGACY_KEYS) {
      try {
        storage?.removeItem?.(key);
      } catch {}
    }
  }

  return settings;
}

export function createSettingsStore(storage = globalThis.localStorage, { storageKey } = {}) {
  const listeners = new Set();
  const key = storageKey ?? resolveStorageKey();

  function readRaw() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  let current = migrate(readRaw(), storage);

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
      const next = deepMerge(current, patch);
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
      current = structuredClone(DEFAULT_SETTINGS);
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

export function applyAccent(root, settings) {
  const accent = /^#([0-9a-f]{6})$/i.test(settings.accent ?? '') ? settings.accent : '#7c5cff';
  root.style.setProperty('--accent', accent);
  root.querySelector('meta[name="theme-color"]')?.setAttribute('content', accent);
}

export function applyBackground(doc, background) {
  const layer = doc.querySelector('[data-backdrop-image]');
  const mode = ['aurora', 'image', 'none'].includes(background?.mode) ? background.mode : 'aurora';

  doc.documentElement.dataset.background = mode;

  if (!layer) return;
  const hasImage = mode === 'image' && typeof background.image === 'string' && background.image.length > 0;
  layer.style.backgroundImage = hasImage ? `url("${background.image.replace(/"/g, '\\"')}")` : '';
  const blur = Number.isFinite(Number(background.blur)) ? Number(background.blur) : 0;
  layer.style.filter = hasImage && blur > 0 ? `blur(${blur}px) scale(1.05)` : '';
}

export function initTheme(store, { doc = document } = {}) {
  const apply = (settings) => {
    applyTheme(doc.documentElement, settings);
    applyAccent(doc.documentElement, settings);
    applyBackground(doc, settings.background);
  };

  apply(store.get());

  const unsubscribe = store.subscribe((settings) => apply(settings));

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
      status('プロキシ接続を準備しています。少し待ってからもう一度お試しください。');
      return;
    }
    const settings = store.get();
    const target = resolveTarget(input.value, settings.searchEngine);

    if (!target) {
      status('検索語またはURLを入力してください。');
      input.focus();
      return;
    }

    const prefix = globalThis.__uv$config?.prefix ?? '/uv/service/';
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
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      setTimeout(resolve, 1500);
    });
  }
  return registration;
}

// --- Tab cloaking ---

export const CLOAK_PRESETS = {
  none: { name: '無効' },
  classroom: {
    name: 'Google Classroom',
    title: 'ホーム',
    icon: 'https://ssl.gstatic.com/classroom/favicon.png',
    url: 'https://classroom.google.com/',
  },
  docs: {
    name: 'Google ドキュメント',
    title: 'Google ドキュメント',
    icon: 'https://ssl.gstatic.com/docs/documents/images/kix-favicon-2023q4.ico',
    url: 'https://docs.google.com/',
  },
  drive: {
    name: 'Google ドライブ',
    title: 'マイドライブ - Google ドライブ',
    icon: 'https://ssl.gstatic.com/images/branding/product/1x/drive_2020q4_32dp.png',
    url: 'https://drive.google.com/',
  },
  canvas: {
    name: 'Canvas',
    title: 'ダッシュボード',
    icon: 'https://du11hjcvx0uqb.cloudfront.net/dist/images/favicon-e10d657a73.ico',
    url: 'https://canvas.instructure.com/',
  },
  desmos: {
    name: 'Desmos',
    title: 'Desmos | グラフ計算機',
    icon: 'https://www.desmos.com/assets/img/calculator-icon.png',
    url: 'https://www.desmos.com/calculator',
  },
  custom: { name: 'カスタム…' },
};

export function resolveCloak(settings) {
  const cloak = settings?.cloak ?? {};
  const preset = CLOAK_PRESETS[cloak.preset] ?? CLOAK_PRESETS.none;

  if (cloak.preset === 'custom') {
    return {
      enabled: Boolean(cloak.title || cloak.icon),
      title: cloak.title || document.title,
      icon: cloak.icon || '',
      url: cloak.url || CLOAK_PRESETS.classroom.url,
      action: cloak.action === 'redirect' ? 'redirect' : 'cloak',
    };
  }

  return {
    enabled: cloak.preset !== 'none' && Boolean(preset.title),
    title: preset.title ?? '',
    icon: preset.icon ?? '',
    url: cloak.url || preset.url || '',
    action: cloak.action === 'redirect' ? 'redirect' : 'cloak',
  };
}

function setFavicon(doc, href) {
  const existing = [...doc.querySelectorAll('link[rel~="icon"]')];
  for (const node of existing) node.remove();
  if (!href) return;
  const link = doc.createElement('link');
  link.rel = 'icon';
  link.href = href;
  doc.head.append(link);
}

export function applyCloak(doc, settings) {
  const cloak = resolveCloak(settings);
  const cache =
    doc.defaultView?.__lightCloak ?? (doc.defaultView && (doc.defaultView.__lightCloak = { title: doc.title }));

  if (!cloak.enabled) {
    if (cache?.title) doc.title = cache.title;
    setFavicon(doc, '/favicon.svg');
    return cloak;
  }

  if (!cache.applied) cache.title = doc.title;
  cache.applied = true;
  doc.title = cloak.title;
  setFavicon(doc, cloak.icon);
  return cloak;
}

export function openCloakedWindow(
  url,
  { title = 'Google ドキュメント', icon = '/favicon.svg', opener = globalThis } = {},
) {
  const win = opener.open('', '_blank');
  if (!win) return null;

  win.document.title = title;

  const link = win.document.createElement('link');
  link.rel = 'icon';
  link.href = icon;
  win.document.head.append(link);

  const frame = win.document.createElement('iframe');
  frame.src = url;
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;outline:0';
  win.document.body.style.margin = '0';
  win.document.body.append(frame);

  return win;
}

export function describeKey(event) {
  if (event.code) return { code: event.code, label: event.key && event.key.length <= 3 ? event.key : event.code };
  return { code: `Key${event.key}`, label: event.key };
}

export function initCloak({ store, doc = document, win = doc.defaultView, onToast = () => {} }) {
  const apply = (settings) => applyCloak(doc, settings);

  apply(store.get());
  const unsubscribe = store.subscribe(apply);

  const onKeyDown = (event) => {
    const { panicKey } = store.get().cloak;
    if (!panicKey?.code || event.code !== panicKey.code) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    event.preventDefault();
    const cloak = resolveCloak(store.get());
    applyCloak(doc, store.get());
    onToast('タブを偽装しました');

    if (cloak.action === 'redirect' && cloak.url) win.location.href = cloak.url;
  };

  const onBlur = () => {
    if (!store.get().cloak.onWindowBlur) return;
    const cloak = resolveCloak(store.get());
    applyCloak(doc, store.get());
    if (cloak.action === 'redirect' && cloak.url) win.location.href = cloak.url;
  };

  doc.addEventListener('keydown', onKeyDown);
  win?.addEventListener?.('blur', onBlur);

  return () => {
    unsubscribe();
    doc.removeEventListener('keydown', onKeyDown);
    win?.removeEventListener?.('blur', onBlur);
  };
}

// --- Settings panel ---

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const MAX_BACKGROUND_BYTES = 1_500_000;

export function syncConditionalFields(sheet, settings) {
  const backgroundMode = settings.background.mode;
  $$('[data-requires]', sheet).forEach((field) => {
    field.hidden = field.dataset.requires !== backgroundMode;
  });

  $$('[data-requires-cloak]', sheet).forEach((field) => {
    field.hidden = settings.cloak.preset !== field.dataset.requiresCloak;
  });

  $$('[data-requires-action]', sheet).forEach((field) => {
    field.hidden = settings.cloak.action !== field.dataset.requiresAction;
  });
}

export function syncControls(sheet, settings) {
  const themeInput = $(`input[name="theme"][value="${settings.theme}"]`, sheet);
  if (themeInput) themeInput.checked = true;

  $$('[data-accent]', sheet).forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.accent.toLowerCase() === settings.accent.toLowerCase()));
  });
  const accentInput = $('#accent-custom', sheet);
  if (accentInput) accentInput.value = settings.accent;

  const backgroundInput = $(`input[name="background-mode"][value="${settings.background.mode}"]`, sheet);
  if (backgroundInput) backgroundInput.checked = true;

  const blur = $('#bg-blur', sheet);
  if (blur) {
    blur.value = String(settings.background.blur);
    const out = $('#bg-blur-out', sheet);
    if (out) out.value = `${settings.background.blur}px`;
  }
  const bgUrl = $('#bg-url', sheet);
  if (bgUrl && !bgUrl.value && settings.background.image.startsWith('http')) {
    bgUrl.value = settings.background.image;
  }

  const engine = $('#search-engine-setting', sheet);
  if (engine) engine.value = settings.searchEngine;

  const newTab = $('#open-new-tab', sheet);
  if (newTab) newTab.checked = Boolean(settings.openInNewTab);

  const bareInput = $('#bare-url', sheet);
  if (bareInput && sheet?.ownerDocument?.activeElement !== bareInput) {
    bareInput.value = settings.bareUrl ?? '';
  }

  const relaysToggle = $('#relays-toggle', sheet);
  if (relaysToggle) relaysToggle.checked = settings.usePublicRelays !== false;

  const wispInput = $('#wisp-url', sheet);
  if (wispInput && sheet?.ownerDocument?.activeElement !== wispInput) {
    wispInput.value = settings.wispUrl ?? '';
  }

  const preset = $('#cloak-preset', sheet);
  if (preset) preset.value = settings.cloak.preset;

  const cloakTitle = $('#cloak-title', sheet);
  if (cloakTitle) cloakTitle.value = settings.cloak.title;

  const cloakIcon = $('#cloak-icon', sheet);
  if (cloakIcon) cloakIcon.value = settings.cloak.icon;

  const onBlurInput = $('#cloak-on-blur', sheet);
  if (onBlurInput) onBlurInput.checked = Boolean(settings.cloak.onWindowBlur);

  const action = $('#cloak-action', sheet);
  if (action) action.value = settings.cloak.action;

  const cloakUrl = $('#cloak-url', sheet);
  if (cloakUrl) cloakUrl.value = settings.cloak.url;

  const panicKey = $('#panic-key', sheet);
  if (panicKey) {
    panicKey.textContent = settings.cloak.panicKey ? `キー: ${settings.cloak.panicKey.label}` : 'キーを押して設定';
    panicKey.classList.toggle('is-listening', false);
  }

  syncConditionalFields(sheet, settings);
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

export function shouldAutoOpenSettings({ hash = '', pathname = '/' } = {}) {
  return hash === '#settings' || pathname === '/settings';
}

function bindInput(selector, handler, root) {
  const element = $(selector, root);
  if (!element) return;
  for (const type of ['input', 'change']) element.addEventListener(type, handler);
}

export function initSettingsPanel({ store, sheet, scrim, toggleButton, doc = document, onToast = () => {} }) {
  fillSelect(
    $('#search-engine-setting', sheet),
    Object.entries(SEARCH_ENGINES).map(([key, engine]) => [key, engine.name]),
    store.get().searchEngine,
  );
  fillSelect(
    $('#cloak-preset', sheet),
    Object.entries(CLOAK_PRESETS).map(([key, preset]) => [key, preset.name]),
    store.get().cloak.preset,
  );

  syncControls(sheet, store.get());
  const unsubscribe = store.subscribe((settings) => syncControls(sheet, settings));

  $$('input[name="theme"]', sheet).forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) store.set({ theme: input.value });
    });
  });

  $$('[data-accent]', sheet).forEach((button) => {
    button.addEventListener('click', () => store.set({ accent: button.dataset.accent }));
  });

  bindInput('#accent-custom', (event) => store.set({ accent: event.target.value }));

  $$('input[name="background-mode"]', sheet).forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) store.set({ background: { mode: input.value } });
    });
  });

  const bgFile = $('#bg-file', sheet);
  bgFile?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_BACKGROUND_BYTES) {
      onToast(`画像が大きすぎます（1.5MB以下にしてください）`, { type: 'error' });
      event.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      store.set({ background: { mode: 'image', image: String(reader.result) } });
      onToast('背景画像を設定しました', { type: 'success' });
    };
    reader.onerror = () => onToast('画像を読み込めませんでした', { type: 'error' });
    reader.readAsDataURL(file);
  });

  $('#bg-url', sheet)?.addEventListener('change', (event) => {
    const value = event.target.value.trim();
    if (!value) return;
    if (!/^https?:\/\//i.test(value)) {
      onToast('http(s):// で始まるURLを入力してください', { type: 'error' });
      return;
    }
    store.set({ background: { mode: 'image', image: value } });
  });

  $('#bg-remove', sheet)?.addEventListener('click', () => {
    store.set({ background: { mode: 'aurora', image: '', blur: 0 } });
    const url = $('#bg-url', sheet);
    if (url) url.value = '';
    if (bgFile) bgFile.value = '';
    onToast('背景画像を削除しました');
  });

  bindInput('#bg-blur', (event) => store.set({ background: { blur: Number(event.target.value) } }));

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
    // Installing it into bare-mux is the store subscriber's job, so a change made
    // anywhere (deep link, another tab) behaves the same.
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

  const setWispStatus = (text, tone = '') => {
    const status = $('#wisp-status', sheet);
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  $('#wisp-url', sheet)?.addEventListener('change', (event) => {
    const raw = event.target.value.trim();
    if (!raw) {
      event.target.value = '';
      store.set({ wispUrl: '' });
      setWispStatus('解除しました。接続先を選び直します…', 'pending');
      onToast('Wisp サーバーの指定を解除しました');
      return;
    }

    const normalized = normalizeWispUrl(raw);
    if (!normalized) {
      event.target.value = store.get().wispUrl ?? '';
      onToast('ws:// または wss:// で始まる URL を入力してください', { type: 'error' });
      return;
    }

    event.target.value = normalized;
    store.set({ wispUrl: normalized });
    setWispStatus('接続先を切り替えています…', 'pending');
    onToast('Wisp サーバーを保存しました', { type: 'success' });
  });

  $('#wisp-test', sheet)?.addEventListener('click', async () => {
    const target = normalizeWispUrl($('#wisp-url', sheet)?.value ?? '');
    if (!target) {
      onToast('ws:// または wss:// で始まる URL を入力してください', { type: 'error' });
      return;
    }

    setWispStatus(`接続を確認中: ${target}`, 'pending');
    try {
      await verifyWispEndpoint(target);
      setWispStatus(`接続できました: ${target}`, 'ok');
      onToast('Wisp サーバーに接続できました', { type: 'success' });
    } catch (error) {
      setWispStatus(`接続できません: ${error?.message ?? error}`, 'error');
      onToast('Wisp サーバーに接続できませんでした', { type: 'error' });
    }
  });

  $('#relays-toggle', sheet)?.addEventListener('change', (event) => {
    const enabled = event.target.checked;
    store.set({ usePublicRelays: enabled });
    onToast(enabled ? '公開リレーへの切り替えを許可しました' : '公開リレーを使わないようにしました');
  });

  $('#cloak-preset', sheet)?.addEventListener('change', (event) => {
    store.set({ cloak: { preset: event.target.value } });
    onToast(event.target.value === 'none' ? '偽装を解除しました' : '偽装設定を保存しました', { type: 'success' });
  });

  bindInput('#cloak-title', (event) => store.set({ cloak: { title: event.target.value } }));

  bindInput('#cloak-icon', (event) => store.set({ cloak: { icon: event.target.value.trim() } }));

  $('#cloak-on-blur', sheet)?.addEventListener('change', (event) => {
    store.set({ cloak: { onWindowBlur: event.target.checked } });
  });

  $('#cloak-action', sheet)?.addEventListener('change', (event) => {
    store.set({ cloak: { action: event.target.value } });
  });

  bindInput('#cloak-url', (event) => store.set({ cloak: { url: event.target.value.trim() } }));

  const panicButton = $('#panic-key', sheet);
  panicButton?.addEventListener('click', () => {
    panicButton.classList.add('is-listening');
    panicButton.textContent = 'キーボードを押してください…';

    const capture = (event) => {
      event.preventDefault();
      event.stopPropagation();
      doc.removeEventListener('keydown', capture, true);
      if (event.key === 'Escape') {
        panicButton.classList.remove('is-listening');
        panicButton.textContent = store.get().cloak.panicKey
          ? `キー: ${store.get().cloak.panicKey.label}`
          : 'キーを押して設定';
        return;
      }
      store.set({ cloak: { panicKey: describeKey(event) } });
      onToast('パニックキーを設定しました', { type: 'success' });
    };

    doc.addEventListener('keydown', capture, true);
  });

  $('#panic-key-clear', sheet)?.addEventListener('click', () => {
    store.set({ cloak: { panicKey: null } });
    onToast('パニックキーを解除しました');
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
    if (open) $('#cloak-preset', sheet)?.focus();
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

// --- Transports ---

// Ultraviolet v3 has no Bare endpoint of its own: every proxied request goes to
// bare-mux, and the page decides which transport the SharedWorker installs.
// A file-only deployment (Vercel) has no server to offer, so it can fall back to
// public Wisp relays — third-party machines that carry the traffic. They are the
// last resort, after anything you run yourself, and can be turned off in 設定.
export const DEFAULT_WISP_RELAYS = Object.freeze([
  'wss://wisp.mercurywork.shop/',
  'wss://atlas.titaniumnet.work/wisp/',
  'wss://wisp.rhw.one/',
  'wss://nebulaproxy.io/wisp/',
  'wss://dash.goip.de/wisp/',
  'wss://register.goip.it/wisp/',
  'wss://tomp.app/wisp/',
  'wss://wisp.webmc.fun/',
]);

export const TRANSPORT_WISP = 'wisp';
export const TRANSPORT_BARE = 'bare';

export const WISP_TRANSPORT_MODULE = '/app.js';
export const BARE_TRANSPORT_MODULE = '/bare-transport.js';

const DEFAULT_CONNECTIONS = [24, 20, 4];
const WISP_HANDSHAKE_TIMEOUT_MS = 10_000;
const BARE_MANIFEST_TIMEOUT_MS = 10_000;

export const TRANSPORT_REASON_LABELS = Object.freeze({
  setting: '設定',
  deployment: 'この配信',
  relay: '公開リレー',
});

export function normalizeWispUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['ws:', 'wss:'].includes(url.protocol)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url.toString();
}

// Only absolute http(s) endpoints are usable: a relative path would point back
// at a static host that serves no Bare server.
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

// Priority: an explicit relay (settings or `?wisp=`) wins, then the relay this
// deployment advertises, then `/wisp/` on the current origin. A static host has
// no local Wisp, so it depends on one of the first two.
export function resolveWispEndpoint(info, { wispUrl = '', location = globalThis.location } = {}) {
  const override = normalizeWispUrl(wispUrl);
  if (override) return override;

  const configured = normalizeWispUrl(info?.wispUrl);
  if (configured) return configured;
  if (!info?.wispEnabled) return null;

  const prefix = typeof info.wispPrefix === 'string' && info.wispPrefix.startsWith('/') ? info.wispPrefix : '/wisp/';
  return normalizeWispUrl(sameOrigin(prefix, location));
}

// The Bare server this deployment answers itself (self-hosted), or the absolute
// BARE_URL a static build was pointed at.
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

// A Wisp server accepts a WebSocket upgrade and nothing else, so opening one is
// the whole test. The client is loaded lazily (and can be injected in tests).
export async function verifyWispEndpoint(
  endpoint,
  { loadClient = () => import('/wisp-client/wisp-client.mjs').then((module) => module.client) } = {},
) {
  const client = await loadClient();
  const connection = new client.ClientConnection(endpoint);

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Wisp handshake timed out.')), WISP_HANDSHAKE_TIMEOUT_MS);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.close();
      if (error) reject(error);
      else resolve();
    };

    connection.onopen = () => finish();
    connection.onerror = () => finish(new Error('The Wisp server rejected the protocol handshake.'));
    connection.onclose = () => finish(new Error('The Wisp server closed before completing its handshake.'));
  });
}

// A Bare server answers its own root with a manifest. Reaching it also proves
// CORS allows this origin, which a static deployment depends on.
export async function verifyBareEndpoint(endpoint) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BARE_MANIFEST_TIMEOUT_MS);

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

// Ordered list of endpoints to try. Everything you control comes first; the
// public relays only fill the gap a static deployment leaves.
export function buildTransportPlan(
  info,
  { wispUrl = '', bareUrl = '', usePublicRelays = true, relays, location = globalThis.location } = {},
) {
  const candidates = [];
  const seen = new Set();

  const push = (kind, url, reason) => {
    const normalized = kind === TRANSPORT_WISP ? normalizeWispUrl(url) : normalizeBareUrl(url);
    if (!normalized) return;
    const key = `${kind} ${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ kind, url: normalized, reason });
  };

  push(TRANSPORT_WISP, wispUrl, 'setting');
  push(TRANSPORT_BARE, bareUrl, 'setting');
  push(TRANSPORT_WISP, resolveWispEndpoint(info, { location }), 'deployment');
  push(TRANSPORT_BARE, resolveBareEndpoint(info, { location }), 'deployment');

  if (usePublicRelays !== false) {
    const list = Array.isArray(relays)
      ? relays
      : Array.isArray(info?.wispRelays)
        ? info.wispRelays
        : DEFAULT_WISP_RELAYS;
    for (const relay of list) push(TRANSPORT_WISP, relay, 'relay');
  }

  return candidates;
}

let muxConnection = null;

async function bareMux() {
  if (!muxConnection) {
    const { BareMuxConnection } = await import('/baremux/index.mjs');
    muxConnection = new BareMuxConnection('/baremux/worker.js');
  }
  return muxConnection;
}

export async function setWispTransport(endpoint, { connection } = {}) {
  const mux = connection ?? (await bareMux());
  await mux.setTransport(WISP_TRANSPORT_MODULE, [
    { wisp: endpoint, wasm: '/libcurl/libcurl.wasm', connections: DEFAULT_CONNECTIONS },
  ]);
  return { kind: TRANSPORT_WISP, url: endpoint, module: WISP_TRANSPORT_MODULE };
}

export async function setBareTransport(endpoint, { connection } = {}) {
  const mux = connection ?? (await bareMux());
  await mux.setTransport(BARE_TRANSPORT_MODULE, [{ bare: endpoint }]);
  return { kind: TRANSPORT_BARE, url: endpoint, module: BARE_TRANSPORT_MODULE };
}

export async function getActiveTransport({ connection } = {}) {
  try {
    const mux = connection ?? (await bareMux());
    const name = await mux.getTransport();
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null;
  }
}

// Walks the plan and installs the first endpoint that answers. The failures are
// returned with the winner so the UI can say what it skipped. The checks are
// injectable so they can be aimed at a local server in tests.
export async function connectTransport(
  plan,
  {
    onProgress = () => {},
    connection,
    verifyWisp = (endpoint) => verifyWispEndpoint(endpoint),
    verifyBare = (endpoint) => verifyBareEndpoint(endpoint),
  } = {},
) {
  const failures = [];

  for (const candidate of plan) {
    onProgress(candidate, failures.length);
    try {
      if (candidate.kind === TRANSPORT_WISP) {
        await verifyWisp(candidate.url);
        return { ...(await setWispTransport(candidate.url, { connection })), reason: candidate.reason, failures };
      }
      const manifest = await verifyBare(candidate.url);
      return {
        ...(await setBareTransport(candidate.url, { connection })),
        reason: candidate.reason,
        versions: manifest?.versions,
        failures,
      };
    } catch (error) {
      failures.push({ ...candidate, error: error?.message ?? String(error) });
    }
  }

  return null;
}

// --- Wisp BareMux adapter ---

function normalizeHeaders(headers = {}) {
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return result;
}

function normalizeRawHeaders(rawHeaders, headers) {
  const entries = Array.isArray(rawHeaders) ? rawHeaders : Object.entries(headers ?? {});
  const result = {};

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const name = String(entry[0]).toLowerCase();
    const value = String(entry[1]);
    if (Object.hasOwn(result, name)) {
      result[name] = Array.isArray(result[name]) ? [...result[name], value] : [result[name], value];
    } else {
      result[name] = value;
    }
  }

  return result;
}

export function createWispBareTransport(libcurl) {
  return class WispBareTransport {
    constructor(options = {}) {
      this.options = options;
      this.ready = false;
      this.initPromise = null;
      this.session = null;
      this.libcurl = null;
    }

    async init() {
      if (this.ready) return;
      if (this.initPromise) return this.initPromise;
      if (!this.options.wisp) throw new Error('A WISP_URL is required to initialize the Wisp transport.');

      this.initPromise = (async () => {
        // Loaded lazily only by the BareMux worker, not by the page.
        const curl = libcurl ?? (await import('/libcurl/libcurl.mjs')).libcurl;
        this.libcurl = curl;
        curl.set_websocket(this.options.wisp);
        await curl.load_wasm(this.options.wasm || '/libcurl/libcurl.wasm');
        this.session = new curl.HTTPSession({ enable_cookies: false });
        const limits = Array.isArray(this.options.connections) ? this.options.connections : DEFAULT_CONNECTIONS;
        this.session.set_connections(...limits);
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
      const response = await this.session.fetch(remote.href, {
        method,
        body: body ?? undefined,
        headers: normalizeHeaders(headers),
        signal,
        redirect: 'manual',
      });

      return {
        body: response.body ?? '',
        headers: normalizeRawHeaders(response.raw_headers, response.headers),
        status: response.status,
        statusText: response.statusText || '',
      };
    }

    connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
      let socket;
      try {
        if (!this.ready) throw new Error('The Wisp transport is not initialized.');
        socket = new this.libcurl.WebSocket(url.href, protocols, { headers: normalizeHeaders(requestHeaders) });
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => onopen(socket.protocol || '');
        socket.onmessage = (event) => onmessage(event.data);
        socket.onclose = (event) => onclose(event.code || 1000, event.reason || '');
        socket.onerror = () => onerror('Wisp WebSocket connection failed.');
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

// BareMux imports this module in a worker and expects a default transport class.
export default createWispBareTransport();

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

  // A shared link can point a static deployment at a Bare server it does not run
  // itself: `?bare=https://your-server.example/bare/`.
  const sharedBare = normalizeBareUrl(query.get('bare'));
  if (sharedBare) {
    store.set({ bareUrl: sharedBare });
    toaster.info('Bare サーバーを URL から設定しました');
  }

  // …and at a Wisp relay the same way: `?wisp=wss://…`.
  const sharedWisp = normalizeWispUrl(query.get('wisp'));
  if (sharedWisp) {
    store.set({ wispUrl: sharedWisp });
    toaster.info('Wisp サーバーを URL から設定しました');
  }

  initTheme(store);

  initOmnibox({
    form: $('#omnibox-form'),
    input: $('#omnibox-input'),
    engineSelect: $('#engine-select'),
    store,
    isReady: () => proxyReady,
    // The bare-mux SharedWorker only holds a transport while a page keeps a port
    // open, so re-check right before handing the proxied URL to the browser.
    navigate: (url, { newTab } = {}) => {
      void (async () => {
        if (!(await getActiveTransport())) {
          proxyReady = Boolean(await ensureTransport({ force: true }));
        }
        if (newTab) globalThis.open(url, '_blank', 'noopener');
        else globalThis.location.href = url;
      })();
    },
    onStatus: (message) => {
      const status = $('#omnibox-status');
      if (status) status.textContent = message;
    },
  });

  initCloak({ store, doc: document, onToast: (message) => toaster.info(message) });

  const panel = initSettingsPanel({
    store,
    sheet: $('#settings-sheet'),
    scrim: $('#settings-scrim'),
    toggleButton: $('[data-action="settings"]'),
    doc: document,
    onToast: (message, options) => toaster.show(message, options),
  });

  let serverInfo = null;
  let activeTransport = null;
  let swRegistration = null;

  // The service worker handles HTTP Bare itself (no window-held port), so it
  // needs to know which endpoint won. Wisp keeps using bare-mux.
  const postTransportConfig = (active) => {
    const worker = swRegistration?.active ?? swRegistration?.waiting ?? swRegistration?.installing;
    if (!worker) return;
    worker.postMessage({
      type: 'light-url-transport',
      kind: active?.kind ?? 'none',
      endpoint: active?.kind === TRANSPORT_BARE ? active.url : null,
      // undefined keeps the service worker default (10 MiB); 0 proxies everything.
      maxBytes: Number.isSafeInteger(serverInfo?.proxyMaxBytes) ? serverInfo.proxyMaxBytes : undefined,
    });
  };

  const setBareStatus = (text, tone = '') => {
    const status = $('#bare-status');
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  const setWispStatus = (text, tone = '') => {
    const status = $('#wisp-status');
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  };

  // One status line per kind, so 設定 → 接続 shows which endpoint won and that the
  // other one is simply not in use.
  function reportTransport(active, failures = []) {
    if (!active) {
      const tried = failures.length ? `（${failures.length} 件を試しました）` : '';
      setWispStatus(`接続できません${tried}`, 'error');
      setBareStatus(`接続できません${tried}`, 'error');
      return;
    }

    const label = TRANSPORT_REASON_LABELS[active.reason] ?? active.reason;
    const detail = active.kind === TRANSPORT_BARE && active.versions ? `（Bare ${active.versions.join(' / ')}）` : '';
    if (active.kind === TRANSPORT_WISP) {
      setWispStatus(`接続済み［${label}］: ${active.url}${detail}`, 'ok');
      setBareStatus('未使用（Wisp で接続）');
    } else {
      setBareStatus(`接続済み［${label}］: ${active.url}${detail}`, 'ok');
      setWispStatus('未使用（Bare で接続）');
    }
  }

  // Ultraviolet v3 asks bare-mux for a transport, and the SharedWorker only holds
  // it while a page has a port open. So the plan is walked on boot, whenever the
  // choice changes, and again when a tab comes back to life.
  async function ensureTransport({ force = false } = {}) {
    if (!force && (await getActiveTransport())) return activeTransport;

    const settings = store.get();
    const plan = buildTransportPlan(serverInfo, {
      wispUrl: settings.wispUrl,
      bareUrl: settings.bareUrl,
      usePublicRelays: settings.usePublicRelays,
      relays: serverInfo?.wispRelays,
    });

    if (!plan.length) {
      const message = '接続先がありません。設定 → 接続 で URL を指定してください。';
      setWispStatus(message, 'error');
      setBareStatus(message, 'error');
      return null;
    }

    setWispStatus('接続先を確認中…', 'pending');
    setBareStatus('接続先を確認中…', 'pending');

    const active = await connectTransport(plan, {
      onProgress: (candidate, tried) => {
        const text = `確認中（${tried + 1}/${plan.length}）: ${candidate.url}`;
        if (candidate.kind === TRANSPORT_WISP) setWispStatus(text, 'pending');
        else setBareStatus(text, 'pending');
      },
    });

    activeTransport = active;
    postTransportConfig(active);
    reportTransport(active, active?.failures ?? []);
    if (active) console.info('[light-url] transport ready:', active.kind, active.url);
    else console.warn('[light-url] no endpoint answered');
    return active;
  }

  const planKey = (settings) =>
    [normalizeWispUrl(settings.wispUrl), normalizeBareUrl(settings.bareUrl), settings.usePublicRelays !== false].join(
      '|',
    );

  let lastPlanKey = planKey(store.get());
  store.subscribe((settings) => {
    const next = planKey(settings);
    if (next === lastPlanKey) return;
    lastPlanKey = next;
    void (async () => {
      const active = await ensureTransport({ force: true });
      proxyReady = Boolean(active);
      if (active) toaster.success(`${active.kind === TRANSPORT_WISP ? 'Wisp' : 'Bare'} に接続しました`);
      else toaster.error('どの接続先にもつながりませんでした。URL を確認してください。');
    })();
  });

  $('[data-action="cloak"]')?.addEventListener('click', () => {
    const cloak = resolveCloak(store.get());
    const win = openCloakedWindow(window.location.href, {
      title: cloak.enabled ? cloak.title : document.title,
      icon: cloak.enabled && cloak.icon ? cloak.icon : '/favicon.svg',
    });
    if (!win) toaster.error('ポップアップがブロックされました。許可してからもう一度お試しください。');
    else toaster.success('新しいタブで偽装して開きました');
  });

  if (shouldAutoOpenSettings(window.location)) panel.setOpen(true);
  else $('#omnibox-input')?.focus({ preventScroll: true });

  void (async () => {
    serverInfo = await loadServerInfo();
    const info = serverInfo;
    const badge = $('#app-version');
    if (badge) badge.textContent = info ? `${info.name} v${info.version}` : 'Light-URL';

    const { registration, error } = await registerServiceWorker({
      scope: globalThis.__uv$config?.prefix ?? UV_PREFIX,
    }).then(
      (worker) => ({ registration: worker }),
      (failure) => ({ error: failure }),
    );

    if (error) {
      console.error('[light-url] service worker registration failed:', error);
      toaster.error('Service Worker の登録に失敗しました。HTTPSまたはlocalhostで開いていますか？');
      return;
    }
    if (!registration) {
      toaster.error('Service Worker を利用できません。プロキシは動作しません。');
      return;
    }
    console.info('[light-url] service worker ready:', registration.scope);
    swRegistration = registration;

    const active = await ensureTransport({ force: true });
    if (!active) {
      toaster.error(
        info?.deployment === 'static'
          ? '接続先が見つかりません。設定 → 接続 で自前サーバーの URL を指定するか、公開リレーを許可してください。'
          : '接続先が見つかりません。設定 → 接続 を確認してください。',
      );
      return;
    }

    proxyReady = true;
  })();

  // The SharedWorker goes away with the last page that held a port, so a tab that
  // comes back has to make sure a transport is installed before it navigates.
  const refreshTransport = () => {
    void (async () => {
      if (await getActiveTransport()) return;
      const active = await ensureTransport({ force: true });
      proxyReady = Boolean(active);
      if (active) toaster.info('接続を確立し直しました');
    })();
  };
  window.addEventListener('focus', refreshTransport);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshTransport();
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
