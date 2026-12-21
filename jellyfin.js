'use strict';
// Jellyfin browser for the canvas player: sign in, browse libraries, direct-play the original file
// (static stream, Range requests) and report playback progress. Playback itself is player.js.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = { jf: $('jf'), login: $('jflogin'), browse: $('jfbrowse'), grid: $('jfgrid'), title: $('jftitle'),
    msg: $('jfmsg'), err: $('jferr'), server: $('jfserver'), user: $('jfuser'), pass: $('jfpass'), splash: $('splash') };
  const TICKS = 10000000;                       // Jellyfin ticks per second
  const DIRECT = new Set(['mp4', 'm4v', 'mov']); // containers the player can demux
  const KEY = 'cvplayer.jellyfin';

  let auth = null;                              // { server, token, userId, userName }
  let stack = [];                               // browse path: [{ id, title }]
  let current = null;                           // item being played: { id, session, msId }
  let timer = 0;

  try { auth = JSON.parse(localStorage.getItem(KEY)); } catch (_) {}
  let deviceId = localStorage.getItem(KEY + '.device');
  if (!deviceId) { deviceId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); localStorage.setItem(KEY + '.device', deviceId); }

  const header = (token) => 'MediaBrowser Client="Canvas Player", Device="Browser", DeviceId="' + deviceId + '", Version="1.0"' +
    (token ? ', Token="' + token + '"' : '');

  async function api(path, opts = {}) {
    let r;
    try { r = await fetch(auth.server + path, {
      method: opts.method || 'GET',
      headers: { Authorization: header(auth.token), ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }); } catch (e) { throw window.cvplayer.fault('Cannot reach the server.', 'network'); }
    if (r.status === 401) {
      // Progress reports must not pull the login screen over a running video: the stream itself will fail if the token is dead.
      if (!opts.quiet) signOut('Your session expired, sign in again.');
      throw window.cvplayer.fault('Session expired, sign in again.', 'session');
    }
    if (!r.ok) throw new Error('Jellyfin answered HTTP ' + r.status);
    return r.status === 204 ? null : r.json().catch(() => null);
  }

  // "S1 E2 · Name", leaving out numbers Jellyfin doesn't have (specials, unnumbered episodes)
  const episode = (it) => (it.ParentIndexNumber != null ? 'S' + it.ParentIndexNumber + ' ' : '') + (it.IndexNumber != null ? 'E' + it.IndexNumber + ' · ' : '') + it.Name;
  const q = (o) => Object.entries(o).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const streamUrl = (id, msId) => auth.server + '/Videos/' + id + '/stream?' + q({ static: true, mediaSourceId: msId, api_key: auth.token });
  const imgUrl = (it) => auth.server + '/Items/' + it.Id + '/Images/Primary?' + q({ maxHeight: 360, quality: 80, tag: it.ImageTags.Primary, api_key: auth.token });

  // ---------------------------------------------------------------- screens
  function show(which) {
    el.jf.hidden = which === null;
    el.login.hidden = which !== 'login';
    el.browse.hidden = which !== 'browse';
    el.splash.hidden = which !== null ? true : el.splash.hidden;
  }

  function openJellyfin() {
    window.cvplayer.teardown();
    if (auth && auth.token) { show('browse'); stack = []; home(); }
    else { el.server.value = (auth && auth.server) || localStorage.getItem(KEY + '.server') || ''; el.err.textContent = ''; show('login'); }
  }

  function signOut(msg) {
    auth = null; localStorage.removeItem(KEY);
    window.cvplayer.teardown();
    el.err.textContent = typeof msg === 'string' ? msg : '';
    show('login');
  }

  el.login.addEventListener('submit', async (e) => {
    e.preventDefault();
    el.err.textContent = '';
    const server = el.server.value.trim().replace(/\/+$/, '');
    try {
      const r = await fetch(server + '/Users/AuthenticateByName', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: header() },
        body: JSON.stringify({ Username: el.user.value, Pw: el.pass.value }),
      });
      if (r.status === 401) throw new Error('Wrong username or password.');
      if (!r.ok) throw new Error('Jellyfin answered HTTP ' + r.status);
      const j = await r.json();
      auth = { server, token: j.AccessToken, userId: j.User.Id, userName: j.User.Name };
      localStorage.setItem(KEY, JSON.stringify(auth)); localStorage.setItem(KEY + '.server', server);
      el.pass.value = '';
      openJellyfin();
    } catch (er) {
      el.err.textContent = er instanceof TypeError
        ? 'Cannot reach the server. Check the address, https/mixed-content and Jellyfin CORS settings.' : er.message;
    }
  });
  $('jfcancel').addEventListener('click', () => { show(null); el.splash.hidden = false; });
  $('jfclose').addEventListener('click', () => { show(null); el.splash.hidden = false; });
  $('jflogout').addEventListener('click', async () => { try { await api('/Sessions/Logout', { method: 'POST' }); } catch (_) {} signOut(); });
  $('jfhome').addEventListener('click', () => { stack = []; home(); });
  $('jfback').addEventListener('click', () => { stack.pop(); stack.length ? folder(stack[stack.length - 1], true) : home(); });
  $('jfopen').addEventListener('click', openJellyfin);

  // ---------------------------------------------------------------- browsing
  function card(it, onclick) {
    const c = document.createElement('div');
    c.className = 'card'; c.tabIndex = 0; c.setAttribute('role', 'button');
    const art = document.createElement('div'); art.className = 'art';
    if (it.ImageTags && it.ImageTags.Primary) art.style.backgroundImage = 'url("' + imgUrl(it) + '")';
    else art.textContent = it.IsFolder ? '▤' : '▶';
    const name = document.createElement('div'); name.className = 'name';
    name.textContent = it.Type === 'Episode' && it.SeriesName ? it.SeriesName : it.Name;
    if (it.Type === 'Episode' || it.ProductionYear) {
      const sub = document.createElement('span'); sub.className = 'sub';
      sub.textContent = it.Type === 'Episode' ? episode(it) : it.ProductionYear;
      name.appendChild(sub);
    }
    c.append(art, name);
    const pos = it.UserData && it.UserData.PlaybackPositionTicks, tot = it.RunTimeTicks;
    if (pos && tot) { const p = document.createElement('div'); p.className = 'prog'; const i = document.createElement('i'); i.style.width = Math.min(100, pos / tot * 100) + '%'; p.appendChild(i); c.appendChild(p); }
    c.addEventListener('click', onclick);
    c.addEventListener('keydown', (e) => { if (e.key === 'Enter') onclick(); });
    return c;
  }

  const section = (text) => { const s = document.createElement('div'); s.className = 'section'; s.textContent = text; return s; };

  function render(title, groups) {
    el.title.textContent = title; el.msg.textContent = '';
    el.grid.replaceChildren();
    for (const [label, items] of groups) {
      if (!items.length) continue;
      if (label) el.grid.appendChild(section(label));
      for (const it of items) el.grid.appendChild(card(it, () => activate(it)));
    }
    if (!el.grid.children.length) el.msg.textContent = 'Nothing here.';
    $('jfback').hidden = stack.length === 0;
    el.jf.scrollTop = 0;
  }

  async function guard(fn) {
    el.msg.textContent = '';
    try { await fn(); } catch (e) { el.msg.textContent = e instanceof TypeError ? 'Cannot reach the server.' : e.message; }
  }

  const fields = 'PrimaryImageAspectRatio,ProductionYear';
  function home() {
    return guard(async () => {
      const [views, resume] = await Promise.all([
        api('/UserViews?' + q({ userId: auth.userId })),
        api('/Users/' + auth.userId + '/Items/Resume?' + q({ limit: 12, mediaTypes: 'Video', fields })).catch(() => ({ Items: [] })),
      ]);
      render('Hi ' + auth.userName, [['Continue watching', resume.Items || []], ['Libraries', views.Items || []]]);
    });
  }

  function folder(f, isBack) {
    if (!isBack) stack.push(f);
    return guard(async () => {
      const r = await api('/Items?' + q({ userId: auth.userId, parentId: f.id, sortBy: 'IsFolder,SortName', sortOrder: 'Descending,Ascending', fields, limit: 300 }));
      // folders (seasons, collections) first as returned; Jellyfin sorts the flags above
      render(f.title, [['', r.Items || []]]);
    });
  }

  function activate(it) {
    if (it.IsFolder) return folder({ id: it.Id, title: it.Name });
    return play(it);
  }

  // ---------------------------------------------------------------- playback
  async function play(it, resumeAt) {
    el.msg.textContent = '';
    stopReporting();
    try {
      const full = await api('/Users/' + auth.userId + '/Items/' + it.Id);
      const ms = (full.MediaSources || [])[0];
      if (!ms) throw new Error('This item has no media source.');
      const container = String(ms.Container || '').split(',').map((s) => s.trim().toLowerCase());
      if (!container.some((c) => DIRECT.has(c))) {
        throw new Error('"' + full.Name + '" is ' + (ms.Container || 'an unknown container') + '. Only MP4/MOV can be direct-played for now.');
      }
      const src = await window.cvplayer.sourceFromUrl(streamUrl(it.Id, ms.Id));
      const start = resumeAt != null ? resumeAt : full.UserData && full.UserData.PlaybackPositionTicks ? full.UserData.PlaybackPositionTicks / TICKS : 0;
      const dur = full.RunTimeTicks ? full.RunTimeTicks / TICKS : 0;
      const session = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
      el.jf.hidden = true;
      const title = full.Type === 'Episode' && full.SeriesName ? full.SeriesName + ' · ' + episode(full) : full.Name;
      // Retry after an error re-reads the item (fresh token, fresh media source) and resumes where it stopped.
      await window.cvplayer.open(src, true, resumeAt != null ? start : start > 5 && (!dur || start < dur - 30) ? start : 0, title, (pos) => play(it, pos));
      if (!window.cvplayer.S.loaded) return; // the player is showing its own error overlay
      current = { id: it.Id, session, msId: ms.Id };
      report('Playing');
      timer = setInterval(() => report('Progress'), 10000);
    } catch (e) {
      if (!auth) return; // signed out: the login form is showing
      // Mid-retry or first open: show the problem in the player's overlay, from the browser only before playback began.
      if (el.jf.hidden && window.cvplayer.hasContext()) { window.cvplayer.fail(e); return; }
      el.jf.hidden = false; el.msg.textContent = e instanceof TypeError ? 'Cannot reach the server.' : e.message;
    }
  }

  function report(kind) {
    if (!current) return;
    const S = window.cvplayer.S;
    const path = kind === 'Playing' ? '/Sessions/Playing' : kind === 'Stopped' ? '/Sessions/Playing/Stopped' : '/Sessions/Playing/Progress';
    api(path, { method: 'POST', body: {
      ItemId: current.id, MediaSourceId: current.msId, PlaySessionId: current.session, PlayMethod: 'DirectPlay',
      PositionTicks: Math.round(window.cvplayer.clockNow() * TICKS), IsPaused: !S.playing, CanSeek: true,
      EventName: S.playing ? 'timeupdate' : 'pause',
    }, quiet: true }).catch(() => {});
  }

  function stopReporting() {
    clearInterval(timer);
    if (current) { report('Stopped'); current = null; }
  }

  // Leaving the player (⏏) returns to the Jellyfin list while a Jellyfin item is open.
  window.cvplayer.hooks.eject = () => {
    const wasJf = !!current;
    stopReporting();
    window.cvplayer.teardown();
    if (wasJf && auth) { el.jf.hidden = false; el.browse.hidden = false; el.login.hidden = true; el.splash.hidden = true; $('jfback').hidden = stack.length === 0; }
    else window.cvplayer.showSplash();
  };
  document.getElementById('play').addEventListener('click', () => setTimeout(() => report('Progress'), 0));
  window.addEventListener('pagehide', stopReporting);

  window.jellyfin = { openJellyfin };
})();
