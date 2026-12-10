// Keeps a copy of the game another device is filming inside this browser's
// database. The admin's phone hands over the scoreboard, clock and events
// through the cloud link; without this a viewer opening the site on a laptop
// has no record of the game and no way to find the stream.

import * as cloud from '../cloud.js';
import { setStateProvider, publishLocal } from '../live.js';
import { publicGame } from './gameplay.js';
import { attachRecordingTransfer, setRecordPresenceListener } from './cloud-recordings.js';

const TTL_MS = 24 * 60 * 60 * 1000; // keep the copy for a day, so the score card survives
const lastSeen = new Map();

function trim(game) {
  return {
    ...game,
    events: (game.events || []).slice(-120),
    scoreSets: (game.scoreSets || []).slice(-200)
  };
}

function metaFor(store, game) {
  const home = store.team(game.homeTeamId);
  const away = store.team(game.awayTeamId);
  const tournament = store.tournament(game.tournamentId);
  const shape = team => (team ? { name: team.name, short: team.short, color: team.color } : null);
  return {
    tournamentName: tournament ? tournament.name : 'Live game',
    home: shape(home),
    away: shape(away)
  };
}

function upsert(store, data) {
  const game = { ...data.game, cloudStreaming: Boolean(data.streaming), cloudAt: Date.now() };
  if (!game || !game.id || !game.tournamentId || !game.score || !game.clock) return;
  // Keep the recording's details, marked remote: this device fetches the
  // video file from whichever device holds it (see cloud-recordings.js), so
  // the replay shows here too instead of ending in "recording gone".
  if (game.recording) game.recording = { ...game.recording, remote: true };
  const meta = data.meta || {};

  store.quiet = true;
  try {
    let tournament = store.tournament(game.tournamentId);
    if (!tournament) {
      tournament = {
        id: game.tournamentId,
        name: meta.tournamentName || 'Live game',
        sport: game.sport,
        quick: true,
        cloud: true,
        format: null,
        createdAt: game.createdAt || Date.now()
      };
      store.data.tournaments.push(tournament);
    }

    for (const side of ['home', 'away']) {
      const info = meta[side];
      const id = side === 'home' ? game.homeTeamId : game.awayTeamId;
      if (!info || !id) continue;
      const team = store.team(id);
      if (team) {
        team.name = info.name;
        team.short = info.short;
      } else {
        store.data.teams.push({ id, tournamentId: tournament.id, name: info.name, short: info.short, color: info.color || '#9ae64b', group: null });
      }
    }

    const existing = store.game(game.id);
    if (existing) Object.assign(existing, trim(game));
    else store.data.games.push(trim(game));
    store.save();
  } finally {
    store.quiet = false;
  }
}

function sweep(store) {
  const now = Date.now();
  let removed = false;
  for (const [id, at] of [...lastSeen]) {
    if (now - at < TTL_MS) continue;
    lastSeen.delete(id);
    const game = store.game(id);
    const tournament = game && store.tournament(game.tournamentId);
    if (!game || !tournament || !tournament.cloud) continue;
    store.quiet = true;
    try {
      store.data.games = store.data.games.filter(g => g.id !== id);
      if (!store.data.games.some(g => g.tournamentId === tournament.id)) {
        store.data.teams = store.data.teams.filter(t => t.tournamentId !== tournament.id);
        store.data.tournaments = store.data.tournaments.filter(t => t.id !== tournament.id);
      }
      store.save();
      removed = true;
    } finally {
      store.quiet = false;
    }
  }
  if (removed) dispatchEvent(new CustomEvent('matchday:external-change'));
}

export function attachCloudGames(store) {
  // A recording announcement carries the whole game, so a device opening the
  // site after the broadcast rebuilds the card here and then fetches the
  // video (cloud-recordings.js). Only unknown games: never overwrite ours.
  setRecordPresenceListener(msg => {
    if (!msg.game || !msg.game.id) return;
    const existing = store.game(msg.game.id);
    if (existing) {
      // A viewer who watched live already has the card, just without the
      // recording details: fill those in so the replay button appears.
      if (!existing.recording && msg.game.recording) {
        existing.recording = { ...msg.game.recording, remote: true };
        existing.updatedAt = Date.now();
        store.quiet = true;
        try { store.save(); } finally { store.quiet = false; }
        dispatchEvent(new CustomEvent('matchday:external-change'));
      }
      return;
    }
    lastSeen.set(msg.game.id, Date.now());
    upsert(store, { game: msg.game, streaming: false, meta: msg.meta || {} });
    dispatchEvent(new CustomEvent('matchday:external-change'));
  });
  attachRecordingTransfer(store);
  // What this device hands out while it is filming.
  setStateProvider(gameId => {
    const game = store.game(gameId);
    if (!game) return null;
    return { game: trim(game), publicGame: publicGame(game), meta: metaFor(store, game) };
  });

  // What it takes in from another device: every game anyone is filming.
  cloud.onAnyState(data => {
    if (!data || !data.game || !data.game.id) return;
    if (data.origin === cloud.DEVICE_ID) return; // our own snapshot, already here
    if (cloud.stateIsStale(data)) return;
    lastSeen.set(data.game.id, Date.now());
    upsert(store, data);
    if (data.publicGame) {
      const pub = { ...data.publicGame };
      if (pub.recording) pub.recording = { ...pub.recording, remote: true };
      publishLocal(pub);
    }
    dispatchEvent(new CustomEvent('matchday:external-change'));
  });

  setInterval(() => sweep(store), 30000);
}
