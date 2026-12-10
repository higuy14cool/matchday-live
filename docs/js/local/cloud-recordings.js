// Recordings travel between devices.
//
// The video file is far too big for the MQTT broker, so it goes device to
// device over a WebRTC data channel (the broker only carries the handshakes),
// the same way the live picture already does. Every device that holds a
// recording says so in a retained note; a device missing one asks, receives
// the file in chunks, keeps its own copy in IndexedDB and can then hand it
// on. That is what makes a recorded game show up on other devices: the
// filming phone sends it once, and from then on any copy can serve the rest.

import * as cloud from '../cloud.js';
import { ICE_SERVERS } from '../live.js';
import { getRecording, saveRecording } from './recordings.js';

const CHUNK = 16 * 1024;
const PRESENCE_TTL_MS = 90000;
const FAIL_COOLDOWN_MS = 20000;

let store = null;
let attached = false;
const known = new Map(); // gameId -> Map(deviceId -> presence)
const inflight = new Map(); // gameId -> Promise<boolean>
const lastFail = new Map(); // gameId -> timestamp
const serving = new Map(); // session -> { pc, dc }

const plain = value => {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
};
const cleanCandidate = candidate => (candidate && typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate);
const newSession = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function providersFor(gameId) {
  const byDevice = known.get(gameId);
  if (!byDevice) return [];
  const now = Date.now();
  return [...byDevice.entries()]
    .filter(([, p]) => p && p.at && now - p.at < PRESENCE_TTL_MS && p.origin !== cloud.DEVICE_ID)
    .sort((a, b) => b[1].at - a[1].at)
    .map(([device]) => device);
}

// ------------------------------------------------------------- announcing

let presenceListener = null;

/** Lets cloud-games rebuild a game card from an announcement (see there). */
export function setRecordPresenceListener(fn) {
  presenceListener = fn;
}

function announceGame(gameId) {
  if (!store) return;
  const game = store.game(gameId);
  if (!game || !game.recording) return;
  const shape = team => (team ? { name: team.name, short: team.short, color: team.color } : null);
  const tournament = store.tournament(game.tournamentId);
  cloud.publishRecordPresence(gameId, {
    gameId,
    size: game.recording.size || 0,
    duration: game.recording.duration || null,
    startedAt: game.recording.startedAt || null,
    savedAt: game.recording.savedAt || null,
    // The game itself rides along, so a device that opens the site after the
    // broadcast can rebuild the card (teams, score, events) from this note
    // alone and then fetch the video it points at.
    game: {
      ...game,
      events: (game.events || []).slice(-120),
      scoreSets: (game.scoreSets || []).slice(-200)
    },
    meta: {
      tournamentName: tournament ? tournament.name : 'Live game',
      home: shape(store.team(game.homeTeamId)),
      away: shape(store.team(game.awayTeamId))
    }
  });
}

function announceAll() {
  if (!store) return;
  for (const game of store.data.games || []) {
    if (game.recording) announceGame(game.id);
  }
}

// ------------------------------------------------------------- serving

async function sendBlob(channel, blob) {
  channel.send(JSON.stringify({ type: 'meta', size: blob.size, blobType: blob.type || 'video/webm' }));
  let offset = 0;
  while (offset < blob.size) {
    if (channel.readyState !== 'open') throw new Error('transfer closed');
    const part = await blob.slice(offset, offset + CHUNK).arrayBuffer();
    offset += part.byteLength;
    while (channel.bufferedAmount > 1024 * 1024) {
      await new Promise(resolve => {
        const done = () => { channel.removeEventListener('bufferedamountlow', done); resolve(); };
        channel.bufferedAmountLowThreshold = 256 * 1024;
        channel.addEventListener('bufferedamountlow', done, { once: true });
        setTimeout(done, 5000);
      });
    }
    channel.send(part);
  }
  channel.send(JSON.stringify({ type: 'end' }));
}

async function serveRequest(msg) {
  const { session, from, gameId } = msg;
  if (!session || !from || !gameId || serving.has(session)) return;
  const blob = await getRecording(gameId).catch(() => null);
  if (!blob) return; // we do not hold this one; another device may answer

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const channel = pc.createDataChannel('recording');
  serving.set(session, { pc, channel });
  const reply = data => cloud.sendRecordTransfer(gameId, {
    kind: 'rec-sig', session, from: cloud.DEVICE_ID, to: from, gameId, data
  });
  const cleanup = () => {
    serving.delete(session);
    try { channel.close(); } catch { /* already down */ }
    try { pc.close(); } catch { /* already down */ }
  };
  pc.onicecandidate = event => {
    if (event.candidate) reply({ kind: 'candidate', candidate: cleanCandidate(event.candidate) });
  };
  channel.onopen = () => {
    sendBlob(channel, blob)
      .then(() => setTimeout(cleanup, 2000))
      .catch(cleanup);
  };
  channel.onerror = cleanup;

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    reply({ kind: 'offer', sdp: plain(pc.localDescription) });
  } catch {
    cleanup();
  }
  setTimeout(cleanup, 10 * 60 * 1000); // never leak a forgotten call
}

async function handleServeSignal(msg) {
  if (!msg || msg.to !== cloud.DEVICE_ID) return;
  const entry = serving.get(msg.session);
  if (!entry || !msg.data) return;
  try {
    if (msg.data.kind === 'answer' && msg.data.sdp) await entry.pc.setRemoteDescription(msg.data.sdp);
    else if (msg.data.kind === 'candidate' && msg.data.candidate) {
      if (entry.pc.remoteDescription) await entry.pc.addIceCandidate(msg.data.candidate);
      else (entry.pending = entry.pending || []).push(msg.data.candidate);
    }
  } catch { /* stale signal */ }
  if (msg.data.kind === 'answer' && entry.pending) {
    for (const candidate of entry.pending) {
      try { await entry.pc.addIceCandidate(candidate); } catch { /* stale */ }
    }
    entry.pending = [];
  }
}

// ------------------------------------------------------------- fetching

function fetchFromProvider(gameId, providerDevice, session) {
  return new Promise((resolve, reject) => {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const chunks = [];
    let meta = null;
    let settled = false;
    let idleTimer = null;
    let chosen = !providerDevice; // broadcast: the first offer we accept is the provider

    const finish = (err, blob) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      unsubscribe();
      try { pc.close(); } catch { /* already down */ }
      if (err) reject(err); else resolve(blob);
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(new Error('Recording transfer timed out')), 45000);
    };
    armIdle();

    const reply = data => cloud.sendRecordTransfer(gameId, {
      kind: 'rec-sig', session, from: cloud.DEVICE_ID, to: providerDevice || undefined, gameId, data
    });

    pc.onicecandidate = event => {
      if (event.candidate) reply({ kind: 'candidate', candidate: cleanCandidate(event.candidate) });
    };
    pc.ondatachannel = event => {
      const channel = event.channel;
      channel.binaryType = 'arraybuffer';
      armIdle();
      channel.onmessage = ev => {
        armIdle();
        if (typeof ev.data === 'string') {
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          if (msg.type === 'meta') {
            meta = msg;
            dispatchEvent(new CustomEvent('matchday:recording-progress', {
              detail: { gameId, received: 0, size: msg.size || 0 }
            }));
          } else if (msg.type === 'end') {
            const blob = new Blob(chunks, { type: (meta && meta.blobType) || 'video/webm' });
            finish(null, blob);
          } else if (msg.type === 'error') {
            finish(new Error(msg.message || 'Recording transfer failed'));
          }
          return;
        }
        chunks.push(ev.data);
        const received = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        dispatchEvent(new CustomEvent('matchday:recording-progress', {
          detail: { gameId, received, size: (meta && meta.size) || 0 }
        }));
      };
      channel.onerror = () => finish(new Error('Recording transfer failed'));
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) finish(new Error('Could not reach the device with the recording'));
    };

    const pending = [];
    const unsubscribe = cloud.onRecordTransfer(async msg => {
      if (!msg || msg.session !== session || msg.from === cloud.DEVICE_ID) return;
      if (providerDevice && msg.from !== providerDevice) return;
      if (msg.to && msg.to !== cloud.DEVICE_ID) return;
      const data = msg.data;
      if (!data) return;
      try {
        if (data.kind === 'offer' && data.sdp) {
          if (chosen) return; // already taking this recording from someone
          chosen = true;
          providerDevice = msg.from;
          await pc.setRemoteDescription(data.sdp);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          reply({ kind: 'answer', sdp: plain(pc.localDescription) });
          for (const candidate of pending) {
            try { await pc.addIceCandidate(candidate); } catch { /* stale */ }
          }
          pending.length = 0;
        } else if (data.kind === 'candidate' && data.candidate) {
          if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
          else pending.push(data.candidate);
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error('Recording transfer failed'));
      }
    }, gameId);

    cloud.sendRecordTransfer(gameId, {
      kind: 'rec-request', session, from: cloud.DEVICE_ID, to: providerDevice || undefined, gameId
    });
  });
}

async function download(gameId, metaHint) {
  const existing = await getRecording(gameId).catch(() => null);
  if (existing) return true;

  const providers = providersFor(gameId);
  const attempts = providers.length ? providers : [null]; // null = ask everyone
  for (const provider of attempts) {
    try {
      const blob = await fetchFromProvider(gameId, provider, newSession());
      if (!blob || !blob.size) continue;
      await saveRecording(gameId, blob);
      if (store) {
        const game = store.game(gameId);
        if (game) {
          const meta = { ...(game.recording || {}), ...(metaHint || {}) };
          game.recording = {
            size: blob.size,
            duration: meta.duration || null,
            startedAt: meta.startedAt || null,
            savedAt: meta.savedAt || Date.now()
          };
          game.updatedAt = Date.now();
          store.quiet = true;
          try { store.save(); } finally { store.quiet = false; }
        }
      }
      announceGame(gameId);
      dispatchEvent(new CustomEvent('matchday:external-change'));
      return true;
    } catch {
      // Try the next device that holds a copy.
    }
  }
  return false;
}

/** Makes sure this device holds the game's recording, fetching it from
 *  another device when needed. Resolves true when the video is here. */
export function ensureRecording(gameId, metaHint) {
  if (!gameId) return Promise.resolve(false);
  if (inflight.has(gameId)) return inflight.get(gameId);
  const failedAt = lastFail.get(gameId) || 0;
  if (Date.now() - failedAt < FAIL_COOLDOWN_MS) return Promise.resolve(false);
  const run = download(gameId, metaHint)
    .then(ok => {
      if (!ok) lastFail.set(gameId, Date.now());
      else lastFail.delete(gameId);
      return ok;
    })
    .finally(() => inflight.delete(gameId));
  inflight.set(gameId, run);
  return run;
}

// ------------------------------------------------------------- wiring

export function attachRecordingTransfer(storeRef) {
  if (attached) return;
  attached = true;
  store = storeRef;

  // Say what we hold, and keep saying it while this tab is open.
  setTimeout(announceAll, 1000);
  setInterval(announceAll, 20000);
  addEventListener('matchday:recording-saved', event => {
    const gameId = event.detail && event.detail.gameId;
    if (gameId) announceGame(gameId);
  });

  // Learn who holds what, and fetch anything we are missing right away so
  // the replay is already here when someone opens the game.
  cloud.onAnyRecordPresence((msg, topic) => {
    if (!msg || !msg.gameId || !msg.origin || msg.origin === cloud.DEVICE_ID) return;
    // No freshness cut-off here: the broker hands us the last note even from
    // hours ago, and that is exactly the late joiner this link exists for.
    // A holder that has gone again simply never answers the request.
    if (!known.has(msg.gameId)) known.set(msg.gameId, new Map());
    known.get(msg.gameId).set(msg.origin, msg);
    if (presenceListener) {
      try { presenceListener(msg); } catch (err) { console.error('Recording announcement not applied', err); }
    }
    const game = store && store.game(msg.gameId);
    if (game && game.recording) ensureRecording(msg.gameId, game.recording);
  });

  // Answer requests for recordings we hold, and the call setup that follows.
  cloud.onRecordTransfer(msg => {
    if (!msg || msg.from === cloud.DEVICE_ID) return;
    if (msg.kind === 'rec-request' && (!msg.to || msg.to === cloud.DEVICE_ID)) {
      serveRequest(msg).catch(() => {});
    } else if (msg.kind === 'rec-sig') {
      handleServeSignal(msg).catch(() => {});
    }
  });
}
