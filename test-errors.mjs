// Playback error handling: unsupported codec, network drop, expired Jellyfin session. Each must show the
// overlay with a retry, never freeze. Needs `node server.js 8080 <mediadir>` (test.mp4 > a few MB, weird.mp4 = HEVC, which this headless Chromium cannot decode)
// and `node mock-jellyfin.mjs 8096 <mediadir>/test.mp4`.
import { chromium } from 'playwright-core';
const MOCK = 'http://localhost:8096', fails = [];
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails.push(m); };
const mode = (q) => fetch(MOCK + '/__mode?' + q).then((r) => r.json());
const b = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const newPage = async () => { const p = await b.newPage({ viewport: { width: 1280, height: 720 } }); p.on('pageerror', (e) => console.log('pageerror:', e.message)); return p; };
const vis = (p, s) => p.isVisible(s);
async function jfPlay(p) {
  await mode('expire=0&drop=0');
  await p.goto('http://localhost:8080/'); await p.evaluate(() => localStorage.clear());
  await p.reload(); await p.click('#jfopen');
  await p.fill('#jfserver', MOCK); await p.fill('#jfuser', 'robin'); await p.fill('#jfpass', 'pw');
  await p.click('#jflogin button[type=submit]'); await p.waitForSelector('.card');
  await p.click('.card >> text=Test Movie');
  await p.waitForFunction(() => cvplayer.S.loaded && cvplayer.clockNow() > 1, null, { timeout: 15000 });
}

// 1. unsupported codec
{
  const p = await newPage();
  await p.goto('http://localhost:8080/?src=/media/weird.mp4');
  await p.waitForSelector('#fault:not([hidden])', { timeout: 8000 });
  ok(/Can.t play/.test(await p.textContent('#faulttitle')), 'codec: title ' + await p.textContent('#faulttitle'));
  ok(/codec|decode/i.test(await p.textContent('#faultmsg')), 'codec: message ' + await p.textContent('#faultmsg'));
  ok(await vis(p, '#faultretry'), 'codec: retry button visible');
  await p.screenshot({ path: '/workspace/media/err-codec.png' });
  await p.click('#faultclose');
  ok(!(await vis(p, '#fault')) && await vis(p, '#splash'), 'codec: Back returns to the start screen');
  await p.close();
}
// 2. network drop mid-playback, then retry resumes
{
  const p = await newPage(); await jfPlay(p);
  await mode('drop=1');
  await p.evaluate(() => cvplayer.seek(55));            // beyond the cached window: needs the network
  await p.waitForSelector('#fault:not([hidden])', { timeout: 20000 });
  ok(/Connection lost/.test(await p.textContent('#faulttitle')), 'network: title ' + await p.textContent('#faulttitle'));
  ok(!(await p.evaluate(() => cvplayer.S.loaded)), 'network: player torn down, nothing spinning');
  await p.screenshot({ path: '/workspace/media/err-network.png' });
  await mode('drop=0');
  await p.click('#faultretry');
  await p.waitForFunction(() => cvplayer.S.loaded && cvplayer.S.playing && !cvplayer.S.holding, null, { timeout: 10000 });
  const t = await p.evaluate(() => cvplayer.clockNow());
  ok(!(await vis(p, '#fault')) && t >= 55, 'network: retry plays again from ' + t.toFixed(1) + 's');
  await p.close();
}
// 3. expired session
{
  const p = await newPage(); await jfPlay(p);
  await mode('expire=1');
  await p.evaluate(() => cvplayer.seek(56));
  await p.waitForSelector('#fault:not([hidden])', { timeout: 20000 });
  ok(/Session expired/.test(await p.textContent('#faulttitle')), 'session: title ' + await p.textContent('#faulttitle'));
  ok(/Sign in again/.test(await p.textContent('#faultretry')), 'session: button says Sign in again');
  await p.screenshot({ path: '/workspace/media/err-session.png' });
  await p.click('#faultretry');
  await p.waitForSelector('#jflogin:not([hidden])');
  ok(/expired/i.test(await p.textContent('#jferr')), 'session: login form explains: ' + await p.textContent('#jferr'));
  ok(!(await vis(p, '#fault')), 'session: overlay gone');
  await mode('expire=0');
  await p.fill('#jfpass', 'pw'); await p.click('#jflogin button[type=submit]'); await p.waitForSelector('.card');
  ok(true, 'session: can sign in again');
  await p.close();
}
// 4. an error for a different source must not offer to retry the video that played before
{
  const p = await newPage();
  await p.goto('http://localhost:8080/?src=/media/test.mp4');
  await p.waitForFunction(() => cvplayer.S.loaded);
  await p.click('#open');
  await p.fill('#url', 'http://localhost:8080/media/nope.mp4'); await p.click('#urlform button');
  await p.waitForFunction(() => document.getElementById('error').textContent);
  ok(!(await vis(p, '#fault')) && await vis(p, '#splash'), 'stale: bad link shows the start-screen error, no retry overlay');
  await p.close();
}
await mode('expire=0&drop=0'); await b.close();
console.log(fails.length ? fails.length + ' FAILED' : 'all passed'); process.exit(fails.length ? 1 : 0);
