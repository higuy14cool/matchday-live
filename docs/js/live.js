import * as cloud from './cloud.js';

// Phones on mobile data sit behind carrier NAT, where a direct connection
// rarely forms on its own: the relay below is the free Open Relay TURN
// service, used only when a direct path fails.
export const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' }
];

// ---------------------------------------------------------------- game room
// The hosted app keeps the room on a WebSocket server. Here every tab of this
// browser joins the room through a BroadcastChannel, so two windows can share
// the scoreboard and even the camera stream without any server at all.

const rooms = new Map(); // gameId -> Set<GameSocket> (this tab)
const channels = new Map(); // gameId -> BroadcastChannel (every tab)
const peers = new Map(); // gameId -> Set<socket id> heard from other tabs
const onAirPeers = new Map(); // gameId -> Set<socket id> that said they are filming
let socketSeq = 0;

function channelFor(gameId) {
  if (!channels.has(gameId)) {
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`matchday-room-${gameId}`) : null;
    channels.set(gameId, channel);
  }
  return channels.get(gameId);
}

function peersOf(gameId) {
  if (!peers.has(gameId)) peers.set(gameId, new Set());
  return peers.get(gameId);
}

function onAirPeersOf(gameId) {
  if (!onAirPeers.has(gameId)) onAirPeers.set(gameId, new Set());
  return onAirPeers.get(gameId);
}

function socketsOf(gameId) {
  if (!rooms.has(gameId)) rooms.set(gameId, new Set());
  return rooms.get(gameId);
}

// RTCIceCandidate and RTCSessionDescription are not structured-clone friendly
// everywhere, and the cloud link needs plain JSON anyway.
function cleanCandidate(candidate) {
  return typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
}

function plain(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function post(gameId, payload, { relay = true } = {}) {
  if (relay) cloud.sendRoom(gameId, payload);
  const channel = channelFor(gameId);
  if (!channel) return;
  try {
    channel.postMessage(payload);
  } catch {
    try { channel.postMessage(plain(payload)); } catch { /* nothing else to try */ }
  }
}

/** Push a fresh game state to this tab's sockets and every other device. */
export function publishGame(game) {
  if (!game || !game.id) return;
  for (const socket of socketsOf(game.id)) socket.emit('game', { type: 'game', game });
  post(game.id, { kind: 'game', game, from: cloud.DEVICE_ID });
}

/** A game copied from another device: refresh the views here, send nothing back. */
export function publishLocal(game) {
  if (!game || !game.id) return;
  for (const socket of socketsOf(game.id)) socket.emit('game', { type: 'game', game });
  post(game.id, { kind: 'game', game, from: cloud.DEVICE_ID }, { relay: false });
}

// The Pages edition keeps the real record in a store; boot.js hands us a way
// to read it so a filming device can hand the full game to other devices.
let stateProvider = null;

export function setStateProvider(fn) {
  stateProvider = fn;
}

/** Removes the retained snapshot once nobody is filming any more. */
export function clearCloudState(gameId) {
  setTimeout(() => cloud.clearState(gameId), 1500); // after the last "not filming" snapshot
}

/** Publishes the current record for a game (score, clock, events) to the cloud. */
export function refreshCloud(gameId, { streaming = true } = {}) {
  if (!stateProvider) return;
  try {
    const data = stateProvider(gameId);
    if (data && data.game) cloud.publishState(gameId, { ...data, streaming });
  } catch (err) {
    console.warn('Could not publish the game state', err);
  }
}

export class GameSocket {
  constructor(gameId) {
    this.gameId = gameId;
    this.id = `${cloud.DEVICE_ID}s${socketSeq++}`;
    this.handlers = new Map();
    this.connected = false;
    this.onAir = false;
    this.onChannel = event => this.receive(event.data);
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type).delete(fn);
  }

  emit(type, payload) {
    const set = this.handlers.get(type);
    if (set) for (const fn of set) {
      try { fn(payload); } catch (err) { console.error(err); }
    }
  }

  connect() {
    // Only one socket per game in this tab is live at a time.
    for (const other of socketsOf(this.gameId)) {
      if (other !== this) other.close();
    }
    socketsOf(this.gameId).add(this);
    const channel = channelFor(this.gameId);
    if (channel) channel.addEventListener('message', this.onChannel);
    this.connected = true;

    this.unsub = [cloud.joinRoom(this.gameId, msg => this.receive(msg))];
    // A beacon keeps devices on other networks aware of each other, and
    // recovers a broadcast that started before this tab arrived.
    // Presence on the wire reports only this device's own camera, never the
    // aggregate: an aggregate echoed back would look like a new broadcaster.
    this.beacon = setInterval(() => post(this.gameId, { kind: 'here', from: this.id, onAir: this.onAir }), 12000);

    this.emit('status', { connected: true });
    this.emit('hello', { type: 'hello', id: this.id, gameId: this.gameId, viewers: peersOf(this.gameId).size, onAir: this.anyOnAir() });
    post(this.gameId, { kind: 'here', from: this.id, onAir: this.onAir });
  }

  send(message) {
    if (!message || !this.connected) return;
    if (message.type === 'subscribe' || message.type === 'unsubscribe' || message.type === 'ping') return;

    if (message.type === 'broadcast') {
      if (message.on) {
        this.onAir = true;
        this.emit('onair', {
          type: 'onair',
          on: true,
          self: true,
          viewers: peersOf(this.gameId).size,
          viewerIds: [...peersOf(this.gameId)]
        });
        post(this.gameId, { kind: 'onair', from: this.id, on: true });
        this.emit('presence', { type: 'presence', viewers: peersOf(this.gameId).size, onAir: true });
      } else {
        this.onAir = false;
        post(this.gameId, { kind: 'onair', from: this.id, on: false });
        this.emit('presence', { type: 'presence', viewers: peersOf(this.gameId).size, onAir: false });
      }
      return;
    }

    if (message.type === 'signal' && message.to) {
      post(this.gameId, { kind: 'signal', from: this.id, to: message.to, data: message.data });
    }
  }

  /** Some device — this one or another — is filming this game. */
  anyOnAir() {
    return this.onAir || onAirPeersOf(this.gameId).size > 0;
  }

  pushPresence() {
    this.emit('presence', { type: 'presence', viewers: peersOf(this.gameId).size, onAir: this.anyOnAir() });
  }

  receive(msg) {
    if (!msg || !this.connected || msg.from === this.id) return;

    if (msg.kind === 'here') {
      peersOf(this.gameId).add(msg.from);
      if (msg.onAir) onAirPeersOf(this.gameId).add(msg.from);
      post(this.gameId, { kind: 'here-too', from: this.id, to: msg.from, onAir: this.onAir });
      this.emit('viewer-joined', { type: 'viewer-joined', viewerId: msg.from });
      this.pushPresence();
      return;
    }

    if (msg.kind === 'here-too' && (!msg.to || msg.to === this.id)) {
      peersOf(this.gameId).add(msg.from);
      if (msg.onAir) onAirPeersOf(this.gameId).add(msg.from);
      this.pushPresence();
      return;
    }

    if (msg.kind === 'gone') {
      peersOf(this.gameId).delete(msg.from);
      onAirPeersOf(this.gameId).delete(msg.from);
      this.pushPresence();
      return;
    }

    if (msg.kind === 'game') {
      const game = msg.game;
      // Another device's recording details are kept (marked remote): the
      // replay player fetches the file from that device over the recording
      // transfer link, so the video shows here too.
      if (game && game.recording && (typeof msg.from !== 'string' || !msg.from.startsWith(cloud.DEVICE_ID))) {
        game.recording = { ...game.recording, remote: true };
      }
      this.emit('game', { type: 'game', game });
      return;
    }

    if (msg.kind === 'onair') {
      if (msg.on) onAirPeersOf(this.gameId).add(msg.from);
      else onAirPeersOf(this.gameId).delete(msg.from);
      // Another tab took the camera: this one steps down or starts watching.
      if (msg.on && this.onAir) {
        this.onAir = false;
        this.emit('onair', { type: 'onair', on: true, viewers: peersOf(this.gameId).size });
      } else {
        this.emit('onair', { type: 'onair', on: Boolean(msg.on), viewers: peersOf(this.gameId).size });
      }
      if (msg.on && !this.onAir) post(this.gameId, { kind: 'here', from: this.id, onAir: this.onAir });
      this.pushPresence();
      return;
    }

    if (msg.kind === 'signal' && msg.to === this.id) {
      this.emit('signal', { type: 'signal', from: msg.from, data: msg.data });
    }
  }

  close() {
    if (!this.connected) return;
    this.connected = false;
    clearInterval(this.beacon);
    for (const off of this.unsub || []) {
      try { off(); } catch { /* already gone */ }
    }
    this.unsub = [];
    const channel = channelFor(this.gameId);
    if (channel) channel.removeEventListener('message', this.onChannel);
    socketsOf(this.gameId).delete(this);
    peersOf(this.gameId).delete(this.id);
    onAirPeersOf(this.gameId).delete(this.id);
    if (this.onAir) post(this.gameId, { kind: 'onair', from: this.id, on: false });
    post(this.gameId, { kind: 'gone', from: this.id });
  }
}

function newPeer() {
  return new RTCPeerConnection({ iceServers: ICE_SERVERS });
}

/** Camera owner: offers a peer connection to every viewer. */
export class Broadcaster {
  constructor({ socket, stream, onPeer }) {
    this.socket = socket;
    this.stream = stream;
    this.peers = new Map();
    this.onPeer = onPeer || (() => {});
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.socket.send({ type: 'broadcast', on: true });
  }

  handleViewerJoin(viewerId) {
    if (this.stopped) return;
    this.offer(viewerId);
  }

  /** Swaps the picture (or the sound) every viewer receives, e.g. for a replay. */
  async setTrack(track) {
    if (!track) return;
    this.outgoing = this.outgoing || new Map();
    this.outgoing.set(track.kind, track);
    for (const pc of this.peers.values()) {
      const sender = pc.getSenders().find(s => s.track && s.track.kind === track.kind);
      if (!sender) {
        try { pc.addTrack(track, this.stream); } catch { /* connection closed */ }
        continue;
      }
      try { await sender.replaceTrack(track); } catch (err) { console.warn('Could not swap the track', err); }
    }
  }

  peer(viewerId) {
    if (this.peers.has(viewerId)) return this.peers.get(viewerId);
    const pc = newPeer();
    const outgoing = this.outgoing || new Map();
    for (const track of this.stream.getTracks()) {
      pc.addTrack(outgoing.get(track.kind) || track, this.stream);
    }
    pc.onicecandidate = event => {
      if (event.candidate) {
        this.socket.send({ type: 'signal', to: viewerId, data: { kind: 'candidate', candidate: cleanCandidate(event.candidate) } });
      }
    };
    pc.onconnectionstatechange = () => this.onPeer(viewerId, pc.connectionState);
    this.peers.set(viewerId, pc);
    return pc;
  }

  async offer(viewerId) {
    try {
      const pc = this.peer(viewerId);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.socket.send({ type: 'signal', to: viewerId, data: { kind: 'offer', sdp: plain(pc.localDescription) } });
    } catch (err) {
      console.warn('Could not offer to viewer', err);
    }
  }

  async handleSignal(from, data) {
    if (!data) return;
    const pc = this.peers.get(from);
    if (!pc) return;
    try {
      if (data.kind === 'answer' && data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        this.flush(pc);
      } else if (data.kind === 'candidate' && data.candidate) {
        await this.addCandidate(pc, data.candidate);
      }
    } catch (err) {
      console.warn('Broadcaster signal error', err);
    }
  }

  async addCandidate(pc, candidate) {
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(candidate); } catch { /* stale candidate */ }
    } else {
      pc._pending = pc._pending || [];
      pc._pending.push(candidate);
    }
  }

  async flush(pc) {
    const pending = pc._pending || [];
    pc._pending = [];
    for (const candidate of pending) {
      try { await pc.addIceCandidate(candidate); } catch { /* stale candidate */ }
    }
  }

  stop(sendOff = true) {
    this.stopped = true;
    for (const pc of this.peers.values()) pc.close();
    this.peers.clear();
    for (const track of this.stream.getTracks()) track.stop();
    if (sendOff) this.socket.send({ type: 'broadcast', on: false });
  }
}

/** Viewer: answers the broadcaster's offer and plays the remote stream. */
export class Viewer {
  constructor({ socket, video, onState }) {
    this.socket = socket;
    this.video = video;
    this.onState = onState || (() => {});
    this.pc = null;
    this.pending = [];
    this.broadcasterId = null;
    this.generation = 0;
  }

  async handleSignal(from, data) {
    if (!data) return;
    if (data.kind === 'offer' && data.sdp) {
      this.broadcasterId = from;
      await this.acceptOffer(from, data.sdp);
    } else if (data.kind === 'candidate' && data.candidate) {
      if (this.pc && this.pc.remoteDescription) {
        try { await this.pc.addIceCandidate(data.candidate); } catch { /* stale */ }
      } else {
        this.pending.push(data.candidate);
      }
    }
  }

  async acceptOffer(from, sdp) {
    const gen = ++this.generation;
    if (this.pc) {
      try { this.pc.close(); } catch { /* already closed */ }
    }
    const pc = newPeer();
    this.pc = pc;
    this.pending = [];

    pc.ontrack = event => {
      if (gen !== this.generation) return;
      const stream = event.streams[0] || new MediaStream([event.track]);
      this.video.srcObject = stream;
      this.video.play().catch(() => this.onState('blocked'));
      this.onState('playing');
    };
    pc.onicecandidate = event => {
      if (event.candidate) {
        this.socket.send({ type: 'signal', to: from, data: { kind: 'candidate', candidate: cleanCandidate(event.candidate) } });
      }
    };
    pc.onconnectionstatechange = () => {
      if (gen !== this.generation) return;
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) this.onState(pc.connectionState);
      if (pc.connectionState === 'connected') this.onState('connected');
    };

    try {
      await pc.setRemoteDescription(sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.socket.send({ type: 'signal', to: from, data: { kind: 'answer', sdp: plain(pc.localDescription) } });
      for (const candidate of this.pending) {
        try { await pc.addIceCandidate(candidate); } catch { /* stale */ }
      }
      this.pending = [];
    } catch (err) {
      console.warn('Viewer could not accept stream', err);
      this.onState('failed');
    }
  }

  stop() {
    this.generation++;
    if (this.pc) {
      try { this.pc.close(); } catch { /* already closed */ }
      this.pc = null;
    }
    this.video.srcObject = null;
  }
}

export async function getCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('This browser cannot access a camera. Try Chrome, Edge or Safari over HTTPS.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: { ideal: 'environment' } },
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      throw new Error('Camera and microphone permission was blocked. Allow access in your browser and try again.');
    }
    if (err && err.name === 'NotFoundError') {
      throw new Error('No camera or microphone was found on this device.');
    }
    throw new Error('Could not start the camera. Another app may be using it.');
  }
}
