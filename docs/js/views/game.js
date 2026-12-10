import { api, canEdit } from '../api.js';
import { toast, confirmDialog, showFormModal, copyText } from '../ui.js';
import { esc, colorOf, clockState, periodLabel, embedUrl, SPORT_LABEL, eventLabel, pensLabel, OVERLAY_EVENTS } from '../util.js';
import { feedItem, sportPill, statusPill } from '../components.js';
import { GameSocket, Broadcaster, Viewer, getCamera, refreshCloud, clearCloudState } from '../live.js';
import { openStreamLink } from './forms.js';

const NEXT_PERIOD_LABEL = { soccer: 'Next half', basketball: 'Next quarter' };

function inShootout(game) {
  return Boolean(game.shootout && game.shootout.active);
}

/** Knockout soccer ties go to penalties once extra time has been played. */
function canStartShootout(game) {
  return game.sport === 'soccer' && !game.shootoutOnly && Boolean(game.stage) && game.stage !== 'group' && game.period >= 4;
}

function nextPeriodText(game) {
  if (game.shootoutOnly) return 'Penalties';
  if (canStartShootout(game)) return 'Penalty shootout';
  return NEXT_PERIOD_LABEL[game.sport] || 'Next period';
}

function scoreboardHTML(game, home, away, prev) {
  const clock = clockState(game, Date.now());
  const replaying = game.status === 'replay';
  const homeBump = prev && game.score.home > prev.home ? ' bump' : '';
  const awayBump = prev && game.score.away > prev.away ? ' bump' : '';
  return `
    <div class="sb-grid">
      <div class="sb-team">
        <span class="sb-crest" style="background:${colorOf(home)}">${esc(home.short || 'HOM')}</span>
        <span class="sb-name">${esc(home.name)}</span>
        <span class="sb-score${homeBump}" data-side-score="home">${game.score.home}</span>
      </div>
      <div class="sb-center">
        <span class="sb-clock${!replaying && clock.running ? ' running' : ''}" data-sb-clock>${esc(replaying ? '▶ Replay' : clock.text)}</span>
        <span class="sb-period">${esc(periodLabel(game.sport, game.period))}</span>
        ${pensLabel(game) ? `<span class="sb-pens" data-sb-pens>${esc(pensLabel(game))}</span>` : ''}
        <span class="sb-status">${replaying ? 'Recorded' : game.status === 'live' ? '● Live' : game.status === 'final' ? 'Full time' : 'Kick-off soon'}</span>
      </div>
      <div class="sb-team">
        <span class="sb-crest" style="background:${colorOf(away)}">${esc(away.short || 'AWY')}</span>
        <span class="sb-name">${esc(away.name)}</span>
        <span class="sb-score${awayBump}" data-side-score="away">${game.score.away}</span>
      </div>
    </div>`;
}

function overlayHTML(game, home, away) {
  return `
    <div class="ov-team">${esc(home.short || home.name)}<span class="ov-score">${game.score.home}</span></div>
    <div class="ov-mid">${esc(periodLabel(game.sport, game.period))}<b data-ov-clock>${esc(game.status === 'replay' ? '▶' : clockState(game, Date.now()).text)}</b>${pensLabel(game) ? `<span class="ov-pens" data-ov-pens>${esc(pensLabel(game))}</span>` : ''}</div>
    <div class="ov-team">${esc(away.short || away.name)}<span class="ov-score">${game.score.away}</span></div>`;
}

function controlsHTML(game, home, away) {
  const sideBox = (side, team) => {
    const buttons = game.sport === 'basketball'
      ? `<div class="score-btns">
           <button class="score-btn primary" data-act="event" data-side="${side}" data-type="score" data-points="1">+1</button>
           <button class="score-btn primary" data-act="event" data-side="${side}" data-type="score" data-points="2">+2</button>
           <button class="score-btn primary" data-act="event" data-side="${side}" data-type="score" data-points="3">+3</button>
         </div>
         <div class="score-btns two" style="margin-top:6px">
           <button class="score-btn warn" data-act="event" data-side="${side}" data-type="foul">Foul</button>
           <button class="score-btn" data-act="event" data-side="${side}" data-type="timeout">Timeout</button>
         </div>`
      : `<div class="score-btns two">
           <button class="score-btn primary" data-act="event" data-side="${side}" data-type="goal">⚽ Goal</button>
           <button class="score-btn warn" data-act="event" data-side="${side}" data-type="own_goal">Own goal</button>
         </div>
         <div class="score-btns two" style="margin-top:6px">
           <button class="score-btn" data-act="event" data-side="${side}" data-type="yellow">🟨 Yellow</button>
           <button class="score-btn danger" data-act="event" data-side="${side}" data-type="red">🟥 Red</button>
         </div>`;
    return `<div class="ctrl-box"><div class="ttl">${esc(team.name)}</div>${buttons}</div>`;
  };

  return `
    <div class="ctrl-groups">${sideBox('home', home)}${sideBox('away', away)}</div>
    <div class="clock-row">
      ${inShootout(game)
        ? '<span class="tiny muted" style="align-self:center">Penalty shootout — the clock is off.</span>'
        : `<button class="btn btn-sm ${game.clock.running ? 'btn-ghost' : 'btn-primary'}" data-act="clock-toggle">${game.clock.running ? '⏸ Pause' : '▶ Start clock'}</button>`}
      ${inShootout(game) && !game.shootoutOnly
        ? '<button class="btn btn-sm btn-ghost" data-act="clock-prev">← Leave penalties</button>'
        : `<button class="btn btn-sm btn-ghost" data-act="clock-next">${nextPeriodText(game)}</button>`}
      <button class="btn btn-sm btn-ghost" data-act="clock-reset">Reset clock</button>
      <button class="btn btn-sm btn-ghost" data-act="score-edit">Set score</button>
      ${game.stage && game.stage !== 'group' && game.status === 'scheduled'
        ? '<button class="btn btn-sm btn-ghost" data-act="edit-teams">Change teams</button>' : ''}
      <button class="btn btn-sm btn-ghost" data-act="undo">↶ Undo</button>
      <button class="btn btn-sm btn-danger" data-act="end-game">End game</button>
      <button class="btn btn-sm btn-ghost" data-act="delete-game" title="Delete this game">🗑 Delete game</button>
    </div>`;
}

function rapidActions(game) {
  const pens = inShootout(game);
  return [
    { type: 'var', label: 'VAR', title: 'VAR review' },
    { type: 'yellow', label: '🟨 Yellow', title: 'Yellow card' },
    { type: 'red', label: '🟥 Red', title: 'Red card' },
    { type: 'yellow_red', label: '🟨🟥 → Red', title: 'Second yellow → red' },
    { type: 'goal', label: pens ? '＋ Penalty' : '＋ Goal', title: pens ? 'Penalty scored' : 'Goal' },
    { type: 'minus_goal', label: pens ? '－ Penalty' : '－ Goal', title: pens ? 'Take a penalty back' : 'Remove a goal' }
  ];
}

function rapidBarHTML(game, { replay = false } = {}) {
  const buttons = rapidActions(game).map(a => `<button type="button" class="rapid-btn ${a.type}" data-rapid="${a.type}" title="${esc(a.title)}">${a.label}</button>`).join('');
  const replayBtn = replay
    ? '<button type="button" class="rapid-btn replay" data-act="replay" title="Replay a part of the video on the stream">🔁 Show replay</button>'
    : '';
  return buttons + replayBtn;
}

function stageHTML() {
  return `
    <div class="stage" id="stage">
      <video id="stage-video" playsinline autoplay hidden></video>
      <video id="replay-video" playsinline controls preload="metadata" hidden></video>
      <iframe id="stage-frame" class="stage-embed" title="Live video" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen hidden></iframe>
      <div class="stage-placeholder" id="stage-placeholder"></div>
      <div class="stage-top" id="stage-top">
        <span class="stage-badge hidden" id="stage-live-badge"><span style="color:var(--red)">●</span> LIVE</span>
        <span class="stage-badge hidden" id="stage-replay-badge">▶ Replay</span>
        <span class="stage-badge hidden" id="stage-clip-badge">🔁 Replay</span>
        <span class="stage-badge hidden" id="stage-viewers"></span>
      </div>
      <div class="stage-overlay" id="stage-overlay"></div>
      <div class="stage-events" id="stage-events" hidden></div>
      <div class="stage-actbar hidden" id="stage-actbar"></div>
    </div>`;
}

export async function renderGame(app, id) {
  let data = await api.get(`/games/${encodeURIComponent(id)}`);
  let game = data.game;
  let syncedAt = Date.now();
  let owner = canEdit();
  let prevScore = { ...game.score };

  let socket = null;
  let broadcaster = null;
  let broadcasterActive = false;
  let viewer = null;
  let recorder = null;
  let recordedChunks = [];
  let recordStartedAt = 0;
  let cameraStream = null;
  // The last minute of the broadcast, kept so a replay can be cut out of it.
  let recordMime = '';
  let clipHeader = null;
  const clipChunks = [];
  const CLIP_WINDOW_MS = 90000;
  let replayNow = null;
  let videoReady = false;
  let remoteOnAir = false;
  let cloudTimer = null;
  let viewers = 0;
  let stageState = 'idle';
  let replayView = null;
  let replayUrl = null;

  async function loadReplay(key, retried = false) {
    try {
      const res = await fetch(`/api/games/${encodeURIComponent(game.id)}/recording`);
      if (!res.ok) throw new Error('The recording is gone');
      const blob = await res.blob();
      if (replayUrl) URL.revokeObjectURL(replayUrl);
      replayUrl = URL.createObjectURL(blob);
      replayEl.src = replayUrl;
    } catch (err) {
      // Not on this device yet: fetch it from whichever device holds it,
      // then play the local copy.
      if (!retried && alive) {
        try {
          const recordings = await import('../local/cloud-recordings.js');
          toast('Downloading the recording from another device…');
          if (await recordings.ensureRecording(game.id, game.recording)) return loadReplay(key, true);
        } catch { /* fall through to the quiet failure below */ }
      }
      console.warn('Could not load the recording', err);
      delete replayEl.dataset.key;
    }
  }
  let alive = true;
  let ticker = null;
  let bumpTimer = null;

  app.innerHTML = `
    <a class="backlink" id="back-link" href="#/t/${encodeURIComponent(game.tournamentId)}">← Tournament</a>
    <div class="page-head">
      <div>
        <h1 style="font-size:clamp(20px,2.6vw,28px)">${esc(data.home.name)} <span class="muted" style="font-weight:600">vs</span> ${esc(data.away.name)}</h1>
        <div class="page-sub" id="head-meta"></div>
      </div>
      <div class="head-actions">
        <button class="btn btn-sm btn-ghost" data-act="copy">🔗 Share</button>
        <a class="btn btn-sm btn-ghost" href="#/g/${encodeURIComponent(game.id)}/board">⛶ Big scoreboard</a>
      </div>
    </div>
    <div class="tour-layout">
      <div>
        <section class="card scoreboard" id="scoreboard">${scoreboardHTML(game, data.home, data.away)}</section>
        <div id="control-host"></div>
        <section class="panel" style="margin-top:16px">
          <div class="panel-head">
            <span class="panel-title">Game feed</span>
            <span class="tiny muted" id="feed-count"></span>
          </div>
          <div class="feed" id="feed"></div>
        </section>
      </div>
      <div>
        <section class="panel">
          <div class="panel-head">
            <span class="panel-title">Live video</span>
            <span class="tiny muted" id="stream-mode"></span>
          </div>
          <div class="panel-body">
            ${stageHTML()}
            <div class="stage-actions">
              <button class="btn btn-sm btn-primary hidden" data-act="go-live" id="go-live-btn">● Go live</button>
              <button class="btn btn-sm btn-ghost hidden" data-act="stop-live" id="stop-live-btn">Stop stream</button>
              <button class="btn btn-sm btn-ghost hidden" data-act="fullscreen" id="fs-btn">⛶ Full screen</button>
              <button class="btn btn-sm btn-ghost hidden" data-act="embed" id="embed-btn">Embed a link</button>
              <span class="tiny muted" id="live-hint"></span>
            </div>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><span class="panel-title">Match info</span></div>
          <div class="panel-body" id="match-info"></div>
        </section>
      </div>
    </div>`;

  const $ = sel => app.querySelector(sel);
  const scoreEl = $('#scoreboard');
  const feedEl = $('#feed');
  const controlHost = $('#control-host');
  const videoEl = $('#stage-video');
  const replayEl = $('#replay-video');
  const frameEl = $('#stage-frame');
  const placeholderEl = $('#stage-placeholder');
  const overlayEl = $('#stage-overlay');
  const liveBadge = $('#stage-live-badge');
  const viewersEl = $('#stage-viewers');
  const stageEl = $('#stage');
  // Chrome reports an unknown (Infinity) duration for browser-recorded webm.
  // Seeking far ahead makes it scan the file and report the real length.
  ['timeupdate', 'seeking', 'seeked', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange']
    .forEach(name => replayEl.addEventListener(name, () => syncReplayScore()));
  replayEl.addEventListener('loadedmetadata', () => {
    if (replayEl.duration !== Infinity) return;
    replayEl.currentTime = 1e101;
    const settle = () => {
      if (!Number.isFinite(replayEl.duration)) return;
      replayEl.removeEventListener('durationchange', settle);
      replayEl.currentTime = 0;
    };
    replayEl.addEventListener('durationchange', settle);
  });
  stageEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-rapid]');
    if (!btn || !owner) return;
    openRapidAction(btn.dataset.rapid);
  });

  // ------------------------------------------------------------- rendering
  function renderHead() {
    const meta = [];
    meta.push(sportPill(game.sport));
    meta.push(statusPill(game));
    if (game.round) meta.push(`<span>${esc(game.round)}</span>`);
    if (game.venue) meta.push(`<span>📍 ${esc(game.venue)}</span>`);
    meta.push(`<span>${esc(new Date(game.scheduledAt).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span>`);
    if (game.recording && game.recording.available) meta.push('<span class="pill" style="color:var(--lime);border-color:rgba(154,230,75,.3)">▶ Recording</span>');
    if (owner) meta.push('<span class="pill" style="color:var(--lime);border-color:rgba(154,230,75,.3)">Organizer</span>');
    $('#head-meta').innerHTML = meta.join('');
    $('#back-link').setAttribute('href', `#/t/${encodeURIComponent(game.tournamentId)}`);
  }

  // A recorded game carries its score snapshots through the video (`timeline`),
  // so the scoreboard follows the picture instead of spoiling the result.
  function replayTimed() {
    if (Number(game.recording && game.recording.startedAt) > 0) return true;
    return (game.events || []).some(ev => Number.isFinite(ev.replayMs))
      || (game.scoreSets || []).some(set => Number.isFinite(set.replayMs));
  }

  function replayStateAt(ms) {
    const state = {
      score: { home: 0, away: 0 },
      shootout: { active: Boolean(game.shootoutOnly), home: 0, away: 0 },
      period: game.shootoutOnly ? 5 : 1
    };
    for (const step of game.timeline || []) {
      if (step.t > ms) break;
      state.score.home = step.home;
      state.score.away = step.away;
      state.shootout.active = Boolean(step.shots);
      state.shootout.home = step.pensHome || 0;
      state.shootout.away = step.pensAway || 0;
      state.period = step.period || state.period;
    }
    return state;
  }

  function sameReplayView(a, b) {
    return Boolean(a && b)
      && a.score.home === b.score.home && a.score.away === b.score.away
      && a.shootout.home === b.shootout.home && a.shootout.away === b.shootout.away
      && a.shootout.active === b.shootout.active && a.period === b.period;
  }

  function syncReplayScore(force = false) {
    if (!alive) return;
    if (stageState !== 'replay' || !replayTimed()) {
      if (replayView) {
        replayView = null;
        renderScoreboard(false);
      }
      return;
    }
    const next = replayStateAt((replayEl.currentTime || 0) * 1000);
    if (!force && sameReplayView(replayView, next)) return;
    replayView = next;
    renderScoreboard(false);
  }

  /** What the scoreboards show: the live game, or the recording up to this second. */
  function shownGame() {
    if (stageState !== 'replay' || !replayView) return game;
    return { ...game, score: replayView.score, shootout: replayView.shootout, period: replayView.period, status: 'replay' };
  }

  function renderScoreboard(withBump = true) {
    const ticket = withBump ? prevScore : null;
    const view = shownGame();
    scoreEl.innerHTML = scoreboardHTML(view, data.home, data.away, ticket);
    overlayEl.innerHTML = overlayHTML(view, data.home, data.away);
    clearTimeout(bumpTimer);
    if (ticket) bumpTimer = setTimeout(() => scoreEl.querySelectorAll('.bump').forEach(el => el.classList.remove('bump')), 400);
  }

  function renderFeed() {
    const events = (game.events || []).slice().reverse();
    $('#feed-count').textContent = events.length ? `${events.length} events` : '';
    feedEl.innerHTML = events.length
      ? events.map(ev => feedItem({ ...ev, periodLengthMs: game.periodLengthMs }, data.home, data.away, game.sport)).join('')
      : '<div class="empty" style="border:0"><span class="big">📋</span><strong>No events yet</strong><span class="tiny">Goals, points and cards show up here live.</span></div>';
  }

  function renderControls() {
    const final = game.status === 'final';
    $('#control-host').innerHTML = owner
      ? `${final ? `<div class="owner-note" style="border-color:rgba(255,159,69,.35)">This game is finished. Reopen it to make changes. <button class="btn btn-sm btn-ghost" data-act="reopen">Reopen game</button></div>` : ''}
         <div class="controls">${controlsHTML(game, data.home, data.away)}</div>`
      : `<div class="owner-note">You are watching this game. Only the organizer can change the score or start a stream.<br><span class="tiny">Scores update live in this tab.</span></div>`;
  }

  function renderStage() {
    if (!alive) return;
    const rawEmbed = game.streamUrl ? embedUrl(game.streamUrl) : '';
    const hasEmbed = Boolean(rawEmbed) && !broadcasterActive && !remoteOnAir;
    const showVideo = !hasEmbed && (broadcasterActive || remoteOnAir);
    // A finished game keeps the video the organizer recorded while broadcasting.
    const hasReplay = Boolean(game.recording && game.recording.available) && !hasEmbed && !showVideo;
    stageState = hasEmbed ? 'embed' : broadcasterActive ? 'broadcast' : remoteOnAir ? 'remote' : hasReplay ? 'replay' : 'idle';

    frameEl.hidden = !hasEmbed;
    if (hasEmbed && frameEl.dataset.src !== rawEmbed) {
      frameEl.dataset.src = rawEmbed;
      frameEl.src = rawEmbed;
    }
    videoEl.hidden = !showVideo;
    videoEl.controls = showVideo && !broadcasterActive;
    if (hasReplay) {
      // Offline edition: the video sits in IndexedDB, so it is read as a blob.
      const key = String(game.recording.savedAt || game.recording.size || 'rec');
      if (replayEl.dataset.key !== key) {
        replayEl.dataset.key = key;
        loadReplay(key);
      }
      replayEl.hidden = false;
    } else {
      replayEl.hidden = true;
      if (!replayEl.paused) replayEl.pause();
    }
    $('#stage-replay-badge').classList.toggle('hidden', !hasReplay);
    overlayEl.hidden = !(showVideo || hasReplay) || (remoteOnAir && !videoReady);
    liveBadge.classList.toggle('hidden', !showVideo);
    viewersEl.classList.toggle('hidden', !showVideo);

    if (hasReplay) {
      placeholderEl.hidden = true;
    } else if (showVideo && (broadcasterActive || videoReady)) {
      placeholderEl.hidden = true;
    } else {
      placeholderEl.hidden = false;
      const canGoLive = owner && !rawEmbed;
      placeholderEl.innerHTML = showVideo
        ? '<span class="big">📡</span><strong>Connecting to the broadcast…</strong><span class="tiny">The video starts in a moment. Tap the player if it stays black.</span>'
        : rawEmbed
          ? '<span class="big">📺</span><strong>Embedded stream</strong><span class="tiny">The organizer linked a video for this game.</span>'
          : `<span class="big">🎥</span><strong>${game.status === 'final' ? 'No recording of this game' : 'No video yet'}</strong><span class="tiny">${game.status === 'final'
            ? (owner ? 'Reopen the game and go live to record a new one.' : 'The organizer did not record this match.')
            : canGoLive ? 'Press “Go live” to broadcast from this device with the scoreboard on screen. The broadcast is recorded, so viewers can replay it later.' : 'The organizer has not started the video for this game.'}</span>`;
    }

    viewersEl.textContent = showVideo ? `${viewers} watching` : '';
    $('#stream-mode').textContent = broadcasterActive ? 'You are live' : remoteOnAir ? 'On air' : hasEmbed ? 'Embedded' : hasReplay ? 'Recording' : '';
    $('#go-live-btn').classList.toggle('hidden', !owner || broadcasterActive);
    const embedBtn = $('#embed-btn');
    embedBtn.classList.toggle('hidden', !owner || broadcasterActive);
    embedBtn.textContent = rawEmbed ? 'Change embed link' : 'Embed a link';
    $('#stop-live-btn').classList.toggle('hidden', !broadcasterActive);
    $('#fs-btn').classList.toggle('hidden', !showVideo && !hasReplay);
    $('#fs-btn').textContent = isFs() ? '⤢ Exit full screen' : '⛶ Full screen';
    $('#live-hint').textContent = broadcasterActive
      ? 'Keep this tab open while you broadcast — the video is being recorded.'
      : hasReplay && game.recording.duration
        ? `Recorded ${Math.floor(game.recording.duration / 60)}:${String(game.recording.duration % 60).padStart(2, '0')} — the video stays here after the game.`
        : hasReplay ? 'The recorded video stays here after the game.' : owner && !rawEmbed ? 'Phone camera works over HTTPS or on localhost.' : '';

    const bar = $('#stage-actbar');
    const showBar = owner && game.status !== 'final';
    bar.classList.toggle('hidden', !showBar);
    bar.innerHTML = showBar ? rapidBarHTML(game, { replay: broadcasterActive }) : '';
    renderStageEvents();
    syncReplayScore(true);
  }

  function renderInfo() {
    if (!alive) return;
    $('#match-info').innerHTML = `
      <div class="stack" style="gap:10px;font-size:13.5px">
        <div class="spread"><span class="muted">Tournament</span><a class="link" href="#/t/${encodeURIComponent(game.tournamentId)}">${esc(data.tournament.name)}</a></div>
        <div class="spread"><span class="muted">Sport</span><span>${esc(SPORT_LABEL[game.sport] || game.sport)}</span></div>
        <div class="spread"><span class="muted">Period lengths</span><span class="mono">${game.sport === 'soccer' ? '45 min halves' : '10 min quarters'}</span></div>
        ${game.venue ? `<div class="spread"><span class="muted">Venue</span><span>${esc(game.venue)}</span></div>` : ''}
        <div class="spread"><span class="muted">Updates</span><span>Live${socket && socket.connected ? ' · connected' : ''}</span></div>
      </div>`;
  }

  const EVENT_SHOW_MS = 5000;
  // Calls already in the game when this page opened are history, not new comments.
  const shownCalls = new Map((game.events || [])
    .filter(ev => OVERLAY_EVENTS.has(ev.type))
    .map(ev => [ev.id, 0])); // event id -> when it leaves the screen
  let callsTimer = null;
  let lastShownEventId = null;

  /** Left corner of the video: each call stays for 5 seconds, then goes. */
  function renderStageEvents() {
    const el = $('#stage-events');
    if (!el) return;
    clearTimeout(callsTimer);
    callsTimer = null;

    const now = Date.now();
    const calls = (game.events || []).filter(ev => OVERLAY_EVENTS.has(ev.type)).slice(-3);
    if (stageState === 'embed' || game.status === 'scheduled') {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    for (const ev of calls) {
      if (!shownCalls.has(ev.id)) shownCalls.set(ev.id, now + EVENT_SHOW_MS);
    }

    const live = calls.filter(ev => (shownCalls.get(ev.id) || 0) > now).reverse();
    el.hidden = live.length === 0;
    el.innerHTML = live
      .map(ev => {
        const info = eventLabel(ev, data.home, data.away, game.sport);
        return `<div class="stage-ev${ev.id !== lastShownEventId ? ' pop' : ''}">
          <span class="sev-icon">${info.icon}</span><span class="sev-text">${info.html}</span>
        </div>`;
      })
      .join('');
    if (calls.length) lastShownEventId = calls[calls.length - 1].id;

    const upcoming = [...shownCalls.values()].filter(until => until > now);
    if (upcoming.length) {
      callsTimer = setTimeout(() => {
        if (alive) renderStageEvents();
      }, Math.max(0, Math.min(...upcoming) - now) + 20);
    }
  }

  /** Admin-only referee buttons: each one asks who it was for, then shows on the viewer's video. */
  function openRapidAction(type) {
    if (!owner) return;
    if (type === 'var') {
      showFormModal({
        title: 'VAR review',
        submitLabel: 'Show on video',
        bodyHTML: `
          <label class="field"><span>Team</span>${teamSelectHTML()}</label>
          <label class="field"><span>What was reviewed?</span>
            <textarea class="input" name="note" rows="3" maxlength="160" required placeholder="e.g. Possible offside before the goal"></textarea>
          </label>`,
        onSubmit: async fields => {
          const note = (fields.note || '').trim();
          if (!note) throw new Error('Describe what was reviewed');
          await sendRapid({ side: fields.side, type, note });
        }
      });
      return;
    }

    const cards = { yellow: 'yellow card', red: 'red card', yellow_red: 'second yellow → red' };
    const isCard = Boolean(cards[type]);
    const pens = inShootout(game);
    const title = type === 'goal'
      ? (pens ? 'Who scored the penalty?' : 'Who scored?')
      : type === 'minus_goal'
        ? (pens ? 'Whose penalty should be removed?' : 'Which goal should be removed?')
        : `Who gets the ${cards[type]}?`;
    showFormModal({
      title,
      submitLabel: 'Confirm',
      bodyHTML: `
        <label class="field"><span>Team</span>${teamSelectHTML()}</label>
        <label class="field"><span>Player${isCard ? '' : ' <span class="tiny muted">(optional)</span>'}</span>
          <input class="input" name="player" maxlength="40" ${isCard ? 'required' : ''} placeholder="e.g. J. Smith" autocomplete="off" />
        </label>`,
      onSubmit: async fields => {
        const player = (fields.player || '').trim();
        if (isCard && !player) throw new Error('Name the player the card is for');
        await sendRapid({ side: fields.side, type, player: player || undefined });
      }
    });
  }

  function teamSelectHTML() {
    return `<select class="input" name="side">
      <option value="home">${esc(data.home.name)}</option>
      <option value="away">${esc(data.away.name)}</option>
    </select>`;
  }

  function stageVideo() {
    // Whichever picture is on screen: the live camera stream or the replay.
    return [videoEl, replayEl].find(v => v && !v.hidden) || stageEl.querySelector('video');
  }
  function inFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  const screenFilled = () => stageEl.classList.contains('fill-screen');
  function setScreenFill(on) {
    stageEl.classList.toggle('fill-screen', on);
    document.body.classList.toggle('stage-filling', on);
    syncFsLabel();
  }

  async function toggleFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    try {
      if (screenFilled() && !fsEl) return setScreenFill(false);
      if (fsEl) {
        if (document.exitFullscreen) return await document.exitFullscreen();
        if (document.webkitExitFullscreen) return document.webkitExitFullscreen();
        return;
      }
      if (stageEl.requestFullscreen) return await stageEl.requestFullscreen();
      if (stageEl.webkitRequestFullscreen) return stageEl.webkitRequestFullscreen();
      // iPhone Safari cannot widen a page element, so the video fills the window instead
      // and the scoreboard and referee buttons stay on top of it.
      setScreenFill(true);
    } catch (err) {
      if (err && err.name === 'NotAllowedError') {
        setScreenFill(true);
        return;
      }
      toast(err.message || 'Full screen was blocked by the browser', 'error');
    }
  }

  async function sendRapid(body) {
    const res = await mutate(`/games/${encodeURIComponent(game.id)}/events`, { ...body, replayMs: replayOffset() });
    if (!res) return false; // keep the dialog open so the admin can retry
    if (res.game) toast(body.type === 'goal' ? 'Goal added' : body.type === 'minus_goal' ? 'Goal removed' : 'Shown to viewers');
    return true;
  }

  function apply(nextGame, fromSocket = false) {
    if (!nextGame || nextGame.id !== game.id) return;
    prevScore = { ...game.score };
    game = nextGame;
    syncedAt = Date.now();
    if (game.status === 'final' && broadcasterActive) stopBroadcast(true);
    renderHead();
    renderScoreboard(true);
    renderFeed();
    renderControls();
    renderStage();
    renderInfo();
  }

  function tickClock() {
    if (!alive || stageState === 'replay') return;
    const clock = clockState(game, syncedAt);
    app.querySelectorAll('[data-sb-clock], [data-ov-clock]').forEach(el => {
      el.textContent = clock.text;
      el.classList.toggle('running', clock.running);
    });
  }

  // -------------------------------------------------------------- requests
  async function mutate(path, body, method = 'post') {
    try {
      const res = method === 'patch'
        ? await api.patch(path, body)
        : await api.post(path, body);
      if (res && res.game) apply(res.game);
      return res;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    }
  }

  // Milliseconds into the recording at this moment — the replay scoreboard
  // uses it to place every goal at the right second of the video.
  function replayOffset() {
    return recordStartedAt ? Math.max(0, Date.now() - recordStartedAt) : undefined;
  }

  function sendEvent(side, type, points) {
    return mutate(`/games/${encodeURIComponent(game.id)}/events`, {
      side,
      type,
      points: points ? Number(points) : undefined,
      replayMs: replayOffset()
    });
  }

  // ---------------------------------------------------------------- replays
  /** Seconds of broadcast the picker can reach back into. */
  function replayReach() {
    if (!clipChunks.length) return 0;
    return Math.max(1, Math.floor((Date.now() - clipChunks[0].at) / 1000));
  }

  /**
   * The recorder's chunks only replay when they are fed back through a
   * MediaSource: a blob cut out of the middle of a WebM has no header and stalls
   * on its first frame. MediaSource keeps the recording's own timeline, so the
   * admin can jump to any second of the last minute.
   */
  function clipMimeType() {
    const mimeType = recordMime || recordingMimeType();
    if (!mimeType || typeof MediaSource === 'undefined' || typeof Blob === 'undefined') return '';
    const candidates = [mimeType, 'video/mp4;codecs="avc1.42E01E,mp4a.40.2"', 'video/webm;codecs="vp8,opus"'];
    return candidates.find(type => {
      try { return MediaSource.isTypeSupported(type); } catch { return false; }
    }) || '';
  }

  async function openClipPlayer(element) {
    const mimeType = clipMimeType();
    if (!mimeType) throw new Error('This browser cannot replay its own recording');
    if (!clipHeader || clipChunks.length < 2) throw new Error('Film a few more seconds, then open the replay again');
    const created = !element;
    const video = element || document.createElement('video');
    video.playsInline = true;
    video.preload = 'auto';
    // A MediaSource only opens once its element is in the document.
    if (!video.isConnected) {
      video.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:.01;pointer-events:none';
      document.body.appendChild(video);
    }
    const ms = new MediaSource();
    const url = URL.createObjectURL(ms);
    video.src = url;
    // The header is the first chunk itself; do not feed that chunk twice.
    const parts = clipChunks.map(c => c.data);
    if (!parts.length || clipChunks[0].data !== clipHeader) parts.unshift(clipHeader);
    const feed = () => new Promise((resolve, reject) => {
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error('Could not prepare the replay'));
      };
      const giveUp = setTimeout(() => fail(new Error('Preparing the replay took too long')), 12000);
      ms.addEventListener('error', () => fail(new Error('Could not prepare the replay')), { once: true });
      ms.addEventListener('sourceopen', async () => {
        let buffer;
        try {
          buffer = ms.addSourceBuffer(mimeType);
          // Sequence mode rebases the recorder's timestamps, so a buffer that
          // starts mid-recording still lines up.
          buffer.mode = 'sequence';
        } catch (err) { return fail(err); }
        try {
          for (const part of parts) {
            if (settled) return;
            const data = await part.arrayBuffer();
            await new Promise((ok, bad) => {
              const done = () => { buffer.removeEventListener('updateend', done); ok(); };
              buffer.addEventListener('updateend', done);
              buffer.addEventListener('error', () => bad(new Error('A part of the replay could not be read')), { once: true });
              try { buffer.appendBuffer(data); } catch (err) { bad(err); }
            });
          }
          settled = true;
          clearTimeout(giveUp);
          resolve();
        } catch (err) { fail(err); }
      }, { once: true });
    });
    try {
      await feed();
    } catch (err) {
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      try { video.load(); } catch { /* already gone */ }
      if (created) video.remove();
      throw err;
    }
    // The buffered ranges can land one tick after the last append finished.
    if (!video.buffered.length) await new Promise(res => setTimeout(res, 200));
    // Seeking inside a MediaSource needs a known duration, or the element parks
    // on the seek target with nothing to decode and the stream freezes.
    try {
      if (ms.readyState === 'open' && video.buffered.length) {
        ms.duration = video.buffered.end(video.buffered.length - 1);
      }
    } catch { /* the browser keeps its own duration */ }
    return { video, url };
  }

  /** The media-time window the admin picked: `back` seconds ago, `length` long. */
  function clipWindow(player, back, length) {
    const ranges = player.video.buffered;
    if (!ranges.length) return null;
    const edge = ranges.start(0);
    const end = ranges.end(ranges.length - 1);
    if (!(end > edge)) return null;
    const from = Math.max(edge, end - Math.max(1, back));
    const to = Math.min(end, from + Math.max(1, length));
    return { from, to: Math.max(to, from + 0.3) };
  }

  function seekTo(video, time) {
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        video.removeEventListener('seeked', finish);
        resolve();
      };
      video.addEventListener('seeked', finish);
      setTimeout(finish, 700);
      try { video.currentTime = time; } catch { finish(); }
    });
  }

  /** Plays one window `times` times at `rate`; every pass restarts at `from`. */
  function runClip(video, { from, to, rate, times, onPass, onDone }) {
    const speed = rate || 1;
    const span = Math.max(400, ((to - from) * 1000) / speed);
    let pass = 0;
    let timer = null;
    let stopped = false;
    // A seek can land where the decoder has no keyframe to start from. Left alone
    // that is a frozen frame on the live stream, so try earlier and earlier spots,
    // then give up and hand the camera back instead of showing a still picture.
    const nudge = async () => {
      // A decoder can only restart at a keyframe, and the recording does not say
      // where they are, so step further back each time.
      const floor = video.buffered.length ? video.buffered.start(0) : 0;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const at = video.currentTime;
        await new Promise(res => setTimeout(res, 900));
        if (stopped) return;
        if (Math.abs(video.currentTime - at) > 0.1) return;
        try { video.currentTime = Math.max(floor, from - 1.5 * attempt); } catch { /* ignore */ }
        try { await video.play(); } catch { /* ignore */ }
      }
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      try { video.pause(); } catch { /* already gone */ }
      if (onDone) onDone();
    };
    const onePass = async () => {
      if (stopped) return;
      pass += 1;
      if (onPass) onPass(pass);
      await seekTo(video, from);
      if (stopped) return;
      video.playbackRate = speed;
      try { await video.play(); } catch { /* a muted retry below */ }
      nudge();
      timer = setTimeout(() => {
        if (stopped) return;
        if (pass < times) return onePass();
        stopped = true;
        try { video.pause(); } catch { /* already gone */ }
        if (onDone) onDone();
      }, span);
    };
    onePass();
    return {
      stop() {
        stopped = true;
        clearTimeout(timer);
        try { video.pause(); } catch { /* already gone */ }
      }
    };
  }

  function clipBadge(pass, times, rate) {
    const badge = $('#stage-clip-badge');
    if (!badge) return;
    badge.textContent = `\u{1F501} Replay ${rate}\u00d7 \u00b7 ${pass}/${times}`;
    badge.classList.remove('hidden');
  }

  /** Puts the picked window on the outgoing stream, then hands the camera back. */
  async function playClip({ back, length, times, rate }) {
    endReplay();
    const player = await openClipPlayer(null);
    const win = clipWindow(player, back, length);
    if (!win) {
      player.video.removeAttribute('src');
      try { player.video.load(); } catch { /* already gone */ }
      player.video.remove();
      URL.revokeObjectURL(player.url);
      throw new Error('That part of the video is not ready yet — wait a second and try again');
    }
    // openClipPlayer kept the element off-screen; captureStream can read it.
    const src = player.video;
    const state = { video: src, url: player.url, stream: null, runner: null };
    replayNow = state;
    if (typeof src.captureStream === 'function') {
      state.stream = src.captureStream();
      for (const track of state.stream.getTracks()) {
        if (broadcaster) await broadcaster.setTrack(track);
      }
      videoEl.srcObject = state.stream;
      videoEl.muted = true;
      videoEl.play().catch(() => {});
    }
    state.runner = runClip(src, {
      from: win.from,
      to: win.to,
      rate,
      times,
      onPass: pass => clipBadge(pass, times, rate),
      onDone: () => { if (replayNow === state) endReplay(); }
    });
  }

  /** Back to the camera: viewers keep watching the live picture. */
  function endReplay() {
    const state = replayNow;
    replayNow = null;
    const badge = $('#stage-clip-badge');
    if (badge) badge.classList.add('hidden');
    if (!state) return;
    if (state.runner) state.runner.stop();
    if (state.stream) for (const track of state.stream.getTracks()) track.stop();
    state.stream = null;
    state.video.removeAttribute('src');
    try { state.video.load(); } catch { /* already gone */ }
    state.video.remove();
    URL.revokeObjectURL(state.url);
    if (cameraStream && broadcaster && broadcasterActive) {
      for (const track of cameraStream.getTracks()) broadcaster.setTrack(track);
      videoEl.srcObject = cameraStream;
      videoEl.muted = true;
      videoEl.play().catch(() => {});
    }
  }

  /** Loops the picked window inside the dialog so the admin sees the crop. */
  function wireClipPreview(form) {
    const preview = form.querySelector('#clip-preview');
    if (!preview) return;
    const note = form.querySelector('[data-clip-note]');
    const outBack = form.querySelector('[data-out="back"]');
    const outLength = form.querySelector('[data-out="length"]');
    const fieldsNow = () => Object.fromEntries(new FormData(form).entries());
    let player = null;
    let runner = null;
    let closed = false;
    let timer = null;
    const show = () => {
      const fields = fieldsNow();
      if (outBack) outBack.textContent = fields.back;
      if (outLength) outLength.textContent = fields.length;
      if (!player) return;
      const win = clipWindow(player, Number(fields.back) || 1, Number(fields.length) || 5);
      if (!win) return;
      if (runner) runner.stop();
      runner = runClip(preview, {
        from: win.from,
        to: win.to,
        rate: Number(fields.rate) || 1,
        times: Infinity
      });
    };
    const teardown = () => {
      closed = true;
      clearTimeout(timer);
      if (runner) runner.stop();
      runner = null;
      if (player) {
        URL.revokeObjectURL(player.url);
        player = null;
      }
      observer.disconnect();
    };
    const observer = new MutationObserver(() => { if (!form.isConnected) teardown(); });
    observer.observe(document.body, { childList: true, subtree: true });
    form.addEventListener('input', e => {
      clearTimeout(timer);
      if (e.target.name === 'rate') {
        preview.playbackRate = Number(e.target.value) || 1;
        timer = setTimeout(show, 220);
        return;
      }
      timer = setTimeout(show, 250);
    });
    form.addEventListener('change', () => {
      clearTimeout(timer);
      show();
    });
    preview.addEventListener('click', () => { if (runner) runner.stop(); show(); });
    openClipPlayer(preview).then(result => {
      if (closed) { URL.revokeObjectURL(result.url); return; }
      player = result;
      if (note) note.textContent = 'This is the moment you picked — it plays on a loop.';
      show();
    }).catch(err => {
      if (note) note.textContent = err.message;
    });
  }

  const REPLAY_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  function openReplayDialog() {
    if (!owner) return;
    if (!broadcaster || !broadcasterActive) {
      toast('Go live first — the replay is cut from the video you are filming', 'error');
      return;
    }
    const reach = replayReach();
    if (reach < 2) {
      toast('The replay buffer is still filling — try again in a couple of seconds', 'error');
      return;
    }
    const back = Math.min(6, Math.max(1, reach - 1));
    const maxLength = Math.max(1, Math.min(20, reach - 1));
    const bodyHTML = `
      <p class="tiny muted" style="margin:0">Which part of this video would you like to replay?</p>
      <label class="field"><span>Start: <b data-out="back">${back}</b>s before now</span>
        <input type="range" name="back" min="1" max="${Math.max(1, reach - 1)}" step="1" value="${back}" />
      </label>
      <label class="field"><span>Clip length: <b data-out="length">5</b>s</span>
        <input type="range" name="length" min="1" max="${maxLength}" step="1" value="${Math.min(5, maxLength)}" />
      </label>
      <video id="clip-preview" playsinline muted preload="auto" style="width:100%;border-radius:12px;background:#000;aspect-ratio:16/9"></video>
      <p class="tiny muted" style="margin:0" data-clip-note>Preparing the replay…</p>
      <label class="field"><span>How many times to replay it?</span>
        <select class="input" name="times">${[1, 2, 3, 4, 5].map(n => `<option value="${n}"${n === 2 ? ' selected' : ''}>${n}\u00d7</option>`).join('')}</select>
      </label>
      <label class="field"><span>How fast or slow?</span>
        <select class="input" name="rate">${REPLAY_RATES.map(r => `<option value="${r}"${r === 1 ? ' selected' : ''}>${r}\u00d7</option>`).join('')}</select>
      </label>`;
    const modal = showFormModal({
      title: 'Show replay',
      submitLabel: 'Play on stream',
      bodyHTML,
      onSubmit: async fields => {
        await playClip({
          back: Number(fields.back) || 1,
          length: Number(fields.length) || 5,
          times: Math.max(1, Math.min(5, Number(fields.times) || 1)),
          rate: Number(fields.rate) || 1
        });
        toast('The replay is on the stream');
      }
    });
    wireClipPreview(modal.form);
  }

  // ------------------------------------------------------------- recording
  /** The container has to match the tracks: a webm with no audio track will not
      load back through a MediaSource that was told it holds opus. */
  function recordingMimeType(stream) {
    if (typeof MediaRecorder === 'undefined') return '';
    const audio = !stream || stream.getAudioTracks().length > 0;
    const types = audio
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/mp4']
      : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
    return types.find(t => MediaRecorder.isTypeSupported(t)) || '';
  }

  /** Records what the camera sends, so the game keeps a video after the stream ends. */
  function beginRecording(stream) {
    const mimeType = recordingMimeType(stream);
    if (!mimeType) return;
    recordMime = mimeType;
    try {
      recordedChunks = [];
      recordStartedAt = Date.now();
      recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1800000 });
      clipHeader = null;
      clipChunks.length = 0;
      recorder.ondataavailable = e => {
        if (!e.data || !e.data.size) return;
        recordedChunks.push(e.data);
        // The first chunk carries the file header, so keep it with every clip.
        if (!clipHeader) clipHeader = e.data;
        clipChunks.push({ at: Date.now(), data: e.data });
        const cutoff = Date.now() - CLIP_WINDOW_MS;
        while (clipChunks.length > 1 && clipChunks[0].at < cutoff) clipChunks.shift();
      };
      recorder.start(1000);
    } catch {
      recorder = null;
    }
  }

  /** Stops the recorder and resolves once the last chunk has arrived. */
  function finishRecording() {
    const rec = recorder;
    recorder = null;
    if (!rec || rec.state === 'inactive') return Promise.resolve();
    return new Promise(resolve => {
      rec.addEventListener('stop', () => resolve(), { once: true });
      try { rec.stop(); } catch { resolve(); }
    });
  }

  /** Uploads the recording so viewers can replay the game later. */
  async function saveRecording() {
    if (!recordedChunks.length) return;
    const blob = new Blob(recordedChunks, { type: recordedChunks[0].type || 'video/webm' });
    recordedChunks = [];
    if (blob.size < 1024) return;
    const duration = recordStartedAt ? Math.round((Date.now() - recordStartedAt) / 1000) : '';
    toast('Saving the recording…');
    try {
      const started = recordStartedAt ? `&startedAt=${recordStartedAt}` : '';
      const res = await fetch(`/api/games/${encodeURIComponent(game.id)}/recording?duration=${duration}${started}`, {
        method: 'PUT',
        headers: { 'content-type': blob.type || 'video/webm' },
        body: blob
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      if (data.game) apply(data.game);
      toast(`Recording saved (${Math.max(1, Math.round(blob.size / 1048576))} MB) — anyone can replay this game now`);
    } catch (err) {
      toast(`Could not save the recording: ${err.message}`, 'error');
    }
  }

  // Last chance to keep the video if the tab is closed mid-broadcast.
  const flushRecording = () => {
    if (!recordedChunks.length) return;
    const blob = new Blob(recordedChunks, { type: recordedChunks[0].type || 'video/webm' });
    recordedChunks = [];
    if (blob.size < 1024) return;
    const duration = recordStartedAt ? Math.round((Date.now() - recordStartedAt) / 1000) : '';
    const started = recordStartedAt ? `&startedAt=${recordStartedAt}` : '';
    navigator.sendBeacon(`/api/games/${encodeURIComponent(game.id)}/recording?duration=${duration}${started}`, blob);
  };
  window.addEventListener('pagehide', flushRecording);

  // ------------------------------------------------------------- streaming
  async function startBroadcast() {
    const btn = $('#go-live-btn');
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
      const stream = await getCamera();
      if (!alive) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      broadcaster = new Broadcaster({ socket, stream, onPeer: () => {} });
      broadcasterActive = true;
      broadcaster.start();
      // Share the scoreboard with devices that are not on this network.
      refreshCloud(game.id);
      clearInterval(cloudTimer);
      cloudTimer = setInterval(() => {
        if (broadcasterActive && alive) refreshCloud(game.id);
      }, 5000);
      beginRecording(stream);
      cameraStream = stream;
      videoEl.srcObject = stream;
      videoEl.muted = true;
      videoEl.play().catch(() => {});
      renderStage();
      toast('You are live for everyone watching this game');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      if (btn) btn.textContent = '● Go live';
    }
  }

  function stopBroadcast(sendOff = false) {
    endReplay();
    clearInterval(cloudTimer);
    cloudTimer = null;
    if (broadcasterActive) {
      refreshCloud(game.id, { streaming: false });
      clearCloudState(game.id);
    }
    finishRecording().then(saveRecording);
    if (broadcaster) broadcaster.stop(sendOff);
    broadcaster = null;
    broadcasterActive = false;
    cameraStream = null;
    videoReady = false;
    videoEl.srcObject = null;
    renderStage();
  }

  function ensureViewer() {
    if (!viewer) {
      viewer = new Viewer({
        socket,
        video: videoEl,
        onState: state => {
          if (state === 'connected' || state === 'playing') {
            videoReady = true;
            renderStage();
          } else if (state === 'failed' || state === 'closed') {
            if (videoReady) toast('The live video disconnected', 'error');
            videoReady = false;
            renderStage();
          } else if (state === 'blocked') {
            toast('Tap the video once to start sound', 'error');
          }
        }
      });
      videoEl.muted = false;
    }
    return viewer;
  }

  // -------------------------------------------------------------- handlers
  const isFs = () => inFullscreen() || screenFilled();
  const syncFsLabel = () => {
    if (inFullscreen()) {
      stageEl.classList.remove('fill-screen');
      document.body.classList.remove('stage-filling');
    }
    const btn = $('#fs-btn');
    if (btn) btn.textContent = isFs() ? '⤢ Exit full screen' : '⛶ Full screen';
  };
  document.addEventListener('fullscreenchange', syncFsLabel);
  document.addEventListener('webkitfullscreenchange', syncFsLabel);
  const onKey = e => {
    if (e.key === 'Escape' && screenFilled()) setScreenFill(false);
  };
  document.addEventListener('keydown', onKey);

  socket = new GameSocket(game.id);
  socket.on('status', () => renderInfo());
  socket.on('hello', msg => {
    viewers = msg.viewers;
    if (msg.onAir) remoteOnAir = true;
    renderStage();
    renderInfo();
  });
  socket.on('presence', msg => {
    viewers = msg.viewers;
    const wasOn = remoteOnAir;
    remoteOnAir = Boolean(msg.onAir) && !broadcasterActive;
    if (!remoteOnAir && wasOn && !broadcasterActive && viewer) {
      viewer.stop();
      viewer = null;
      videoEl.hidden = true;
    }
    renderStage();
  });
  socket.on('game', msg => apply(msg.game, true));
  socket.on('onair', msg => {
    if (msg.self) {
      remoteOnAir = false;
      broadcasterActive = true;
      for (const viewerId of msg.viewerIds || []) broadcaster && broadcaster.handleViewerJoin(viewerId);
    } else {
      if (msg.on) {
        remoteOnAir = !broadcasterActive;
        if (broadcasterActive) {
          // Someone else took over the broadcast: step down quietly.
          stopBroadcast(false);
          remoteOnAir = true;
        }
        ensureViewer();
      } else {
        remoteOnAir = false;
        if (viewer) {
          viewer.stop();
          viewer = null;
        }
        videoEl.hidden = true;
      }
    }
    renderStage();
  });
  socket.on('viewer-joined', msg => {
    if (broadcaster) broadcaster.handleViewerJoin(msg.viewerId);
  });
  socket.on('signal', msg => {
    if (broadcaster) broadcaster.handleSignal(msg.from, msg.data);
    else if (msg.data && msg.data.kind === 'offer') ensureViewer().handleSignal(msg.from, msg.data);
    else if (viewer) viewer.handleSignal(msg.from, msg.data);
  });
  socket.on('error', msg => {
    if (msg.message) toast(msg.message, 'error');
  });
  socket.connect();

  // ---------------------------------------------------------------- clicks
  const onClick = async e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'copy') return copyText(location.href, 'Game link copied');
    if (act === 'replay') return openReplayDialog();
    if (act === 'event') return sendEvent(el.dataset.side, el.dataset.type, el.dataset.points);
    if (act === 'clock-toggle') return mutate(`/games/${encodeURIComponent(game.id)}/clock`, { action: game.clock.running ? 'pause' : 'start' });
    if (act === 'clock-next') return mutate(`/games/${encodeURIComponent(game.id)}/clock`, { action: 'next' });
    if (act === 'clock-prev') return mutate(`/games/${encodeURIComponent(game.id)}/clock`, { action: 'prev' });
    if (act === 'clock-reset') {
      const ok = await confirmDialog({ title: 'Reset the clock', message: 'Set the clock back to 0:00 for this period?', confirmLabel: 'Reset' });
      if (!ok) return;
      return mutate(`/games/${encodeURIComponent(game.id)}/clock`, { action: 'reset' });
    }
    if (act === 'undo') return mutate(`/games/${encodeURIComponent(game.id)}/undo`, {});
    if (act === 'score-edit') {
      return showFormModal({
        title: 'Set the score',
        submitLabel: 'Save score',
        bodyHTML: `<div class="form-row">
          <label class="field"><span class="label">${esc(data.home.name)}</span><input class="input" type="number" min="0" max="999" name="home" value="${game.score.home}"></label>
          <label class="field"><span class="label">${esc(data.away.name)}</span><input class="input" type="number" min="0" max="999" name="away" value="${game.score.away}"></label>
        </div>
        ${inShootout(game) ? `<div class="form-row">
          <label class="field"><span class="label">${esc(data.home.name)} penalties</span><input class="input" type="number" min="0" max="99" name="pensHome" value="${game.shootout.home}"></label>
          <label class="field"><span class="label">${esc(data.away.name)} penalties</span><input class="input" type="number" min="0" max="99" name="pensAway" value="${game.shootout.away}"></label>
        </div>` : ''}
        <label class="ctrl-box" style="display:flex;align-items:center;gap:9px;padding:12px;cursor:pointer">
          <input type="checkbox" name="final" value="yes" ${game.status === 'final' ? 'checked' : ''}>
          <span>This is the final score — mark the game finished</span>
        </label>`,
        onSubmit: async fields => {
          const final = fields.final === 'yes';
          const body = { home: Number(fields.home), away: Number(fields.away), final, replayMs: replayOffset() };
          if (inShootout(game)) body.pens = { home: Number(fields.pensHome), away: Number(fields.pensAway) };
          const res = await api.post(`/games/${encodeURIComponent(game.id)}/score`, body);
          if (res && res.game) apply(res.game);
          toast(final ? 'Final score saved' : 'Score saved');
        }
      });
    }
    if (act === 'edit-teams') {
      let full;
      try {
        full = await api.get(`/tournaments/${encodeURIComponent(game.tournamentId)}`);
      } catch (err) {
        return toast(err.message, 'error');
      }
      const options = selected => full.teams
        .map(t => `<option value="${esc(t.id)}"${t.id === selected ? ' selected' : ''}>${esc(t.name)}</option>`)
        .join('');
      return showFormModal({
        title: 'Who plays this game?',
        submitLabel: 'Save teams',
        bodyHTML: `<div class="form-row">
          <label class="field"><span class="label">Home</span><select class="select" name="home">${options(game.homeTeamId)}</select></label>
          <label class="field"><span class="label">Away</span><select class="select" name="away">${options(game.awayTeamId)}</select></label>
        </div>
        <p class="hint">The winner still moves on to the next round; the loser drops to the third-place match when the tournament has one.</p>`,
        onSubmit: async fields => {
          const res = await api.patch(`/games/${encodeURIComponent(game.id)}`, {
            homeTeamId: fields.home,
            awayTeamId: fields.away
          });
          if (res && res.home) data.home = res.home;
          if (res && res.away) data.away = res.away;
          if (res && res.game) apply(res.game);
          renderScoreboard(false);
          toast('Matchup updated');
        }
      });
    }
    if (act === 'end-game') {
      const ok = await confirmDialog({ title: 'End this game', message: 'Mark the game as finished? The score is locked until you reopen it.', confirmLabel: 'End game' });
      if (!ok) return;
      return mutate(`/games/${encodeURIComponent(game.id)}`, { status: 'final' }, 'patch');
    }
    if (act === 'reopen') return mutate(`/games/${encodeURIComponent(game.id)}`, { status: 'live' }, 'patch');
    if (act === 'delete-game') {
      const ok = await confirmDialog({
        title: 'Delete this game',
        message: 'Delete the game, its score and its events? This cannot be undone.',
        confirmLabel: 'Delete game'
      });
      if (!ok) return;
      try {
        await api.del(`/games/${encodeURIComponent(game.id)}`);
        toast('Game deleted');
        const quick = data.tournament && data.tournament.quick;
        location.hash = quick ? '#/live' : `#/t/${encodeURIComponent(game.tournamentId)}`;
      } catch (err) {
        toast(err.message, 'error');
      }
    }
    if (act === 'go-live') return startBroadcast();
    if (act === 'fullscreen') return toggleFullscreen();
    if (act === 'stop-live') {
      const ok = await confirmDialog({ title: 'Stop the broadcast', message: 'Viewers will see the scoreboard without video.', confirmLabel: 'Stop stream' });
      if (ok) {
        stopBroadcast(true);
        toast('Broadcast stopped');
      }
      return;
    }
    if (act === 'embed') return openStreamLink(game, async () => {
      const fresh = await api.get(`/games/${encodeURIComponent(game.id)}`);
      apply(fresh.game);
    });
  };
  app.addEventListener('click', onClick);

  renderHead();
  renderScoreboard(false);
  renderFeed();
  renderControls();
  renderStage();
  renderInfo();
  ticker = setInterval(tickClock, 250);

  return () => {
    alive = false;
    clearInterval(ticker);
    clearInterval(cloudTimer);
    clearTimeout(bumpTimer);
    app.removeEventListener('click', onClick);
    document.removeEventListener('fullscreenchange', syncFsLabel);
    document.removeEventListener('webkitfullscreenchange', syncFsLabel);
    document.removeEventListener('keydown', onKey);
    setScreenFill(false);
    endReplay();
    finishRecording().then(saveRecording);
    window.removeEventListener('pagehide', flushRecording);
    if (replayUrl) URL.revokeObjectURL(replayUrl);
    replayUrl = null;
    if (broadcaster) broadcaster.stop(true);
    if (viewer) viewer.stop();
    if (socket) socket.close();
  };
}
