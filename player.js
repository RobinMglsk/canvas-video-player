'use strict';
// Canvas video player: MP4Box demuxes, WebCodecs decodes, frames are painted on a <canvas>,
// audio goes through Web Audio. The audio clock drives presentation. No <video> element.

const $ = (id) => document.getElementById(id);
const canvas = $('screen');
const g2d = canvas.getContext('2d', { alpha: false });
const ui = {
  splash: $('splash'), error: $('error'), controls: $('controls'), seek: $('seek'), play: $('play'),
  cur: $('cur'), rem: $('rem'), title: $('title'), mute: $('mute'), vol: $('vol'), fs: $('fs'), spinner: $('spinner'), bigplay: $('bigplay'),
  fault: $('fault'), faultTitle: $('faulttitle'), faultMsg: $('faultmsg'), faultRetry: $('faultretry'), faultClose: $('faultclose'),
  stage: $('stage'), heading: document.querySelector('#splash h1'),
};
const HEADING = ui.heading.textContent;

// Errors carry a kind so the overlay can say what went wrong: network | session | codec | other.
const fault = (msg, kind) => Object.assign(new Error(msg), { kind });
const us = (s) => Math.round(s * 1e6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
};

// ---------------------------------------------------------------- sources
class BlobSource {
  constructor(blob) { this.blob = blob; this.size = blob.size; this.name = blob.name || ''; }
  read(off, len) { return this.blob.slice(off, off + len).arrayBuffer(); }
}

class RangeSource {
  constructor(url, size) { this.url = url; this.size = size; }
  // Network hiccups are retried with backoff before the player gives up.
  async read(off, len) {
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await sleep(500 * 2 ** (attempt - 1));
      try {
        const r = await fetch(this.url, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
        if (r.status === 206) return await r.arrayBuffer();
        if (r.status === 401 || r.status === 403) throw fault('The server no longer allows access to this video (HTTP ' + r.status + '). The sign-in has probably expired.', 'session');
        if (r.status < 500) throw fault('Server stopped honouring Range requests (HTTP ' + r.status + ')', 'other');
        lastErr = fault('Server error (HTTP ' + r.status + ') while reading the video', 'network');
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        lastErr = fault('Lost the connection while reading the video', 'network');
      }
    }
    throw lastErr;
  }
}

async function sourceFromUrl(url) {
  const src = await openUrl(url);
  try { src.name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop()); } catch (_) {}
  return src;
}

async function openUrl(url) {
  let r;
  try { r = await fetch(url, { headers: { Range: 'bytes=0-0' } }); }
  catch (e) { throw fault('Cannot reach the server.', 'network'); }
  if (r.status === 401 || r.status === 403) throw fault('The server refused access to this video (HTTP ' + r.status + '). The sign-in has probably expired.', 'session');
  if (!r.ok) throw fault('HTTP ' + r.status + ' while fetching the video', r.status >= 500 ? 'network' : 'other');
  if (r.status === 206) {
    const m = /\/(\d+)\s*$/.exec(r.headers.get('Content-Range') || '');
    if (m) return new RangeSource(url, +m[1]);
    const full = await fetch(url);
    return new BlobSource(await full.blob());
  }
  return new BlobSource(await r.blob()); // server ignored Range: we already got the whole body
}

// Sequential reads of small samples are served from one larger window.
class WindowReader {
  constructor(src, win = 1 << 20) { this.src = src; this.win = win; this.start = 0; this.buf = null; }
  async read(off, len) {
    if (off < 0 || off + len > this.src.size) throw new Error('The file is incomplete (truncated download?): a frame lies beyond its end.');
    if (!this.buf || off < this.start || off + len > this.start + this.buf.byteLength) {
      const n = Math.min(Math.max(len, this.win), this.src.size - off);
      const buf = await this.src.read(off, n);
      this.buf = buf; this.start = off;
    }
    return new Uint8Array(this.buf, off - this.start, len);
  }
}

// ---------------------------------------------------------------- demux
async function demux(src) {
  const mp4 = MP4Box.createFile();
  const info = await new Promise((resolve, reject) => {
    let ready = false;
    mp4.onError = (e) => reject(new Error('Could not parse file: ' + e));
    mp4.onReady = (i) => { ready = true; resolve(i); };
    (async () => {
      let pos = 0;
      for (let guard = 0; !ready && guard < 100000; guard++) {
        if (pos >= src.size) break;
        const buf = await src.read(pos, Math.min(1 << 20, src.size - pos));
        buf.fileStart = pos;
        const next = mp4.appendBuffer(buf);
        pos = typeof next === 'number' && next > 0 ? next : pos + buf.byteLength;
      }
      if (!ready) reject(new Error('No movie header found. Is this an MP4/MOV file?'));
    })().catch(reject);
  });
  return { mp4, info };
}

function videoDescription(trak) {
  for (const e of trak.mdia.minf.stbl.stsd.entries) {
    const box = e.avcC || e.hvcC || e.av1C;
    if (box) {
      const s = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(s);
      return new Uint8Array(s.buffer, 8); // strip box header
    }
  }
}

function audioDescription(trak) {
  const e = trak.mdia.minf.stbl.stsd.entries[0];
  const d = e.esds && e.esds.esd && e.esds.esd.descs && e.esds.esd.descs[0] && e.esds.esd.descs[0].descs[0];
  return d ? new Uint8Array(d.data) : undefined;
}

// ---------------------------------------------------------------- engine
const S = {
  gen: 0,                 // bumped on every seek / load; feeders compare against it
  loaded: false, playing: false, holding: false, ended: false,
  t0: 0, c0: 0,           // clock: media time t0 corresponds to AudioContext time c0
  dur: 0, emptySince: 0, drawn: false, videoDone: true, audioDone: true, lastAudioEnd: 0,
  vi: 0, ai: 0,
};
let ac = null, gain = null;
let vdec = null, adec = null, vcfg = null, acfg = null;
let vs = [], as = [], syncIdx = [];
let vreader = null, areader = null;
let frames = [];       // decoded VideoFrames, presentation order
let achunks = [];      // decoded audio {t, dur, buf, node}
let volume = 1, muted = false;

const running = () => S.playing && !S.holding;
const clockNow = () => (running() && ac ? Math.min(S.dur, S.t0 + (ac.currentTime - S.c0)) : S.t0);

function setClock(t) { S.t0 = t; if (ac) S.c0 = ac.currentTime; }

function stopAudio() {
  for (const c of achunks) if (c.node) { try { c.node.stop(); } catch (_) {} c.node.disconnect(); c.node = null; }
}

function scheduleAudio() {
  if (!running() || !ac) return;
  const now = clockNow();
  achunks = achunks.filter((c) => c.node || c.t + c.dur > now - 0.25);
  for (const c of achunks) {
    if (c.node || c.t + c.dur <= now) continue;
    const off = Math.max(0, now - c.t);
    const node = ac.createBufferSource();
    node.buffer = c.buf;
    node.connect(gain);
    const when = Math.max(ac.currentTime, S.c0 + (c.t - S.t0));
    node.start(when, off);
    c.node = node;
  }
}

function applyRunState(wasRunning) {
  const now = running();
  if (wasRunning === now) return;
  if (now) { setClock(S.t0); scheduleAudio(); }
  else { S.t0 = clockAt(wasRunning); stopAudio(); }
}
// clock value just before a state change (running() already flipped)
function clockAt(wasRunning) { return wasRunning && ac ? Math.min(S.dur, S.t0 + (ac.currentTime - S.c0)) : S.t0; }

function setPlaying(p) {
  if (S.playing === p) return;
  const was = running();
  S.playing = p;
  applyRunState(was);
  syncUi();
  if (S.loaded) showControls(); // pause: always visible; play: start the 3 s fade countdown
}
function setHolding(h) {
  if (S.holding === h) return;
  const was = running();
  S.holding = h;
  applyRunState(was);
  syncUi();
}

function closeFrames() { for (const f of frames) f.close(); frames = []; }

function resetDecoders() {
  if (vdec) { try { vdec.reset(); vdec.configure(vcfg); } catch (_) {} }
  if (adec) { try { adec.reset(); adec.configure(acfg); } catch (_) {} }
}

function lastSyncBefore(t) {
  const tick = t * vs[0].timescale;
  let k = syncIdx[0];
  for (const i of syncIdx) { if (vs[i].cts <= tick) k = i; else break; }
  return k;
}

function firstAudioAt(t) {
  const tick = t * as[0].timescale;
  let lo = 0, hi = as.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (as[m].cts + as[m].duration > tick) hi = m; else lo = m + 1; }
  return lo;
}

function seek(t) {
  if (!S.loaded) return;
  t = Math.min(Math.max(0, t), S.dur);
  const was = running();
  const gen = ++S.gen;
  stopAudio(); achunks = []; closeFrames();
  resetDecoders();
  S.drawn = false; S.ended = false; S.emptySince = 0;
  S.videoDone = !vs.length; S.audioDone = !as.length; S.lastAudioEnd = t;
  S.vi = vs.length ? lastSyncBefore(t) : 0;
  S.ai = as.length ? firstAudioAt(t) : 0;
  S.t0 = t; if (ac) S.c0 = ac.currentTime;
  // Hold the clock until the first frames after the seek are ready.
  S.holding = S.playing;
  if (was) stopAudio();
  if (vs.length) feedVideo(gen).catch(onAsyncError(gen));
  if (as.length) feedAudio(gen).catch(onAsyncError(gen));
  syncUi();
}

const onAsyncError = (gen) => (e) => {
  if (gen !== S.gen || (e && e.name === 'AbortError')) return;
  fail(e);
};

async function feedVideo(gen) {
  const dec = vdec;
  while (gen === S.gen && S.vi < vs.length) {
    if (dec.decodeQueueSize > 6 || frames.length > 6) { await sleep(6); continue; }
    const s = vs[S.vi++];
    const data = await vreader.read(s.offset, s.size);
    if (gen !== S.gen) return;
    dec.decode(new EncodedVideoChunk({
      type: s.is_sync ? 'key' : 'delta', timestamp: us(s.cts / s.timescale),
      duration: us(s.duration / s.timescale), data,
    }));
  }
  if (gen !== S.gen) return;
  await dec.flush();
  if (gen === S.gen) S.videoDone = true;
}

async function feedAudio(gen) {
  const dec = adec;
  while (gen === S.gen && S.ai < as.length) {
    if (dec.decodeQueueSize > 12 || S.lastAudioEnd - clockNow() > 5) { await sleep(20); continue; }
    const s = as[S.ai++];
    const data = await areader.read(s.offset, s.size);
    if (gen !== S.gen) return;
    dec.decode(new EncodedAudioChunk({
      type: 'key', timestamp: us(s.cts / s.timescale), duration: us(s.duration / s.timescale), data,
    }));
  }
  if (gen !== S.gen) return;
  await dec.flush();
  if (gen === S.gen) S.audioDone = true;
}

function onVideoFrame(f) { frames.push(f); }

function onAudioData(a) {
  const n = a.numberOfFrames, ch = a.numberOfChannels;
  const buf = ac.createBuffer(ch, n, a.sampleRate);
  const tmp = new Float32Array(n);
  for (let c = 0; c < ch; c++) { a.copyTo(tmp, { planeIndex: c, format: 'f32-planar' }); buf.copyToChannel(tmp, c); }
  const chunk = { t: a.timestamp / 1e6, dur: n / a.sampleRate, buf, node: null };
  a.close();
  if (chunk.t + chunk.dur <= clockNow() - 0.05 && !S.holding && running()) return; // late
  achunks.push(chunk);
  S.lastAudioEnd = Math.max(S.lastAudioEnd, chunk.t + chunk.dur);
  scheduleAudio();
}

// ---------------------------------------------------------------- render loop
function tick() {
  requestAnimationFrame(tick);
  if (!S.loaded) return;
  const now = clockNow();
  const nowUs = now * 1e6;

  let pick = null;
  while (frames.length && frames[0].timestamp <= nowUs) { if (pick) pick.close(); pick = frames.shift(); }
  if (!pick && !S.drawn && frames.length) pick = frames.shift(); // show something as soon as possible
  if (pick) {
    if (canvas.width !== pick.displayWidth || canvas.height !== pick.displayHeight) {
      canvas.width = pick.displayWidth; canvas.height = pick.displayHeight;
    }
    g2d.drawImage(pick, 0, 0);
    pick.close();
    S.drawn = true;
  }

  if (S.playing) {
    // buffering: hold the clock if video ran dry, release once a few frames are ready
    if (!S.holding) {
      if (vs.length && !frames.length && !S.videoDone) {
        S.emptySince = S.emptySince || performance.now();
        if (performance.now() - S.emptySince > 120) setHolding(true);
      } else S.emptySince = 0;
      holdSince = 0;
    } else if (frames.length >= 2 || S.videoDone) {
      S.emptySince = 0; holdSince = 0; setHolding(false);
    } else {
      // Buffering that never ends (stalled read, decoder that stopped answering): do not spin forever.
      holdSince = holdSince || performance.now();
      if (performance.now() - holdSince > 30000) { holdSince = 0; fail(fault('The video stopped loading. Check the connection.', 'network')); return; }
    }
    if (!S.holding && now >= S.dur - 0.001 && (S.videoDone || !vs.length)) {
      S.ended = true; setPlaying(false);
    }
  }
  updateTime(now);
}

// ---------------------------------------------------------------- UI
let holdSince = 0, dragging = false, lastSeekAt = 0, idleTimer = 0;

function updateTime(now, force) {
  ui.cur.textContent = fmt(now); ui.rem.textContent = '-' + fmt(Math.ceil(S.dur - now));
  const v = S.dur ? Math.round((now / S.dur) * 1000) : 0;
  if (force || (!dragging && +ui.seek.value !== v)) { ui.seek.value = v; fill(ui.seek); }
}
const fill = (r) => r.style.setProperty('--p', ((r.value - r.min) / (r.max - r.min)) * 100 + '%');

function syncUi() {
  ui.play.classList.toggle('alt', S.playing);
  ui.spinner.hidden = !(S.loaded && S.playing && S.holding);
  ui.bigplay.hidden = !(S.loaded && !S.playing);
}

function showControls() {
  ui.controls.classList.remove('idle'); ui.stage.classList.remove('stage-idle');
  clearTimeout(idleTimer);
  if (!S.playing) return; // paused: controls stay up until playback starts
  idleTimer = setTimeout(() => {
    if (dragging) return showControls(); // never fade while scrubbing
    if (S.playing) { ui.controls.classList.add('idle'); ui.stage.classList.add('stage-idle'); }
  }, 3000);
}

function togglePlay() {
  if (!S.loaded) return;
  if (ac && ac.state !== 'running') ac.resume().catch(() => {});
  if (S.playing) setPlaying(false);
  else {
    if (S.ended || clockNow() >= S.dur - 0.05) seek(0);
    setPlaying(true);
    if (!S.holding) setHolding(true); // wait for frames after (re)start
  }
}

function setVolume(v, m) {
  volume = v; muted = m;
  if (gain) gain.gain.value = muted ? 0 : volume;
  ui.mute.classList.toggle('alt', muted || volume === 0);
  ui.vol.value = volume; fill(ui.vol);
  if (muted) ui.vol.style.setProperty('--p', '0%');
}

function showSplash(msg) {
  ui.splash.hidden = false; ui.controls.hidden = true; ui.bigplay.hidden = true; ui.spinner.hidden = true;
  ui.error.textContent = msg || '';
}

const TITLES = { network: 'Connection lost', session: 'Session expired', codec: 'Can\u2019t play this video', other: 'Playback problem' };
let ctx = null;          // how to reopen what is playing: { reopen(pos), pos }
let faulted = false;

function kindOf(e) {
  if (e && e.kind) return e.kind;
  if (e instanceof TypeError) return 'network';
  if (e && (e.name === 'EncodingError' || e.name === 'NotSupportedError')) return 'codec';
  return 'other';
}

function fail(e) {
  if (faulted) return; // several callbacks can report the same breakdown
  console.error(e);
  const kind = kindOf(e);
  const msg = kind === 'network' && e instanceof TypeError ? 'Lost the connection to the server.' : (e && e.message ? e.message : String(e));
  const c = ctx;
  if (c && S.loaded) c.pos = clockNow();
  teardown();
  if (!c) { showSplash(msg); return; }
  ctx = c; faulted = true;
  ui.splash.hidden = true; ui.controls.hidden = true; ui.bigplay.hidden = true; ui.spinner.hidden = true;
  ui.faultTitle.textContent = TITLES[kind];
  ui.faultMsg.textContent = msg;
  ui.faultRetry.textContent = kind === 'session' ? 'Sign in again' : 'Try again';
  ui.fault.hidden = false; ui.faultRetry.focus();
}

function clearFault() { faulted = false; ui.fault.hidden = true; }

function teardown() {
  ctx = null; // a later error (e.g. a bad link) must not offer to retry this video
  S.gen++; S.loaded = false; S.playing = false; S.holding = false;
  stopAudio(); achunks = []; closeFrames();
  for (const d of [vdec, adec]) if (d && d.state !== 'closed') { try { d.close(); } catch (_) {} }
  vdec = adec = null;
  if (ac) { ac.close().catch(() => {}); ac = null; gain = null; }
  vs = []; as = [];
}

// ---------------------------------------------------------------- loading
// reopen(pos) restarts the same video from pos after an error; defaults to reusing the source.
async function open(src, autoplay, startAt = 0, title = '', reopen = null) {
  // The AudioContext is created synchronously from the user's gesture where possible.
  teardown(); clearFault();
  ctx = { pos: startAt, reopen: reopen || ((pos) => open(src, true, pos, title)) };
  ui.error.textContent = '';
  ui.heading.textContent = 'Loading…';
  ui.title.textContent = title || src.name || '';
  try {
    const { mp4, info } = await demux(src);
    const vt = info.videoTracks[0], at = info.audioTracks[0];
    if (!vt && !at) throw new Error('The file has no playable audio or video track.');
    if (!window.VideoDecoder) throw fault('WebCodecs is not available in this browser (it also needs https or localhost).', 'codec');
    vs = vt ? mp4.getTrackById(vt.id).samples : [];
    as = at ? mp4.getTrackById(at.id).samples : [];
    if ((vt && !vs.length) || (at && !as.length)) throw new Error('Fragmented MP4 files are not supported. Remux with `-movflags +faststart` (not `frag_keyframe`).');
    syncIdx = []; vs.forEach((s, i) => { if (s.is_sync) syncIdx.push(i); });
    if (vt && !syncIdx.length) throw new Error('Video has no keyframes.');

    let rate = at ? at.audio.sample_rate : 48000;
    try { ac = new AudioContext({ sampleRate: rate }); } catch (_) { ac = new AudioContext(); }
    gain = ac.createGain(); gain.connect(ac.destination);
    setVolume(volume, muted);

    if (vt) {
      const trak = mp4.getTrackById(vt.id);
      vcfg = { codec: vt.codec, codedWidth: vt.video.width, codedHeight: vt.video.height, description: videoDescription(trak), hardwareAcceleration: 'no-preference' };
      const sup = await VideoDecoder.isConfigSupported(vcfg);
      if (!sup.supported) throw fault('This browser cannot decode the video codec "' + vt.codec + '".', 'codec');
      vdec = new VideoDecoder({ output: onVideoFrame, error: (e) => fail(fault('The video could not be decoded: ' + (e && e.message || e), 'codec')) });
      vdec.configure(vcfg);
      canvas.width = vt.video.width; canvas.height = vt.video.height;
      g2d.fillStyle = '#000'; g2d.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (at) {
      const trak = mp4.getTrackById(at.id);
      const e = trak.mdia.minf.stbl.stsd.entries[0];
      acfg = { codec: at.codec.toLowerCase() === 'opus' ? 'opus' : at.codec, sampleRate: at.audio.sample_rate,
        numberOfChannels: at.audio.channel_count, description: audioDescription(trak) };
      const sup = await AudioDecoder.isConfigSupported(acfg);
      if (sup.supported) {
        adec = new AudioDecoder({ output: onAudioData, error: (er) => fail(fault('The audio could not be decoded: ' + (er && er.message || er), 'codec')) });
        adec.configure(acfg);
      } else { console.warn('audio codec unsupported, playing without sound', acfg); as = []; }
    }
    vreader = new WindowReader(src); areader = new WindowReader(src);
    S.dur = info.duration / info.timescale;
    if (!S.dur) S.dur = Math.max(vs.length ? (vs.at(-1).cts + vs.at(-1).duration) / vs[0].timescale : 0,
      as.length ? (as.at(-1).cts + as.at(-1).duration) / as[0].timescale : 0);

    S.loaded = true; S.playing = false; S.holding = false;
    ui.splash.hidden = true; ui.controls.hidden = false;
    seek(startAt);
    if (autoplay && ac) {
      await ac.resume().catch(() => {});
      if (ac && ac.state === 'running') { setPlaying(true); setHolding(true); }
    }
    syncUi(); showControls();
  } catch (e) { fail(e); }
  finally { ui.heading.textContent = HEADING; }
}

// ---------------------------------------------------------------- wiring
$('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) open(new BlobSource(f), true); e.target.value = ''; });
$('urlform').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('url').value.trim(); if (!url) return;
  try { ui.error.textContent = ''; open(await sourceFromUrl(url), true); } catch (er) { fail(er); }
});
const hooks = {}; // jellyfin.js plugs in here
$('open').addEventListener('click', () => { ctx = null; if (hooks.eject) hooks.eject(); else { teardown(); showSplash(); } });
ui.faultRetry.addEventListener('click', () => {
  const c = ctx; clearFault();
  if (c) Promise.resolve(c.reopen(c.pos)).catch(fail);
});
ui.faultClose.addEventListener('click', () => { clearFault(); ctx = null; if (hooks.eject) hooks.eject(); else showSplash(); });
ui.play.addEventListener('click', togglePlay);
$('back').addEventListener('click', () => seek(clockNow() - 10));
$('fwd').addEventListener('click', () => seek(clockNow() + 10));
// any touch on the bar keeps it visible
ui.controls.addEventListener('pointerdown', showControls);
// A tap on hidden controls only reveals them: the browser aims the tap's click after pointerdown
// has made them visible again, so without this the tap would hit whatever button is underneath.
let wakeTap = false;
ui.stage.addEventListener('pointerdown', () => { wakeTap = ui.controls.classList.contains('idle'); }, true);
ui.controls.addEventListener('click', (e) => { if (wakeTap) { e.stopPropagation(); e.preventDefault(); } wakeTap = false; }, true);

// ---- canvas gestures. Touch: single tap shows/hides the controls, double-tap on the left/right third
// skips 10 s, double-tap in the middle toggles fullscreen. Mouse: click plays/pauses, same double-click zones.
// A press only counts as a tap when it is short, barely moves and isn't cancelled (scrolling/pinching).
const TAP_MOVE = 12, TAP_MAX_MS = 500, DOUBLE_MS = 300;
let tapDown = null, lastTap = null, tapTimer = 0, skipTimer = 0;
function hideControls() { if (!S.playing) return; clearTimeout(idleTimer); ui.controls.classList.add('idle'); ui.stage.classList.add('stage-idle'); }
function toggleFullscreen() { if (!ui.fs.hidden) ui.fs.click(); }
function flashSkip(dir) {
  const el = $('skipflash'); el.textContent = dir < 0 ? '\u221210 s' : '+10 s';
  el.className = dir < 0 ? 'left show' : 'right show';
  clearTimeout(skipTimer); skipTimer = setTimeout(() => { el.className = ''; }, 600);
}
function singleTap(mouse) { if (!S.loaded) return; if (mouse) { showControls(); togglePlay(); } else if (ui.controls.classList.contains('idle') || !S.playing) showControls(); else hideControls(); }
function doubleTap(x, rect) {
  if (!S.loaded) return;
  const f = (x - rect.left) / rect.width;
  if (f < 1 / 3) { seek(clockNow() - 10); flashSkip(-1); showControls(); }
  else if (f > 2 / 3) { seek(clockNow() + 10); flashSkip(1); showControls(); }
  else toggleFullscreen();
}
canvas.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) { tapDown = null; return; }
  tapDown = { x: e.clientX, y: e.clientY, t: performance.now() };
});
canvas.addEventListener('pointermove', (e) => {
  if (tapDown && Math.hypot(e.clientX - tapDown.x, e.clientY - tapDown.y) > TAP_MOVE) tapDown = null;
});
['pointercancel', 'pointerleave'].forEach((ev) => canvas.addEventListener(ev, () => { tapDown = null; }));
canvas.addEventListener('pointerup', (e) => {
  const d = tapDown; tapDown = null;
  if (!d || performance.now() - d.t > TAP_MAX_MS) { lastTap = null; return; }
  const mouse = e.pointerType === 'mouse', rect = canvas.getBoundingClientRect(), now = performance.now();
  if (lastTap && now - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 60) {
    clearTimeout(tapTimer); lastTap = null; doubleTap(e.clientX, rect);
    return;
  }
  lastTap = { x: e.clientX, y: e.clientY, t: now };
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { lastTap = null; singleTap(mouse); }, DOUBLE_MS);
});
ui.bigplay.addEventListener('click', togglePlay);
ui.mute.addEventListener('click', () => setVolume(volume, !muted));
ui.vol.addEventListener('input', () => setVolume(+ui.vol.value, false));
if (ui.stage.requestFullscreen || ui.stage.webkitRequestFullscreen) {
  ui.fs.addEventListener('click', () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else (ui.stage.requestFullscreen || ui.stage.webkitRequestFullscreen).call(ui.stage);
  });
} else ui.fs.hidden = true;

ui.seek.addEventListener('input', () => {
  dragging = true;
  const t = (ui.seek.value / 1000) * S.dur;
  updateTime(t, true);
  if (performance.now() - lastSeekAt > 120) { lastSeekAt = performance.now(); seek(t); }
});
ui.seek.addEventListener('change', () => { dragging = false; seek((ui.seek.value / 1000) * S.dur); });

document.addEventListener('keydown', (e) => {
  if (!S.loaded || e.target.tagName === 'INPUT' && e.target.type === 'url') return;
  const k = e.key;
  if (k === ' ' || k === 'k') togglePlay();
  else if (k === 'ArrowLeft') seek(clockNow() - 5);
  else if (k === 'ArrowRight') seek(clockNow() + 5);
  else if (k === 'j') seek(clockNow() - 10);
  else if (k === 'l') seek(clockNow() + 10);
  else if (k === 'Home' || k === '0') seek(0);
  else if (k === 'ArrowUp') setVolume(Math.min(1, volume + 0.1), false);
  else if (k === 'ArrowDown') setVolume(Math.max(0, volume - 0.1), false);
  else if (k === 'm') setVolume(volume, !muted);
  else if (k === 'f') ui.fs.click();
  else return;
  e.preventDefault(); showControls();
});
// hovering a mouse wakes the controls; touch is handled by the canvas gestures above (a tap must be able to hide them)
ui.stage.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showControls(); }, { passive: true });

['dragover', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => {
  e.preventDefault();
  if (ev === 'drop' && e.dataTransfer.files[0]) open(new BlobSource(e.dataTransfer.files[0]), true);
}));

document.addEventListener('visibilitychange', () => { if (document.hidden && S.playing) setPlaying(false); });

requestAnimationFrame(tick);
syncUi();

// ?src=<url> loads paused (browsers need a tap before audio may start)
const q = new URLSearchParams(location.search).get('src');
if (q) sourceFromUrl(q).then((s) => open(s, false)).catch(fail);

window.cvplayer = { hooks, fail, fault, hasContext: () => !!ctx, teardown, showSplash, S, open, seek, togglePlay, clockNow, sourceFromUrl, BlobSource, frames: () => frames.length };
