// Keeps the browser database in step with the same database on other devices.
// One short code holds the secret: the row in the cloud is encrypted with a key
// derived from it, so whoever can read the table still cannot read the games.
// Talks to a Postgres table over Supabase's REST API (see SYNC-SETUP.md).

import { SYNC } from './sync-config.js';

const CONFIG_KEY = 'matchday.sync.v1';
const POLL_MS = 5000;
const PUSH_DELAY = 1200;
const TABLE = 'matchday_rooms';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let store = null;
let cfg = null; // { url, key, room, code, rev }
let pollTimer = null;
let pushTimer = null;
let running = false;
let applying = false;
let busy = false;
let lastError = '';
let lastSyncAt = 0;

const encoder = new TextEncoder();

function clean(text) {
  return String(text || '').trim().replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function prettyCode(code) {
  return String(code || '').match(/.{1,4}/g)?.join('-') || '';
}

export function newCode() {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join('');
}

async function hex(text) {
  const bits = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, '0')).join('');
}

async function keyFor(code) {
  const base = await crypto.subtle.importKey('raw', encoder.encode(code), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode('matchday-sync-v1'), iterations: 150000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function seal(code, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFor(code);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  const joined = new Uint8Array(iv.length + ct.byteLength);
  joined.set(iv);
  joined.set(new Uint8Array(ct), iv.length);
  return btoa(String.fromCharCode(...joined));
}

async function open(code, sealed) {
  const raw = Uint8Array.from(atob(sealed), c => c.charCodeAt(0));
  const key = await keyFor(code);
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, key, raw.slice(12));
  return new TextDecoder().decode(clear);
}

function readConfig() {
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null');
    if (!raw || !raw.url || !raw.key || !raw.room || !raw.code) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeConfig(next) {
  cfg = next;
  if (next) localStorage.setItem(CONFIG_KEY, JSON.stringify(next));
  else localStorage.removeItem(CONFIG_KEY);
}

function base() {
  return (cfg?.url || '').replace(/\/+$/, '');
}

function headers() {
  return {
    apikey: cfg.key,
    Authorization: `Bearer ${cfg.key}`,
    'Content-Type': 'application/json'
  };
}

export function status() {
  return {
    on: running,
    code: cfg?.code || '',
    rev: cfg?.rev || 0,
    lastSyncAt,
    error: lastError
  };
}

function announce() {
  dispatchEvent(new CustomEvent('matchday:sync-status', { detail: status() }));
}

async function pull() {
  const res = await fetch(`${base()}/rest/v1/${TABLE}?room=eq.${encodeURIComponent(cfg.room)}&select=rev,payload`, {
    headers: headers()
  });
  if (!res.ok) throw new Error(await explain(res));
  const rows = await res.json();
  const row = rows && rows[0];
  if (!row) return false;

  const rev = Number(row.rev) || 0;
  if (rev <= (cfg.rev || 0)) {
    lastSyncAt = Date.now();
    return false;
  }

  let db;
  try {
    db = JSON.parse(await open(cfg.code, row.payload));
  } catch {
    throw new Error('That sync code does not match this game data');
  }
  applying = true;
  try {
    // The other device has its own account ids: keep this device signed in by name.
    const before = localStorage.getItem('matchday.session.v1');
    const name = before ? store.user(before)?.username : '';
    store.replaceAll(db);
    if (before && !store.user(before)) {
      const again = name ? store.userByName(name) : null;
      if (again) localStorage.setItem('matchday.session.v1', again.id);
      else localStorage.removeItem('matchday.session.v1');
    }
    writeConfig({ ...cfg, rev });
    dispatchEvent(new CustomEvent('matchday:external-change'));
  } finally {
    applying = false;
  }
  lastSyncAt = Date.now();
  return true;
}

export async function push() {
  if (!cfg || applying) return false;
  const rev = (cfg.rev || 0) + 1;
  const payload = await seal(cfg.code, JSON.stringify({ ...store.data, updatedAt: Date.now() }));
  const res = await fetch(`${base()}/rest/v1/${TABLE}?on_conflict=room`, {
    method: 'POST',
    headers: { ...headers(), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ room: cfg.room, rev, payload, updated_at: new Date().toISOString() }])
  });
  if (!res.ok) throw new Error(await explain(res));
  writeConfig({ ...cfg, rev });
  lastSyncAt = Date.now();
  return true;
}

async function explain(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body.message || body.hint || body.error_description || body.error || '';
  } catch { /* a plain-text or empty body is fine */ }
  if (res.status === 404) return 'The database table is missing. Run the setup SQL once in your database.';
  if (res.status === 401 || res.status === 403) return 'The database key was refused. Check the URL and the anon key.';
  return `The sync server said ${res.status}${detail ? `: ${detail}` : ''}`;
}

function schedulePush() {
  if (!running || applying) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    if (busy) return;
    busy = true;
    try {
      await push();
      lastError = '';
    } catch (err) {
      lastError = err.message;
    } finally {
      busy = false;
      announce();
    }
  }, PUSH_DELAY);
}

async function tick() {
  if (!running || busy) return;
  busy = true;
  try {
    await pull();
    lastError = '';
  } catch (err) {
    lastError = err.message;
  } finally {
    busy = false;
    announce();
  }
}

/** Remembers settings and starts syncing; `next` needs url, key and code. */
export async function enable(next) {
  const code = clean(next.code);
  if (code.length < 12) throw new Error('A sync code is at least 12 letters and digits');
  writeConfig({
    url: String(next.url || SYNC.url || '').trim(),
    key: String(next.key || SYNC.key || '').trim(),
    code,
    room: (await hex(`matchday-room:${code}`)).slice(0, 24),
    rev: 0
  });
  if (!cfg.url || !cfg.key) {
    writeConfig(null);
    throw new Error('This page has no database address built in yet');
  }
  running = true;
  lastError = '';
  try {
    // Join: take whatever the other device already published.
    const found = await pull();
    if (!found) await push();
  } catch (err) {
    lastError = err.message;
  }
  clearInterval(pollTimer);
  pollTimer = setInterval(tick, POLL_MS);
  announce();
  return status();
}

export function disable() {
  running = false;
  clearInterval(pollTimer);
  clearTimeout(pushTimer);
  pollTimer = null;
  writeConfig(null);
  lastError = '';
  announce();
}

/** Wires the sync to the database; safe to call once at boot. */
export function startSync(theStore) {
  if (store) return;
  store = theStore;
  store.onSave = schedulePush;
  cfg = readConfig();
  if (cfg) {
    running = true;
    tick();
    pollTimer = setInterval(tick, POLL_MS);
  }
  announce();
}
