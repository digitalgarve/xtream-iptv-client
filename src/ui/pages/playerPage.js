import { h } from '../dom.js';
import { icon as iconNode } from '../icons.js';
import { createPlayerButton, setPlayerButtonIcon, setPlayerButtonLabel } from '../atoms/playerButton.js';
import { setTip } from '../tooltip.js';
import { t, i18n } from '../../i18n/index.js';
import { Action } from '../../core/input.js';
import { log } from '../../core/logger.js';
import { ErrorCode, toAppError } from '../../core/errors.js';
import { platform } from '../../platform/index.js';
import { createPlayerController, formatClock, neighborEpisode, audioLabel, audioLanguage, nextAspect, scrubTarget, positionFromPointer, preferredAudioTrack } from '../../services/playerController.js';
import { ASPECT_MODES } from '../../services/playerEngines.js';
import { resolveAudioSelection } from '../../services/audioSelection.js';
import { youtubeStreamUrl } from '../../services/trailer.js';
import { formatClockTime } from '../../core/clock.js';
import { recentChannelKeys } from '../../services/recentChannels.js';
import { watchKey, shouldResume } from '../../services/watchStore.js';
import { getEntry, liveSequence, neighborKey, LIVE_ALL } from '../../services/catalogQuery.js';
import { streamLabel, sourceNames } from '../streamLabel.js';
import { portableKeyFor } from '../../services/shareKeys.js';
import { createPlayerSubtitles } from './player/subtitles.js';

const CONTROLS_MS = 4000;
const SAVE_EVERY_MS = 10000;
const NEXT_COUNTDOWN_S = 10;
// Without an end credits point the "next episode" notice appears as long before the end as its countdown: it reaches zero at the end.
const NEXT_OFFER_S = NEXT_COUNTDOWN_S;
const NEXT_MIN_DURATION_S = 240;
const SEEK_LONG = 30;
const SCRUB_STEP = 30;
const SCRUB_CONFIRM_MS = 2000; // the moved position is applied after this long without a key
export { syncSteps } from './player/subtitles.js';

/**
 * Full-screen player. All controls are HTML on top of the video plane; keys arrive through
 * `onAction` (see main.js) so the page does not need a focus zone.
 * params: { type, entryKey, title, icon, playlist: [{ id, ext, title, season?, number? }], index,
 *           live?: { categoryId, offset } }
 * Live TV: before "LIVE" the versions of a group, the channels of its network and previous / next channel (over the whole of "show
 * all", networks opened up); after it, when the guide knows the programme on, when it ends.
 */
export function createPlayerPage(ctx, params) {
  const isTrailer = params.type === 'trailer'; // a YouTube trailer: same player and controls, no aspect ratio / subtitles
  const engine = isTrailer ? ctx.createTrailerEngine() : ctx.createEngine();
  const controller = createPlayerController({ engine });
  log.info('Player engine', engine.kind || 'unknown'); // which one plays (AVPlay on the TV): says why aspect / subtitles behave as they do
  const isLive = params.type === 'live';
  let playlist = params.playlist;
  let index = params.index || 0;
  let live = params.live ? { ...params.live } : null;
  let title = params.title;
  let destroyed = false;
  let hideTimer = null;
  let saveTimer = null;
  let nextNotice = null; // the notice that offers the next episode (OK plays it now)
  let nextTimer = null; // the 10 second countdown
  let nextOffered = false; // once per episode
  let recoverNotice = null;
  let loadToken = 0;
  let providerId = null; // known once playback started, so saving on exit needs no await
  let aspect = 'fit';
  let streamUrl = ''; // the address being played (its hash finds the subtitles made for that file)
  let appliedFor = 0; // load token the aspect mode was last applied to
  // The tracks of a stream are looked at again for a while after it starts: some (HLS audio groups, DVB subtitles) are listed late.
  const TRACK_CHECK_MS = 5000;
  const TRACK_CHECK_FOR_MS = 60000;
  let trackCheckAt = 0;
  let trackCheckUntil = 0;
  let audioTrack = null; // fallback when the player cannot report the current track
  let audioPicked = false; // the audio of this stream was chosen (by the user, or the language of the app once)
  let focusMode = false; // the D-pad moves over the controls (progress pointer + buttons) instead of seeking
  let barFocus = false; // focus on the progress pointer (otherwise on a button)
  let focusIndex = 0;
  let lastStatus = '';
  let scrub = null; // seconds while the user drags / steps the progress bar, otherwise null
  let lastState = { position: 0, duration: 0 };
  let resumePaused = false; // paused when the app was hidden: paused again once it plays
  let lastPosition = null; // previous polled position, to spot jumps (a seek)
  let tipTimer = null;
  let timeFormat = 'auto'; // the clock format of the top bar, for the end time
  let scrubTimer = null;
  let liveEntry = null; // the channel / group playing (live)
  let liveProgramme = null; // the programme on, from the guide (live)
  let programmeTimer = null;
  let recentKeys = params.live && params.live.recentKeys ? Promise.resolve(params.live.recentKeys) : null;
  let categorySequence = null;
  let sequence = null; // Promise of the keys previous / next channel walk
  const neighborNames = new Map(); // key → name, for the tooltip of previous / next
  let creditsOffset = null; // series: the end credits start this many seconds before the end (set by the user), otherwise null
  let creditsKey = null; // Promise of the series key the credits point is saved under (the shared one when known)

  const titleEl = h('div', { class: 'player-title' });
  const statusEl = h('div', { class: 'player-status' });
  const nowEl = h('div', { class: 'player-now' });
  const timeEl = h('span', { class: 'player-time' });
  const buffer = h('div', { class: 'player-buffer' });
  const fill = h('div', { class: 'player-fill' });
  const creditsZone = h('div', { class: 'player-credits' }); // the end credits: the part of the bar after their start, darker
  const knob = h('div', { class: 'player-knob' });
  const tip = h('div', { class: 'player-tip' });
  const bar = h('div', { class: 'player-bar' }, buffer, fill, creditsZone, knob, tip);
  const seek = h('div', { class: 'player-seek' }, bar);
  const subtitleEl = h('div', { class: 'player-subtitle' });

  // Control buttons: transport at the bottom left (live: play / pause only), aspect ratio + subtitles at the bottom right. Every button
  // has its name as tooltip, above it (previous / next channel: the name of the channel it goes to).
  const buttonDefs = [
    // Series: previous / next episode on both sides of play / pause, shown only when there is one (the position is moved with the progress pointer).
    { id: 'prevEpisode', icon: 'previous', label: () => t('player.prevEpisode'), seriesOnly: true, hidden: true, run: () => stepEpisode(-1) },
    { id: 'back30', icon: 'backward', label: () => t('player.back30', { seconds: SEEK_LONG }), vodOnly: true, run: () => controller.seekBy(-SEEK_LONG) },
    { id: 'toggle', icon: 'pause', label: () => t('player.pause'), group: 'start', run: () => togglePause() },
    // Live: after a pause the channel goes on from where it stopped; this one, next to play / pause, goes back to now.
    { id: 'goLive', icon: 'goLive', label: () => t('player.goLive'), liveOnly: true, hidden: true, run: () => goLive() },
    { id: 'forward30', icon: 'forward', label: () => t('player.forward30', { seconds: SEEK_LONG }), vodOnly: true, run: () => controller.seekBy(SEEK_LONG) },
    { id: 'nextEpisode', icon: 'next', label: () => t('player.nextEpisode'), seriesOnly: true, hidden: true, run: () => stepEpisode(1) },
    { id: 'versions', icon: 'group', label: () => t('player.versions'), liveOnly: true, hidden: true, run: () => openVersions() }, // a group with several versions
    { id: 'network', icon: 'network', label: () => t('networks.open'), liveOnly: true, hidden: true, run: () => openNetwork() }, // a channel of a network
    { id: 'prevChannel', icon: 'previous', label: () => t('player.prevChannel'), liveOnly: true, tip: true, run: () => stepChannel(-1) },
    { id: 'nextChannel', icon: 'next', label: () => t('player.nextChannel'), liveOnly: true, tip: true, run: () => stepChannel(1) },
    { id: 'aspect', icon: 'aspect', label: () => t('player.aspect'), group: 'end', run: () => cycleAspect() },
    // Live channels: only when the stream carries subtitle tracks (DVB, teletext, WebVTT of an HLS stream), the provider gives no others.
    { id: 'subtitles', icon: 'subtitles', label: () => t('player.subtitles'), group: 'end', hidden: isLive, run: () => subtitles.open() },
    { id: 'audio', icon: 'audio', label: () => t('player.audio'), group: 'end', run: () => openAudio() },
    { id: 'fullscreen', icon: 'fullscreen', label: () => t('player.fullscreen'), group: 'end', run: () => toggleFullscreen() }, // desktop only: the window is not always full screen
    // Series with "play the next episode" on: the end credits start here (the pointer's position), for every episode; again = removed.
    { id: 'credits', icon: 'credits', label: () => t(creditsOffset ? 'player.credits.remove' : 'player.credits'), seriesOnly: true, hidden: true, group: 'end', run: () => toggleCredits() },
  ]
    .filter((def) => def.id !== 'fullscreen' || platform.toggleFullscreen)
    .filter((def) => !(isLive && def.vodOnly) && !(!isLive && def.liveOnly) && !(def.seriesOnly && params.type !== 'series') && !(isTrailer && (def.id === 'aspect' || def.id === 'subtitles' || def.id === 'audio')));
  buttonDefs.forEach((def) => {
    def.el = createPlayerButton({ icon: def.icon, label: def.label() }).el;
  });
  buttonDefs.forEach((def) => {
    if (def.hidden) def.el.style.display = 'none';
  });
  const buttonEl = (id) => (buttonDefs.find((d) => d.id === id) || {}).el;
  // Full-width progress bar, then one row: previous episode, back 30 s, play/pause, forward 30 s, next episode and the time on the left, aspect ratio and subtitles on the right.
  const row = h('div', { class: 'player-row' }, h('div', { class: 'player-group' }, buttonEl('prevEpisode'), buttonEl('back30'), buttonEl('toggle'), buttonEl('goLive'), buttonEl('forward30'), buttonEl('nextEpisode'), buttonEl('versions'), buttonEl('network'), buttonEl('prevChannel'), buttonEl('nextChannel'), timeEl), h('div', { class: 'player-group' }, buttonEl('aspect'), buttonEl('subtitles'), buttonEl('audio'), buttonEl('fullscreen'), buttonEl('credits')));
  // Back for the pointer (a finger, a mouse): before the title, shown only in pointer mode (the remote has its own Back key).
  const backEl = setTip(h('button', { class: 'player-back', type: 'button', 'aria-label': t('common.back') }, iconNode('back')), t('common.back'), 'down');
  const top = h('div', { class: 'player-top' }, h('div', { class: 'player-heading' }, backEl, h('div', { class: 'player-heading-text' }, titleEl, nowEl)));
  const controls = h('div', { class: 'player-controls' }, ...(isLive ? [] : [seek]), row);
  const el = h('section', { class: 'player' }, top, controls, statusEl, subtitleEl);

  const current = () => playlist[index];
  const episodeKey = () => (params.type === 'series' && current().season !== undefined ? `s${current().season}e${current().number}` : null);

  /** The full-screen button shows the opposite of the window's state (F11 or the window may have changed it). */
  function paintFullscreen(on) {
    const def = buttonDefs.find((d) => d.id === 'fullscreen');
    const name = on ? 'fullscreenExit' : 'fullscreen';
    if (!def || def.icon === name) return;
    def.icon = name;
    setPlayerButtonIcon(def.el, name);
    setPlayerButtonLabel(def.el, t(on ? 'player.fullscreen.exit' : 'player.fullscreen'));
  }
  function syncFullscreen() {
    if (platform.toggleFullscreen) platform.isFullscreen().then(paintFullscreen).catch(() => undefined);
  }
  async function toggleFullscreen() {
    paintFullscreen(Boolean(await platform.toggleFullscreen()));
  }

  /** The subtitle line sits above the progress bar and the buttons while they are shown, back at the bottom when they fade out. */
  const CONTROLS_PAD_TOP = 96; // the shaded space above the bar (`.player-controls` padding)
  const SUBTITLE_BOTTOM = 56; // `.player-subtitle` bottom in the stylesheet
  function placeSubtitle() {
    const shown = controls.classList.contains('visible');
    // Moved with a transform (no layout of the page while the video plays), as far as the old `bottom` would have put it.
    const lift = shown ? Math.max(0, controls.offsetHeight - CONTROLS_PAD_TOP) + 24 - SUBTITLE_BOTTOM : 0;
    subtitleEl.style.transform = lift ? `translateY(${-lift}px)` : '';
  }

  function showControls() {
    if (!controls.classList.contains('visible')) syncFullscreen();
    controls.classList.add('visible');
    top.classList.add('visible');
    placeSubtitle();
    clearTimeout(hideTimer);
    // Without a key press for a few seconds everything fades out, the button focus included.
    hideTimer = setTimeout(hideControls, CONTROLS_MS);
  }

  function hideControls() {
    clearTimeout(hideTimer);
    focusMode = false;
    barFocus = false;
    if (scrub !== null) endScrub(false);
    paintFocus();
    controls.classList.remove('visible');
    top.classList.remove('visible');
    placeSubtitle();
  }

  /** " · termina alle 23:34": when it would end if it keeps playing from `position` (the clock format of the top bar). */
  function endsAtText(position, duration) {
    if (!(duration > 0)) return '';
    // A series with its end credits point: the episode "ends" where the credits start (the next one is offered from there).
    const credits = params.type === 'series' ? creditsStart(duration) : null;
    const end = new Date(Date.now() + Math.max(0, (credits !== null && position < credits ? credits : duration) - position) * 1000);
    return ` · ${t('player.endsAt', { time: formatClockTime(end, timeFormat, i18n.getLocale()) })}`;
  }

  /** " · termina alle 23:30" after LIVE: the end of the programme on (nothing when the guide does not know it). */
  function liveEndText() {
    const p = liveProgramme;
    if (!p || !(p.stop > Date.now()) || p.start > Date.now()) return '';
    return ` · ${t('player.endsAt', { time: formatClockTime(new Date(p.stop), timeFormat, i18n.getLocale()) })}`;
  }

  /** Reads the programme on (title on top, end after LIVE) and reads it again when it ends. */
  function loadProgramme(token) {
    clearTimeout(programmeTimer);
    liveProgramme = null;
    if (!ctx.epg || !params.epgChannelId) return;
    ctx.epg
      .nowNext(params.epgChannelId)
      .then((n) => {
        if (destroyed || token !== loadToken) return;
        liveProgramme = n && n.now ? n.now : null;
        nowEl.textContent = liveProgramme ? liveProgramme.title : '';
        drawProgress(lastState.position, lastState.duration);
        const next = liveProgramme ? liveProgramme.stop : n && n.next ? n.next.start : null;
        if (next) programmeTimer = setTimeout(() => loadProgramme(token), Math.max(1000, next - Date.now() + 1000));
      })
      .catch(() => {});
  }

  function drawProgress(position, duration, bufferedEnd = null) {
    const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
    const bufferPct = duration > 0 && bufferedEnd !== null ? Math.min(100, Math.max(pct, (bufferedEnd / duration) * 100)) : 0;
    buffer.style.width = `${bufferPct}%`;
    fill.style.width = `${pct}%`;
    knob.style.left = `${pct}%`;
    tip.style.left = `${pct}%`;
    tip.textContent = formatClock(position);
    const creditsAt = creditsStart(duration);
    creditsZone.style.display = creditsAt === null ? 'none' : '';
    if (creditsAt !== null) creditsZone.style.left = `${(creditsAt / duration) * 100}%`;
    timeEl.textContent = isLive ? `${t('player.live')}${liveEndText()}` : `${formatClock(position)} / ${formatClock(duration)}${endsAtText(position, duration)}`;
  }

  /** The minute the picture now starts from, shown above the knob for a moment after a jump. */
  function flashTip() {
    tip.classList.add('visible');
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => tip.classList.remove('visible'), 2500);
  }

  function setScrub(seconds) {
    scrub = scrubTarget(seconds, 0, lastState.duration);
    seek.classList.add('scrubbing');
    tip.classList.add('visible');
    drawProgress(scrub, lastState.duration, lastState.bufferedEnd);
  }

  function endScrub(commit) {
    clearTimeout(scrubTimer);
    const target = scrub;
    scrub = null;
    seek.classList.remove('scrubbing');
    tip.classList.remove('visible');
    if (commit && target !== null) controller.seekTo(target);
    drawProgress(commit && target !== null ? target : lastState.position, lastState.duration);
  }

  /** Left / right on the progress pointer: move the target position (applied with OK). */
  function stepScrub(delta) {
    if (!(lastState.duration > 0)) return;
    setScrub(scrubTarget(scrub === null ? lastState.position : scrub, delta, lastState.duration));
    // OK applies at once; otherwise the position is applied by itself when the pointer stops moving.
    clearTimeout(scrubTimer);
    scrubTimer = setTimeout(() => {
      if (!destroyed && scrub !== null) endScrub(true);
    }, SCRUB_CONFIRM_MS);
  }

  /** Left / right with the controls hidden: the focus on the progress pointer and the first step, with the same wait. */
  function scrubFromHidden(delta) {
    focusBar();
    stepScrub(delta);
  }

  // Pointer (Smart Remote / mouse): click or drag on the bar.
  const pointerPosition = (event) => {
    const rect = bar.getBoundingClientRect();
    return positionFromPointer(event.clientX, rect.left, rect.width, lastState.duration);
  };
  // Pointer events: the mouse, a finger and the Magic Remote alike.
  seek.addEventListener('pointerdown', (event) => {
    if (!(lastState.duration > 0)) return;
    event.preventDefault();
    // The moves of this pointer stay with the bar (a finger that leaves it keeps dragging); `touch-action: none` in the stylesheet keeps
    // the browser from taking a drag for a scroll and cancelling it.
    if (seek.setPointerCapture && event.pointerId !== undefined) {
      try {
        seek.setPointerCapture(event.pointerId);
      } catch {
        /* not capturable: the document listeners below still follow it */
      }
    }
    setScrub(pointerPosition(event));
    showControls();
    const move = (e) => {
      setScrub(pointerPosition(e));
      showControls();
    };
    const done = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
    };
    const up = (e) => {
      done();
      setScrub(pointerPosition(e));
      endScrub(true);
    };
    // A cancelled drag has no position (its x reads 0: the video would start again from the beginning): the last one of the drag is kept.
    const cancel = () => {
      done();
      endScrub(true);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
  });
  seek.addEventListener('click', (event) => event.preventDefault()); // the drag above did it: no other click handling

  // Mouse, touch: moving over the player shows the controls; the button under the pointer gets the focus, a click runs it; a click (tap)
  // elsewhere shows the controls, or hides them when they are shown.
  const pointerOn = () => typeof document !== 'undefined' && document.body.classList.contains('pointer-mode');
  const focusButton = (def) => {
    focusMode = true;
    barFocus = false;
    focusIndex = Math.max(0, shown().indexOf(def));
    paintFocus();
    showControls();
  };
  buttonDefs.forEach((def) => {
    def.el.addEventListener('mouseenter', () => {
      if (pointerOn()) focusButton(def);
    });
    def.el.addEventListener('click', (event) => {
      event.preventDefault();
      focusButton(def);
      def.run();
    });
  });
  backEl.addEventListener('click', (event) => {
    event.preventDefault();
    if (focusMode) exitFocus(); // (otherwise Back would only leave the buttons)
    if (ctx.back) ctx.back();
  });
  // Only a mouse (or the Magic Remote) moving shows the controls: a tap sends a mouse move too, just before its click, which would show
  // them and let the click hide them at once.
  el.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    if (pointerOn()) showControls();
  });
  // A tap (or a click) where there is no button: the controls show, or hide when they are shown. Hidden controls are not touchable
  // (`pointer-events: none`), so the first tap on the bar or a button only shows them.
  el.addEventListener('click', (event) => {
    if (event.defaultPrevented || (event.target.closest && event.target.closest('.player-btn, .player-seek, .player-back'))) return;
    if (controls.classList.contains('visible')) hideControls();
    else showControls();
  });

  const shown = () => buttonDefs.filter((d) => !d.hidden);
  function setVisible(id, visible) {
    const def = buttonDefs.find((d) => d.id === id);
    if (!def || def.hidden === !visible) return;
    const focusedDef = shown()[focusIndex];
    def.hidden = !visible;
    def.el.style.display = visible ? '' : 'none';
    const at = shown().indexOf(focusedDef);
    focusIndex = at >= 0 ? at : Math.min(focusIndex, shown().length - 1);
    paintFocus();
  }

  function paintFocus() {
    const list = shown();
    buttonDefs.forEach((def) => {
      const on = focusMode && !barFocus && list[focusIndex] === def;
      def.el.classList.toggle('focused', on);
      if (def.tip && on) fillTip(def);
    });
    seek.classList.toggle('focused', focusMode && barFocus);
  }

  /** The tooltip of previous / next channel: the name of the channel it goes to (its name until that is known). */
  async function fillTip(def) {
    if (def.id === 'credits') return;
    const key = await neighbor(def.id === 'prevChannel' ? -1 : 1);
    if (destroyed || !key) return;
    if (!neighborNames.has(key)) {
      const { db } = await ctx.active.get();
      const entry = await getEntry(db, key).catch(() => null);
      neighborNames.set(key, entry ? entry.name : '');
    }
    setPlayerButtonLabel(def.el, def.label(), neighborNames.get(key));
  }

  /** Play / pause; a live channel goes on from where it was paused, behind live: "Back to live" shows next to it until used. */
  function togglePause() {
    resumePaused = false;
    if (isLive && lastState.status === 'playing') setVisible('goLive', true);
    controller.togglePause();
  }

  /** A live channel behind live (it was paused) back to now: the stream is opened again. */
  function goLive() {
    focusIndex = startIndex();
    play(index);
  }

  /** Position of play / pause among the buttons (the first button for live channels). */
  const startIndex = () => Math.max(0, shown().findIndex((d) => d.id === 'toggle'));

  /** Controls get the focus on play / pause. */
  function enterFocus() {
    focusMode = true;
    barFocus = false;
    focusIndex = startIndex();
    paintFocus();
    showControls();
  }

  /** Up from the player (or from the buttons): the focus goes to the progress pointer. */
  function focusBar() {
    if (isLive) return;
    if (!focusMode) focusIndex = startIndex();
    focusMode = true;
    barFocus = true;
    paintFocus();
    showControls();
  }

  function exitFocus() {
    if (scrub !== null) endScrub(false);
    focusMode = false;
    barFocus = false;
    paintFocus();
    showControls();
  }

  /** Subtitle text delivered by the engine: shown by the app for the time the engine gives. */
  // The subtitles: the line on screen and the list of the Subtitles button (player/subtitles.js).
  const subtitles = createPlayerSubtitles({
    ctx,
    engine,
    params,
    isLive,
    isTrailer,
    subtitleEl,
    current,
    showControls,
    loadToken: () => loadToken,
    isDestroyed: () => destroyed,
    streamUrl: () => streamUrl,
  });

  function cycleAspect() {
    aspect = nextAspect(engine.aspectModes || ASPECT_MODES, aspect);
    const applied = engine.setAspect ? engine.setAspect(aspect) : false;
    const text = `${t('player.aspect')}: ${t(`player.aspect.${aspect}`)}`;
    // The engine refused the mode (AVPlay throws): said, instead of a notice that suggests it changed.
    if (applied === false) ctx.notices.warning(`${text} — ${t('player.aspect.failed')}`, { scope: 'playback', key: 'aspect' });
    else ctx.notices.info(text, { scope: 'playback', key: 'aspect' });
  }

  /**
   * The tracks of the stream playing: with two or more, the language of the app is chosen once when
   * the file has it and plays another. Live subtitles show with one or more. Checked every TRACK_CHECK_MS for a while.
   */
  async function checkTracks() {
    const token = loadToken;
    trackCheckAt = Date.now() + TRACK_CHECK_MS;
    try {
      const tracks = engine.getAudioTracks ? engine.getAudioTracks() : [];
      if (isLive) setVisible('subtitles', Boolean(engine.getSubtitleTracks && engine.getSubtitleTracks().length));
      const selection = params.audioSelection;
      const exactSource = selection && selection.streamId === current().id && selection.ext === (current().ext || '');
      if (exactSource && !audioPicked) {
        const target = resolveAudioSelection(tracks, selection);
        if (target && target.current) {
          audioPicked = true;
          audioTrack = target.index;
        } else if (target && engine.setAudioTrack) {
          await engine.setAudioTrack(target.index);
          if (destroyed || token !== loadToken) return;
          // Native selection may complete asynchronously. Confirm it on the next track event/poll.
          const confirmed = engine.getAudioTracks().find((track) => track.index === target.index && track.current);
          if (confirmed) {
            audioPicked = true;
            audioTrack = target.index;
          }
        }
        if (!audioPicked && Date.now() >= trackCheckUntil) {
          audioPicked = true;
          ctx.notices.warning(t('player.audio.failed'), { scope: 'playback', key: 'track' });
        }
        return;
      }
      if (tracks.length > 1 && !audioPicked) {
        audioPicked = true;
        const pick = preferredAudioTrack(params.audioLanguage ? tracks.map((track) => ({ ...track, language: audioLanguage(track) })) : tracks, params.audioLanguage || i18n.getLocale());
        if (pick !== null && engine.setAudioTrack) {
          const applied = await engine.setAudioTrack(pick);
          if (destroyed || token !== loadToken) return;
          if (applied === false) return;
          audioTrack = pick;
          log.info('Audio track in the language of the app', pick);
        }
      }
    } catch (err) {
      log.warn('Track check failed', err && err.message);
      if (params.audioSelection && !audioPicked && Date.now() >= trackCheckUntil) {
        audioPicked = true;
        ctx.notices.warning(t('player.audio.failed'), { scope: 'playback', key: 'track' });
      }
    }
  }

  async function openAudio() {
    const token = loadToken;
    let tracks;
    try {
      tracks = engine.getAudioTracks ? engine.getAudioTracks() : [];
    } catch {
      tracks = [];
    }
    if (!tracks.length) {
      ctx.notices.warning(t('player.audio.none'), { scope: 'playback', key: 'track' });
      return;
    }
    const now = tracks.find((track) => track.current) || tracks.find((track) => track.index === audioTrack) || tracks[0];
    const options = tracks.map((track, i) => ({ label: audioLabel(track, i + 1, t('player.audio.track')), value: track.index }));
    const value = await ctx.dialogs.choose({ title: t('player.audio'), options, selected: now.index });
    if (value === null || destroyed || token !== loadToken) return;
    audioPicked = true;
    showControls();
    const chosen = options.find((o) => o.value === value);
    // Let the dialog close before asking the native player to switch tracks.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (destroyed || token !== loadToken) return;
    try {
      if (!engine.setAudioTrack || (await engine.setAudioTrack(value)) === false) throw new Error('Audio selection failed');
      if (destroyed || token !== loadToken) return;
      audioTrack = value;
      ctx.notices.info(`${t('player.audio')}: ${chosen ? chosen.label : ''}`, { scope: 'playback', key: 'track' });
    } catch (err) {
      if (destroyed || token !== loadToken) return;
      log.warn('Audio selection failed', err && err.message);
      ctx.notices.warning(t('player.audio.failed'), { scope: 'playback', key: 'track' });
    }
  }

  function render(state) {
    if (destroyed) return;
    lastState = state;
    if (scrub === null) {
      drawProgress(state.position, state.duration, state.bufferedEnd);
      if (!isLive && lastPosition !== null && Math.abs(state.position - lastPosition) > 3) {
        showControls();
        flashTip();
      }
    }
    lastPosition = state.position;
    let status = '';
    if (state.status === 'loading') status = t('player.loading');
    else if (state.status === 'paused') status = t('player.paused');
    else if (state.buffering > 0 && state.buffering < 100) status = t('player.buffering', { percent: state.buffering });
    statusEl.textContent = status;
    statusEl.classList.toggle('visible', Boolean(status));
    const toggle = buttonDefs.find((d) => d.id === 'toggle');
    if (toggle) {
      const name = state.status === 'paused' ? 'play' : 'pause';
      if (toggle.icon !== name) {
        toggle.icon = name;
        setPlayerButtonIcon(toggle.el, name);
        setPlayerButtonLabel(toggle.el, name === 'play' ? t('detail.play') : t('player.pause'));
      }
    }
    if (state.status === 'playing' && appliedFor !== loadToken) {
      appliedFor = loadToken;
      if (isLive && ctx.watch && ctx.watch.save && providerId) {
        const entryKey = `live:i${current().id}`;
        ctx.watch.save({ key: watchKey(providerId, entryKey), providerId, entryKey, type: 'live', title, icon: params.icon || '', position: 0, duration: 0 })
          .catch((err) => log.warn('Saving channel history failed', err && err.message));
      }
      if (engine.setAspect && aspect !== 'fit') engine.setAspect(aspect);
      trackCheckUntil = Date.now() + TRACK_CHECK_FOR_MS;
      checkTracks();
      if (resumePaused) {
        // Back in the app after it was hidden while paused: paused again on the first picture.
        resumePaused = false;
        controller.togglePause();
      }
    }
    if (state.status === 'playing' && Date.now() >= trackCheckAt && (Date.now() < trackCheckUntil || (params.audioSelection && params.audioSelection.streamId === current().id && !audioPicked))) checkTracks();
    if ((state.status === 'paused' || state.status === 'error' || state.status === 'recovering') && state.status !== lastStatus) showControls();
    if (state.status === 'error' && lastStatus !== 'error') showPlayerError(`${t('error.PLAYER')} ${state.error || ''}`.trim());
    else if (state.status === 'playing') closePlayerError();
    if (state.status === 'recovering') showRecovery(t('player.recovering', { attempt: state.attempt, attempts: state.attempts }));
    else closeRecovery();
    offerNext(state);
    if (state.status === 'paused' && lastStatus !== 'paused') saveProgress(true);
    lastStatus = state.status;
    if (state.status === 'ended') onEnded();
  }

  async function saveProgress(force = false) {
    if (isLive) return;
    const state = controller.getState();
    if (!providerId || !(state.duration > 0) || (!force && state.status !== 'playing')) return;
    try {
      const saved = await ctx.watch.save({
        key: watchKey(providerId, params.entryKey, episodeKey()),
        providerId,
        entryKey: params.entryKey,
        episodeKey: episodeKey(),
        type: params.type,
        title,
        episodeTitle: current().title || '',
        icon: params.icon || '',
        position: state.status === 'ended' ? state.duration : state.position,
        duration: state.duration,
      });
      // Pausing or closing tells Trakt the point reached (it keeps it as playback progress).
      if (force && saved && !saved.watched && ctx.watch.reportProgress) ctx.watch.reportProgress(saved);
    } catch (err) {
      log.warn('Saving progress failed', err && err.message);
    }
  }

  /**
   * Another app in front (or the TV's home): the video stops and its position is saved; back in the app it starts again, a movie or an
   * episode from where it was, a live channel live. The TV's player does not resume by itself after the app was hidden.
   */
  let hiddenAt = null;
  function onVisibility() {
    if (destroyed || isTrailer) return;
    if (document.hidden) {
      if (hiddenAt !== null) return;
      hiddenAt = Date.now();
      resumePaused = lastState.status === 'paused';
      log.info(`App hidden: playback stopped${resumePaused ? ' (it was paused)' : ''}`);
      saveProgress(true).finally(() => {
        if (hiddenAt !== null && !destroyed) controller.stop();
      });
      return;
    }
    if (hiddenAt === null) return;
    log.info(`App visible again after ${Math.round((Date.now() - hiddenAt) / 1000)} s: playback started again${resumePaused ? ', paused' : ''}`);
    hiddenAt = null;
    play(index);
  }

  async function play(nextIndex = index) {
    index = nextIndex;
    const token = (loadToken += 1);
    closeNextNotice();
    nextOffered = false;
    subtitles.reset();
    audioTrack = null;
    audioPicked = false;
    trackCheckUntil = 0;
    setVisible('goLive', false); // opened again: live
    titleEl.textContent = [title, current().title].filter(Boolean).join(' · ');
    nowEl.textContent = '';
    liveProgramme = null;
    clearTimeout(programmeTimer);
    showControls();
    if (isTrailer) {
      controller.load(youtubeStreamUrl(params.trailer.videoId), { bufferSeconds: 0 });
      return;
    }
    try {
      const { client, provider } = await ctx.active.get();
      let startAt = 0;
      providerId = provider.id;
      if (isLive && !recentKeys) recentKeys = recentChannelKeys(ctx.watch, providerId).catch(() => []);
      if (!isLive) {
        const record = await ctx.watch.get(watchKey(providerId, params.entryKey, episodeKey()));
        if (record && !params.restart && shouldResume(record.position, record.duration)) startAt = record.position;
      }
      if (destroyed || token !== loadToken) return;
      const { bufferSeconds, timeFormat: clockFormat, autoplayNext } = await ctx.settings.get();
      if (destroyed || token !== loadToken) return;
      timeFormat = clockFormat || 'auto';
      updateSeriesButtons(autoplayNext).catch(() => undefined);
      streamUrl = client.streamUrl(params.type, current().id, current().ext);
      controller.load(streamUrl, { startAt, bufferSeconds, onSubtitle: subtitles.show });
      if (isLive) loadProgramme(token);
    } catch (err) {
      log.warn('Player start failed', err && err.message);
      if (destroyed || token !== loadToken) return;
      const error = toAppError(err);
      showPlayerError(t(error.code === ErrorCode.UNKNOWN ? 'error.PLAYER' : error.i18nKey));
    }
  }

  /** The playback error stays on screen (a notice that does not time out) until the player is closed or the video plays. */
  let errorNotice = null;
  function showPlayerError(message) {
    closePlayerError();
    errorNotice = ctx.notices.error(message, { scope: 'playback', key: 'player-error', permanent: true });
  }
  function closePlayerError() {
    if (errorNotice !== null) ctx.notices.close(errorNotice);
    errorNotice = null;
  }

  /** Another try after a playback problem: a notice (replaced at every attempt), not a text over the video. */
  function showRecovery(message) {
    if (recoverNotice !== null) ctx.notices.close(recoverNotice);
    recoverNotice = ctx.notices.warning(message, { scope: 'playback', key: 'player-recovery', permanent: true });
  }
  function closeRecovery() {
    if (recoverNotice !== null) ctx.notices.close(recoverNotice);
    recoverNotice = null;
  }

  function closeNextNotice() {
    clearInterval(nextTimer);
    nextTimer = null;
    if (nextNotice !== null) ctx.notices.close(nextNotice);
    nextNotice = null;
  }

  /** The next episode is offered NEXT_OFFER_S before the end (or from the end credits point): OK plays it now. */
  function offerNext(state) {
    if (isLive || isTrailer || nextOffered || state.status !== 'playing' || !(state.duration > NEXT_MIN_DURATION_S)) return;
    // From the start of the end credits when the user set it for the series, otherwise the countdown's length before the end.
    const creditsAt = creditsStart(state.duration);
    if (creditsAt !== null ? state.position < creditsAt : state.duration - state.position > NEXT_OFFER_S) return;
    const next = neighborEpisode(playlist, index, 1);
    if (!next) return;
    nextOffered = true;
    const episodeToken = loadToken;
    // With "play the next episode" off nothing is shown: the episode just ends.
    ctx.settings.get().then((s) => {
      if (!s.autoplayNext || destroyed || nextNotice !== null || episodeToken !== loadToken) return;
      nextNotice = ctx.notices.info(t('player.next', { seconds: NEXT_COUNTDOWN_S }), { scope: 'playback', key: 'player-next', sticky: true });
      const shown = nextNotice;
      // Always a 10 second countdown from when the notice appears; at zero the next episode starts.
      let left = NEXT_COUNTDOWN_S;
      nextTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) play(next.index);
        else ctx.notices.update(shown, t('player.next', { seconds: left }));
      }, 1000);
    });
  }

  function onEnded() {
    if (isTrailer) {
      ctx.router.back();
      return;
    }
    saveProgress(true);
    const next = neighborEpisode(playlist, index, 1);
    if (isLive || !next) return;
    ctx.settings.get().then((s) => {
      if (s.autoplayNext && !destroyed) play(next.index);
    });
  }

  /** Plays another channel / group (or another version of this one, `memberId`): title, guide and buttons follow. */
  function switchTo(entry, memberId = null) {
    liveEntry = entry;
    if (params.onChannelChange) params.onChannelChange(entry, live ? { ...live } : null);
    title = entry.name;
    params.entryKey = entry.key;
    params.icon = entry.icon;
    params.epgChannelId = entry.epgChannelId;
    playlist = [{ id: memberId || entry.defaultId, ext: '', title: '' }];
    index = 0;
    updateLiveButtons();
    play(0);
  }

  /** Versions and network buttons for the channel playing; the tooltips are worked out again. */
  function updateLiveButtons() {
    setVisible('versions', Boolean(liveEntry && liveEntry.isGroup && (liveEntry.members || []).length > 1));
    setVisible('network', Boolean(liveEntry && liveEntry.networkKey));
    buttonDefs.forEach((def) => {
      if (def.tip) setPlayerButtonLabel(def.el, def.label());
    });
    paintFocus();
  }

  /** The key `delta` channels away in "show all" (the list is read once per player). */
  async function neighbor(delta) {
    if (!liveEntry) return null;
    if (!sequence) sequence = Promise.all([ctx.active.get(), ctx.settings.get()]).then(async ([{ db, provider }, prefs]) => {
      if (!recentKeys) recentKeys = recentChannelKeys(ctx.watch, provider.id).catch(() => []);
      return liveSequence(db, prefs.liveChannelSort || 'newest', null, await recentKeys);
    }).catch(() => []);
    return neighborKey(await sequence, liveEntry.key, delta, liveEntry.groupKey || null);
  }

  /** A kids profile never plays adult channels (no PIN can open them): they are skipped. */
  const blockedForKids = (entry) => Boolean(entry && ctx.profile && ctx.profile.kids && ctx.parental && ctx.parental.isAdult(entry));

  async function stepChannel(delta) {
    let key = await neighbor(delta);
    const { db } = await ctx.active.get();
    for (let hops = 0; key && hops < 50 && !destroyed; hops += 1) {
      const entry = await getEntry(db, key).catch(() => null);
      if (entry && !blockedForKids(entry)) {
        switchTo(entry);
        return;
      }
      key = neighborKey(await sequence, key, delta, null);
    }
  }

  /** "Versions": the streams of the group playing; the chosen one plays. */
  async function openVersions() {
    if (!liveEntry || !liveEntry.isGroup) return;
    const names = sourceNames(await ctx.active.get().catch(() => null)); // the provider of each version, with several active
    const options = liveEntry.members.map((m) => ({ label: streamLabel(m, names), value: m.id }));
    const value = await ctx.dialogs.choose({ title: t('player.versions'), options, selected: current().id });
    if (value === null || destroyed || value === current().id) return;
    switchTo(liveEntry, value);
  }

  /** The channels of the network of the one playing (dialog titled with the network's name); the chosen one plays. */
  async function openNetwork() {
    if (!liveEntry || !liveEntry.networkKey) return;
    const { db } = await ctx.active.get();
    const network = await getEntry(db, liveEntry.networkKey).catch(() => null);
    if (!network || destroyed) return;
    const members = (await Promise.all((network.memberKeys || []).map((key) => getEntry(db, key).catch(() => null)))).filter(Boolean);
    const playing = members.find((m) => m.key === liveEntry.key || m.key === liveEntry.groupKey);
    const value = await ctx.dialogs.choose({ title: network.name, options: members.map((m) => ({ label: m.name, value: m.key })), selected: playing ? playing.key : null });
    if (value === null || destroyed || (playing && value === playing.key)) return;
    const entry = members.find((m) => m.key === value);
    if (entry) switchTo(entry);
  }

  /** Channel +/-: in the category the player was opened from, otherwise over "show all" like previous / next. */
  async function changeChannel(delta) {
    if (!live) {
      await stepChannel(delta);
      return;
    }
    const { db } = await ctx.active.get();
    if (!categorySequence) categorySequence = ctx.settings.get().then(async (prefs) => liveSequence(db, prefs.liveChannelSort || 'newest', live.categoryId === LIVE_ALL ? null : live.categoryId, await recentKeys || []));
    const key = (await categorySequence)[Math.max(0, live.offset + delta)];
    const entry = key ? await getEntry(db, key) : null;
    if (!entry || destroyed) return;
    live.offset = Math.max(0, live.offset + delta);
    if (blockedForKids(entry)) {
      changeChannel(delta); // the next one
      return;
    }
    switchTo(entry);
  }

  /** Start of the end credits in an episode of `duration` seconds, or null (not set, or the episode is shorter than that). */
  function creditsStart(duration) {
    if (!creditsOffset || !(duration > creditsOffset)) return null;
    return duration - creditsOffset;
  }

  /** The key of the series for the credits point: the one shared between providers when the provider row has a TMDB id. */
  function seriesKey() {
    if (!creditsKey) {
      creditsKey = ctx.active
        .get()
        .then((current) => (current ? portableKeyFor(current.db, params.entryKey) : null))
        .then((key) => key || params.entryKey)
        .catch(() => params.entryKey);
    }
    return creditsKey;
  }

  /** Series buttons for the episode playing: previous / next when they exist; the credits button with "play the next episode" on. */
  async function updateSeriesButtons(autoplayNext) {
    if (params.type !== 'series' || isTrailer) return;
    setVisible('prevEpisode', Boolean(neighborEpisode(playlist, index, -1)));
    setVisible('nextEpisode', Boolean(neighborEpisode(playlist, index, 1)));
    if (ctx.credits && providerId && creditsOffset === null) creditsOffset = await ctx.credits.get(providerId, await seriesKey()).catch(() => null);
    setVisible('credits', Boolean(autoplayNext && ctx.credits));
    paintCredits();
  }

  function paintCredits() {
    const def = buttonDefs.find((d) => d.id === 'credits');
    if (def) {
      setPlayerButtonLabel(def.el, def.label());
      def.el.classList.toggle('active', Boolean(creditsOffset));
    }
    drawProgress(scrub === null ? lastState.position : scrub, lastState.duration, lastState.bufferedEnd);
  }

  /** Sets the start of the end credits at the pointer's position (for every episode of the series), or removes it. */
  async function toggleCredits() {
    if (!ctx.credits || !providerId) return;
    const key = await seriesKey();
    if (creditsOffset) {
      creditsOffset = null;
      await ctx.credits.remove(providerId, key).catch((err) => log.warn('Credits point not removed', err && err.message));
      ctx.notices.info(t('player.credits.removed'), { scope: 'playback', key: 'credits' });
    } else {
      const { duration } = lastState;
      const position = scrub === null ? lastState.position : scrub;
      if (!(duration > 0) || !(duration - position >= 1)) return;
      creditsOffset = Math.round(duration - position);
      await ctx.credits.set(providerId, key, creditsOffset).catch((err) => log.warn('Credits point not saved', err && err.message));
      ctx.notices.success(t('player.credits.set', { time: formatClock(creditsOffset) }), { scope: 'playback', key: 'credits' });
    }
    nextOffered = false; // the next episode is offered again from the new point
    paintCredits();
  }

  function stepEpisode(delta) {
    const next = neighborEpisode(playlist, index, delta);
    if (next) play(next.index);
  }

  const handlers = {
    [Action.ENTER]: () => {
      if (nextNotice !== null) play(neighborEpisode(playlist, index, 1).index);
      else if (['error', 'recovering'].includes(controller.getState().status)) play(index);
      else if (isLive) enterFocus();
      else togglePause();
    },
    [Action.PLAY]: () => controller.getState().status === 'paused' && togglePause(),
    [Action.PAUSE]: () => controller.getState().status === 'playing' && togglePause(),
    [Action.PLAY_PAUSE]: () => togglePause(),
    // Live: the arrows bring the controls with the focus on the first button on the left; only CH+ / CH- change channel.
    // On demand: the arrows bring the progress pointer and move it, applied once it stops (as on the pointer): never a jump at once.
    [Action.LEFT]: () => (isLive ? enterFocus() : scrubFromHidden(-SCRUB_STEP)),
    [Action.RIGHT]: () => (isLive ? enterFocus() : scrubFromHidden(SCRUB_STEP)),
    [Action.REWIND]: () => controller.seekBy(-SEEK_LONG),
    [Action.FAST_FORWARD]: () => controller.seekBy(SEEK_LONG),
    [Action.UP]: () => (isLive ? enterFocus() : focusBar()),
    [Action.DOWN]: () => enterFocus(),
    [Action.CHANNEL_UP]: () => (isLive ? changeChannel(1) : stepEpisode(1)),
    [Action.CHANNEL_DOWN]: () => (isLive ? changeChannel(-1) : stepEpisode(-1)),
    [Action.STOP]: () => ctx.router.back(),
  };

  // Same keys while the controls have the focus: left/right walk over the buttons (or move the pointer),
  // OK presses, Up goes to the progress pointer, Down comes back to the buttons.
  const controlHandlers = {
    [Action.LEFT]: () => {
      if (barFocus) {
        stepScrub(-SCRUB_STEP);
        return;
      }
      focusIndex = Math.max(0, focusIndex - 1);
      paintFocus();
    },
    [Action.RIGHT]: () => {
      if (barFocus) {
        stepScrub(SCRUB_STEP);
        return;
      }
      focusIndex = Math.min(shown().length - 1, focusIndex + 1);
      paintFocus();
    },
    [Action.ENTER]: () => {
      if (!barFocus) shown()[focusIndex].run();
      else if (scrub !== null) endScrub(true);
      else togglePause();
    },
    [Action.UP]: () => {
      if (barFocus) return;
      if (isLive) exitFocus();
      else focusBar();
    },
    [Action.DOWN]: () => {
      if (!barFocus) return;
      if (scrub !== null) endScrub(false);
      barFocus = false;
      paintFocus();
    },
  };

  return {
    el,
    setViewport(rect) {
      if (!engine.setDisplayRect) return false;
      engine.setDisplayRect(rect || { x: 0, y: 0, width: 1920, height: 1080 });
      return true;
    },
    /** Called by main.js before the focus manager: the player owns every key except Back. */
    onAction(action) {
      if (ctx.dialogs && ctx.dialogs.isOpen()) return false; // an open list (subtitles) takes the keys
      const handler = (focusMode && controlHandlers[action]) || handlers[action];
      if (!handler) return false;
      showControls();
      handler();
      return true;
    },
    /** Back first leaves the controls; a second Back leaves the player. */
    onBack() {
      if (!focusMode) return false;
      exitFocus();
      return true;
    },
    mount() {
      ctx.catalog.pause();
      document.addEventListener('visibilitychange', onVisibility);
      controller.onChange(render);
      saveTimer = setInterval(() => saveProgress(), SAVE_EVERY_MS);
      play(index);
      if (isLive && params.entryKey) {
        ctx.active
          .get()
          .then((active) => getEntry(active.db, params.entryKey))
          .then((entry) => {
            if (!entry || destroyed) return;
            liveEntry = entry;
            updateLiveButtons();
          })
          .catch((err) => log.warn('Player entry failed', err && err.message));
      }
    },
    destroy() {
      destroyed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      closePlayerError();
      closeRecovery();
      closeNextNotice();
      clearTimeout(hideTimer);
      clearTimeout(scrubTimer);
      subtitles.stop();
      clearTimeout(programmeTimer);
      clearInterval(saveTimer);
      saveProgress(true);
      controller.stop();
      ctx.catalog.resume();
    },
  };
}
