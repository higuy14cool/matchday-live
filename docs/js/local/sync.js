// Keeps the browser database in step with the same app on other devices. One
// app install shares one encrypted row, so any account that signs in anywhere —
// admin or viewer — sees the same tournaments and games. Viewers stay read-only
// because the UI refuses to edit for them; this file only moves data.
// Talks to a Postgres table over Supabase's REST API (see SYNC-SETUP.md).

import { SYNC } from './sync-config.js';

const DB_KEY = 'matchday.sync.db.v1';   // { url, key } — the shared database
const REV_KEY = 'matchday.sync.rev.v1'; // newest revision this device has seen
const POLL_MS = 5000;
const PUSH_DELAY = 1200;
const TABLE = 'matchday_rooms';
const SPACE = 'matchday-main'; // one league per deployment; see SYNC-SETUP.md

let store = null;
let db = null;       // { url, key }
let room = '';       // this app's row in the shared table
let rev = 0;         // newest revision pushed or read
let key = null;      // crypto key for that row
let pollTimer = null;
let pushTimer = null;
let running = false;
let applying = false;
let busy = false;
let lastError = '';
let lastSyncAt = 0;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function hex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function ensureSpace() {
  if (room && key) return;
  room = hex(await digest(`matchday-room:${SPACE}`)).slice(0, 24);
  key = await crypto.subtle.importKey('raw', await digest(`matchday-secret:${SPACE}`), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  rev = Number(localStorage.getItem(REV_KEY) || 0) || 0;
}

async function seal(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  return b64(new Uint8Array([...iv, ...new Uint8Array(ct)]));
}

async function open(sealed) {
  const raw = unb64(sealed);
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, key, raw.slice(12));
  return decoder.decode(clear);
}

function readJson(name) {
  try {
    return JSON.parse(localStorage.getItem(name) || 'null');
  } catch {
    return null;
  }
}

function loadDb() {
  const saved = readJson(DB_KEY);
  const url = String(saved?.url || SYNC.url || '').trim().replace(/\/+$/, '');
  const token = String(saved?.key || SYNC.key || '').trim();
  db = url && token ? { url, key: token } : null;
  return db;
}

function saveRev(next) {
  rev = next;
  localStorage.setItem(REV_KEY, String(next));
}

export function status() {
  return {
    ready: !!db,
    on: running,
    rev,
    lastSyncAt,
    error: lastError
  };
}

function announce() {
  dispatchEvent(new CustomEvent('matchday:sync-status', { detail: status() }));
}

function headers() {
  return {
    apikey: db.key,
    Authorization: `Bearer ${db.key}`,
    'Content-Type': 'application/json'
  };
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

/** Replaces this device's copy when the other device has a newer one. */
async function pull() {
  const res = await fetch(`${db.url}/rest/v1/${TABLE}?room=eq.${encodeURIComponent(room)}&select=rev,payload`, {
    headers: headers()
  });
  if (!res.ok) throw new Error(await explain(res));
  const row = (await res.json())[0];
  if (!row) return false;

  const found = Number(row.rev) || 0;
  if (found <= rev) {
    lastSyncAt = Date.now();
    return false;
  }

  let data;
  try {
    data = JSON.parse(await open(row.payload));
  } catch {
    throw new Error('This device could not read the shared copy of the app data');
  }

  applying = true;
  try {
    // The other device has its own account ids: keep this device signed in by name.
    const before = localStorage.getItem('matchday.session.v1');
    const name = before ? store.user(before)?.username : '';
    store.replaceAll(data);
    if (before && !store.user(before)) {
      const again = name ? store.userByName(name) : null;
      if (again) localStorage.setItem('matchday.session.v1', again.id);
      else localStorage.removeItem('matchday.session.v1');
    }
    saveRev(found);
    dispatchEvent(new CustomEvent('matchday:external-change'));
  } finally {
    applying = false;
  }
  lastSyncAt = Date.now();
  return true;
}

async function push() {
  if (!db || applying) return false;
  const next = rev + 1;
  const payload = await seal(JSON.stringify({ ...store.data, updatedAt: Date.now() }));
  const res = await fetch(`${db.url}/rest/v1/${TABLE}?on_conflict=room`, {
    method: 'POST',
    headers: { ...headers(), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ room, rev: next, payload, updated_at: new Date().toISOString() }])
  });
  if (!res.ok) throw new Error(await explain(res));
  saveRev(next);
  lastSyncAt = Date.now();
  return true;
}

async function flush() {
  if (!running || busy) return;
  busy = true;
  try {
    // Catch up first, so a stale device never writes over a newer copy.
    await pull();
    await push();
    lastError = '';
  } catch (err) {
    lastError = err.message;
  } finally {
    busy = false;
    announce();
  }
}

function schedulePush() {
  if (!running || applying) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(flush, PUSH_DELAY);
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

function startPolling() {
  running = true;
  clearInterval(pollTimer);
  pollTimer = setInterval(tick, POLL_MS);
}

/** Saves the shared database address and key, then starts using it. */
export async function configure(next) {
  const url = String(next?.url || '').trim().replace(/\/+$/, '');
  const token = String(next?.key || '').trim();
  if (url && token) localStorage.setItem(DB_KEY, JSON.stringify({ url, key: token }));
  else localStorage.removeItem(DB_KEY);
  loadDb();
  await activate(true);
  return !!db;
}

/** Loads the shared copy now and keeps checking; safe to call more than once. */
export async function activate(publishIfEmpty = false) {
  loadDb();
  if (!db) {
    announce();
    return status();
  }
  await ensureSpace();
  startPolling();
  try {
    const found = await pull();
    if (!found && publishIfEmpty) await push();
    lastError = '';
  } catch (err) {
    lastError = err.message;
  }
  announce();
  return status();
}

/** Wires the sync to the store; called once at boot, before the first render. */
export async function startSync(theStore) {
  if (store) return;
  store = theStore;
  store.onSave = schedulePush;
  await activate(true);
}
