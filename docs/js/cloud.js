// Cross-device link for the GitHub Pages edition.
//
// The static build has no server, so two devices only meet if something in
// between relays their messages. This module uses a public MQTT broker over
// WebSocket: the same room messages two tabs exchanged through
// BroadcastChannel now also travel phone -> broker -> laptop, which lets one
// device film a game and another device watch it. No account, no setup.

const CONFIG = {
  brokers: ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'],
  prefix: 'matchday/v1/higuy14cool',
  script: new URL('../vendor/mqtt.min.js', import.meta.url).href
};

export const DEVICE_ID = `d${Math.random().toString(36).slice(2, 10)}`;
const ROOM_TTL_MS = 90000;

let client = null;
let status = 'idle'; // idle | loading | connecting | on | error
let brokerIndex = 0;
let attempt = null;
const listeners = new Map(); // topic -> Set<handler>
const statusListeners = new Set();

function setStatus(next) {
  if (status === next) return;
  status = next;
  for (const fn of statusListeners) {
    try { fn(status); } catch (err) { console.error(err); }
  }
}

export function cloudStatus() {
  return status;
}

export function onCloudStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function loadScript() {
  if (window.mqtt) return Promise.resolve(window.mqtt);
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = CONFIG.script;
    tag.async = true;
    tag.onload = () => (window.mqtt ? resolve(window.mqtt) : reject(new Error('mqtt missing')));
    tag.onerror = () => reject(new Error('mqtt failed to load'));
    document.head.append(tag);
  });
}

function deliver(topic, text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  for (const [pattern, handlers] of listeners) {
    if (!topicMatches(pattern, topic)) continue;
    for (const fn of handlers) {
      try { fn(message, topic); } catch (err) { console.error(err); }
    }
  }
}

function topicMatches(pattern, topic) {
  if (pattern === topic) return true;
  if (!pattern.includes('#')) return false;
  const head = pattern.slice(0, pattern.indexOf('#'));
  return topic.startsWith(head);
}

function subscribeAll(mqtt) {
  for (const topic of listeners.keys()) mqtt.subscribe(topic, { qos: 0 });
}

function connect() {
  if (status === 'on' && client) return Promise.resolve(client);
  if (attempt) return attempt;
  setStatus(client ? 'connecting' : 'loading');
  attempt = loadScript()
    .then(mqtt => new Promise((resolve, reject) => {
      const broker = CONFIG.brokers[brokerIndex % CONFIG.brokers.length];
      let settled = false;
      const c = mqtt.connect(broker, {
        clientId: `md_${DEVICE_ID}_${Math.random().toString(16).slice(2, 6)}`,
        clean: true,
        keepalive: 30,
        reconnectPeriod: 4000,
        connectTimeout: 9000
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { c.end(true); } catch { /* already down */ }
        reject(new Error('broker timeout'));
      }, 11000);

      c.on('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client = c;
        setStatus('on');
        subscribeAll(c);
        resolve(c);
      });
      c.on('message', (topic, payload) => deliver(topic, payload.toString()));
      c.on('close', () => {
        if (client === c) setStatus(client && client.connected ? 'on' : 'connecting');
      });
      c.on('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { c.end(true); } catch { /* already down */ }
        reject(new Error('broker refused'));
      });
    }))
    .catch(err => {
      attempt = null;
      brokerIndex += 1;
      setStatus('error');
      throw err;
    });
  return attempt;
}

/** Subscribes to one broker topic; resolves once the broker has it. */
export function subscribe(topic, handler) {
  if (!listeners.has(topic)) listeners.set(topic, new Set());
  listeners.get(topic).add(handler);
  connect()
    .then(c => c.subscribe(topic, { qos: 0 }))
    .catch(() => {});
  return () => {
    const set = listeners.get(topic);
    if (!set) return;
    set.delete(handler);
    if (!set.size) {
      listeners.delete(topic);
      if (client) client.unsubscribe(topic, () => {});
    }
  };
}

function send(topic, payload, options = {}) {
  const body = JSON.stringify(payload);
  connect()
    .then(c => c.publish(topic, body, { qos: 0, ...options }))
    .catch(() => {});
}

const roomTopic = gameId => `${CONFIG.prefix}/room/${gameId}`;
const stateTopic = gameId => `${CONFIG.prefix}/state/${gameId}`;

/** Room traffic: presence, on-air flags and WebRTC signalling. */
export function joinRoom(gameId, handler) {
  return subscribe(roomTopic(gameId), handler);
}

export function sendRoom(gameId, payload) {
  send(roomTopic(gameId), payload);
}

/** The latest snapshot of every game is kept by the broker, so a viewer gets it at once. */
export function onAnyState(handler) {
  return subscribe(`${CONFIG.prefix}/state/#`, handler);
}

export function publishState(gameId, data) {
  const body = { ...data, origin: DEVICE_ID, at: Date.now() };
  delete body.stream;
  send(stateTopic(gameId), body, { retain: true });
}

/** Drops the snapshot the broker keeps, so the game leaves everyone's Live list. */
export function clearState(gameId) {
  connect()
    .then(c => c.publish(stateTopic(gameId), '', { qos: 0, retain: true }))
    .catch(() => {});
}

export function stateIsStale(data) {
  return !data || !data.at || Date.now() - data.at > ROOM_TTL_MS;
}

// ------------------------------------------------------------ recordings
// A finished recording is too big for the broker, so it travels device to
// device over a WebRTC data channel instead. These topics only carry the
// "who has it" notes and the call setup; the video itself never touches the
// broker.
const recPresTopic = gameId => `${CONFIG.prefix}/recpres/${gameId}/${DEVICE_ID}`;
const recTransferTopic = gameId => `${CONFIG.prefix}/rectransfer/${gameId}`;

/** Retained note, one per device per game: "this device holds that recording". */
export function publishRecordPresence(gameId, data) {
  const body = { ...data, origin: DEVICE_ID, at: Date.now() };
  send(recPresTopic(gameId), body, { retain: true });
}

export function onAnyRecordPresence(handler) {
  return subscribe(`${CONFIG.prefix}/recpres/#`, handler);
}

/** Signalling for one game's transfer (requests, offers, answers, candidates). */
export function sendRecordTransfer(gameId, payload) {
  send(recTransferTopic(gameId), payload);
}

export function onRecordTransfer(handler, gameId) {
  return subscribe(gameId ? recTransferTopic(gameId) : `${CONFIG.prefix}/rectransfer/#`, handler);
}
