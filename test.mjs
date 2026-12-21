import { chromium } from 'playwright-core';
const b = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox','--autoplay-policy=no-user-gesture-required','--use-fake-ui-for-media-stream'] });
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
p.on('console', m => console.log('console:', m.text()));
p.on('pageerror', e => console.log('pageerror:', e.message));
await p.goto('http://localhost:8080/?src=/media/test.mp4');
await p.waitForFunction(() => cvplayer.S.loaded, null, { timeout: 15000 }).catch(async () => console.log('not loaded', await p.textContent('#error')));
const st = () => p.evaluate(() => ({ t: +cvplayer.clockNow().toFixed(2), playing: cvplayer.S.playing, hold: cvplayer.S.holding, ended: cvplayer.S.ended, q: cvplayer.frames(), dur: cvplayer.S.dur, ac: cvplayer.S.loaded }));
console.log('loaded', await st());
await p.screenshot({ path: '/workspace/media/s0.png' });
await p.click('#screen');
for (let i = 0; i < 4; i++) { await p.waitForTimeout(1000); console.log(await st()); }
await p.screenshot({ path: '/workspace/media/s1.png' });
await p.evaluate(() => cvplayer.seek(7)); await p.waitForTimeout(1000); console.log('after seek 7', await st());
await p.screenshot({ path: '/workspace/media/s2.png' });
await p.waitForTimeout(3500); console.log('end', await st());
await p.click('#screen'); await p.waitForTimeout(800); console.log('replay', await st());
// pixel check: canvas not blank
console.log('nonblack', await p.evaluate(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(0,0,c.width,c.height).data; let s=0; for (let i=0;i<d.length;i+=4*97) s+=d[i]+d[i+1]+d[i+2]; return s; }));
// touch controls (#1): title, ±10s skip, hidden controls must not take taps
const check = (name, ok, got) => { console.log((ok ? 'ok   ' : 'FAIL ') + name, got); if (!ok) process.exitCode = 1; };
await p.goto('http://localhost:8080/?src=/media/test.mp4');
await p.waitForFunction(() => cvplayer.S.loaded, null, { timeout: 15000 });
check('title from url', await p.textContent('#title') === 'test.mp4', await p.textContent('#title'));
await p.evaluate(() => cvplayer.seek(5)); await p.waitForTimeout(300);
await p.click('#fwd'); await p.waitForTimeout(300);
let t = await p.evaluate(() => cvplayer.clockNow()); check('forward 10s', Math.abs(t - 15) < 0.6, t);
await p.click('#back'); await p.click('#back'); await p.waitForTimeout(300);
t = await p.evaluate(() => cvplayer.clockNow()); check('back 10s clamps at 0', t < 0.6, t);
const tp = await b.newPage({ viewport: { width: 1280, height: 720 }, hasTouch: true });
await tp.goto('http://localhost:8080/?src=/media/test.mp4');
await tp.waitForFunction(() => cvplayer.S.loaded, null, { timeout: 15000 });
await tp.tap('#play'); await tp.waitForTimeout(3600);
const x = await tp.locator('#open').boundingBox();
await tp.touchscreen.tap(x.x + x.width / 2, x.y + x.height / 2); await tp.waitForTimeout(300);
check('tap on hidden close button only wakes the controls', await tp.evaluate(() => cvplayer.S.loaded), await tp.isVisible('#splash') ? 'closed' : 'still open');
await p.click('#fwd'); await p.waitForTimeout(200);
check('seek track filled', (await p.$eval('#seek', (e) => e.style.getPropertyValue('--p'))) !== '', await p.$eval('#seek', (e) => e.style.getPropertyValue('--p')));
// gestures (#2): tap toggles controls, double-tap zones skip/fullscreen, scrolling/long presses don't trigger
const idle = () => tp.evaluate(() => document.getElementById('controls').classList.contains('idle'));
const pos = () => tp.evaluate(() => +cvplayer.clockNow().toFixed(2));
await tp.reload(); await tp.waitForFunction(() => cvplayer.S.loaded, null, { timeout: 15000 });
await tp.evaluate(() => cvplayer.seek(8)); await tp.waitForTimeout(400);
await tp.evaluate(() => cvplayer.togglePlay()); await tp.waitForTimeout(300);
await tp.touchscreen.tap(640, 300); await tp.waitForTimeout(500);
check('single tap hides visible controls (playing)', await idle(), await idle());
await tp.touchscreen.tap(640, 300); await tp.waitForTimeout(500);
check('single tap shows hidden controls', !(await idle()), await idle());
await tp.evaluate(() => cvplayer.togglePlay()); // back to paused for the gesture checks below
const dbl = async (x) => { await tp.touchscreen.tap(x, 300); await tp.waitForTimeout(80); await tp.touchscreen.tap(x, 300); await tp.waitForTimeout(500); };
let before = await pos(); await dbl(1100);
let after = await pos(); check('double-tap right skips +10s', Math.abs(after - before - 10) < 0.8, [before, after]);
before = after; await dbl(150); after = await pos();
check('double-tap left skips -10s', Math.abs(before - after - 10) < 0.8, [before, after]);
check('double-tap did not toggle controls', !(await idle()), await idle());
// finger moved (scroll/swipe) -> nothing
const cdp = await tp.context().newCDPSession(tp); const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
before = await pos(); const idle0 = await idle();
for (let i = 0; i < 2; i++) { await touch('touchStart', 1100, 300); await touch('touchMove', 1100, 380); await touch('touchEnd'); await tp.waitForTimeout(60); }
await tp.waitForTimeout(500);
check('swipes do not skip or toggle', Math.abs((await pos()) - before) < 0.8 && (await idle()) === idle0, [before, await pos()]);
// long press -> nothing
await touch('touchStart', 640, 300); await tp.waitForTimeout(700); await touch('touchEnd'); await tp.waitForTimeout(500);
check('long press does not toggle controls', (await idle()) === idle0, await idle());
// double-tap middle -> fullscreen request (headless: just ensure no skip)
await tp.evaluate(() => { window.__fs = 0; document.getElementById('stage').requestFullscreen = () => { window.__fs++; return Promise.resolve(); }; });
before = await pos(); await dbl(640); check('double-tap middle does not skip', Math.abs((await pos()) - before) < 0.8, await pos());
check('double-tap middle requests fullscreen', (await tp.evaluate(() => window.__fs)) === 1, await tp.evaluate(() => window.__fs));
// auto-hide (#3): fades after ~3 s while playing, stays up while paused, returns on touch
{
  const ap = await b.newPage({ viewport: { width: 1280, height: 720 }, hasTouch: true });
  await ap.goto('http://localhost:8080/?src=/media/test.mp4');
  await ap.waitForFunction(() => cvplayer.S.loaded, null, { timeout: 15000 });
  const hid = () => ap.evaluate(() => document.getElementById('controls').classList.contains('idle'));
  const cur = () => ap.evaluate(() => getComputedStyle(document.getElementById('stage')).cursor);
  check('paused: controls shown', !(await hid()));
  await ap.waitForTimeout(3600); check('paused: still shown after 3.6 s', !(await hid()));
  await ap.evaluate(() => cvplayer.setPlaying ? cvplayer.setPlaying(true) : document.getElementById('play').click());
  await ap.waitForTimeout(2000); check('playing: still shown at 2 s', !(await hid()));
  await ap.waitForTimeout(1900); check('playing: hidden after ~3 s', await hid());
  check('playing: cursor hidden', (await cur()) === 'none', await cur());
  await ap.touchscreen.tap(640, 300); await ap.waitForTimeout(350); check('touch brings controls back', !(await hid()));
  await ap.click('#play'); await ap.waitForTimeout(3600);
  check('pause keeps controls up', !(await hid()), await ap.evaluate(() => [cvplayer.S.playing, document.getElementById('controls').className]));
  await ap.touchscreen.tap(640, 300); await ap.waitForTimeout(400); check('tap while paused does not hide', !(await hid()));
}
await b.close();
