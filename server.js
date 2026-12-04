// Tiny static server with HTTP Range support (needed for seeking big files without downloading them).
// Usage: node server.js [port] [dir-with-videos]   -> http://localhost:8080/
const http = require('http'), fs = require('fs'), path = require('path');
const root = __dirname, media = path.resolve(process.argv[3] || root);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };
http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const base = u.startsWith('/media/') ? media : root;
  const file = path.join(base, u.startsWith('/media/') ? u.slice(7) : u === '/' ? 'index.html' : u);
  if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
  const size = fs.statSync(file).size, type = types[path.extname(file)] || 'application/octet-stream';
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length' };
  if (m) {
    const start = m[1] ? +m[1] : Math.max(0, size - +m[2]), end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { ...h, 'Content-Range': `bytes */${size}` }).end(); return; }
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else { res.writeHead(200, { ...h, 'Content-Length': size }); fs.createReadStream(file).pipe(res); }
}).listen(+process.argv[2] || 8080, () => console.log('http://localhost:' + (process.argv[2] || 8080) + '/'));
