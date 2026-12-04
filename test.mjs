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
await b.close();
