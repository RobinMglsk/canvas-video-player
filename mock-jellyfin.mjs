// Minimal Jellyfin stand-in for tests: node mock-jellyfin.mjs [port] [mp4] -> serves the endpoints jellyfin.js uses.
import http from 'http'; import fs from 'fs';
const port = +process.argv[2] || 8096, file = process.argv[3] || '/workspace/media/test.mp4';
const size = fs.statSync(file).size, log = [];
const mode = { expire: false, drop: false }; // GET /__mode?expire=1&drop=0 flips failure modes for tests
const items = {
  lib: { Id: 'lib', Name: 'Movies', Type: 'CollectionFolder', IsFolder: true, ImageTags: {} },
  m1: { Id: 'm1', Name: 'Test Movie', Type: 'Movie', ProductionYear: 2024, ImageTags: {}, RunTimeTicks: 100000000, UserData: { PlaybackPositionTicks: 40000000 }, MediaSources: [{ Id: 'ms1', Container: 'mov,mp4,m4a,3gp,3g2,mj2' }] },
  m2: { Id: 'm2', Name: 'Matroska Movie', Type: 'Movie', ImageTags: {}, RunTimeTicks: 100000000, MediaSources: [{ Id: 'ms2', Container: 'matroska,webm' }] },
};
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
  const json = (o, c = 200) => { res.writeHead(c, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  let body = ''; req.on('data', (d) => body += d); req.on('end', () => {
    const authed = /Token="tok123"/.test(req.headers.authorization || '') || u.searchParams.get('api_key') === 'tok123';
    log.push(req.method + ' ' + p);
    if (p === '/__log') return json(log);
    if (p === '/__mode') { for (const k of Object.keys(mode)) if (u.searchParams.has(k)) mode[k] = u.searchParams.get(k) === '1'; return json(mode); }
    if (p === '/Users/AuthenticateByName') { const b = JSON.parse(body); return b.Username === 'robin' && b.Pw === 'pw' ? json({ AccessToken: 'tok123', User: { Id: 'u1', Name: 'Robin' } }) : json({}, 401); }
    if (!authed || (mode.expire && p !== '/Users/AuthenticateByName')) return json({}, 401);
    if (p === '/UserViews') return json({ Items: [items.lib] });
    if (p === '/Users/u1/Items/Resume') return json({ Items: [items.m1] });
    if (p === '/Items') return json({ Items: [items.m1, items.m2] });
    const m = /^\/Users\/u1\/Items\/(\w+)$/.exec(p); if (m) return json(items[m[1]]);
    if (p.startsWith('/Sessions/')) { return json(null, 204); }
    if (/^\/Videos\/\w+\/stream$/.test(p)) {
      if (mode.drop) { req.socket.destroy(); return; }
      const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (!r) { res.writeHead(200, { ...cors, 'Content-Type': 'video/mp4', 'Content-Length': size }); return fs.createReadStream(file).pipe(res); }
      const s = +r[1], e = r[2] ? Math.min(+r[2], size - 1) : size - 1;
      res.writeHead(206, { ...cors, 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1 });
      return fs.createReadStream(file, { start: s, end: e }).pipe(res);
    }
    json({}, 404);
  });
}).listen(port, () => console.log('mock jellyfin on ' + port));
