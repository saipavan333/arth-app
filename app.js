/*
 * Arth — Telegram Mini App. Static ES module, no dependencies, no build step.
 *
 * Flow: find the data URL → unwrap the pairing key (stored wrapped; the wrapping key is a
 * non-extractable CryptoKey in IndexedDB, so it is bound to this origin) → show the cached envelope
 * instantly (if any) → fetch the latest envelope → AES-256-GCM decrypt on this device → render.
 * Encrypted on the PC; the key stays on this phone and is never sent to Telegram's servers.
 * (Telegram's app and its script do run this page, so they are inside the trust boundary.)
 *
 * Every string from the snapshot is untrusted: DOM is built with createElement/textContent only.
 */

const APP_VERSION = '1.10.0';
const KEY_NAME = 'arth_key_v1';
const LS_KEY = 'arth.key.v1';
const ENV_PREFIX = 'arth.env.v1:';
const STALE_MS = 3 * 60 * 60 * 1000;
/** A PC that slept through the night is normal; a day is worth saying. */
const SAY_STALE_MS = 18 * 60 * 60 * 1000;
const HORIZON_DAYS = 14;
const WRAP_PREFIX = 'w1.';
const IDB_NAME = 'arth-miniapp';
const IDB_STORE = 'kv';
const IDB_WRAP = 'wrap-key-v1';

const mqDark = matchMedia('(prefers-color-scheme: dark)');
const mqReduce = matchMedia('(prefers-reduced-motion: reduce)');
const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

/* ================================================================ Telegram glue */

const T = () => (window.Telegram && window.Telegram.WebApp) || null;

/** True only inside a real Telegram client (the SDK object also exists in a plain browser). */
function inTelegram() {
  const tg = T();
  if (!tg) return false;
  try { return !!tg.initData || (!!tg.platform && tg.platform !== 'unknown'); } catch { return false; }
}
function tgAtLeast(v) {
  const tg = T();
  if (!tg || !inTelegram() || typeof tg.isVersionAtLeast !== 'function') return false;
  try { return !!tg.isVersionAtLeast(v); } catch { return false; }
}
function tgTry(fn) { try { return fn(T()); } catch { return undefined; } }
/** Opened from Telegram (launch params present) but the SDK script failed to load. */
function sdkMissingInTelegram() {
  return !T() && /tgWebApp(Data|Version|Platform)=/.test(location.hash + location.search);
}

function haptic(kind) {
  if (!tgAtLeast('6.1')) return;
  tgTry(tg => {
    if (!tg.HapticFeedback) return;
    if (kind === 'tab') tg.HapticFeedback.selectionChanged();
    else if (kind) tg.HapticFeedback.notificationOccurred(kind);
  });
}

function applyScheme() {
  const tg = T();
  let dark = mqDark.matches;
  if (tg && inTelegram() && (tg.colorScheme === 'dark' || tg.colorScheme === 'light')) dark = tg.colorScheme === 'dark';
  document.documentElement.dataset.scheme = dark ? 'dark' : 'light';
  const paper = dark ? '#0e1311' : '#f5f6f2', surface = dark ? '#161c19' : '#ffffff';
  if (inTelegram() && tgAtLeast('6.1')) {
    tgTry(tg => tg.setHeaderColor(tgAtLeast('6.9') ? paper : 'secondary_bg_color'));
    tgTry(tg => tg.setBackgroundColor(paper));
  }
  if (inTelegram() && tgAtLeast('7.10')) tgTry(tg => tg.setBottomBarColor(surface));
}

function initTelegram() {
  applyScheme();
  mqDark.addEventListener?.('change', applyScheme);
  const tg = T();
  if (!tg) return;
  tgTry(tg => tg.ready());
  if (!inTelegram()) return;
  tgTry(tg => tg.expand());
  tgTry(tg => tg.onEvent('themeChanged', applyScheme));
  if (tgAtLeast('6.1')) {
    tgTry(tg => tg.BackButton.onClick(goBack));
  }
  if (tgAtLeast('7.0')) {
    tgTry(tg => tg.SettingsButton.onClick(() => { if (S.screen === 'app') openSub('settings'); }));
  }
  if (tgAtLeast('7.7')) tgTry(tg => tg.disableVerticalSwipes());
  if (tgAtLeast('8.0')) tgTry(tg => tg.onEvent('activated', maybeRefresh));
}

function openExternal(url) {
  const safe = safeUrl(url);
  if (!safe) return;
  if (tgAtLeast('6.1')) {
    let ok = false;
    tgTry(tg => { tg.openLink(safe); ok = true; });
    if (ok) return;
  }
  window.open(safe, '_blank', 'noopener,noreferrer');
}

/* ================================================================ small utils */

const A = x => (Array.isArray(x) ? x.filter(o => o != null) : []);
const AO = x => A(x).filter(o => typeof o === 'object');
const N = x => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const Str = x => (typeof x === 'string' ? x : x == null ? '' : String(x));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function safeUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  try { const p = new URL(u); return p.protocol === 'https:' ? p.href : null; } catch { return null; }
}
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }

const INR0 = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const INR2 = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const NUM = new Intl.NumberFormat('en-IN');

/** Integer paise → "₹1,23,456". null → "—". Paise shown only for small odd amounts. */
function money(paise) {
  const p = N(paise);
  if (p == null) return '—';
  const neg = p < 0;
  const abs = Math.abs(p);
  const s = abs < 10000 && Math.round(abs) % 100 !== 0 ? INR2.format(abs / 100) : INR0.format(Math.round(abs / 100));
  return (neg ? '−' : '') + '₹' + s;
}
function pct(n) {
  const v = N(n);
  if (v == null) return '—';
  return (Math.round(v * 10) / 10).toString() + '%';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(Str(s));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return isNaN(d) ? null : d;
}
function fmtDate(s, { year = false, weekday = false } = {}) {
  const d = parseYmd(s);
  if (!d) return Str(s) || '—';
  const y = year || d.getFullYear() !== new Date().getFullYear() ? ' ' + d.getFullYear() : '';
  return (weekday ? DAYS[d.getDay()] + ', ' : '') + d.getDate() + ' ' + MONTHS[d.getMonth()] + y;
}
function fmtMonth(s) {
  const m = /^(\d{4})-(\d{2})/.exec(Str(s));
  return m ? MONTHS[+m[2] - 1] + ' ' + m[1] : Str(s);
}
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  let h = d.getHours();
  const ap = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]}${sameYear ? '' : ' ' + d.getFullYear()} · ${h}:${mm} ${ap}`;
}
function relTime(iso) {
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return 'unknown';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 50) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
function ageMs(iso) { const t = new Date(iso).getTime(); return isFinite(t) ? Date.now() - t : Infinity; }

/** Whole days from today (local) to a YYYY-MM-DD date. */
function daysUntil(ymd, fallback) {
  const d = parseYmd(ymd);
  if (!d) return N(fallback);
  const n = new Date();
  const today = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  return Math.round((d - today) / 86400000);
}
function whenText(days) {
  if (days == null) return '';
  if (days < -1) return `${-days} days overdue`;
  if (days === -1) return '1 day overdue';
  if (days === 0) return 'due today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}
function plural(n, one, many) { return `${NUM.format(n)} ${n === 1 ? one : (many || one + 's')}`; }

function hueOf(s) { let h = 0; for (const c of Str(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h % 360; }
function initials(name) {
  const words = Str(name).replace(/[^\p{L}\p{N}\s+]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '•';
  const first = [...words[0]][0] || '';
  const second = words[1] ? [...words[1]][0] : ([...words[0]][1] || '');
  return (first + second).toUpperCase();
}

/* ================================================================ DOM builder */

const SVGNS = 'http://www.w3.org/2000/svg';
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'vars') for (const [vk, vv] of Object.entries(v)) el.style.setProperty(vk, String(vv));
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false || k === '') continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

const ICONS = {
  home: 'M3.5 10.4 12 3.8l8.5 6.6V19a1.2 1.2 0 0 1-1.2 1.2H15v-6h-6v6H4.7A1.2 1.2 0 0 1 3.5 19z',
  cal: 'M7.5 3v3M16.5 3v3M3.8 9.5h16.4M5.2 5h13.6c.8 0 1.4.6 1.4 1.4v12.2c0 .8-.6 1.4-1.4 1.4H5.2c-.8 0-1.4-.6-1.4-1.4V6.4C3.8 5.6 4.4 5 5.2 5zM8 13.5h.01M12 13.5h.01M16 13.5h.01M8 17h.01M12 17h.01',
  tag: 'M3.6 12.2V4.8c0-.7.5-1.2 1.2-1.2h7.4l8.2 8.2c.5.5.5 1.2 0 1.7l-7 7c-.5.5-1.2.5-1.7 0zM8 8h.01',
  drop: 'M12 3.2s6.3 6.6 6.3 11.2a6.3 6.3 0 0 1-12.6 0C5.7 9.8 12 3.2 12 3.2zM9.3 15a2.8 2.8 0 0 0 2.7 2.6',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  card: 'M3.5 7.4c0-1 .8-1.9 1.9-1.9h13.2c1 0 1.9.8 1.9 1.9v9.2c0 1-.8 1.9-1.9 1.9H5.4c-1 0-1.9-.8-1.9-1.9zM3.5 10.2h17M7 14.8h3.2',
  star: 'M12 3.4l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9-5.3-2.9-5.3 2.9 1.1-5.9-4.3-4.1 5.9-.8z',
  copy: 'M9 9.3C9 8.6 9.6 8 10.3 8h7.9c.7 0 1.3.6 1.3 1.3v8.9c0 .7-.6 1.3-1.3 1.3h-7.9c-.7 0-1.3-.6-1.3-1.3zM15 8V5.8c0-.7-.6-1.3-1.3-1.3H5.8c-.7 0-1.3.6-1.3 1.3v7.9c0 .7.6 1.3 1.3 1.3H9',
  bell: 'M6.2 16.5V11a5.8 5.8 0 0 1 11.6 0v5.5l1.7 1.8h-15zM10 20.6a2.2 2.2 0 0 0 4 0',
  bag: 'M5.2 8.2h13.6l1 11a1 1 0 0 1-1 1.1H5.2a1 1 0 0 1-1-1.1zM8.6 8.2V7a3.4 3.4 0 0 1 6.8 0v1.2',
  search: 'M10.8 17.6a6.8 6.8 0 1 0 0-13.6 6.8 6.8 0 0 0 0 13.6zM15.8 15.8l4.4 4.4',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.6h-4.6',
  back: 'M15 18.5 8.5 12 15 5.5',
  chev: 'M9.5 6l6 6-6 6',
  plane: 'M21 4.2c-1-1-2.600-.8-3.600.2L14 7.800 5.400 5.600 3.900 7.100l6.900 3.900-3.300 3.300-2.700-.4-1.200 1.200 3.500 1.900 1.900 3.500 1.200-1.200-.4-2.700 3.300-3.300 3.900 6.900 1.500-1.500L17.200 10l3.400-3.400c1-1 1.300-1.500.4-2.400z',
  bed: 'M3.500 18.500v-12M3.500 15.500h17v3M20.500 15.500v-2.600a2.400 2.400 0 0 0-2.400-2.400h-7.600v5M7 12.800a1.600 1.600 0 1 0 0-3.200 1.600 1.600 0 0 0 0 3.200z',
  ext: 'M13.5 4.5h6v6M19.5 4.5l-8 8M18 14v4.3c0 .7-.5 1.2-1.2 1.2H5.7c-.7 0-1.2-.5-1.2-1.2V7.2c0-.7.5-1.2 1.2-1.2H10',
  check: 'M5 12.6 9.8 17.400 19 7.600',
  scan: 'M4 8V5.2C4 4.5 4.5 4 5.2 4H8M16 4h2.8c.7 0 1.2.5 1.2 1.2V8M20 16v2.8c0 .7-.5 1.2-1.2 1.2H16M8 20H5.2C4.5 20 4 19.5 4 18.8V16M4 12h16',
};
function icon(name, cls = '') {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', ('ic ' + cls + (name === 'more' ? ' dots' : '')).trim());
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVGNS, 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}

const chip = (text, tone = 'grey') => h('span', { class: 'chip ' + tone }, text);
const sec = (title, count, aside) =>
  h('div', { class: 'sec' }, h('span', null, title), count != null ? h('span', { class: 'count num' }, String(count)) : aside ? h('span', { class: 'aside' }, aside) : null);
const empty = (em, title, sub) =>
  h('div', { class: 'empty' }, h('span', { class: 'em', 'aria-hidden': 'true' }, em), h('div', { class: 't' }, title), sub ? h('div', { class: 's' }, sub) : null);
const emptyCard = (em, title, sub) => h('div', { class: 'card' }, empty(em, title, sub));

function srcLink(url, label = 'Source') {
  const safe = safeUrl(url);
  if (!safe) return null;
  const host = hostOf(safe);
  return h('a', {
    class: 'src', href: safe, target: '_blank', rel: 'noopener noreferrer',
    onclick: e => { e.preventDefault(); openExternal(safe); },
  }, label + (host ? ' · ' + host : ''), icon('ext'));
}
function tappable(el, fn, label) {
  el.classList.add('tap');
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  if (label) el.setAttribute('aria-label', label);
  el.addEventListener('click', fn);
  el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } });
  return el;
}
function bar(fraction, tone, i = 0, thin) {
  const f = clamp(N(fraction) ?? 0, 0, 1);
  return h('div', { class: 'bar' + (thin ? ' thin' : ''), role: 'presentation' },
    h('i', { class: tone || '', vars: { width: (f * 100).toFixed(1) + '%', '--i': i } }));
}

function countUp(el, target, fmt) {
  if (target == null || mqReduce.matches || S.animated.has(el.dataset.key)) { el.textContent = fmt(target); return; }
  S.animated.add(el.dataset.key);
  const t0 = performance.now();
  const dur = 900;
  el.textContent = fmt(0);
  const step = now => {
    const k = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(Math.round(target * e));
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

let toastTimer = 0;
function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2400);
}

/** Native popup inside Telegram; an in-page sheet elsewhere (never window.confirm). */
function confirmAction(title, message, okLabel) {
  return new Promise(resolve => {
    if (tgAtLeast('6.2')) {
      let shown = false;
      tgTry(tg => {
        tg.showPopup({ title, message, buttons: [{ id: 'ok', type: 'destructive', text: okLabel }, { type: 'cancel' }] }, id => resolve(id === 'ok'));
        shown = true;
      });
      if (shown) return;
    }
    const close = v => { bg.remove(); resolve(v); };
    const bg = h('div', { class: 'sheet-bg', onclick: e => { if (e.target === bg) close(false); } },
      h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h3', null, title), h('p', null, message),
        h('div', { class: 'actions' },
          h('button', { class: 'btn danger', type: 'button', onclick: () => close(true) }, okLabel),
          h('button', { class: 'btn secondary', type: 'button', onclick: () => close(false) }, 'Cancel'))));
    document.body.append(bg);
  });
}

/* ================================================================ storage */

/** Wrap a Telegram (err, ...values) callback API in a promise with a timeout. */
function tgCall(start, ms = 4000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); } }, ms);
    try {
      start((err, ...vals) => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (err) reject(new Error(String(err))); else resolve(vals);
      });
    } catch (e) { if (!done) { done = true; clearTimeout(timer); reject(e); } }
  });
}
function lsGet(k) { try { return window.localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { window.localStorage.setItem(k, v); return true; } catch { return false; } }
function lsDel(k) { try { window.localStorage.removeItem(k); } catch { /* ignore */ } }

/* ---- the wrapping key --------------------------------------------------------------------------
   Telegram's SecureStorage and DeviceStorage belong to the BOT, not to this page: any page the bot is
   pointed at can read them. localStorage is shared by every GitHub Pages site of the same account.
   So none of them ever holds the phone key itself — only the phone key WRAPPED (encrypted) by a
   non-extractable AES-GCM key that lives in IndexedDB, which is bound to this exact origin.
   Another origin reads a blob it cannot open. If IndexedDB is cleared the blob is useless: pair again. */

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (ok, v) => { if (settled) return; settled = true; clearTimeout(timer); if (ok) resolve(v); else reject(v instanceof Error ? v : new Error(String(v))); };
    const timer = setTimeout(() => done(false, new Error('IndexedDB timeout')), 4000);
    let open;
    try { open = window.indexedDB.open(IDB_NAME, 1); } catch (e) { done(false, e); return; }
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains(IDB_STORE)) open.result.createObjectStore(IDB_STORE); };
    open.onerror = () => done(false, open.error || new Error('IndexedDB unavailable'));
    open.onblocked = () => done(false, new Error('IndexedDB blocked'));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(IDB_STORE, mode);
        const req = fn(tx.objectStore(IDB_STORE));
        tx.oncomplete = () => { db.close(); done(true, req ? req.result : undefined); };
        tx.onerror = tx.onabort = () => { db.close(); done(false, tx.error || new Error('IndexedDB write failed')); };
      } catch (e) { db.close(); done(false, e); }
    };
  });
}
const isKey = k => typeof CryptoKey !== 'undefined' && k instanceof CryptoKey;
const wrapKeyStore = {
  async get() { try { const k = await idb('readonly', s => s.get(IDB_WRAP)); return isKey(k) ? k : null; } catch { return null; } },
  /** Make a fresh wrapping key (replacing any old one) and prove IndexedDB really kept it. */
  async create() {
    const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'unwrapKey']);
    await idb('readwrite', s => s.put(k, IDB_WRAP));
    const back = await idb('readonly', s => s.get(IDB_WRAP));
    if (!isKey(back)) throw new Error('IndexedDB did not keep the key');
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch { /* best effort */ }
    return back;
  },
  async del() { try { await idb('readwrite', s => s.delete(IDB_WRAP)); } catch { /* ignore */ } },
};

const WRAP_AAD = new TextEncoder().encode('arth-miniapp-wrap-v1');
const WRAPPED_RE = /^w1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{60,70})\.([0-9a-f]{8})$/;
function bytesToB64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** raw 32 bytes → "w1.<iv>.<wrapped key>.<kid>" — the only form of the phone key that is ever stored. */
async function wrapPhoneKey(rawBytes, kid, wrapKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: WRAP_AAD }, wrapKey, rawBytes));
  return WRAP_PREFIX + bytesToB64url(iv) + '.' + bytesToB64url(ct) + '.' + kid;
}
/** → { key, kid }: a NON-EXTRACTABLE decrypt key; the raw bytes never reach JavaScript. */
async function unwrapPhoneKey(blob, wrapKey) {
  const m = WRAPPED_RE.exec(blob);
  if (!m) throw new FormatError('bad wrapped key');
  const key = await crypto.subtle.unwrapKey('raw', b64urlToBytes(m[2]), wrapKey,
    { name: 'AES-GCM', iv: b64urlToBytes(m[1]), additionalData: WRAP_AAD }, { name: 'AES-GCM' }, false, ['decrypt']);
  return { key, kid: m[3] };
}
/** raw 32 bytes → { key (non-extractable, decrypt only), kid (first 8 hex of SHA-256) }. */
async function importPhoneKey(rawBytes) {
  const key = await crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rawBytes));
  return { key, kid: [...digest.slice(0, 4)].map(b => b.toString(16).padStart(2, '0')).join('') };
}

/* Where the WRAPPED key is kept: SecureStorage (Keychain/Keystore, Bot API 9.0+) → DeviceStorage (9.0+)
   → localStorage. Never CloudStorage — that syncs through Telegram's servers. */
const KEY_BACKENDS = [
  {
    id: 'secure', label: 'Telegram Secure Storage (phone keychain)',
    ok: () => tgAtLeast('9.0') && !!T().SecureStorage,
    async get() {
      const [value, canRestore] = await tgCall(cb => T().SecureStorage.getItem(KEY_NAME, cb));
      if (value) return value;
      if (canRestore) {
        const [restored] = await tgCall(cb => T().SecureStorage.restoreItem(KEY_NAME, cb), 120000);
        return restored || null;
      }
      return null;
    },
    async set(v) { const [stored] = await tgCall(cb => T().SecureStorage.setItem(KEY_NAME, v, cb)); if (stored === false) throw new Error('not stored'); },
    async del() { await tgCall(cb => T().SecureStorage.removeItem(KEY_NAME, cb)); },
  },
  {
    id: 'device', label: 'Telegram device storage (this phone only)',
    ok: () => tgAtLeast('9.0') && !!T().DeviceStorage,
    async get() { const [value] = await tgCall(cb => T().DeviceStorage.getItem(KEY_NAME, cb)); return value || null; },
    async set(v) { const [stored] = await tgCall(cb => T().DeviceStorage.setItem(KEY_NAME, v, cb)); if (stored === false) throw new Error('not stored'); },
    async del() { await tgCall(cb => T().DeviceStorage.removeItem(KEY_NAME, cb)); },
  },
  {
    id: 'local', label: 'This browser’s local storage',
    ok: () => { try { return !!window.localStorage; } catch { return false; } },
    async get() { return lsGet(LS_KEY); },
    async set(v) { if (!lsSet(LS_KEY, v)) throw new Error('localStorage unavailable'); },
    async del() { lsDel(LS_KEY); },
  },
];
const backendLabel = id => (KEY_BACKENDS.find(b => b.id === id) || {}).label || 'Memory only, until you close this';

const keyStore = {
  /** true after load() when a wrapped key was found but its wrapping key is gone (storage was cleared) */
  lost: false,
  /** → { key, kid, backend, state } or null. state: 'wrapped' | 'migrated' | 'legacy' (no IndexedDB here). */
  async load() {
    this.lost = false;
    const wrapKey = await wrapKeyStore.get();
    for (const b of KEY_BACKENDS) {
      if (!b.ok()) continue;
      let v;
      try { v = await b.get(); } catch { continue; }
      if (typeof v !== 'string' || !v) continue;
      if (v.startsWith(WRAP_PREFIX)) {
        if (!wrapKey) { this.lost = true; continue; }
        try { return { ...(await unwrapPhoneKey(v, wrapKey)), backend: b.id, state: 'wrapped' }; } catch { this.lost = true; continue; }
      }
      // A raw key stored by the first version of this app: wrap it and overwrite the raw copy.
      const legacy = parseKeyText(v);
      if (!legacy) continue;
      const bytes = b64urlToBytes(legacy);
      try {
        const k = await importPhoneKey(bytes);
        let state = 'migrated';
        try { await b.set(await wrapPhoneKey(bytes, k.kid, wrapKey || (await wrapKeyStore.create()))); } catch { state = 'legacy'; }
        this.lost = false;
        return { ...k, backend: b.id, state };
      } catch { continue; } finally { bytes.fill(0); }
    }
    return null;
  },
  /** Store the key wrapped. → backend id, or null when this browser has no IndexedDB (key lives in memory only). */
  async save(rawBytes, kid) {
    let wrapKey;
    try { wrapKey = await wrapKeyStore.create(); } catch { await this.clearStores(); return null; }
    const blob = await wrapPhoneKey(rawBytes, kid, wrapKey);
    for (const b of KEY_BACKENDS) {
      if (!b.ok()) continue;
      try {
        await b.set(blob);
        // keep exactly one copy: drop any older copy in another backend
        for (const o of KEY_BACKENDS) if (o !== b && o.ok()) { try { await o.del(); } catch { /* ignore */ } }
        return b.id;
      } catch { /* try the next backend */ }
    }
    throw new Error('No storage on this device accepted the key.');
  },
  async clearStores() {
    for (const b of KEY_BACKENDS) { if (!b.ok()) continue; try { await b.del(); } catch { /* ignore */ } }
  },
  async clear() { await this.clearStores(); await wrapKeyStore.del(); },
};

/* The last good envelope (ciphertext + builtAt; useless without the key): localStorage, mirrored to DeviceStorage. */
function envSlot(url) { let x = 5381; for (const c of url) x = ((x * 33) ^ c.charCodeAt(0)) >>> 0; return 'arth_env_' + x.toString(36); }
async function loadCachedEnvelope(url) {
  const s = lsGet(ENV_PREFIX + url);
  if (s) { try { return JSON.parse(s); } catch { /* fall through */ } }
  if (tgAtLeast('9.0') && T().DeviceStorage) {
    try { const [v] = await tgCall(cb => T().DeviceStorage.getItem(envSlot(url), cb), 2500); if (v) return JSON.parse(v); } catch { /* none */ }
  }
  return null;
}
function saveCachedEnvelope(url, env) {
  const s = JSON.stringify(env);
  lsSet(ENV_PREFIX + url, s);
  if (tgAtLeast('9.0') && T().DeviceStorage) tgCall(cb => T().DeviceStorage.setItem(envSlot(url), s, cb)).catch(() => {});
}
async function clearCachedEnvelope(url) {
  try { for (const k of Object.keys(window.localStorage)) if (k.startsWith(ENV_PREFIX)) lsDel(k); } catch { lsDel(ENV_PREFIX + url); }
  if (tgAtLeast('9.0') && T().DeviceStorage) { try { await tgCall(cb => T().DeviceStorage.removeItem(envSlot(url), cb), 2500); } catch { /* ignore */ } }
}

/* ================================================================ crypto + data */

class WrongKeyError extends Error {}
/** The envelope names a different key (kid) than ours: the PC re-keyed. */
class NewKeyError extends WrongKeyError {}
class FormatError extends Error {}
class FetchError extends Error { constructor(status) { super('fetch ' + status); this.status = status; } }

function b64ToBytes(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64urlToBytes(s) {
  let t = s.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  return b64ToBytes(t);
}
/** Accepts "arth-key:<base64url>" or the bare key (base64url or base64). Returns canonical base64url, or null. */
function parseKeyText(text) {
  let t = Str(text).trim().replace(/\s+/g, '');
  if (/^arth-key:/i.test(t)) t = t.slice(9);
  if (!/^[A-Za-z0-9_+/-]{43}=?$/.test(t)) return null;
  t = t.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  try { return b64urlToBytes(t).length === 32 ? t : null; } catch { return null; }
}

function checkEnvelope(env) {
  if (!env || typeof env !== 'object') throw new FormatError('envelope is not an object');
  if (env.v !== 1) throw new FormatError('envelope version ' + env.v);
  if (env.alg !== 'AES-256-GCM') throw new FormatError('alg ' + env.alg);
  if (typeof env.iv !== 'string' || typeof env.ct !== 'string') throw new FormatError('iv/ct missing');
}

/** k = { key: non-extractable CryptoKey, kid }. */
async function decryptEnvelope(env, k) {
  checkEnvelope(env);
  let iv, ct;
  try { iv = b64ToBytes(env.iv); ct = b64ToBytes(env.ct); } catch { throw new FormatError('bad base64'); }
  if (iv.length !== 12 || ct.length < 17) throw new FormatError('bad iv/ct length');
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k.key, ct); }
  catch {
    // An envelope without kid (older PC builds) keeps the generic wrong-key behaviour.
    if (typeof env.kid === 'string' && env.kid && k.kid && env.kid.toLowerCase() !== k.kid) throw new NewKeyError('kid mismatch');
    throw new WrongKeyError('decrypt failed');
  }
  let snap;
  try { snap = JSON.parse(new TextDecoder().decode(plain)); } catch { throw new FormatError('plaintext is not JSON'); }
  if (!snap || snap.v !== 1) throw new FormatError('snapshot version ' + (snap && snap.v));
  return normalize(snap);
}

/** The envelope's builtAt sits outside the encryption, so anyone who can write the data branch can change it.
    The copy inside the ciphertext is the one to trust; this says whether the two disagree. */
function timestampsDiffer(outer, inner) {
  if (!inner) return false;
  const a = Date.parse(outer), b = Date.parse(inner);
  return Number.isFinite(a) && Number.isFinite(b) ? a !== b : Str(outer) !== Str(inner);
}

/** Defensive copy: every list exists, every amount is a number or null.
    playbook / pointsPlan are null when the upload predates them (Arth before 0.14). */
function normalize(s) {
  const due = s.due && typeof s.due === 'object' ? s.due : {};
  const lk = s.leaks && typeof s.leaks === 'object' ? s.leaks : {};
  const pp = s.pointsPlan && typeof s.pointsPlan === 'object' ? s.pointsPlan : null;
  return {
    v: 1,
    builtAt: Str(s.builtAt),
    version: Str(s.version),
    privacy: !!s.privacy,
    due: { pending: AO(due.pending), settled: AO(due.settled), noStatement: A(due.noStatement).map(Str).filter(Boolean) },
    offers: AO(s.offers),
    conversions: AO(s.conversions),
    changes: AO(s.changes),
    leaks: {
      annualRecoverablePaise: N(lk.annualRecoverablePaise),
      savingsFrom: lk.savingsFrom || null,
      savingsThrough: lk.savingsThrough || null,
      upi: AO(lk.upi),
      uncategorisedCount: N(lk.uncategorisedCount) ?? 0,
      bills: AO(lk.bills),
      spikes: AO(lk.spikes),
    },
    points: AO(s.points),
    statements: AO(s.statements),
    bestCard: AO(s.bestCard),
    playbook: Array.isArray(s.playbook) ? AO(s.playbook) : null,
    pointsPlan: pp ? {
      kbChecked: Str(pp.kbChecked),
      goal: pp.goal && typeof pp.goal === 'object' ? pp.goal : null,
      stays: AO(pp.stays),
      flights: AO(pp.flights),
    } : null,
    // 0.17+: absent in older uploads, so null means "this upload predates it"
    // 0.18+: the voucher engine, the points engine, and the alerts Arth sent
    deals: s.deals && typeof s.deals === 'object' ? { readAt: s.deals.readAt || null, yearlyPaise: N(s.deals.yearlyPaise), rows: AO(s.deals.rows), sick: A(s.deals.sick).map(Str) } : null,
    answers: AO(s.answers),   // 0.23+
    offersAt: s.offersAt || null,
    moves: Array.isArray(s.moves) ? AO(s.moves) : null,
    trips: Array.isArray(s.trips) ? AO(s.trips).filter(t => daysUntil(t.on) >= 0) : null,   // 0.26+
    inbox: Array.isArray(s.inbox) ? AO(s.inbox) : null,
    month: s.month && typeof s.month === 'object' ? { month: Str(s.month.month), targets: AO(s.month.targets) } : null,
    advisor: s.advisor && typeof s.advisor === 'object' ? s.advisor : null,
    perks: s.perks && typeof s.perks === 'object' ? s.perks : null,
    networks: AO(s.networks),   // 0.27+
  };
}

function isLocalHost(hostname) {
  const h = Str(hostname).toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}

/** Where the ciphertext lives: <owner>.github.io/<repo>/ → GitHub contents API on branch arth-data.
    ?data=<url> is a development aid: honoured on localhost only, ignored everywhere else. */
function resolveSource() {
  const host = location.hostname.toLowerCase();
  const local = isLocalHost(host);
  const override = local ? new URLSearchParams(location.search).get('data') : null;
  if (override) {
    try {
      const u = new URL(override, location.href);
      if (u.origin === location.origin || u.protocol === 'https:') return { url: u.href, label: u.origin === location.origin ? u.pathname : u.host + u.pathname, override: true };
    } catch { /* fall through */ }
    return { error: 'bad-override' };
  }
  const m = /^([a-z0-9](?:[a-z0-9-]{0,38}))\.github\.io$/.exec(host);
  if (m) {
    const owner = m[1];
    let repo = decodeURIComponent(location.pathname.split('/').filter(Boolean)[0] || '');
    if (!repo || /\.html?$/i.test(repo)) repo = host; // user site: <owner>.github.io
    return {
      url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/snapshot.enc.json?ref=arth-data`,
      label: `${owner}/${repo} · arth-data`,
    };
  }
  if (local) return { url: new URL('dev/snapshot.enc.json', location.href).href, label: 'dev/snapshot.enc.json (local)', override: true };
  return { error: 'unknown-host' };
}

async function fetchEnvelope(src) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    let res;
    try {
      res = await fetch(src.url, {
        headers: { Accept: 'application/vnd.github.raw' },
        cache: 'no-cache', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal,
      });
    } catch { throw new FetchError(0); }
    if (!res.ok) throw new FetchError(res.status);
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new FormatError('envelope is not JSON'); }
  } finally { clearTimeout(timer); }
}

/* ================================================================ state + routing */

const S = {
  source: null,
  key: null,         // { key: non-extractable CryptoKey, kid, backend, state } — never the raw key
  env: null,         // last envelope shown
  snap: null,        // decrypted, normalized snapshot
  tsAltered: false,  // the envelope's builtAt disagrees with the one inside the ciphertext
  tab: 'home',
  sub: null,         // 'due' | 'leaks' | 'statements' | 'settings'
  screen: 'loading', // 'app' | 'pair' | 'wrongkey' | 'error' | 'loading'
  fetching: false,
  lastFetchAt: 0,
  offline: null,     // reason the last refresh failed while showing cached data
  animated: new Set(),
  calc: { i: 0, amt: '' },
  buy: { id: '', amt: '' },
  seg: 'prices',     // Buy: 'prices' | 'card' | 'offers'
  find: '',          // what was typed in the finder
  inboxSeen: null,   // newest alert seen before this visit
};

/** Show this envelope + snapshot. Freshness always comes from the builtAt INSIDE the ciphertext. */
function adopt(env, snap) {
  S.env = env; S.snap = snap;
  S.tsAltered = timestampsDiffer(env && env.builtAt, snap && snap.builtAt);
}
function shownAt() { return (S.snap && S.snap.builtAt) || (S.env && S.env.builtAt) || ''; }

const TABS = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'buy', label: 'Buy', icon: 'bag' },
  { id: 'points', label: 'Points', icon: 'star' },
  { id: 'cards', label: 'Cards', icon: 'card' },
  { id: 'more', label: 'More', icon: 'more' },
];
const TITLES = { home: 'Arth', cards: 'Cards', points: 'Points', buy: 'Buy', inbox: 'Alerts', more: 'More', leaks: 'Money leaks', statements: 'Statements', settings: 'Settings', month: 'This month', advisor: 'Keep or close', perks: 'Perks', trip: 'Your trip', walk: 'Book it', nets: 'Card networks', plan: 'Plan a trip' };

function go(tab) {
  if (S.tab === tab && !S.sub) { window.scrollTo({ top: 0, behavior: mqReduce.matches ? 'auto' : 'smooth' }); return; }
  haptic('tab');
  S.tab = tab; S.sub = null;
  render({ animate: true, top: true });
}
function openSub(name) { haptic('tab'); S.sub = name; render({ animate: true, top: true }); }
function goBack() { if (S.sub) { S.sub = S.sub === 'walk' ? 'trip' : null; render({ animate: true, top: true }); } }
function syncTelegramButtons() {
  const showBack = S.screen === 'app' && !!S.sub;
  if (tgAtLeast('6.1')) tgTry(tg => (showBack ? tg.BackButton.show() : tg.BackButton.hide()));
  if (tgAtLeast('7.0')) tgTry(tg => (S.screen === 'app' ? tg.SettingsButton.show() : tg.SettingsButton.hide()));
}

/* ================================================================ derived data */

function pendingSorted(s) {
  return s.due.pending
    .map(r => ({ ...r, _days: daysUntil(r.dueDate, r.daysUntilDue) }))
    .sort((a, b) => (a._days ?? 9999) - (b._days ?? 9999));
}
function urgencyTone(days) { return days == null ? 'grey' : days < 0 ? 'red' : days <= 3 ? 'red' : days <= 7 ? 'amber' : 'green'; }
const STATUS = {
  due: ['Due', 'amber'],
  'part-paid': ['Part-paid', 'blue'],
  unconfirmed: ['No payment seen', 'red'],
  stale: ['Statement old', 'grey'],
  paid: ['Settled', 'green'],
};

const CATEGORY_EMOJI = [
  [/deliver/i, '🛵'], [/food|dining|restaurant|swiggy|zomato|eat/i, '🍽️'], [/grocer|quick|zepto|blinkit|instamart/i, '🛒'],
  [/fuel|petrol|diesel|shell|hp|bpcl|iocl|indian oil/i, '⛽'], [/flight|travel|air(line|fare|port)?s?|hotel|makemytrip|cleartrip|stays?/i, '✈️'],
  [/movie|entertain|ott|netflix|prime video|hotstar|bookmyshow|district/i, '🎬'], [/spotify|music|youtube|gaana/i, '🎵'],
  [/fibre|fiber|broadband|internet|wi-?fi|postpaid|airtel|jio|vi/i, '📶'],
  [/shop|amazon|flipkart|online|e-?com|in store/i, '🛍️'], [/util|electric|bill|recharge|broadband|mobile/i, '💡'],
  [/cloth|fashion|apparel/i, '👕'], [/electronic|gadget/i, '📱'], [/jewel|gold/i, '💍'], [/rent|home|house/i, '🏠'], [/cab|uber|ola|taxi|transport|metro/i, '🚕'], [/health|pharma|medic/i, '💊'],
  [/insur/i, '🛡️'], [/educat|school|fee/i, '🎓'],
];
const catEmoji = c => (CATEGORY_EMOJI.find(([re]) => re.test(Str(c))) || [0, '💳'])[1];

/* ================================================================ chrome: header, banners, tabs */

function buildHeader() {
  const t = S.sub === 'thing' && S.snap ? thingNow(S.snap) : null;
  const title = t ? t.name : TITLES[S.sub || S.tab] || 'Arth';
  const kicker = null;
  const left = h('div', { class: 'top-l' });
  if (S.sub && !tgAtLeast('6.1')) left.append(h('button', { class: 'back', type: 'button', 'aria-label': 'Back', onclick: goBack }, icon('back')));
  left.append(h('div', { style: null }, kicker ? h('div', { class: 'kicker' }, kicker) : null, h('h1', null, title)));
  return h('header', { class: 'top' + (S.sub ? ' is-sub' : '') }, left, S.sub === 'thing' ? null : h('div', { class: 'top-r' }, buildPill(), S.sub ? null : buildBell()));
}
function isoToday() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

function buildPill() {
  const builtAt = shownAt();
  const stale = ageMs(builtAt) > STALE_MS;
  const cls = 'pill num' + (S.offline ? ' off' : stale || S.tsAltered ? ' stale' : '') + (S.fetching ? ' busy' : '');
  const btn = h('button', { class: cls, type: 'button', id: 'pill', 'aria-label': 'Refresh — last updated ' + relTime(builtAt), onclick: () => refresh({ manual: true }) },
    h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { id: 'pill-t' }, relTime(builtAt)), icon('refresh'));
  return btn;
}
function buildBell() {
  const list = S.snap && S.snap.inbox;
  if (!list) return null;
  const fresh = unseenAlerts(list);
  return h('button', { class: 'bell', type: 'button', 'aria-label': fresh ? plural(fresh, 'new alert') : 'Alerts', onclick: () => openSub('inbox') },
    icon('bell'), fresh ? h('span', { class: 'badge num' }, fresh > 9 ? '9+' : String(fresh)) : null);
}
function updatePill() {
  const old = document.getElementById('pill');
  if (old) old.replaceWith(buildPill());
}

function buildBanners() {
  const box = h('div', { class: 'banners', id: 'banners' });
  const banner = (tone, em, strong, rest, role = 'status') => box.append(h('div', { class: 'banner ' + tone, role },
    h('span', { class: 'em', 'aria-hidden': 'true' }, em), h('div', null, h('b', null, strong), rest)));
  const builtAt = shownAt();
  if (S.tsAltered) banner('amber', '🕒', 'This data’s timestamp was altered.', ' The real time, from inside the encrypted data: ' + fmtDateTime(builtAt) + '.');
  if (ageMs(builtAt) > SAY_STALE_MS) banner('amber', '💤', 'Last update: ' + fmtDateTime(builtAt) + '.', ' Arth updates when your PC is on.');
  if (S.offline) {
    const why = S.offline === 'offline' ? 'You’re offline' : S.offline === 'missing' ? 'No data found on GitHub right now' : S.offline === 'limited' ? 'GitHub is rate-limiting this network' : 'Couldn’t reach GitHub';
    banner('grey', '📴', why + '.', ' Showing your last saved copy.');
  }
  if (S.key && S.key.backend == null) banner('grey', '🔑', 'Paired for this visit only.', ' This browser can’t keep the key safely, so you’ll pair again next time.', 'note');
  if (S.source && S.source.override) banner('blue', '🧪', 'Test data source: ', S.source.label, 'note');
  return box;
}

function buildTabs() {
  const urgent = S.snap ? pendingSorted(S.snap).some(r => r._days != null && r._days <= 3) : false;
  const inner = h('div', { class: 'tabs-in', role: 'tablist' });
  for (const t of TABS) {
    const on = S.tab === t.id;
    inner.append(h('button', {
      class: 'tab' + (on ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': on ? 'true' : 'false',
      onclick: () => go(t.id),
    }, h('span', { class: 'ic-wrap' }, icon(t.icon), t.id === 'cards' && urgent ? h('span', { class: 'dot', role: 'img', 'aria-label': 'a bill is due within 3 days' }) : null), t.label));
  }
  return h('nav', { class: 'tabs', 'aria-label': 'Sections' }, inner);
}

/* ================================================================ render */

function render({ animate = false, top = false } = {}) {
  S.screen = 'app';
  const nodes = viewNodes();
  if (animate) nodes.forEach((n, i) => { if (n instanceof Element) { n.classList.add('rise'); n.style.setProperty('--i', String(Math.min(i, 10))); } });
  const main = h('main', { class: 'view' + (animate ? ' anim' : ''), id: 'view' }, nodes);
  $app.replaceChildren(buildHeader(), buildBanners(), main, buildTabs());
  if (top) window.scrollTo(0, 0);
  syncTelegramButtons();
}
function viewNodes() {
  const s = S.snap;
  switch (S.sub || S.tab) {
    case 'buy': return viewBuy(s);
    case 'thing': return viewThing(s);
    case 'trip': return viewTrip(s);
    case 'walk': return viewWalk(s);
    case 'plan': return viewPlan(s);
    case 'points': return viewPoints(s);
    case 'cards': return viewCards(s);
    case 'inbox': return viewInbox(s);
    case 'more': return viewMore(s);
    case 'leaks': return viewLeaks(s);
    case 'statements': return viewStatements(s);
    case 'month': return viewMonth(s);
    case 'advisor': return viewAdvisor(s);
    case 'perks': return viewPerks(s);
    case 'nets': return viewNets(s);
    case 'settings': return viewSettings(s);
    default: return viewHome(s);
  }
}

/* ---------------------------------------------------------------- Home */

let ROSETTE = null;
/** The rosette engraved on a banknote: one lobed ring, turned. */
function rosette() {
  if (!ROSETTE) {
    const ring = (radius, depth, lobes) => {
      let d = '';
      for (let i = 0, n = lobes * 20; i <= n; i++) {
        const a = (i / n) * 2 * Math.PI, r = radius * (1 + depth * Math.cos(lobes * a));
        d += (i ? 'L' : 'M') + (r * Math.cos(a)).toFixed(1) + ' ' + (r * Math.sin(a)).toFixed(1);
      }
      return d + 'Z';
    };
    ROSETTE = document.createElementNS(SVGNS, 'svg');
    ROSETTE.setAttribute('viewBox', '-200 -200 400 400');
    ROSETTE.setAttribute('class', 'rosette');
    ROSETTE.setAttribute('aria-hidden', 'true');
    for (const [d, turns, step] of [[ring(150, .24, 8), 8, 5.6], [ring(92, .3, 6), 8, 7.5], [ring(40, .36, 5), 6, 12]]) {
      for (let k = 0; k < turns; k++) {
        const p = document.createElementNS(SVGNS, 'path');
        p.setAttribute('d', d);
        p.setAttribute('transform', 'rotate(' + (k * step).toFixed(1) + ')');
        ROSETTE.append(p);
      }
    }
  }
  return ROSETTE.cloneNode(true);
}

function viewHome(s) {
  const out = [askHero(s), ...tripCards(s), homeTiles(s)];
  const todo = todoList(s);
  out.push(sec('Do next'));
  out.push(h('div', { class: 'card list' }, todo.length
    ? todo.map(x => tappable(h('div', { class: 'row todo' },
      h('i', { class: 'pip ' + (x.hot ? 'red' : 'gold'), 'aria-hidden': 'true' }),
      h('div', { class: 'main' }, h('div', { class: 't' }, x.t), x.s ? h('div', { class: 's clip' }, x.s) : null),
      icon('chev', 'chev')), x.fn, x.t))
    : h('div', { class: 'row todo' }, h('i', { class: 'pip green', 'aria-hidden': 'true' }), h('div', { class: 'main' }, h('div', { class: 't' }, 'You’re all caught up')))));

  const best = bestDeals(s).slice(0, 3);
  if (best.length) {
    out.push(sec('Best prices now', null, s.deals.readAt ? 'read ' + relTime(s.deals.readAt) : null));
    out.push(h('div', { class: 'card list' }, best.map(r => dealRow(r, s.privacy)), moreButton('All prices', () => openBuy('prices'))));
  }

  const alerts = A(s.inbox);
  if (alerts.length) {
    out.push(sec('Latest alerts'));
    out.push(tappable(h('div', { class: 'card list' }, alerts.slice(0, 2).map(alertRow), moreLink('All alerts')), () => openSub('inbox'), 'Open alerts'));
  }
  out.push(h('p', { class: 'foot-note' }, s.privacy ? 'Privacy mode is on, so your PC sent no amounts.' : 'Updated ' + relTime(shownAt()) + '. Only this phone can read it.'));
  return out;
}
const moreLink = text => h('div', { class: 'item more-link' }, h('span', { class: 'src' }, text, icon('chev')));
const moreButton = (text, fn) => h('button', { type: 'button', class: 'item more-link', onclick: fn }, h('span', { class: 'src' }, text, icon('chev')));
function openBuy(seg) { S.seg = seg; go('buy'); }

function askHero(s) {
  const things = thingsOf(s).filter(t => t.quick);
  const pick = [...things.filter(t => t.shop).slice(0, 2), ...things.filter(t => !t.shop && ['groceries', 'hotel'].includes(t.id))];
  const open = () => {
    openBuy('prices');
    const f = document.getElementById('find');
    if (f) f.focus();
  };
  return h('section', { class: 'hero', 'aria-label': 'Ask Arth' }, rosette(),
    h('h2', null, 'What are you buying?'),
    h('p', { class: 'subl' }, 'Cards, points, vouchers and codes, weighed together.'),
    h('button', { type: 'button', class: 'ask', onclick: open }, icon('search'), h('span', null, '5000 swiggy')),
    pick.length || s.trips ? h('div', { class: 'ask-chips' }, s.trips ? h('button', { type: 'button', onclick: () => openSub('plan') }, 'A trip') : null, pick.map(t => h('button', { type: 'button', onclick: () => openThing(t.id) }, Str(t.name)))) : null);
}

/* ---------------------------------------------------------------- Trips */

const tripDay = t => fmtDate(t.on, { weekday: true });
/** A trip as a boarding pass: where, when, and the one thing to know. */
function ticket(t, foot) {
  const place = (p, end) => h('div', { class: 'tk-p' + (end ? ' end' : '') }, h('b', null, Str(p.code)), h('span', null, Str(p.city)));
  const top = t.from && t.to
    ? h('div', { class: 'tk-r' }, place(t.from), h('i', { class: 'tk-line', 'aria-hidden': 'true' }, icon('plane')), place(t.to, true))
    : h('div', { class: 'tk-r' }, h('div', { class: 'tk-p wide' }, h('b', { class: 'word' }, Str(t.name))), icon(t.kind === 'hotel' ? 'bed' : 'plane', 'tk-ic'));
  return h('div', { class: 'ticket' }, h('div', { class: 'tk-top' }, top,
    h('div', { class: 'tk-when num' }, h('span', null, tripDay(t) + (t.at ? ', ' + Str(t.at) : '')), h('span', null, whenText(daysUntil(t.on)).replace(/^due /, '')))), foot);
}
const best = t => A(t.ways)[0] || null;
function tripCards(s) {
  const list = A(s.trips).slice(0, 3);
  return list.map(t => {
    const w = best(t);
    const foot = h('div', { class: 'tk-foot' },
      t.booked ? h('div', { class: 'main' }, h('div', { class: 't green-t' }, 'Booked'), h('div', { class: 's' }, t.at ? 'Arth will remind you to check in' : 'Send /booked 14:35 in the chat for reminders'))
        : w ? h('div', { class: 'main' }, h('div', { class: 't num' }, N(w.payPaise) == null ? Str(w.name) : 'Pay ' + money(w.payPaise) + (w.points ? ' + ' + NUM.format(w.points) + ' points' : '')), h('div', { class: 's' }, N(w.payPaise) == null ? pct(w.savePct) + ' cheaper' : Str(w.name))) : null,
      t.booked ? null : icon('chev', 'chev'));
    const el = ticket(t, foot);
    return t.booked ? el : tappable(el, () => { S.trip = t.id; S.way = null; openSub('trip'); }, 'Open ' + Str(t.name));
  });
}
function viewTrip(s) {
  const t = A(s.trips).find(x => x.id === S.trip) || A(s.trips).find(x => !x.booked);
  if (!t || !best(t)) return [emptyCard('🧳', 'No trip to show', 'Plan one, and Arth keeps watching it.')];
  const ways = AO(t.ways);
  const w = ways.find(x => x.id === S.way) || ways[0];
  const set = id => () => { haptic('tab'); S.way = id; const y = window.scrollY; render(); window.scrollTo(0, y); };
  const least = [...ways].filter(x => N(x.payPaise) != null).sort((a, b) => a.payPaise - b.payPaise)[0];
  const lens = [['Best overall', ways[0]]];
  if (least && least.payPaise < ways[0].payPaise - 10000) lens.push(['Least today', least]);
  const keep = ways.find(x => x.id === t.keepId);
  if (keep && keep.id !== ways[0].id) lens.push(['Keep points', keep]);
  const priv = N(w.payPaise) == null;
  const max = Math.max(...ways.map(x => priv ? 100 : x.payPaise + (N(x.worthPaise) ?? 0)), 1);
  const direct = ways.find(x => x.id === 'card');
  const saved = !priv && direct ? direct.payPaise - w.costPaise : null;
  const meter = x => {
    const a = h('i', { class: 'm' }), b = x.worthPaise ? h('i', { class: 'p' }) : null;
    a.style.width = (priv ? Math.max(4, 100 - x.savePct) : x.payPaise / max * 100) + '%';
    if (b) b.style.width = (x.worthPaise / max * 100) + '%';
    return h('span', { class: 'way-bar', 'aria-hidden': 'true' }, a, b);
  };
  return [
    ticket(t, null),
    lens.length > 1 ? h('div', { class: 'seg trip-seg' }, lens.map(([label, x]) => h('button', { type: 'button', class: x.id === w.id ? 'on' : '', 'aria-pressed': String(x.id === w.id), onclick: set(x.id) }, label))) : null,
    h('div', { class: 'card pay' },
      h('div', { class: 's' }, priv ? (w.id === ways[0].id ? 'Best way' : 'This way') : 'You pay'),
      h('div', { class: 'pay-v num' + (priv ? ' word' : '') }, priv ? Str(w.name) : money(w.payPaise), w.points ? h('small', null, ' + ' + NUM.format(w.points) + ' points') : null),
      h('div', { class: 'pay-s' }, saved != null ? (saved > 0 ? h('b', null, 'You save ' + money(saved)) : 'Saves nothing') : h('b', null, pct(w.savePct) + ' cheaper'), w.points ? ', counting the points' : null),
      h('ol', { class: 'go-steps' }, A(w.steps).map(x => h('li', null, Str(x)))),
      w.win ? h('p', { class: 'win' }, icon('check'), h('span', null, 'It also brings your ' + Str(w.win))) : null,
      A(w.walk).length ? h('button', { class: 'btn wide', type: 'button', onclick: () => { S.walk = null; S.way = w.id; openSub('walk'); } }, walkAt(t, w) ? 'Carry on booking' : 'Book it step by step') : null,
      safeUrl(w.url) ? h('button', { class: 'btn wide' + (A(w.walk).length ? ' secondary' : ''), type: 'button', onclick: () => openExternal(w.url) }, 'Open ' + hostOf(w.url), icon('ext')) : null),
    sec('Every way', null, h('span', { class: 'key' }, h('i', { class: 'm' }), 'Money', ways.some(x => x.points) ? [h('i', { class: 'p' }), 'Points'] : null)),
    h('div', { class: 'card list' }, ways.map(x => h('button', { type: 'button', class: 'way' + (x.id === w.id ? ' on' : ''), 'aria-pressed': String(x.id === w.id), onclick: set(x.id) },
      h('span', { class: 'way-t' }, h('span', { class: 'n' }, Str(x.name)), h('span', { class: 'num' }, priv ? pct(x.savePct) + ' off' : money(x.costPaise))), meter(x)))),
    priv ? null : h('p', { class: 'note' }, 'What each costs you: what you pay, less what comes back, plus what any points are worth.'),
    t.nearly ? nearCard(t.nearly) : null,
    A(w.checks).length ? foldCard('Before you pay', null, h('ul', { class: 'dots-l' }, w.checks.map(x => h('li', null, Str(x))))) : null,
    AO(t.maybe).length ? foldCard('Codes to try', t.maybe.length, h('ul', { class: 'dots-l' }, t.maybe.map(m => h('li', null, h('b', null, Str(m.what) + (N(m.offPaise) == null ? '' : ', ' + money(m.offPaise) + ' off')), '. ' + Str(m.check))))) : null,
    askBot('/booked', 'I booked it: tell the chat'),
  ].filter(Boolean);
}
/** Points short of paying almost nothing. */
const nearCard = x => {
  const fill = h('i', null);
  fill.style.width = Math.max(2, Math.min(100, x.have / x.need * 100)) + '%';
  return h('div', { class: 'card near' }, h('div', { class: 't' }, N(x.payPaise) == null ? 'To pay much less' : 'To pay ' + (x.payPaise ? 'only ' + money(x.payPaise) : 'nothing')),
    h('p', null, NUM.format(x.need) + ' ' + Str(x.points) + ' points buy the ' + Str(x.voucher) + ' voucher. You have ' + NUM.format(x.have) + '.'),
    h('span', { class: 'near-bar', 'aria-hidden': 'true' }, fill));
};

/* Booking a trip one step at a time. The step reached stays on this phone, or comes from the PC. */
const walkKey = (t, w) => 'arth:walk:' + t.id + ':' + t.on + ':' + w.id;
function walkAt(t, w) {
  const mine = lsGet(walkKey(t, w));
  const at = mine != null ? Number(mine) : t.reached && t.reached.wayId === w.id ? N(t.reached.step) : 0;
  return Math.max(0, Math.min(A(w.walk).length - 1, Number.isInteger(at) ? at : 0));
}
function viewWalk(s) {
  const t = A(s.trips).find(x => x.id === S.trip) || A(s.trips).find(x => !x.booked);
  const w = t && (A(t.ways).find(x => x.id === S.way) || best(t));
  if (!w || !A(w.walk).length) return [emptyCard('🧭', 'Nothing to book here', 'Plan a trip with its day first.')];
  const at = walkAt(t, w), x = w.walk[at], last = at === w.walk.length - 1;
  const other = A(t.ways).find(y => y.id === t.otherId && y.id !== w.id);
  const go = n => () => { haptic(n > at ? 'success' : 'tab'); lsSet(walkKey(t, w), String(n)); S.walk = null; render({ animate: true, top: true }); };
  const stuck = A(x.stuck)[S.walk];
  return [
    h('p', { class: 'walk-of num' }, 'Step ' + (at + 1) + ' of ' + w.walk.length),
    h('div', { class: 'walk-bar', 'aria-hidden': 'true' }, w.walk.map((_, k) => h('i', { class: k < at ? 'done' : k === at ? 'now' : '' }))),
    h('div', { class: 'card walk' },
      h('h2', null, Str(x.title)),
      A(x.say).map(y => h('p', null, Str(y))),
      x.watch ? h('p', { class: 'walk-watch' }, Str(x.watch)) : null,
      x.link && safeUrl(x.link.url) ? h('button', { class: 'btn wide secondary', type: 'button', onclick: () => openExternal(x.link.url) }, Str(x.link.text), icon('ext')) : null,
      last ? null : h('button', { class: 'btn wide', type: 'button', onclick: go(at + 1) }, 'Done, next'),
      at ? h('button', { class: 'walk-back', type: 'button', onclick: go(at - 1) }, 'Back') : null),
    last ? askBot('/booked', 'Booked: tell the chat') : null,
    A(x.stuck).length ? sec('Stuck?') : null,
    A(x.stuck).length ? h('div', { class: 'card list' }, x.stuck.map((y, k) => h('button', { type: 'button', class: 'stuck' + (S.walk === k ? ' on' : ''), 'aria-expanded': String(S.walk === k), onclick: () => { haptic('tab'); S.walk = S.walk === k ? null : k; const p = window.scrollY; render(); window.scrollTo(0, p); } },
      h('span', { class: 't' }, Str(y.text)), icon('chev', 'chev'), S.walk === k ? h('span', { class: 's' }, Str(y.say)) : null))) : null,
    stuck && stuck.other && other ? h('button', { class: 'btn wide secondary', type: 'button', onclick: () => { haptic('tab'); S.way = other.id; S.walk = null; render({ animate: true, top: true }); } }, 'Book with ' + Str(other.name)) : null,
  ].filter(Boolean);
}

/** Planning happens on the PC. The phone writes the sentence for it. */
function viewPlan() {
  const f = S.planForm || (S.planForm = { kind: 'flight', from: '', to: '', on: '', price: '' });
  const out = h('div', { class: 'plan-out' });
  const field = (key, label, extra) => {
    const el = h('input', { class: 'field', autocomplete: 'off', 'aria-label': label, placeholder: label, ...extra });
    el.value = f[key];
    el.addEventListener('input', () => { f[key] = el.value; tell(); });
    return el;
  };
  const tell = () => {
    const price = Math.round(parseAmount(f.price) / 100);
    const d = parseYmd(f.on);
    const day = d ? d.getDate() + ' ' + MONTHS[d.getMonth()].toLowerCase() : '';
    const route = f.kind === 'flight' && f.from.trim() && f.to.trim() ? f.from.trim().toLowerCase() + ' to ' + f.to.trim().toLowerCase() : '';
    const words = [f.kind, route, day, price || ''].filter(Boolean).join(' ');
    out.replaceChildren(price || route ? h('div', { class: 'card' }, h('div', { class: 's muted' }, 'Arth will read'), h('p', { class: 'plan-w' }, words), askBot(words, 'Send it to the chat')) : h('p', { class: 'note' }, f.kind === 'flight' ? 'Fill in From and To. Arth finds the fare itself, and the cheapest way to pay it.' : 'Add the price you see on any booking site. With a day, Arth keeps watching it.'));
  };
  const kind = (id, label) => h('button', { type: 'button', class: f.kind === id ? 'on' : '', 'aria-pressed': String(f.kind === id), onclick: () => { haptic('tab'); f.kind = id; render(); } }, label);
  tell();
  return [
    h('div', { class: 'seg' }, kind('flight', 'Flight'), kind('hotel', 'Hotel')),
    h('div', { class: 'card plan' },
      f.kind === 'flight' ? h('div', { class: 'two' }, field('from', 'From', { type: 'text', maxlength: '20' }), field('to', 'To', { type: 'text', maxlength: '20' })) : null,
      h('div', { class: 'two' }, field('on', 'Day', { type: 'date', min: isoToday() }), field('price', f.kind === 'flight' ? 'Price, if known' : 'Price, ₹', { type: 'text', inputmode: 'numeric', maxlength: '9' }))),
    out,
  ];
}

function homeTiles(s) {
  const soon = pendingSorted(s).filter(r => r._days != null && r._days <= HORIZON_DAYS);
  const owed = soon.reduce((a, r) => a + (N(r.amountPaise) ?? 0), 0);
  const first = soon[0];
  const tile = (cls, k, v, sub, fn) => tappable(h('div', { class: 'card tile-x ' + cls }, h('div', { class: 'k' }, k), h('div', { class: 'v num' }, v), sub ? h('div', { class: 's' }, sub) : null), fn, k);
  const worth = A(s.moves).reduce((a, m) => a + (N(m.worthPaise) ?? 0), 0);
  const best = bestDeals(s)[0];
  const yearly = s.deals && !s.privacy && N(s.deals.yearlyPaise);
  const act = A(s.moves).filter(m => ACT_NOW.includes(m.kind)).length;
  return h('div', { class: 'tiles' },
    tile('wide' + (first && first._days <= 3 ? ' hot' : ''), 'Bills in the next two weeks', !first ? 'None' : owed > 0 && !s.privacy ? money(owed) : plural(soon.length, 'bill'),
      first ? (soon.length > 1 && !s.privacy ? plural(soon.length, 'bill') + '. ' : '') + Str(first.card) + (first._days < 0 ? ' is ' : ' is due ') + whenText(first._days).replace(/^due /, '') : pendingSorted(s).length ? 'The next one is ' + whenText(pendingSorted(s)[0]._days) : null, () => go('cards')),
    s.deals ? tile('', yearly ? 'Vouchers save you' : 'Best price', yearly ? money(s.deals.yearlyPaise) : best ? pct(offOf(best)) : '—', yearly ? 'a year' : best ? Str(best.name) : 'Reading prices', () => openBuy('prices')) : null,
    A(s.moves).length ? tile('', 'Your points', !s.privacy && worth > 0 ? money(worth) : plural(s.moves.length, 'balance'), act ? plural(act, 'move') + ' to make' : 'nothing urgent', () => go('points')) : null);
}

/** What needs doing, most urgent first: never more than four. */
function todoList(s) {
  const out = [];
  for (const r of pendingSorted(s)) if (r._days != null && r._days <= 3) out.push({ hot: true, t: 'Pay ' + Str(r.card), s: [N(r.amountPaise) != null && !s.privacy ? money(r.amountPaise) : null, whenText(r._days)].filter(Boolean).join(', '), fn: () => go('cards') });
  for (const m of A(s.moves)) if (['expiring', 'bonus', 'goal', 'book'].includes(m.kind)) out.push({ hot: m.kind === 'expiring', t: Str(m.program) + ': ' + Str(m.label).toLowerCase(), s: Str(m.what), fn: () => go('points') });
  for (const r of A(s.playbook)) if (N(r.capSpendPaise) != null && N(r.spendLeftPaise) != null && r.spendLeftPaise <= 0 && nextOf(r)) out.push({ t: Str(r.category) + ': use ' + Str(nextOf(r).card), s: Str(r.card) + '’s limit is used up this month.', fn: () => openBuy('card') });
  for (const p of s.perks ? perksSoon(s.perks) : []) out.push({ t: Str(p.label), s: Str(p.card) + ', ' + (p.days === 0 ? 'last day' : plural(p.days, 'day') + ' left'), fn: () => openSub('perks') });
  const o = liveOffers(s).filter(x => !x.community && x.until && daysUntil(x.until) <= 5)[0];
  if (o) out.push({ t: Str(o.title), s: Str(o.card) + ', ' + endsText(o.until).replace(/^E/, 'e'), fn: () => openBuy('offers') });
  return out.slice(0, 4);
}

const s_amount = p => (N(p) == null ? '—' : money(p));

function leakHeadline(s, teaser) {
  const lk = s.leaks;
  const amt = lk.annualRecoverablePaise;
  const numEl = h('span', { 'data-key': 'leak:' + (teaser ? 'h' : 'l') + ':' + shownAt() });
  const has = amt != null && amt > 0;
  const bigEl = h('div', { class: 'big num' + (has ? '' : ' na') }, numEl, has ? h('small', null, '/yr') : null);
  if (has) countUp(numEl, amt, money); else numEl.textContent = s.privacy && amt == null ? 'Amount hidden' : 'Nothing leaking 🎯';
  const hidden = s.privacy && amt == null;
  const range = lk.savingsFrom && lk.savingsThrough ? `Checked ${fmtDate(lk.savingsFrom, { year: true })} – ${fmtDate(lk.savingsThrough, { year: true })}` : has || hidden ? 'by paying with the right card' : 'No missed rewards found so far';
  const card = h('div', { class: 'card' },
    h('div', { class: 'headline' }, h('div', { class: 'emo', 'aria-hidden': 'true' }, '💧'),
      h('div', null, h('div', { class: 's' }, has || hidden ? 'You could recover' : 'Money leaks'), bigEl, h('div', { class: 's' }, range))));
  if (teaser) {
    const minis = [
      lk.upi.length ? chip('📍 ' + plural(lk.upi.length, 'place'), 'grey') : null,
      lk.bills.length ? chip('🧾 ' + plural(lk.bills.length, 'bill'), 'grey') : null,
      lk.spikes.length ? chip('📈 ' + plural(lk.spikes.length, 'spike'), 'grey') : null,
    ].filter(Boolean);
    if (minis.length) card.append(h('div', { class: 'minis' }, minis));
  }
  return card;
}

/* ---------------------------------------------------------------- Bills */

function stat(v, k, tone) {
  return h('div', { class: 'stat' }, h('div', { class: 'v num' + (tone ? ' ' + tone : '') }, v), h('div', { class: 'k' }, k));
}
function dueRow(r) {
  const days = r._days;
  const d = parseYmd(r.dueDate);
  const tone = urgencyTone(days);
  const [st, stTone] = STATUS[r.status] || [Str(r.status) || 'Unknown', 'grey'];
  const chips = r.status === 'due' ? [] : [chip(st, stTone)];
  if (days != null && days < 0 && r.status !== 'paid') chips.unshift(chip('Overdue', 'red'));
  return h('div', { class: 'row indent' },
    h('div', { class: 'tile ' + (tone === 'green' ? '' : tone), 'aria-hidden': 'true' },
      h('div', { class: 'd num' }, d ? String(d.getDate()) : '?'), h('div', { class: 'm' }, d ? MONTHS[d.getMonth()] : '')),
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(r.card)),
      r.note ? h('div', { class: 's' }, Str(r.note)) : null,
      chips.length ? h('div', { class: 'chips' }, chips) : null),
    h('div', { class: 'end' },
      (N(r.amountPaise) == null ? null : h('div', { class: 'amt num' }, money(r.amountPaise))),
      h('div', { class: 'when ' + (tone === 'red' || tone === 'amber' ? tone : '') }, whenText(days))));
}

/* ---------------------------------------------------------------- Offers */

/** Offers that have not ended. An offer with no end date, or one we cannot read, stays. */
function liveOffers(s) {
  return s.offers.filter(o => { const d = o.until ? daysUntil(o.until) : null; return d == null || d >= 0; });
}
function endsText(until) {
  const d = daysUntil(until);
  if (d == null) return null;
  return 'Ends ' + fmtDate(until) + ' · ' + (d === 0 ? 'last day today' : d === 1 ? '1 day left' : d + ' days left');
}
async function copyText(text) {
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back */ }
  try {
    const ta = h('textarea', { class: 'sr', readonly: true, 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

const offerRank = o => { const d = o.until ? daysUntil(o.until) : null; return d != null ? d : o.deadline ? 500 : 1000; };
/** One offer: what you get and when it ends; the terms, the code and the source are a tap away. */
function offerRow(o) {
  const d = o.until ? daysUntil(o.until) : null;
  const fact = (label, value) => (value ? [h('dt', null, label), h('dd', null, value)] : null);
  const code = Str(o.code).trim();
  const facts = [fact('You get', Str(o.benefit)), fact('Where', Str(o.where)), fact('Terms', Str(o.terms))].filter(Boolean);
  return fold([
    h('div', { class: 'main' }, h('div', { class: 't' }, Str(o.title)),
      h('div', { class: 's' + (d != null && d <= 3 ? ' urgent' : '') }, [Str(o.card) || 'Any card', d != null ? endsText(o.until) : null].filter(Boolean).join(' · '))),
    h('div'),
  ], [
    !o.benefit && o.detail ? h('p', { class: 'para' }, Str(o.detail)) : null,
    facts.length ? h('dl', { class: 'facts' }, facts) : null,
    code ? h('div', { class: 'code-row' }, h('button', { class: 'code', type: 'button', 'aria-label': 'Copy promo code ' + code,
      onclick: async () => { const ok = await copyText(code); haptic(ok ? 'success' : 'error'); toast(ok ? 'Code copied' : 'Couldn’t copy. Press and hold the code.'); } },
    h('span', { class: 'code-t' }, code), icon('copy'), h('span', { class: 'cp' }, 'Copy'))) : null,
    o.community ? h('p', { class: 'est' }, 'Someone posted this on a forum, so check it first.') : null,
    safeUrl(o.url) ? h('button', { class: 'btn secondary wide', type: 'button', onclick: () => openExternal(o.url) }, 'Read it on ' + hostOf(o.url), icon('ext')) : null,
  ], 'row-fold');
}

const VERDICT_WORDS = { 'worth-it': ['Worth it', 'green'], 'worth-for-a-booking': ['Worth it for a booking', 'green'], hold: ['Wait', 'amber'], 'cannot-value': ['Can’t tell yet', 'grey'], 'not-worth-it': ['Skip it', 'grey'] };
function conversionRow(c) {
  const [word, tone] = VERDICT_WORDS[c.verdict] || [Str(c.verdict), 'grey'];
  return fold([
    h('div', { class: 'main' }, h('div', { class: 't' }, Str(c.title)), h('div', { class: 's' }, h('b', { class: tone }, word), c.until ? ' · ' + endsText(c.until) : '')),
    h('div'),
  ], [
    A(c.lines).length ? h('ul', { class: 'lines' }, A(c.lines).map(l => h('li', null, Str(l)))) : null,
    safeUrl(c.url) ? h('button', { class: 'btn secondary wide', type: 'button', onclick: () => openExternal(c.url) }, 'Read it on ' + hostOf(c.url), icon('ext')) : null,
  ], 'row-fold');
}

function viewOffers(s) {
  const out = [];
  const live = liveOffers(s).sort((a, b) => offerRank(a) - offerRank(b));
  const when = s.offersAt ? 'checked ' + relTime(s.offersAt) : null;
  out.push(sec('Offers on your cards', null, when));
  out.push(live.length ? h('div', { class: 'card list' }, live.slice(0, 8).map(offerRow)) : emptyCard('🏷️', 'No offers right now', 'Arth looks every day, and drops an offer the day it ends.'));
  if (live.length > 8) out.push(foldCard('More offers', live.length - 8, live.slice(8).map(offerRow)));

  const order = Object.keys(VERDICT_WORDS);
  const convs = s.conversions.filter(c => !c.until || (daysUntil(c.until) ?? 0) >= 0).sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict));
  if (convs.length) out.push(sec('Moving points, or changing a card'), h('div', { class: 'card list' }, convs.map(conversionRow)));
  out.push(h('p', { class: 'note' }, 'Arth reads these in the news. Check the source before you act.'));
  return out;
}

/* ---------------------------------------------------------------- Perks (0.17+) */

const PERK_STATUS = {
  available: ['✅ Available', 'green'],
  locked: ['🔒 Locked', 'grey'],
  'used-up': ['☑️ Used', 'grey'],
  'not-tracked': ['Not tracked', 'grey'],
};
function perksSoon(pk) {
  const out = [];
  for (const c of A(pk.cards)) {
    if (c.family) continue;
    for (const p of A(c.perks)) if (p.status === 'available' && p.kind !== 'cover' && (N(p.left) ?? 1) > 0 && N(p.days) != null && p.days <= 21) out.push({ ...p, card: c.name });
  }
  return out.sort((a, b) => a.days - b.days);
}
function perksSummary(pk) {
  let avail = 0, locked = 0;
  for (const c of A(pk.cards)) for (const p of A(c.perks)) { if (p.status === 'available') avail++; else if (p.status === 'locked') locked++; }
  return [avail ? plural(avail, 'perk') + ' ready' : null, locked ? locked + ' locked' : null].filter(Boolean).join(' · ') || 'Lounges, vouchers, waivers';
}
function perkItem(p, withCard) {
  const st = PERK_STATUS[p.status] || [Str(p.status), 'grey'];
  const soon = p.status === 'available' && p.kind !== 'cover' && N(p.days) != null && p.days <= 21;
  return h('div', { class: 'item' },
    h('div', { class: 'head' }, chip(soon ? '⏳ ' + (p.days === 0 ? 'last day' : plural(p.days, 'day') + ' left') : st[0], soon ? 'amber' : st[1]),
      N(p.left) != null && p.status === 'available' ? chip(p.left + ' left', 'grey') : null),
    h('div', { class: 't' }, Str(p.label)),
    withCard ? h('div', { class: 's' }, Str(p.card)) : null,
    N(p.gatePct) != null ? h('div', { class: 'meter' }, bar(p.gatePct / 100, p.gatePct >= 100 ? 'green' : p.gatePct >= 75 ? 'amber' : 'grey')) : null,
    N(p.gatePct) != null ? h('div', { class: 's' }, p.gateSpentPaise != null && p.gateNeedPaise != null ? money(p.gateSpentPaise) + ' of ' + money(p.gateNeedPaise) + ' spent' : p.gatePct + '% of the spend needed') : null,
    p.nextNeedPaise != null && p.nextBy ? h('div', { class: 's' }, money(p.nextNeedPaise) + ' more by ' + fmtDate(p.nextBy) + ' unlocks it') : null,
    p.note ? h('div', { class: 's' }, Str(p.note)) : null);
}
function viewPerks(s) {
  const pk = s.perks;
  if (!pk) return [emptyCard('🎁', 'No perks in this upload', 'Arth on your PC adds them from 0.17.')];
  const out = [];
  const soon = perksSoon(pk);
  out.push(sec('Use it before it lapses', soon.length || null));
  out.push(soon.length ? h('div', { class: 'card list' }, soon.map(p => perkItem(p, true))) : emptyCard('🌿', 'Nothing about to lapse', 'Arth reminds you on Telegram when a perk is three weeks from expiring.'));
  for (const c of A(pk.cards)) {
    const rows = A(c.perks);
    if (!rows.length) continue;
    out.push(sec(Str(c.name) + (c.family ? ' 👪' : ''), rows.length));
    out.push(h('div', { class: 'card list' }, rows.map(p => perkItem(p, false))));
  }
  out.push(h('p', { class: 'note' }, 'Used a lounge or a Boarding Edge benefit? Tell the bot: /used lounge regalia'));
  return out;
}

/* What the card networks give (0.27+) */
const NET_KIND = { travel: 'Travel', food: 'Food', fun: 'Going out', shopping: 'Shopping' };
function viewNets(s) {
  const nets = A(s.networks);
  if (!nets.length) return [emptyCard('🌐', 'No card networks in this upload', 'Arth on your PC adds them from 0.27.')];
  const net = nets.find(n => n.name === S.net) || nets[0];
  const offers = AO(net.offers).filter(o => daysUntil(o.until) >= 0);
  const out = [];
  if (nets.length > 1) {
    const seg = h('div', { class: 'seg' }, nets.map(n => h('button', { type: 'button', class: n === net ? 'on' : '', 'aria-pressed': String(n === net), onclick: () => { haptic('tab'); S.net = n.name; render({ animate: true }); } }, Str(n.name))));
    seg.style.gridTemplateColumns = 'repeat(' + nets.length + ', 1fr)';
    out.push(seg);
  }
  out.push(h('p', { class: 'note net-cards' }, net.note ? Str(net.note) : 'On your ' + A(net.cards).map(Str).join(', ') + '.'));
  if (!offers.length) out.push(h('div', { class: 'card net-none' }, h('p', null, 'Mastercard’s list differs by bank, and only its own site shows it.'), h('button', { class: 'btn wide', type: 'button', onclick: () => openExternal(net.page) }, 'Open Mastercard’s offers', icon('ext'))));
  for (const k of Object.keys(NET_KIND)) {
    const list = offers.filter(o => o.kind === k);
    if (!list.length) continue;
    out.push(sec(NET_KIND[k], list.length), h('div', { class: 'card list' }, list.map(o => h('div', { class: 'item' },
      h('div', { class: 't' }, Str(o.shop)),
      h('div', { class: 'net-what' }, Str(o.what).replace(/^[a-z]/, c => c.toUpperCase())),
      h('div', { class: 's' }, Str(o.how)),
      h('div', { class: 'head' }, o.code ? h('button', { type: 'button', class: 'net-code', onclick: async () => { const ok = await copyText(o.code); haptic(ok ? 'success' : 'error'); toast(ok ? 'Code copied' : o.code); } }, Str(o.code), icon('copy')) : null,
        o.tier ? chip('Needs ' + Str(net.name) + ' ' + Str(o.tier), 'amber') : null, Str(o.until) > '2028' ? null : chip('Until ' + fmtDate(o.until, { year: true }), 'grey'),
        safeUrl(o.url) ? h('button', { type: 'button', class: 'net-open', onclick: () => openExternal(o.url) }, 'Open') : null)))));
  }
  if (offers.some(o => o.tier)) out.push(h('p', { class: 'note' }, 'Platinum, Signature or Infinite is printed on the card, near the Visa logo.'));
  return out;
}

/* ---------------------------------------------------------------- Card advisor (0.17+) */

const ADV = {
  keep: ['✓ Keep', 'green', 0],
  'keep-ask-waiver': ['Ask for a fee waiver', 'amber', 2],
  close: ['Close', 'red', 1],
  downgrade: ['Downgrade', 'violet', 3],
  switch: ['Switch', 'violet', 3],
  upgrade: ['Upgrade', 'violet', 3],
  'activate-or-close': ['Activate or close', 'amber', 4],
};
const advLabel = a => (ADV[a] || [Str(a), 'grey'])[0];
function advisorAttention(adv) { return A(adv.cards).filter(c => c.action !== 'keep').length + A(adv.apply).length; }
function advisorSummary(adv) {
  const n = advisorAttention(adv);
  return n ? plural(n, 'thing') + ' to look at' : 'Every card earns its place';
}
const confChip = c => c === 'high' ? null : chip(c === 'low' ? 'low confidence' : 'medium confidence', c === 'low' ? 'amber' : 'grey');
function viewAdvisor(s) {
  const adv = s.advisor;
  if (!adv) return [emptyCard('🧭', 'No advice in this upload', 'Arth on your PC adds it from 0.17.')];
  const rank = c => (ADV[c.action] || ['', '', 9])[2];
  const cards = [...A(adv.cards)].sort((a, b) => (a.action === 'keep') - (b.action === 'keep') || rank(a) - rank(b));
  const out = [h('div', { class: 'banner grey' }, h('span', { class: 'em', 'aria-hidden': 'true' }, 'ℹ️'),
    h('div', null, h('b', null, 'From your real spend, not a ranking.'), ' Applying is a hard credit enquiry; closing a card lowers your total limit and can shorten credit history.'))];
  out.push(sec('Your cards', cards.length || null));
  out.push(cards.length ? h('div', { class: 'card list' }, cards.map(c => h('div', { class: 'item' },
    h('div', { class: 'head' }, chip(advLabel(c.action), (ADV[c.action] || [0, 'grey'])[1]), confChip(c.confidence)),
    h('div', { class: 't' }, Str(c.card)),
    h('div', { class: 's' }, Str(c.headline)),
    !s.privacy && (c.valuePaise != null || c.feePaise != null)
      ? h('div', { class: 'foot' }, c.valuePaise != null ? chip('earns ' + money(c.valuePaise) + '/yr', 'grey') : null, c.feePaise != null ? chip(c.feePaise ? 'fee ' + money(c.feePaise) : 'no fee', 'grey') : null)
      : null)))
    : emptyCard('💳', 'No cards to judge yet', 'Import a few statements first.'));
  const apply = A(adv.apply);
  out.push(sec('Worth applying for', apply.length || null));
  out.push(apply.length ? h('div', { class: 'card list' }, apply.map(x => h('div', { class: 'item' },
    h('div', { class: 't' }, Str(x.name)),
    h('div', { class: 's' }, Str(x.issuer) + (!s.privacy && x.netValuePaise != null ? ' · about ' + money(x.netValuePaise) + ' a year net' : '') + (!s.privacy && x.feePaise ? ' · fee ' + money(x.feePaise) : '')))))
    : emptyCard('✋', 'Nothing worth applying for', 'No card in the catalogue beats your wallet by enough on your spend.'));
  return out;
}

/* ---------------------------------------------------------------- My month (0.19+) */
const AREA = { money: 'Money', habit: 'Habit', trip: 'Trip' };
function viewMonth(s) {
  if (!s.month) return [emptyCard('🗓️', 'No plan in this upload', 'Arth on your PC adds it from 0.19.')];
  return [sec(s.month.month), ...s.month.targets.map(t => h('div', { class: 'card plan' },
    h('div', { class: 'head' }, chip(Str(t.emoji) + ' ' + (AREA[t.area] || ''), 'violet')),
    h('div', { class: 't' }, Str(t.what)),
    h('p', { class: 'est' }, Str(t.why)),
    A(t.steps).length ? h('ol', null, A(t.steps).map(x => h('li', null, Str(x)))) : null))];
}

/* ---------------------------------------------------------------- shared: a row that opens */

/** A tap opens the rest. The answer stays in the summary, the details wait inside. */
function fold(summary, body, cls = '') {
  const d = h('details', { class: 'fold ' + cls }, h('summary', null, summary, icon('chev', 'chev')), h('div', { class: 'fold-b' }, body));
  return d;
}
const foldCard = (title, count, body) => fold([h('span', { class: 't' }, title), count != null ? h('span', { class: 'count num' }, String(count)) : null], body, 'card-fold');

/* ---------------------------------------------------------------- Buy: best prices, which card, card offers */

const SEGS = [['prices', 'Best prices'], ['card', 'Which card'], ['offers', 'Card offers']];
function viewBuy(s) {
  const tab = (id, label) => h('button', {
    type: 'button', class: S.seg === id ? 'on' : '', role: 'tab', 'aria-selected': S.seg === id ? 'true' : 'false',
    onclick: () => { if (S.seg !== id) { haptic('tab'); S.seg = id; render({ animate: true }); } },
  }, label);
  return [
    h('div', { class: 'seg', role: 'tablist' }, SEGS.map(x => tab(...x))),
    ...(S.seg === 'offers' ? viewOffers(s) : S.seg === 'card' ? viewWhichCard(s) : viewPrices(s)),
  ];
}

/** Everything Arth can price: what the PC answered in full, then every other shop it reads. */
function thingsOf(s) {
  const rows = s.deals ? s.deals.rows.filter(r => A(r.lanes).length || A(r.cards).length) : [];
  const full = AO(s.answers).map(a => ({ id: Str(a.id), name: Str(a.name), emoji: Str(a.emoji), shop: !!a.shop, list: AO(a.list), row: rows.find(r => r.id === a.id) || null, quick: true }));
  const rest = rows.filter(r => !full.some(t => t.id === r.id)).map((r, i) => ({ id: Str(r.id), name: Str(r.name), emoji: '', shop: true, list: [], row: r, quick: !full.length && (r.yours || i < 6) }));
  return [...full, ...rest];
}
function openThing(id, amt) {
  S.buy = { id, amt: amt ? INR0.format(amt) : '' };
  openSub('thing');
}
const thingNow = s => thingsOf(s).find(t => t.id === S.buy.id) || null;

/** "5000 swiggy", "swiggy 5k" → the amount, and what matches the words. */
function matchThings(things, text) {
  const words = Str(text).toLowerCase().replace(/[₹,]/g, '').split(/\s+/).filter(Boolean);
  const num = words.find(w => /^\d+(\.\d+)?k?$/.test(w));
  const q = words.filter(w => w !== num).join(' ');
  const starts = t => (t.name + ' ' + t.id).toLowerCase().split(/\s+/).some(w => w.startsWith(q)) || t.name.toLowerCase().startsWith(q);
  const has = t => t.name.toLowerCase().includes(q);
  const hits = q ? [...things.filter(starts), ...things.filter(t => !starts(t) && has(t))].slice(0, 6) : [];
  return { q, amt: num ? Math.round(parseFloat(num) * (num.endsWith('k') ? 1000 : 1)) : 0, hits };
}

/** What the phone can't work out, the chat can. */
function askBot(text, label) {
  return h('button', {
    type: 'button', class: 'btn secondary wide',
    onclick: async () => {
      const ok = await copyText(text);
      haptic(ok ? 'success' : 'error');
      toast(ok ? 'Copied. Paste it in the chat.' : 'In the chat, type: ' + text);
      if (ok && inTelegram()) setTimeout(() => tgTry(tg => tg.close()), 1200);
    },
  }, label || 'Ask in the chat');
}

const thingFace = t => h('span', { class: 'face' + (t.emoji && !t.shop ? ' emo-x' : ''), 'aria-hidden': 'true' }, t.emoji && !t.shop ? t.emoji : initials(t.name));
function finder(s) {
  const things = thingsOf(s);
  if (!things.length) return null;
  const inp = h('input', { class: 'find', id: 'find', type: 'search', enterkeyhint: 'search', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '40', placeholder: '5000 swiggy', 'aria-label': 'What are you buying?' });
  inp.value = S.find;
  const out = h('div', { 'aria-live': 'polite' });
  const update = () => {
    S.find = inp.value;
    const m = matchThings(things, inp.value);
    const open = t => () => { S.find = ''; openThing(t.id, m.amt); };
    out.replaceChildren(
      !m.q ? h('div', { class: 'things' }, things.filter(t => t.quick).map(t => h('button', { type: 'button', class: 'thing', onclick: open(t) }, thingFace(t), h('span', { class: 'n' }, t.name))))
        : m.hits.length ? h('div', { class: 'card list hits' }, m.hits.map(t => h('button', { type: 'button', class: 'hit', onclick: open(t) }, thingFace(t), h('span', { class: 't' }, t.name), m.amt ? h('span', { class: 'num muted' }, rupees(m.amt)) : null, icon('chev', 'chev'))))
          : h('div', { class: 'card' }, h('p', { class: 'para' }, 'Arth’s phone app doesn’t have “' + m.q + '”. The chat can look it up.'), askBot(inp.value.trim())));
  };
  inp.addEventListener('input', update);
  inp.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const m = matchThings(things, inp.value);
    if (m.hits[0]) { inp.blur(); S.find = ''; openThing(m.hits[0].id, m.amt); }
  });
  update();
  return h('section', { class: 'finder', 'aria-label': 'What are you buying?' }, h('label', { class: 'find-w' }, icon('search'), inp), out);
}

/** One answer, as the PC worked it out: the saving first, then the steps. */
function answerCard(v) {
  const body = AO(v.body);
  const first = !v.lead && body[0] && body[0].t === 'p' ? body[0] : null;
  const lead = Str(v.lead) || (first ? Str(A(first.lines)[0]) : '');
  const rest = first ? [...(A(first.lines).length > 1 ? [{ ...first, lines: A(first.lines).slice(1) }] : []), ...body.slice(1)] : body;
  return h('div', { class: 'card answer' },
    lead ? h('p', { class: 'answer-l' }, lead) : null,
    h('div', { class: 'fold-b' }, blocks(rest)),
    safeUrl(v.link) ? h('button', { class: 'btn wide', type: 'button', onclick: () => openExternal(v.link) }, 'Open ' + hostOf(v.link), icon('ext')) : null);
}
/** An amount the PC didn't work out: the closest one it did, said plainly. */
function nearest(t, paise) {
  const v = [...t.list].sort((a, b) => Math.abs(a.inr * 100 - paise) - Math.abs(b.inr * 100 - paise))[0];
  const ask = askBot(Math.round(paise / 100) + ' ' + t.id, 'Ask for ' + money(paise) + ' in the chat');
  return v ? [h('p', { class: 'say' }, 'This is for ', h('b', null, rupees(v.inr)), ', the closest amount.'), answerCard(v), ask] : [ask];
}
function viewThing(s) {
  const t = thingNow(s);
  if (!t) return [emptyCard('🛍', 'Not in this update', 'Pick another shop.')];
  const mix = stackIn(t.row);
  const amounts = t.list.length ? t.list.map(x => x.inr) : [...new Set([...(mix && N(mix.inr) ? [mix.inr] : []), 1000, 2000, 5000, 10000])].slice(0, 4).sort((a, b) => a - b);
  if (!S.buy.amt) S.buy.amt = INR0.format(amounts[Math.min(1, amounts.length - 1)]);
  const inp = h('input', { class: 'amt-big num', type: 'text', inputmode: 'numeric', autocomplete: 'off', maxlength: '10', placeholder: '0', 'aria-label': 'Amount in rupees' });
  inp.value = S.buy.amt;
  const outEl = h('div', { class: 'thing-out', 'aria-live': 'polite' });
  const picks = amounts.map(n => h('button', { type: 'button', class: 'pick num', onclick: () => { haptic('tab'); inp.value = INR0.format(n); update(); } }, rupees(n)));
  const update = () => {
    S.buy.amt = inp.value;
    inp.style.width = (Math.max(1, inp.value.length) * .58 + .2) + 'em';
    const paise = parseAmount(inp.value);
    const full = t.list.find(x => x.inr * 100 === paise);
    picks.forEach((b, i) => { const on = amounts[i] * 100 === paise; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    const words = Math.round(paise / 100) + ' ' + t.id;
    outEl.replaceChildren(...(!paise ? [h('p', { class: 'note' }, 'Type what you plan to spend.')]
      : full ? [answerCard(full)]
        : t.row ? [stackIn(t.row) && N(t.row.stack.inr) * 100 === paise ? h('div', { class: 'card answer' }, h('p', { class: 'answer-l' }, (A(t.row.stack.checks).length ? 'Combine these for up to ' : 'Combine these for ') + pct(t.row.stack.pct) + ' off.'), stackSteps(t.row.stack)) : h('div', { class: 'card answer' }, buyResult(t.row, paise)), askBot(words, 'More ways, in the chat')]
          : nearest(t, paise)));
  };
  inp.addEventListener('input', update);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); });
  update();
  return [
    h('div', { class: 'amount' }, h('label', { class: 'amt-l' }, h('span', { 'aria-hidden': 'true' }, '₹'), inp), h('div', { class: 'picks' }, picks)),
    outEl,
    s.deals && s.deals.readAt ? h('p', { class: 'note' }, 'Prices read ' + relTime(s.deals.readAt) + '. Check the price on the store before you pay.') : null,
  ].filter(Boolean);
}

function viewWhichCard(s) {
  if (s.playbook == null) return [s.bestCard.length ? bestCardList(s) : emptyCard('💳', 'No card advice yet', 'Once Arth knows where you spend, it ranks your cards here.')];
  if (!s.playbook.length) return [emptyCard('💳', 'No card advice yet', 'Once Arth sees where you spend, it tells you which card to use and when to switch.')];
  return [
    h('div', { class: 'card list' }, s.playbook.map(r => playRow(r, s.privacy))),
    sec('Check an amount'),
    calculator(s.playbook),
  ];
}

/* ---------------------------------------------------------------- Vouchers (0.18+) */

const rupees = inr => '₹' + INR0.format(inr);
const edgeOf = r => { const l = A(r.lanes)[0]; return l ? (N(l.pct) ?? 0) - (r.direct ? N(r.direct.pct) ?? 0 : 0) : 0; };
const yourOffer = l => (l.offer ? ' · your offer' + (typeof l.offer === 'string' ? ', code ' + l.offer : '') : '');
const payWith = l => (l.card ? Str(l.card) : l.via === 'card' ? 'any card' : 'any UPI app');

/** 0.25+: what to combine on one bill. */
const stackIn = r => (r && r.stack && A(r.stack.parts).length ? r.stack : null);
const offOf = r => { const k = stackIn(r); return k ? N(k.pct) : N((A(r.lanes)[0] || {}).pct); };
function stackSteps(k) {
  return [
    h('div', { class: 'stack' }, A(k.parts).map((p, i) => h('div', { class: 'stack-p' },
      h('span', { class: 'n num', 'aria-hidden': 'true' }, String(i + 1)),
      h('div', null, h('div', { class: 't' }, Str(p.act)), p.sure ? null : h('span', { class: 'ask-first' }, 'check first')),
      h('div', { class: 'v num' }, N(p.paise) > 0 ? '−' + money(Math.round(p.paise / 100) * 100) : '')))),
    h('p', { class: 'est num' }, (N(k.inr) ? 'On a ' + rupees(k.inr) + ' bill. ' : '') + (A(k.checks).length ? pct(k.surePct) + ' for sure, ' : '') + 'one card alone ' + pct(k.cardPct) + '.'),
    A(k.checks).length ? h('p', { class: 'est' }, A(k.checks).map(Str).join(' ')) : null,
  ].filter(Boolean);
}
function stackRow(r) {
  const k = stackIn(r);
  const first = A(k.parts).find(p => safeUrl(p.url));
  return fold([
    h('div', { class: 'main' }, h('div', { class: 't' }, Str(r.name)), h('div', { class: 's' }, A(k.with).map(Str).join(' + '))),
    h('div', { class: 'end' }, h('div', { class: 'rate num' }, pct(k.pct)), A(k.checks).length ? h('div', { class: 'when' }, 'up to') : null),
  ], [
    ...stackSteps(k),
    h('button', { class: 'btn wide', type: 'button', onclick: () => openThing(r.id) }, 'Try another amount'),
    first ? h('button', { class: 'btn secondary wide', type: 'button', onclick: () => openExternal(first.url) }, 'Open ' + hostOf(first.url), icon('ext')) : null,
  ], 'row-fold');
}

/** Where the owner shops, then the biggest discounts. */
function bestDeals(s) {
  if (!s.deals) return [];
  // A newer PC sends whole combinations, best first.
  const combined = s.deals.rows.filter(r => stackIn(r));
  if (combined.length) return combined;
  const rows = s.deals.rows.filter(r => A(r.lanes).length && edgeOf(r) >= 1);
  return [...rows.filter(r => r.yours), ...rows.filter(r => !r.yours).sort((a, b) => edgeOf(b) - edgeOf(a))];
}

/* plan:start — the PC engine's planPurchase, on the prices in the upload (tests/miniapp.test.ts holds the two together) */
function planBuy(row, paise) {
  const lanes = Array.isArray(row.lanes) ? row.lanes : [], cards = Array.isArray(row.cards) ? row.cards : [];
  const capOf = c => (c.capInr == null ? Infinity : c.capInr * 100);
  const best = cards.map(c => ({ c, back: Math.min(paise, capOf(c)) * c.pct / 100 })).sort((x, y) => y.back - x.back)[0] || null;
  const spare = cards.find(c => c.capInr == null) || (best && best.c) || null;
  const pieces = [...cards.map(c => ({ c })), ...lanes.map(l => ({ l }))];
  const small = Math.min(20000, paise);
  // Pay with these pieces in this order, the rest on the spare card. null = a piece too small, or too many steps.
  const fill = order => {
    const steps = [], left = new Map(), used = new Set();
    let rest = paise;
    const direct = (c, face) => {
      const same = steps.find(x => !x.lane && x.card === (c ? c.card : null));
      const total = (same ? same.face : 0) + face;
      const back = c ? Math.min(total, capOf(c)) * c.pct / 100 : 0;
      if (same) Object.assign(same, { face: total, pay: total, back });
      else steps.push({ lane: null, card: c ? c.card : null, face: total, pay: total, back });
    };
    for (const { c, l } of order) {
      if (c) {
        const face = Math.min(rest, capOf(c));
        if (face < small) return null;
        direct(c, face);
        rest -= face;
        continue;
      }
      if (l.pot && used.has(l.pot)) return null;
      const limit = left.has(l.url) ? left.get(l.url) : l.limitInr == null ? Infinity : l.limitInr;
      const face = Math.floor(Math.min(rest / 100, limit, l.capInr == null ? Infinity : l.capInr) / l.minInr) * l.minInr;
      if (!(face > 0) || face * 100 < small || face < (l.floorInr || 0)) return null;
      const pay = Math.round(face * (100 - l.offPct + l.feePct));
      steps.push({ lane: l, card: l.card, face: face * 100, pay, back: Math.round(pay * l.backPct / 100) });
      if (l.limitInr != null) left.set(l.url, limit - face);
      if (l.pot) used.add(l.pot);
      rest -= face * 100;
    }
    if (rest > 0) direct(spare, rest);
    return steps.length <= 4 ? steps : null;
  };
  const savedBy = steps => Math.round(steps.reduce((n, x) => n + x.face - x.pay + x.back, 0));
  // Money locked in a voucher costs 1%, every extra step ₹20.
  const score = steps => savedBy(steps) - steps.reduce((n, x) => n + (x.lane ? x.face / 100 : 0), 0) - 2000 * (steps.length - 1);
  let top = null, one = null;
  const go = order => {
    if (order.length) {
      const steps = fill(order);
      if (!steps) return;
      const v = score(steps);
      if (!top || v > top.v + 0.5) top = { steps, v };
      if (steps.length === 1 && (!one || v > one.v + 0.5)) one = { steps, v };
      if (order.length === 4) return;
    }
    for (const p of pieces) if (!order.includes(p)) go([...order, p]);
  };
  go([]);
  const alone = best ? Math.round(best.back) : 0;
  const direct = [{ lane: null, card: best ? best.c.card : null, face: paise, pay: paise, back: alone }];
  const saved = top ? savedBy(top.steps) : 0;
  if (!top || saved - alone < Math.min(1000, paise / 100)) return { steps: direct, saved: alone, gain: 0, simple: null };
  const easy = one && savedBy(one.steps) > alone ? one.steps : direct;
  return { steps: top.steps, saved, gain: saved - alone, simple: top.steps.length > 1 ? { step: easy[0], saved: savedBy(easy) } : null };
}
/* plan:end */

function buyResult(row, paise) {
  if (!row) return [];
  if (!paise) return [h('p', { class: 'est' }, 'Type what you plan to spend.')];
  const p = planBuy(row, paise);
  const out = p.steps.map((x, i) => h('div', { class: 'res best' },
    h('div', null,
      h('div', { class: 't' }, (p.steps.length > 1 ? (i + 1) + '. ' : '') + (x.lane && !x.lane.checkout ? 'Buy a ' + money(x.face) + ' ' + (x.lane.chain ? Str(x.lane.chain) + ' ' : '') + 'voucher' : 'Pay ' + money(x.face) + ' directly')),
      h('div', { class: 's' }, x.lane ? 'at ' + Str(x.lane.where) + ', with ' + payWith(x.lane) + (N(x.lane.backPct) ? ' · ' + Str(x.lane.gives) : '') + yourOffer(x.lane) : x.card ? 'with ' + Str(x.card) : 'with any card')),
    h('div', { class: 'v num' }, '−' + money(Math.round(x.face - x.pay + x.back)))));
  out.push(h('div', { class: 'res-total num' }, h('span', null, 'You save'), h('b', null, money(p.saved))));
  out.push(h('p', { class: 'est num' }, p.gain > 0 ? money(p.gain) + ' more than paying with your best card alone.' : 'No voucher beats your card here today.'));
  if (p.simple) out.push(h('p', { class: 'est num' }, 'Simpler: ' + (p.simple.step.lane ? 'one voucher from ' + Str(p.simple.step.lane.where) : 'pay all of it' + (p.simple.step.card ? ' with ' + Str(p.simple.step.card) : '')) + ', saves ' + money(p.simple.saved) + '.'));
  const maybe = [...new Set(p.steps.flatMap(x => (x.lane ? A(x.lane.maybe).map(Str) : [])))];
  if (maybe.length) out.push(h('p', { class: 'est' }, 'May also earn, not counted: ' + maybe.join('; ') + '.'));
  const first = p.steps.find(x => x.lane && safeUrl(x.lane.url));
  if (first && safeUrl(first.lane.url)) out.push(h('button', { class: 'btn wide', type: 'button', onclick: () => openExternal(first.lane.url) }, 'Open ' + Str(first.lane.where), icon('ext')));
  return out;
}
function dealRow(r, privacy) {
  if (stackIn(r)) return stackRow(r);
  const l = A(r.lanes)[0];
  const limit = x => { const c = [N(x.capInr), N(x.limitInr)].filter(v => v != null); return c.length ? ' · up to ' + rupees(Math.min(...c)) : ''; };
  return fold([
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(r.name)),
      h('div', { class: 's' }, Str(l.where))),
    h('div', { class: 'end' },
      h('div', { class: 'rate num' }, pct(l.pct)),
      !privacy && N(r.gainPaise) ? h('div', { class: 'when num' }, money(r.gainPaise) + ' a month') : null),
  ], [
    A(r.lanes).slice(0, 3).map((x, i) => h('div', { class: 'lane' + (i ? '' : ' top') },
      h('div', null, h('div', { class: 't' }, Str(x.where)), h('div', { class: 's' }, (x.chain ? 'as ' + Str(x.chain) + ' · ' : '') + payWith(x) + ' · ' + Str(x.gives) + limit(x) + yourOffer(x))),
      h('div', { class: 'num' }, pct(x.pct)))),
    r.direct ? h('div', { class: 'lane dim' }, h('div', null, h('div', { class: 't' }, 'Pay directly'), h('div', { class: 's' }, Str(r.direct.card))), h('div', { class: 'num' }, pct(r.direct.pct))) : null,
    safeUrl(l.url) ? h('button', { class: 'btn wide', type: 'button', onclick: () => openExternal(l.url) }, 'Open ' + Str(l.where), icon('ext')) : null,
  ], 'row-fold');
}

function viewPrices(s) {
  const d = s.deals;
  const out = [finder(s)].filter(Boolean);
  if (!d) return [...out, emptyCard('⬆️', 'Prices need a newer Arth', 'They show up here once Arth on your PC is updated.')];
  if (!d.rows.length) return [...out, emptyCard('⏳', 'Reading store prices', 'Arth checks the stores all day. The first prices land within the hour.')];
  const best = bestDeals(s);
  const yours = best.filter(r => r.yours);
  const others = best.filter(r => !r.yours);
  const pay = d.rows.filter(r => !best.includes(r) && r.direct);
  const when = d.readAt ? 'read ' + relTime(d.readAt) : null;
  if (yours.length) {
    out.push(sec('Where you shop', null, when));
    if (!s.privacy && N(d.yearlyPaise) && !stackIn(yours[0])) out.push(h('p', { class: 'say' }, 'Vouchers can save you ', h('b', null, money(d.yearlyPaise)), ' a year here.'));
    out.push(h('div', { class: 'card list' }, yours.map(r => dealRow(r, s.privacy))));
  }
  if (others.length) {
    out.push(sec(stackIn(others[0]) ? 'Best combinations' : 'Biggest discounts', null, yours.length ? null : when));
    out.push(h('div', { class: 'card list' }, others.slice(0, 5).map(r => dealRow(r, s.privacy))));
    if (others.length > 5) out.push(foldCard('More shops', others.length - 5, others.slice(5).map(r => dealRow(r, s.privacy))));
  }
  if (pay.length) out.push(foldCard('Cheaper without a voucher', pay.length, pay.map(r => h('div', { class: 'lane' },
    h('div', null, h('div', { class: 't' }, Str(r.name)), h('div', { class: 's' }, Str(r.direct.card))), h('div', { class: 'num' }, pct(r.direct.pct))))));
  if (d.sick.length) out.push(h('p', { class: 'note' }, 'Couldn’t read ' + d.sick.join(', ') + ' today.'));
  return out;
}

/* ---------------------------------------------------------------- Alerts (0.18+) */

const SEEN_KEY = 'arth_alerts_seen';
function unseenAlerts(list) {
  const seen = lsGet(SEEN_KEY) || '';
  return list.filter(n => Str(n.at) > seen).length;
}
const alertIcon = n => h('div', { class: 'emo', 'aria-hidden': 'true' }, Str(n.icon) || '🔔');
/** One line under the title: the lead, else the alert's first sentence. */
const alertLead = n => Str(n.lead) || Str(A((AO(n.body).find(b => b.t === 'p') || {}).lines)[0]);
const alertRow = n => h('div', { class: 'row' }, alertIcon(n),
  h('div', { class: 'main' }, h('div', { class: 't' }, Str(n.title)), alertLead(n) ? h('div', { class: 's clip' }, alertLead(n)) : null),
  h('div', { class: 'when' }, relTime(n.at)));

/** "1️⃣ Buy a voucher" and the lines under it read as one numbered step. */
function stepLines(lines) {
  const all = [];
  for (const l of lines) {
    const m = /^(\d)\uFE0F?\u20E3\s*(.*)$/u.exec(l);
    if (m) all.push({ n: m[1], text: [m[2]] });
    else if (all.length && all[all.length - 1].n) all[all.length - 1].text.push(l.trim());
    else all.push({ n: null, text: [l] });
  }
  return all.map(x => (x.n
    ? h('div', { class: 'nb-step' }, h('span', { class: 'n num' }, x.n), h('div', null, h('div', { class: 't' }, x.text[0]), x.text.slice(1).map(t => h('div', { class: 's' }, t))))
    : h('div', null, x.text[0])));
}

/** A notice's blocks, exactly as Arth laid them out for Telegram. */
function blocks(list) {
  return AO(list).map(b => {
    if (b.t === 'p') return h('div', { class: 'nb-p' }, stepLines(A(b.lines).map(Str)));
    if (b.t === 'head') return h('div', { class: 'nb-h' }, Str(b.text));
    if (b.t === 'foot') return h('div', { class: 'nb-f' }, Str(b.text));
    if (b.t === 'fold') return fold([h('span', { class: 't' }, Str(b.text))], blocks(b.body), 'nb-fold');
    if (b.t === 'table') {
      const right = Array.isArray(b.right) ? b.right : [];
      const cell = (tag, row) => (Array.isArray(row) ? row : []).map((c, i) => h(tag, { class: right[i] ? 'r num' : '' }, Str(c)));
      return h('table', { class: 'nb-t' }, Array.isArray(b.head) ? h('thead', null, h('tr', null, cell('th', b.head))) : null,
        h('tbody', null, A(b.rows).map(r => h('tr', null, cell('td', r)))));
    }
    return null;
  });
}
function viewInbox(s) {
  const list = A(s.inbox);
  if (!list.length) return [emptyCard('🔔', 'No alerts yet', 'Everything Arth tells you on Telegram is kept here too.')];
  if (!S.inboxSeen) S.inboxSeen = lsGet(SEEN_KEY) || ' ';
  const newest = list.reduce((a, n) => (Str(n.at) > a ? Str(n.at) : a), '');
  if (newest > S.inboxSeen) lsSet(SEEN_KEY, newest);
  const day = n => { const d = new Date(n.at); return isFinite(d) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : ''; };
  const out = [];
  for (const k of new Set(list.map(day))) {
    out.push(sec(k === isoToday() ? 'Today' : k ? fmtDate(k, { weekday: true }) : 'Earlier'));
    out.push(h('div', { class: 'card list' }, list.filter(n => day(n) === k).map(n => fold([
      alertIcon(n),
      h('div', { class: 'main' }, h('div', { class: 't' }, Str(n.at) > S.inboxSeen ? h('i', { class: 'new', role: 'img', 'aria-label': 'new' }) : null, Str(n.title)), alertLead(n) ? h('div', { class: 's clip' }, alertLead(n)) : null),
    ], [blocks(n.body), safeUrl(n.link) ? h('button', { class: 'btn wide', type: 'button', onclick: () => openExternal(n.link) }, 'Open ' + hostOf(n.link), icon('ext')) : null], 'row-fold alert'))));
  }
  return out;
}

/* ---------------------------------------------------------------- Leaks */

function viewLeaks(s) {
  const lk = s.leaks;
  const out = [leakHeadline(s, false)];

  if (lk.upi.length) out.push(sec('Where a better card pays back'));
  if (lk.upi.length) {
    const rows = [...lk.upi].sort((a, b) => (N(b.missedPaise) ?? 0) - (N(a.missedPaise) ?? 0));
    const nums = rows.some(r => N(r.spendPaise) != null || N(r.missedPaise) != null);
    const cols = { '--cols': nums ? 'minmax(0,1fr) auto auto' : 'minmax(0,1fr)' };
    const tbl = h('div', { class: 'card list tbl', role: 'table', 'aria-label': 'Places a card would have paid back' },
      h('div', { class: 'tr th', vars: cols, role: 'row' }, h('div', { role: 'columnheader' }, 'Place · best card'), nums ? h('div', { class: 'r', role: 'columnheader' }, 'Spent') : null, nums ? h('div', { class: 'r', role: 'columnheader' }, 'Back') : null),
      rows.map(r => h('div', { class: 'tr', vars: cols, role: 'row' },
        h('div', { class: 'c1', role: 'cell' },
          h('div', { class: 't' }, Str(r.label), r.upiOnly ? h('span', null, ' ', chip('UPI', 'violet')) : null),
          h('div', { class: 's' }, '→ ' + (Str(r.bestCard) || '—'))),
        nums ? h('div', { class: 'r num', role: 'cell' }, s_amount(r.spendPaise)) : null,
        nums ? h('div', { class: 'r num gain', role: 'cell' }, N(r.missedPaise) == null ? '—' : '+' + money(r.missedPaise)) : null)));
    if (!s.privacy && rows.some(r => N(r.missedPaise) != null)) {
      const spent = rows.reduce((a, r) => a + (N(r.spendPaise) ?? 0), 0);
      const back = rows.reduce((a, r) => a + (N(r.missedPaise) ?? 0), 0);
      tbl.append(h('div', { class: 'tr total', vars: cols, role: 'row' }, h('div', { role: 'cell' }, 'Total', h('div', { class: 's muted small' }, 'over the checked period')), h('div', { class: 'r num', role: 'cell' }, money(spent)), h('div', { class: 'r num gain', role: 'cell' }, '+' + money(back))));
    }
    out.push(tbl);
  }
  const rangeBits = [];
  if (lk.savingsFrom && lk.savingsThrough) rangeBits.push(`Savings checked from ${fmtDate(lk.savingsFrom, { year: true })} to ${fmtDate(lk.savingsThrough, { year: true })}.`);
  if (lk.uncategorisedCount > 0) rangeBits.push(`${plural(lk.uncategorisedCount, 'transaction')} still uncategorised — tag them on your PC to sharpen this.`);
  if (rangeBits.length) out.push(h('p', { class: 'note' }, (lk.uncategorisedCount > 0 ? '🏷️ ' : '📅 ') + rangeBits.join(' ')));

  if (lk.bills.length) out.push(sec('Subscriptions & bills'));
  if (lk.bills.length) {
    const CAD = { monthly: '/mo', quarterly: '/qtr', annual: '/yr' };
    const bills = [...lk.bills].sort((a, b) => (N(b.annualPaise) ?? 0) - (N(a.annualPaise) ?? 0));
    out.push(h('div', { class: 'card list' }, bills.map(b => {
      const rise = N(b.priceRiseFromPaise);
      const rose = b.priceRose === true || rise != null; // rise != null: older PC builds without priceRose
      return h('div', { class: 'row' },
        h('div', { class: 'emo', 'aria-hidden': 'true' }, catEmoji(b.label) === '💳' ? '🔁' : catEmoji(b.label)),
        h('div', { class: 'main' },
          h('div', { class: 't' }, Str(b.label)),
          h('div', { class: 's' }, b.bestCard ? '💳 Best: ' + Str(b.bestCard) : 'Any card — no better option'),
          rise != null ? h('div', { class: 's' }, 'was ' + money(rise) + ' per payment') : null,
          h('div', { class: 'chips' }, chip(Str(b.cadence) || '—', 'grey'),  rose ? chip('▲ price up', 'red') : null)),
        h('div', { class: 'end' },
          N(b.perPaymentPaise) == null ? null : h('div', { class: 'amt num' }, money(b.perPaymentPaise) + (CAD[b.cadence] || '')),
          h('div', { class: 'when num' }, N(b.annualPaise) == null ? '' : money(b.annualPaise) + ' a year')));
    })));
  }

  if (lk.spikes.length) out.push(sec('Spending spikes'));
  if (lk.spikes.length) {
    const spikes = [...lk.spikes].sort((a, b) => (N(b.pct) ?? 0) - (N(a.pct) ?? 0));
    const maxAmt = Math.max(1, ...spikes.flatMap(x => [N(x.paise) ?? 0, N(x.usualPaise) ?? 0]));
    const maxRatio = Math.max(1, ...spikes.map(x => 1 + (N(x.pct) ?? 0) / 100));
    const box = h('div', { class: 'card' });
    const bars = h('div', { class: 'bars' });
    spikes.forEach((x, i) => {
      const byAmt = N(x.paise) != null && N(x.usualPaise) != null;
      const now = byAmt ? N(x.paise) / maxAmt : (1 + (N(x.pct) ?? 0) / 100) / maxRatio;
      const usual = byAmt ? N(x.usualPaise) / maxAmt : 1 / maxRatio;
      const p = N(x.pct);
      bars.append(h('div', null,
        h('div', { class: 'bar-h' },
          h('span', { class: 't' }, catEmoji(x.category) + ' ' + Str(x.category)),
          p != null ? chip((p >= 0 ? '+' : '') + pct(p) + ' vs usual', p >= 50 ? 'red' : 'amber') : null),
        h('div', { class: 'bar-line' }, bar(now, 'amber', i * 2), h('div', { class: 'bar-v num' }, byAmt ? h('b', null, money(x.paise) + ' ') : null, fmtMonth(x.month).split(' ')[0])),
        h('div', { class: 'bar-line' }, bar(usual, 'grey', i * 2 + 1), h('div', { class: 'bar-v num' }, byAmt ? money(x.usualPaise) + ' ' : '', 'usual'))));
    });
    box.append(bars, h('div', { class: 'legend' },
      h('span', null, h('i', { vars: { background: '#f2a03a' } }), 'This month'),
      h('span', null, h('i', { vars: { background: 'var(--hint)', opacity: '.45' } }), 'Usual month')));
    out.push(box);
  }
  return out;
}

/* ---------------------------------------------------------------- More */

function viewMore(s) {
  const lk = s.leaks;
  const fresh = s.inbox ? unseenAlerts(s.inbox) : 0;
  const items = [
    ...(s.inbox ? [['inbox', '🔔', 'Alerts', s.inbox.length ? plural(s.inbox.length, 'alert') + ' from Arth' : 'Nothing yet', fresh ? chip(fresh + ' new', 'green') : null]] : []),
    ...(s.month ? [['month', '🗓️', 'This month', 'Money, one habit, one trip', null]] : []),
    ['leaks', '💧', 'Money leaks', (lk.annualRecoverablePaise ?? 0) > 0 ? money(lk.annualRecoverablePaise) + ' a year to recover' : lk.upi.length || lk.bills.length ? [lk.upi.length ? plural(lk.upi.length, 'place') : null, lk.bills.length ? plural(lk.bills.length, 'bill') : null].filter(Boolean).join(', ') : 'Nothing leaking', null],
    ['statements', '📄', 'Statements', s.statements.length ? plural(s.statements.length, 'statement') + ' read' : 'None read yet', null],
    ['settings', '⚙️', 'Settings', 'Pairing and privacy', null],
  ];
  return [menu(items)];
}
const menu = items => h('div', { class: 'card list menu' }, items.map(([id, em, t, sub, extra]) => tappable(h('div', { class: 'row' },
  h('div', { class: 'emo', 'aria-hidden': 'true' }, em),
  h('div', { class: 'main' }, h('div', { class: 't' }, t), sub ? h('div', { class: 's' }, sub) : null),
  h('div', { class: 'end-row' }, extra, icon('chev', 'chev'))), () => openSub(id), t)));

/* ---------------------------------------------------------------- Cards: bills, perks, keep or close */

function viewCards(s) {
  const pending = pendingSorted(s);
  const owed = pending.reduce((a, r) => a + (N(r.amountPaise) ?? 0), 0);
  const out = [sec('Bills', null, owed > 0 && !s.privacy ? money(owed) + ' to pay' : null)];
  out.push(pending.length ? h('div', { class: 'card list' }, pending.map(dueRow)) : emptyCard('🎉', 'Nothing to pay', 'No open bill on any card.'));
  const settled = s.due.settled.map(r => ({ ...r, _days: daysUntil(r.dueDate, r.daysUntilDue) })).sort((a, b) => (b._days ?? 0) - (a._days ?? 0));
  if (settled.length) out.push(foldCard('Paid', settled.length, settled.map(r => h('div', { class: 'lane' }, h('div', null, h('div', { class: 't' }, Str(r.card)), h('div', { class: 's' }, 'Due ' + fmtDate(r.dueDate) + (r.note ? ', ' + Str(r.note) : ''))), h('div', { class: 'num' }, N(r.amountPaise) == null ? '✓' : money(r.amountPaise))))));
  if (s.due.noStatement.length) out.push(foldCard('No statement yet', s.due.noStatement.length, s.due.noStatement.map(c => h('div', { class: 'lane' }, h('div', { class: 't' }, c), h('div')))));

  const soon = s.perks ? perksSoon(s.perks) : [];
  if (soon.length) out.push(sec('Use before it lapses'), tappable(h('div', { class: 'card list' }, soon.slice(0, 3).map(p => perkItem(p, true)), soon.length > 3 ? moreLink('All ' + soon.length) : null), () => openSub('perks'), 'Open perks'));

  const rows = [
    ...(s.perks ? [['perks', '🎁', 'Perks', perksSummary(s.perks), null]] : []),
    ...(s.networks.length ? [['nets', '🌐', 'Visa, RuPay, Air India', plural(s.networks.reduce((a, n) => a + AO(n.offers).filter(o => daysUntil(o.until) >= 0).length, 0), 'offer'), null]] : []),
    ...(s.advisor ? [['advisor', '⚖️', 'Keep or close', advisorSummary(s.advisor), null]] : []),
    ['statements', '📄', 'Statements', s.statements.length ? plural(s.statements.length, 'statement') + ' read' : 'None read yet', null],
  ];
  out.push(sec('About your cards'), menu(rows));

  if (s.changes.length) out.push(foldCard('Rule changes', s.changes.length, s.changes.map(c => h('div', { class: 'item' },
    h('div', { class: 't' }, Str(c.title)),
    h('div', { class: 'd' }, [Str(c.card) || 'All cards', c.effective ? 'from ' + fmtDate(c.effective, { year: true }) : null].filter(Boolean).join(', ')),
    safeUrl(c.url) ? h('div', { class: 'foot' }, srcLink(c.url)) : null))));
  return out;
}
const nextOf = r => (r.next && typeof r.next === 'object' && r.next.card ? r.next : null);

function playRow(r, privacy) {
  const left = N(r.spendLeftPaise), used = N(r.capSpendPaise) != null && left != null && left <= 0 && nextOf(r);
  const now = used ? nextOf(r) : r;
  return fold([
    h('div', { class: 'emo', 'aria-hidden': 'true' }, catEmoji(r.category)),
    h('div', { class: 'main' }, h('div', { class: 't' }, Str(now.card)), h('div', { class: 's' }, Str(r.category))),
    h('div', { class: 'end' }, h('div', { class: 'rate num' }, pct(now.ratePct)), used ? h('div', { class: 'when' }, 'next best') : null),
  ], playCard(r, privacy), 'row-fold play');
}

function playCard(r, privacy) {
  const capSpend = N(r.capSpendPaise), left = N(r.spendLeftPaise), next = nextOf(r);
  const usedUp = capSpend != null && left != null && left <= 0;
  let meter = null;
  if (capSpend != null && capSpend > 0) {
    if (left != null) {
      const used = clamp(capSpend - left, 0, capSpend);
      const f = used / capSpend;
      meter = h('div', { class: 'meter' }, bar(f, usedUp ? 'red' : f > 0.8 ? 'amber' : 'green'),
        h('div', { class: 'meter-l num' }, h('span', null, money(used) + ' used'), h('b', { class: usedUp ? 'red' : '' }, usedUp ? 'Cap used up this month' : money(left) + ' left this month')));
    } else {
      meter = h('div', { class: 'meter' }, bar(0, 'grey'), h('div', { class: 'meter-l' }, h('span', null, 'This month’s use isn’t in yet')));
    }
  }
  const step1 = h('div', { class: 'step' + (usedUp ? ' done' : ' now') },
    h('div', { class: 'n', 'aria-hidden': 'true' }, usedUp ? '✓' : '1'),
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(r.card), r.family ? chip('👪 family card', 'violet') : null),
      h('div', { class: 's num' }, capSpend != null
        ? 'until ' + money(capSpend) + ' a month' + (N(r.capPaise) != null ? ' · max ' + money(r.capPaise) + ' back' : '')
        : r.capped === true ? 'until its monthly cap is reached' : privacy ? 'your first choice here' : 'no monthly cap')),
    h('div', { class: 'rate num' }, pct(r.ratePct)),
    meter);
  const step2 = next ? h('div', { class: 'step' + (usedUp ? ' now' : '') },
    h('div', { class: 'n', 'aria-hidden': 'true' }, '2'),
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(next.card)),
      h('div', { class: 's' }, usedUp ? 'use this for the rest of the month' : capSpend != null || r.capped === true ? 'then, once the cap is reached' : 'if the first card can’t be used')),
    h('div', { class: 'rate num' + (usedUp ? '' : ' dim') }, pct(next.ratePct))) : null;
  const gain = N(r.switchGainPaise);
  return [
    N(r.monthlySpendPaise) != null ? h('p', { class: 'est num' }, 'You spend about ' + money(r.monthlySpendPaise) + ' a month here.') : null,
    step1, step2,
    gain != null && gain > 0 ? h('p', { class: 'est num' }, 'Switching after the limit keeps ' + money(gain) + ' a month.') : null,
    A(r.conditions).length ? h('ul', { class: 'lines cond' }, A(r.conditions).map(c => h('li', null, Str(c)))) : null];
}

/** Typed text → paise. "2,000" → 200000. */
function parseAmount(text) {
  const n = parseFloat(Str(text).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n * 100), 1e12) : 0;
}
/** What `paise` earns: on the best card up to the room left under its cap, the rest on the next card. */
function estimateReward(r, paise) {
  const rate = N(r.ratePct) ?? 0;
  const next = nextOf(r);
  const nextRate = next ? N(next.ratePct) ?? 0 : 0;
  const room = N(r.spendLeftPaise) ?? N(r.capSpendPaise); // null = no limit known
  const onBest = room == null ? paise : clamp(room, 0, paise);
  let best = (onBest * rate) / 100;
  if (N(r.capPaise) != null) best = Math.min(best, r.capPaise);
  const rest = paise - onBest;
  return { rate, next, nextRate, onBest, rest, best, restBack: next ? (rest * nextRate) / 100 : 0, allNext: next ? (paise * nextRate) / 100 : null, assumedFresh: N(r.spendLeftPaise) == null && N(r.capSpendPaise) != null };
}
function calcResult(r, paise) {
  if (!r) return [];
  if (!paise) return [h('p', { class: 'est' }, 'Type an amount to see what each card gives back.')];
  const e = estimateReward(r, paise);
  const res = (cls, title, sub, value) => h('div', { class: 'res ' + cls },
    h('div', null, h('div', { class: 't' }, title), h('div', { class: 's num' }, sub)), h('div', { class: 'v num' }, value));
  const out = [];
  if (e.onBest > 0) {
    out.push(res('best', Str(r.card), pct(e.rate) + ' on ' + (e.rest > 0 ? 'the first ' + money(e.onBest) + ' — then the cap is reached' : money(e.onBest)), money(Math.round(e.best)) + ' back'));
  } else {
    out.push(res('off', Str(r.card), 'cap used up this month', '₹0'));
  }
  if (e.rest > 0 && e.next) out.push(res(e.onBest > 0 ? 'then' : 'best', (e.onBest > 0 ? 'then ' : '') + Str(e.next.card), pct(e.nextRate) + ' on ' + (e.onBest > 0 ? 'the other ' : '') + money(e.rest), money(Math.round(e.restBack)) + ' back'));
  const total = e.best + e.restBack;
  if (e.rest > 0 && e.next && e.onBest > 0) out.push(h('div', { class: 'res-total num' }, h('span', null, 'Together'), h('b', null, money(Math.round(total)) + ' back')));
  if (e.allNext != null && e.onBest > 0) {
    const diff = Math.round(total - e.allNext);
    out.push(h('p', { class: 'est num' }, 'All on ' + Str(e.next.card) + ' instead: ' + money(Math.round(e.allNext)) + ' back' + (diff > 0 ? ' — ' + money(diff) + ' less.' : '.')));
  }
  out.push(h('p', { class: 'est' }, (e.assumedFresh ? 'Assumes none of this month’s cap is used yet. ' : '') + 'Estimate — the bot’s /card gives the exact figure.'));
  return out;
}
function calculator(rows) {
  if (S.calc.i >= rows.length) S.calc.i = 0;
  const sel = h('select', { class: 'field sel', 'aria-label': 'Where are you spending?' }, rows.map((r, i) => h('option', { value: i }, Str(r.category))));
  sel.selectedIndex = S.calc.i;
  const inp = h('input', { class: 'field amt-in num', type: 'text', inputmode: 'decimal', autocomplete: 'off', maxlength: '10', placeholder: 'Amount', 'aria-label': 'Amount in rupees' });
  inp.value = S.calc.amt;
  const outEl = h('div', { class: 'calc-out', 'aria-live': 'polite' });
  const update = () => {
    S.calc.i = sel.selectedIndex; S.calc.amt = inp.value;
    outEl.replaceChildren(...calcResult(rows[S.calc.i], parseAmount(inp.value)));
  };
  sel.addEventListener('change', update);
  inp.addEventListener('input', update);
  const quick = h('div', { class: 'quick' }, [50000, 200000, 1000000].map(p => h('button', { type: 'button', class: 'chip grey', onclick: () => { inp.value = INR0.format(p / 100); update(); } }, money(p))));
  update();
  return h('div', { class: 'card calc' },
    h('div', { class: 'calc-h' }, h('span', { 'aria-hidden': 'true' }, '🧮'), h('b', null, 'What would this spend earn?')),
    h('div', { class: 'calc-row' }, h('div', { class: 'sel-wrap' }, sel, icon('chev')), h('div', { class: 'amt-wrap' }, inp)),
    quick, outEl);
}

/** Older uploads only: category → best card, rate, runner-up. */
function bestCardList(s) {
  const rows = [...s.bestCard].sort((a, b) => (N(b.ratePct) ?? -1) - (N(a.ratePct) ?? -1));
  const maxRate = Math.max(1, ...rows.map(r => N(r.ratePct) ?? 0));
  return h('div', { class: 'card list' }, rows.map((r, i) => h('div', { class: 'row' },
    h('div', { class: 'emo', 'aria-hidden': 'true' }, catEmoji(r.category)),
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(r.category)),
      h('div', { class: 's' }, h('b', null, Str(r.card))),
      h('div', { class: 's' }, [r.runnerUp ? 'Runner-up: ' + Str(r.runnerUp) : null, N(r.examplePaise) != null ? 'on a ' + money(r.examplePaise) + ' spend' : null].filter(Boolean).join(' · ') || ''),
      N(r.ratePct) != null ? h('div', { class: 'bt' }, bar(N(r.ratePct) / maxRate, 'green', i, true)) : null),
    h('div', { class: 'end' }, h('div', { class: 'rate num' + (N(r.ratePct) == null ? ' na' : '') }, pct(r.ratePct)), h('div', { class: 'when' }, 'back')))));
}

/* ---------------------------------------------------------------- Points: the planner + balances */

const PLAN_CAVEAT = 'Examples, not quotes. Award prices move, seats may be gone, and a transfer can’t be undone.';

function reachStatus(r) {
  if (r.status === 'can-book') {
    const n = N(r.units) ?? 0;
    if (n < 1) return ['✅ Can book', 'green'];
    return ['✅ ' + (r.unit ? n + ' × ' + Str(r.unit) : plural(n, r.bucket === 'flight' ? 'seat' : 'night')), 'green'];
  }
  if (r.status === 'close') return ['🟡 Close', 'amber'];
  return ['⚪ Far', 'grey'];
}
const perUnit = r => (r.unit ? 'per ' + Str(r.unit) : r.bucket === 'flight' ? 'a seat' : 'a night');
const perPoint = paise => '₹' + (paise / 100).toFixed(2);
function reachWhere(r) { return [Str(r.partner), r.cabin ? Str(r.cabin) : null, Str(r.region)].filter(Boolean).join(' · '); }
function viaLine(r) {
  const via = AO(r.via);
  if (!via.length) return null;
  const out = [];
  via.forEach((v, i) => { if (i) out.push(' + '); out.push(h('span', { class: 'via' }, Str(v.program) + ' ' + Str(v.ratio) + (v.secondary ? '†' : ''))); });
  return out;
}
function valueLine(r) {
  const lo = N(r.valueLoPaise), hi = N(r.valueHiPaise);
  if (lo == null && hi == null) return null;
  const a = lo ?? hi, b = hi ?? lo;
  return (a === b ? perPoint(a) : perPoint(a) + '–' + perPoint(b)) + ' for each of your points';
}
function multipleChip(r) {
  const m = N(r.multipleLo);
  if (m == null) return null;
  return m < 1 ? chip('worse than cash', 'red') : chip('at least ' + (Math.round(m * 10) / 10) + '× the cash', 'green');
}
function gapLine(r) {
  const short = N(r.shortBy) ?? 0;
  if (short <= 0) return null;
  let t = 'Short by ' + NUM.format(short) + ' points';
  if (N(r.gapSpendPaise) != null && r.gapCard) t += ' — about ' + money(r.gapSpendPaise) + ' more spend on ' + Str(r.gapCard);
  else if (r.gapCard) t += ' — earn them on ' + Str(r.gapCard);
  return t;
}
function reachFacts(r) {
  const via = viaLine(r), val = valueLine(r), mult = multipleChip(r), gap = gapLine(r);
  const rows = [
    via ? [h('dt', null, 'Using'), h('dd', null, via)] : null,
    val || mult ? [h('dt', null, 'Worth'), h('dd', null, val ? h('span', { class: 'num' }, val + ' ') : null, mult)] : null,
    gap ? [h('dt', null, 'Gap'), h('dd', { class: 'num' }, gap)] : null,
  ].filter(Boolean);
  return rows.length ? h('dl', { class: 'facts' }, rows) : null;
}

/** The goal: a ring (have ÷ need), what is short, and the spend that closes the gap. */
function goalCard(g, compact) {
  const have = N(g.havePoints) ?? 0, need = N(g.needPoints) ?? 0;
  const f = need > 0 ? clamp(have / need, 0, 1) : 0;
  const [st, tone] = reachStatus(g);
  const ringColor = { green: 'var(--green)', amber: 'var(--amber)', grey: 'var(--accent)' }[tone];
  const gap = gapLine(g);
  const card = h('div', { class: 'card goal' },
    h('div', { class: 'ring', vars: { '--p': Math.round(f * 100), '--rc': ringColor }, role: 'img', 'aria-label': Math.round(f * 100) + '% of the points needed' },
      h('div', null, h('div', { class: 'n num' }, Math.round(f * 100) + '%'), h('div', { class: 'u' }, 'there'))),
    h('div', { class: 'main' },
      h('div', { class: 't' }, Str(g.what)),
      h('div', { class: 's' }, reachWhere(g)),
      h('div', { class: 's num' }, h('b', null, NUM.format(have)), ' of ' + NUM.format(need) + ' points ' + perUnit(g)),
      h('div', { class: 'chips' }, chip(st, tone))));
  if (compact) { if (gap) card.append(h('div', { class: 'goal-more s num' }, gap)); }
  else { const facts = reachFacts(g); if (facts) card.append(h('div', { class: 'goal-more' }, facts)); }
  return card;
}

function reachCard(r, i) {
  const have = N(r.havePoints) ?? 0, need = N(r.needPoints) ?? 0;
  const [st, tone] = reachStatus(r);
  return h('div', { class: 'card reach' },
    h('div', { class: 'reach-h' },
      h('div', { class: 'emo', 'aria-hidden': 'true' }, r.bucket === 'flight' ? '✈️' : '🏨'),
      h('div', { class: 'main' }, h('div', { class: 't' }, Str(r.what)), h('div', { class: 's' }, reachWhere(r)), h('div', { class: 'chips' }, chip(st, tone)))),
    bar(need > 0 ? have / need : 0, tone === 'green' ? 'green' : tone === 'amber' ? 'amber' : 'violet', i),
    h('div', { class: 'meter-l num' }, h('span', null, 'You could hold ', h('b', null, NUM.format(have))), h('span', null, 'needs ' + NUM.format(need) + ' ' + perUnit(r))),
    reachFacts(r));
}

function balanceCards(s) {
  const out = [];
  const anyCash = s.points.some(p => N(p.cashPaise) != null);
  const totalCash = s.points.reduce((a, p) => a + (N(p.cashPaise) ?? 0), 0);
  const expiring = s.points.filter(p => p.expiresOn && daysUntil(p.expiresOn) <= 90).length;
  out.push(h('div', { class: 'stats' },
    stat(anyCash ? money(totalCash) : '—', 'Cash value', anyCash ? 'green' : ''),
    stat(String(s.points.length), 'Programmes'),
    stat(String(expiring), 'Expiring ≤ 90d', expiring ? 'amber' : '')));
  const useCash = s.points.every(p => N(p.cashPaise) != null) || (anyCash && !s.privacy);
  const max = Math.max(1, ...s.points.map(p => (useCash ? N(p.cashPaise) : N(p.points)) ?? 0));
  const sorted = [...s.points].sort((a, b) => (N(b.cashPaise) ?? -1) - (N(a.cashPaise) ?? -1) || (N(b.points) ?? 0) - (N(a.points) ?? 0));
  sorted.forEach((p, i) => {
    const exp = p.expiresOn ? daysUntil(p.expiresOn) : null;
    const expChip = p.expiresOn ? chip((exp != null && exp < 0 ? 'expired ' : '⌛ expires ') + fmtDate(p.expiresOn, { year: true }), exp != null && exp <= 60 ? 'red' : exp != null && exp <= 180 ? 'amber' : 'grey') : chip('No expiry rule', 'grey');
    const v = (useCash ? N(p.cashPaise) : N(p.points)) ?? 0;
    out.push(h('div', { class: 'card pts' },
      h('div', { class: 'top-row' },
        h('div', null, h('div', { class: 'name' }, Str(p.program)), h('div', { class: 'big num' }, NUM.format(N(p.points) ?? 0), h('small', null, 'pts'))),
        h('div', { class: 'end' }, h('div', { class: 'rate num' + (N(p.cashPaise) == null ? ' na' : '') }, N(p.cashPaise) == null ? (s.privacy ? '' : 'No cash route') : '≈ ' + money(p.cashPaise)), h('div', { class: 'muted small' }, N(p.cashPaise) == null ? '' : 'guaranteed cash'))),
      bar(v / max, 'violet', i),
      h('div', { class: 'meta' }, expChip, h('span', { class: 'muted small' }, 'as of ' + fmtDate(p.asOf)))));
  });
  return out;
}

const MOVE_TONE = { expiring: 'red', bonus: 'green', goal: 'green', book: 'green', almost: 'amber', keep: 'blue', spend: 'violet', cash: 'violet', small: 'grey', unknown: 'grey' };
const MOVE_EMOJI = { expiring: '⏰', bonus: '🎁', goal: '🎯', book: '🏨', almost: '🤏', keep: '🔒', spend: '🛍️', cash: '💵', small: '🌱', unknown: '❔' };
const ACT_NOW = ['expiring', 'bonus', 'goal', 'book', 'almost'];
function moveRow(m) {
  return h('div', { class: 'row move' },
    h('div', { class: 'emo', 'aria-hidden': 'true' }, MOVE_EMOJI[m.kind] || '⭐'),
    h('div', { class: 'main' },
      h('div', { class: 'move-h' }, h('span', { class: 't' }, Str(m.program)), chip(Str(m.label), MOVE_TONE[m.kind] || 'grey')),
      h('div', { class: 'what' }, Str(m.what)),
      h('div', { class: 's' }, Str(m.why)),
      h('div', { class: 'nums num' }, h('b', null, NUM.format(N(m.points) ?? 0)), ' points' + (N(m.worthPaise) ? ' · worth ' + money(m.worthPaise) : '') + (N(m.earnedSince) ? ' · +' + NUM.format(m.earnedSince) + ' since' : '')),
      safeUrl(m.url) ? srcLink(m.url, 'Open') : null));
}
/** A balance with nothing to do: one line, the rest a tap away. */
function restRow(m) {
  return fold([
    h('div', { class: 'emo', 'aria-hidden': 'true' }, MOVE_EMOJI[m.kind] || '⭐'),
    h('div', { class: 'main' }, h('div', { class: 't' }, Str(m.program)), h('div', { class: 's' }, Str(m.label))),
    h('div', { class: 'end' }, h('div', { class: 'amt num' }, N(m.worthPaise) ? money(m.worthPaise) : NUM.format(N(m.points) ?? 0)), h('div', { class: 'when num' }, N(m.worthPaise) ? NUM.format(N(m.points) ?? 0) + ' points' : 'points')),
  ], [h('p', { class: 'para strong' }, Str(m.what)), h('p', { class: 'est' }, Str(m.why)), safeUrl(m.url) ? srcLink(m.url, 'Open') : null], 'row-fold play');
}
/* Several balances together: one card per plan, however many moves share it. */
function planCards(s) {
  const seen = new Map();
  s.moves.forEach(m => { if (m.plan && typeof m.plan === 'object') seen.set(Str(m.plan.what) + A(m.plan.steps).length, m.plan); });
  return [...seen.values()].map(p => h('div', { class: 'card plan' },
    h('div', { class: 't' }, Str(p.what)),
    h('ol', null, A(p.steps).map(x => h('li', null, Str(x)))),
    p.gain ? h('p', { class: 'est' }, '💰 ' + Str(p.gain)) : null,
    A(p.maybe).map(x => h('p', { class: 'est' }, 'May also help: ' + Str(x)))));
}
function movesView(s) {
  const worth = s.moves.reduce((a, m) => a + (N(m.worthPaise) ?? 0), 0);
  const act = s.moves.filter(m => ACT_NOW.includes(m.kind));
  const rest = s.moves.filter(m => !ACT_NOW.includes(m.kind));
  const todo = act.length ? plural(act.length, 'move') + ' to make now' : 'Nothing urgent';
  const big = h('div', { class: 'big num', 'data-key': 'moves:' + shownAt() });
  const showWorth = !s.privacy && worth > 0;
  if (showWorth) countUp(big, worth, money); else { big.textContent = todo; big.classList.add('word'); }
  const out = [h('section', { class: 'hero worth' }, rosette(), h('div', { class: 'lbl' }, showWorth ? 'Your points, used well, are worth' : 'Your points'), big,
    h('div', { class: 'subl' }, (showWorth ? todo + ' · ' : '') + plural(s.moves.length, 'balance')))];
  const old = s.moves.filter(m => m.stale).sort((a, b) => Str(a.asOf).localeCompare(Str(b.asOf)))[0];
  if (old) out.push(h('div', { class: 'banner amber gap' }, h('span', { class: 'em', 'aria-hidden': 'true' }, '🕰️'), h('div', null, h('b', null, 'Your balances are from ' + fmtDate(old.asOf) + '.'), ' Send the chat /setpoints to update one.')));
  const plans = planCards(s);
  if (plans.length) out.push(sec('Best plan'), ...plans);
  if (act.length) out.push(sec('Do this now', act.length), h('div', { class: 'card list' }, act.map(moveRow)));
  if (rest.length) out.push(sec(act.length ? 'The rest' : 'Your balances'), h('div', { class: 'card list' }, rest.map(restRow)));
  return out;
}

function viewPoints(s) {
  const out = A(s.moves).length ? movesView(s) : [];
  const engine = out.length > 0;
  const pp = s.pointsPlan;
  if (pp == null) {
    out.push(h('div', { class: 'banner grey' }, h('span', { class: 'em', 'aria-hidden': 'true' }, '⬆️'),
      h('div', null, h('b', null, 'The planner isn’t in this upload.'), ' What your points can buy shows here once Arth on your PC is 0.14 or newer. Your balances are below.')));
  } else {
    if (!engine) out.push(h('div', { class: 'banner amber caveat', role: 'note' }, h('span', { class: 'em', 'aria-hidden': 'true' }, '🧭'),
      h('div', null, h('b', null, PLAN_CAVEAT), pp.kbChecked ? ' Rates last checked ' + fmtDate(pp.kbChecked, { year: true }) + '.' : '')));

    if (pp.goal) out.push(sec('Your goal'), goalCard(pp.goal, false));

    const trips = [...pp.stays, ...pp.flights];
    const can = trips.filter(r => r.status !== 'far');
    const far = trips.filter(r => r.status === 'far');
    if (trips.length) out.push(sec('What they can buy'));
    if (can.length) out.push(foldCard('Within reach', can.length, can.map((r, i) => reachCard(r, i))));
    if (far.length) out.push(foldCard('Further away', far.length, far.map((r, i) => reachCard(r, i))));
    if (!trips.length) out.push(emptyCard('🏨', 'No trips to show yet', 'As your points grow, nights and seats they could buy appear here.'));
    else if (engine) out.push(h('p', { class: 'note' }, PLAN_CAVEAT));

    const all = [pp.goal, ...pp.stays, ...pp.flights].filter(Boolean);
    if (all.some(r => AO(r.via).some(v => v.secondary))) out.push(h('p', { class: 'note' }, '† ratio from a card site, not the issuer'));
  }

  if (engine) { if (s.points.length) out.push(foldCard('Cash value and expiry', s.points.length, balanceCards(s))); return out; }
  out.push(sec('Balances', s.points.length));
  if (s.points.length) out.push(...balanceCards(s));
  else out.push(emptyCard('💠', 'No points programmes', 'Add balances in Arth on your PC and they’ll show here.'));
  return out;
}

function viewStatements(s) {
  if (!s.statements.length) return [emptyCard('📄', 'No statements read yet', 'When Arth reads a statement on your PC, it’s listed here.')];
  const rows = [...s.statements].sort((a, b) => Str(b.readOn).localeCompare(Str(a.readOn)));
  const cols = { '--cols': 'minmax(0,1fr) 56px 56px 40px' };
  const txns = rows.reduce((a, r) => a + (N(r.txns) ?? 0), 0);
  return [
    h('div', { class: 'stats' }, stat(String(rows.length), 'Statements'), stat(NUM.format(txns), 'Transactions'), stat(fmtDate(rows[0].readOn), 'Last read')),
    sec('Read so far'),
    h('div', { class: 'card list tbl', role: 'table', 'aria-label': 'Statements read' },
      h('div', { class: 'tr th', vars: cols, role: 'row' }, h('div', { role: 'columnheader' }, 'Card'), h('div', { class: 'r', role: 'columnheader' }, 'Closed'), h('div', { class: 'r', role: 'columnheader' }, 'Read'), h('div', { class: 'r', role: 'columnheader' }, 'Txns')),
      rows.map(r => h('div', { class: 'tr', vars: cols, role: 'row' },
        h('div', { class: 'c1', role: 'cell' }, h('div', { class: 't' }, Str(r.card)), h('div', { class: 's num' }, [r.dueDate ? 'due ' + fmtDate(r.dueDate) : null, N(r.amountPaise) != null ? money(r.amountPaise) : null].filter(Boolean).join(' · ') || '—')),
        h('div', { class: 'r num small', role: 'cell' }, r.closed ? fmtDate(r.closed) : '—'),
        h('div', { class: 'r num small', role: 'cell' }, fmtDate(r.readOn)),
        h('div', { class: 'r num strong', role: 'cell' }, String(N(r.txns) ?? '—'))))),
  ];
}

function viewSettings(s) {
  const kv = (k, v) => h('div', { class: 'kv' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
  const k = S.key;
  const protection = !k ? '—'
    : k.backend == null ? 'Not saved — this browser has no safe key store'
      : k.state === 'legacy' ? 'Saved unwrapped — this browser has no IndexedDB'
        : 'Locked to this app on this phone';
  return [
    sec('Your data'),
    h('div', { class: 'card list' },
      kv('Last update', shownAt() ? fmtDateTime(shownAt()) : '—'),
      kv('Source', S.source ? S.source.label : '—'),
      h('div', { class: 'btn-row' }, h('button', { type: 'button', onclick: () => refresh({ manual: true }) }, icon('refresh'), 'Refresh now'))),

    sec('Privacy'),
    h('div', { class: 'card' },
      h('p', { class: 'para' }, s.privacy
        ? '🙈 Privacy mode is ON. Your PC leaves out every amount, so this app shows no rupee figures from your accounts.'
        : '👁️ Privacy mode is OFF. Amounts are included. Turn it on in Arth on your PC to send only dates, names and counts.'),
      h('p', { class: 'para' }, '🔒 Encrypted on your PC (AES-256-GCM); the key stays on this phone. GitHub stores only ciphertext, and the key is never sent to Telegram’s servers.'),
      h('p', { class: 'para' }, 'ℹ️ Telegram’s app and its script run this page, so they are trusted with what you see here — the same way your browser is.')),

    sec('Pairing'),
    h('div', { class: 'card list' },
      kv('Key stored in', k ? backendLabel(k.backend) : '—'),
      kv('Protection', protection),
      h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'danger', onclick: unpair }, '🔓 Forget key / unpair this phone'))),
    h('p', { class: 'note' }, 'The saved key is wrapped by a second key that only this app, on this phone, can use — another site or app reading the storage gets nothing usable. Unpairing deletes both, and the saved copy of your data. Your PC keeps everything.'),

    sec('About'),
    h('div', { class: 'card list' },
      kv('Mini App', APP_VERSION),
      kv('Arth on your PC', s.version || '—'),
      kv('Data format', 'v' + s.v),
      kv('Opened in', inTelegram() ? 'Telegram ' + Str(T().platform) + ' · Bot API ' + Str(T().version) : 'a web browser')),
  ];
}

async function unpair() {
  const ok = await confirmAction('Forget this key?', 'This phone will stop showing your data until you pair it with your PC again.', 'Forget key');
  if (!ok) return;
  await keyStore.clear();
  if (S.source && S.source.url) await clearCachedEnvelope(S.source.url);
  S.key = null; S.snap = null; S.env = null; S.tsAltered = false; S.sub = null; S.tab = 'home'; S.animated.clear();
  haptic('success');
  screenPair();
  toast('Key forgotten');
}

/* ================================================================ full screens */

function showScreen(node, kind) {
  S.screen = kind;
  $app.replaceChildren(h('main', { class: 'screen anim' }, node));
  window.scrollTo(0, 0);
  syncTelegramButtons();
}
function messageScreen({ art, tone, title, lead, actions = [], fine, kind = 'error' }) {
  const frag = document.createDocumentFragment();
  append(frag, [
    h('div', { class: 'art ' + (tone || ''), 'aria-hidden': 'true' }, art),
    h('h2', null, title),
    lead ? h('p', { class: 'lead' }, lead) : null,
    actions.length ? h('div', { class: 'actions' }, actions.map(a => h('button', { class: 'btn' + (a.secondary ? ' secondary' : ''), type: 'button', onclick: a.onclick }, a.label))) : null,
    fine ? h('p', { class: 'fine' }, fine) : null,
  ]);
  showScreen(frag, kind);
}
function screenLoading() {
  S.screen = 'loading';
  const sk = (hgt, mt = 10) => h('div', { class: 'skel', vars: { height: hgt + 'px', 'margin-top': mt + 'px' } });
  $app.replaceChildren(
    h('header', { class: 'top' }, h('div', { class: 'top-l' }, h('div', null, h('div', { class: 'kicker' }, fmtDate(isoToday(), { weekday: true })), h('h1', null, 'Arth')))),
    h('main', { class: 'view', 'aria-busy': 'true', 'aria-label': 'Loading' }, sk(178, 8), sk(18, 28), sk(92), sk(18, 28), sk(120)));
}

function screenWrongKey(e) {
  haptic('error');
  const rekeyed = e instanceof NewKeyError;
  messageScreen({
    kind: 'wrongkey', art: rekeyed ? '🔑' : '🔐', tone: 'red',
    title: rekeyed ? 'Your PC made a new key — pair again' : 'This key doesn’t open your data',
    lead: rekeyed
      ? 'Arth on your PC switched to a new key, so the one on this phone can’t open the latest summary. On your PC, open Arth → Settings → Mini App → Pair phone and scan the new QR.'
      : 'Your PC may have made a new key, or this phone was paired with a different PC. Pair again — nothing on your PC is affected.',
    actions: [
      { label: 'Pair again', onclick: async () => { await keyStore.clear(); S.key = null; S.snap = null; S.env = null; S.tsAltered = false; screenPair(); } },
      { label: 'Try again', secondary: true, onclick: () => boot() },
    ],
  });
}
function screenFetchError(e) {
  const st = e instanceof FetchError ? e.status : -1;
  const map = {
    404: ['📡', 'grey', 'No data uploaded yet', 'Your PC hasn’t put a summary online yet. Open Arth on your PC and turn on phone sync, then try again.'],
    403: ['⏳', 'grey', 'GitHub is busy', 'GitHub is rate-limiting this network for a few minutes. Try again shortly.'],
    429: ['⏳', 'grey', 'GitHub is busy', 'GitHub is rate-limiting this network for a few minutes. Try again shortly.'],
    0: ['📴', 'grey', 'You’re offline', 'Couldn’t reach GitHub, and there’s no saved copy on this phone yet.'],
  };
  const [art, tone, title, lead] = map[st] || ['⚠️', 'grey', 'Couldn’t load your data', 'GitHub answered with an error' + (st > 0 ? ' (' + st + ')' : '') + '. Try again in a moment.'];
  messageScreen({ art, tone, title, lead, actions: [{ label: 'Try again', onclick: () => boot() }, { label: 'Pair again', secondary: true, onclick: () => screenPair() }] });
}
function screenFormat(e) {
  messageScreen({
    art: '🧩', tone: 'grey', title: 'Can’t read this data',
    lead: 'The key worked, but the summary is in a format this Mini App doesn’t know. Reload to get the latest Mini App, or update Arth on your PC.',
    actions: [{ label: 'Reload', onclick: () => location.reload() }],
    fine: 'Details: ' + Str(e && e.message),
  });
}

/* ---------------------------------------------------------------- pairing */

function screenPair({ lost = false } = {}) {
  S.screen = 'pair';
  const tg = T();
  const canScan = inTelegram() && tgAtLeast('6.4') && tg && typeof tg.showScanQrPopup === 'function';
  const err = h('p', { class: 'form-err', role: 'alert', id: 'pair-err' });
  const status = h('div', { class: 'status-line', id: 'pair-status' }, 'Looking for your PC’s data…');
  const input = h('input', {
    class: 'field', type: 'text', id: 'pair-input', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
    placeholder: 'arth-key:…', 'aria-label': 'Pairing key from your PC', enterkeyhint: 'done',
  });
  const pairBtn = h('button', { class: 'btn', type: 'button', id: 'pair-btn', onclick: () => tryPair(input.value) }, 'Pair');
  input.addEventListener('keydown', e => { if (e.key === 'Enter') tryPair(input.value); });

  const frag = document.createDocumentFragment();
  append(frag, [
    h('div', { class: 'art', 'aria-hidden': 'true' }, '🔗'),
    h('h2', null, lost ? 'Pair this phone again' : 'Pair with your PC'),
    lost
      ? h('div', { class: 'banner amber lost', role: 'status' }, h('span', { class: 'em', 'aria-hidden': 'true' }, '🧹'),
        h('div', null, h('b', null, 'This phone can’t open its saved key any more.'), ' The app’s storage here was cleared, and the key is locked to it on purpose. One scan fixes it — nothing on your PC is affected.'))
      : h('p', { class: 'lead' }, 'One scan, once. The key goes from your PC’s screen to this phone and is never sent to Telegram’s servers.'),
    h('ol', { class: 'steps' },
      h('li', null, h('span', { class: 'n' }, '1'), h('span', null, 'On your PC, open Arth → Settings → Mini App → ', h('b', null, 'Pair phone'), '.')),
      h('li', null, h('span', { class: 'n' }, '2'), h('span', null, canScan ? 'Tap Scan below and point at the QR code.' : 'Copy the key under the QR code and paste it below.')),
      h('li', null, h('span', { class: 'n' }, '3'), h('span', null, 'Done. Your summary decrypts right here on this phone.'))),
    status,
    h('div', { class: 'actions' },
      canScan
        ? h('button', { class: 'btn', type: 'button', id: 'scan-btn', onclick: scanQr }, icon('scan'), 'Scan QR code')
        : h('p', { class: 'fine' }, 'QR scanning works when you open this from your Arth bot in Telegram.')),
    h('div', { class: 'or' }, canScan ? 'or paste the key' : 'paste the key'),
    h('div', { class: 'paste' }, input, pairBtn),
    err,
    h('p', { class: 'fine' }, '🔒 The key stays on this phone, locked to this app — never in Telegram’s cloud.'),
  ]);
  showScreen(frag, 'pair');
  probeForPairing();
}

/** On the pairing screen, show whether the PC has uploaded anything (readable without the key). */
async function probeForPairing() {
  const set = (text, ok) => { const el = document.getElementById('pair-status'); if (el) { el.textContent = text; el.classList.toggle('ok', !!ok); } };
  if (!S.source || S.source.error) { set(''); return; }
  try {
    const env = await fetchEnvelope(S.source);
    checkEnvelope(env);
    S.pendingEnv = env;
    set('✓ Found your PC’s encrypted data · updated ' + relTime(env.builtAt), true);
  } catch (e) {
    const cached = await loadCachedEnvelope(S.source.url);
    if (cached) { S.pendingEnv = cached; set('Offline — using the saved copy from ' + relTime(cached.builtAt)); }
    else set(e instanceof FetchError && e.status === 404 ? 'Your PC hasn’t uploaded anything yet — you can still pair now.' : 'Can’t reach GitHub right now — you can still pair.');
  }
}

function scanQr() {
  const tg = T();
  const err = document.getElementById('pair-err');
  try {
    tg.showScanQrPopup({ text: 'Scan the QR in Arth → Settings → Mini App → Pair phone' }, text => {
      const t = Str(text).trim();
      if (/^arth-key:/i.test(t)) { setTimeout(() => tryPair(t), 0); return true; }
      setTimeout(() => { haptic('error'); if (err) err.textContent = 'That QR code isn’t an Arth pairing code. Scan the one in Arth → Settings → Mini App → Pair phone.'; }, 0);
      return true;
    });
  } catch {
    if (err) err.textContent = 'Couldn’t open the scanner here — paste the key instead.';
  }
}

let pairing = false;
async function tryPair(text) {
  if (pairing) return;
  const err = document.getElementById('pair-err');
  const btn = document.getElementById('pair-btn');
  const field = document.getElementById('pair-input');
  const setErr = m => { if (err) err.textContent = m; if (m) haptic('error'); };
  const canon = parseKeyText(text);
  if (!canon) { setErr('That doesn’t look like an Arth key. It starts with “arth-key:” followed by 43 letters, digits, - or _.'); return; }
  setErr('');
  pairing = true;
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  // The raw key exists only in this buffer, for the length of this function; it is zeroed in `finally`.
  const bytes = b64urlToBytes(canon);
  try {
    const k = await importPhoneKey(bytes);
    let env = null;
    if (S.source && !S.source.error) {
      try { env = await fetchEnvelope(S.source); } catch { env = S.pendingEnv || (await loadCachedEnvelope(S.source.url)); }
    }
    let snap = null;
    if (env) {
      try { snap = await decryptEnvelope(env, k); }
      catch (e) {
        if (e instanceof NewKeyError) { setErr('This isn’t the key your PC is using now. Open Arth → Settings → Mini App → Pair phone and scan the QR shown there.'); return; }
        if (e instanceof WrongKeyError) { setErr('This key doesn’t open your data. Make sure it’s the QR from your own PC’s Arth, shown just now.'); return; }
        snap = null; // format problems surface after pairing, with their own screen
      }
    }
    let backend;
    try { backend = await keyStore.save(bytes, k.kid); } catch (e) { setErr(Str(e.message)); return; }
    S.key = { key: k.key, kid: k.kid, backend, state: 'wrapped' };
    if (field) field.value = '';
    haptic('success');
    if (snap) {
      adopt(env, snap); S.tab = 'home'; S.sub = null;
      saveCachedEnvelope(S.source.url, env);
      render({ animate: true, top: true });
      toast(backend == null ? 'Paired for this visit' : 'Paired ✓ Key saved on this phone');
      refresh();
    } else {
      toast('Paired ✓');
      boot();
    }
  } finally {
    bytes.fill(0);
    pairing = false;
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Pair'; }
  }
}

/* ================================================================ boot + refresh */

async function refresh({ manual = false } = {}) {
  if (S.fetching || !S.key || !S.source || S.source.error) return;
  S.fetching = true;
  updatePill();
  try {
    let env;
    try { env = await fetchEnvelope(S.source); }
    catch (e) {
      if (e instanceof FormatError) throw e;
      S.lastFetchAt = Date.now();
      if (S.snap) {
        const st = e.status;
        S.offline = st === 0 ? 'offline' : st === 404 ? 'missing' : st === 403 || st === 429 ? 'limited' : 'http';
        if (S.screen === 'app') render();
        if (manual) toast('Couldn’t refresh — showing saved copy');
        return;
      }
      if (S.cacheWrongKey) { screenWrongKey(S.cacheWrongKey); return; }
      screenFetchError(e);
      return;
    }
    S.lastFetchAt = Date.now();
    S.offline = null;
    if (S.snap && S.env && env.builtAt === S.env.builtAt && env.ct === S.env.ct) {
      if (S.screen === 'app') render();
      if (manual) toast('Already up to date');
      return;
    }
    const snap = await decryptEnvelope(env, S.key);
    const first = !S.snap;
    adopt(env, snap); S.cacheWrongKey = null;
    saveCachedEnvelope(S.source.url, env);
    render({ animate: first, top: first });
    if (manual) toast('Updated ✓');
  } catch (e) {
    if (e instanceof WrongKeyError) screenWrongKey(e);
    else if (e instanceof FormatError) { if (S.snap) toast('New data arrived in a format this app can’t read'); else screenFormat(e); }
    else if (!S.snap) screenFetchError(e);
  } finally {
    S.fetching = false;
    updatePill();
  }
}

function maybeRefresh() {
  if (S.screen === 'app' && Date.now() - S.lastFetchAt > 60000) refresh();
}

async function boot() {
  S.source = resolveSource();
  S.cacheWrongKey = null;
  if (S.source.error) {
    if (S.source.error === 'bad-override') {
      messageScreen({ art: '🧭', tone: 'grey', title: 'That data link isn’t allowed', lead: 'The ?data= address must be on this site or use https.' });
    } else {
      messageScreen({ art: '🧭', tone: 'grey', title: 'Open this from your Arth bot', lead: 'This page can’t tell where your data lives. Open it from the button in your Arth Telegram bot.' });
    }
    return;
  }
  if (!S.snap) screenLoading();
  // A key paired "for this visit only" (no safe store in this browser) lives in memory: keep it.
  if (!(S.key && S.key.backend == null)) S.key = await keyStore.load();
  if (!S.key) {
    if (sdkMissingInTelegram()) {
      // Opened from Telegram but its SDK failed to load: the key may be in Telegram storage we can't reach yet.
      messageScreen({ art: '📴', tone: 'grey', title: 'Telegram didn’t finish loading', lead: 'Part of Telegram’s Mini App kit couldn’t load, so your key can’t be read yet. Check your connection and try again.', actions: [{ label: 'Try again', onclick: () => location.reload() }] });
    } else screenPair({ lost: keyStore.lost });
    return;
  }

  if (!S.snap) {
    const cached = await loadCachedEnvelope(S.source.url);
    if (cached) {
      try {
        adopt(cached, await decryptEnvelope(cached, S.key));
        render({ animate: true, top: true });
      } catch (e) {
        if (e instanceof WrongKeyError) S.cacheWrongKey = e; // the fresh copy may still open — decide after fetching
      }
    }
  }
  await refresh();
}

/* ================================================================ go */

// Dev only: a fake Telegram.WebApp so the Telegram-only paths can be driven in a normal browser.
if (isLocalHost(location.hostname) && new URLSearchParams(location.search).has('mocktg')) await import('./dev/tg-mock.js');

initTelegram();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') maybeRefresh(); });
setInterval(() => {
  if (S.screen !== 'app') return;
  updatePill();
  const b = document.getElementById('banners');
  if (b) b.replaceWith(buildBanners());
}, 30000);
boot().catch(() => {
  messageScreen({ art: '⚠️', tone: 'grey', title: 'Something went wrong', lead: 'Arth couldn’t start. Try again.', actions: [{ label: 'Try again', onclick: () => location.reload() }] });
});
