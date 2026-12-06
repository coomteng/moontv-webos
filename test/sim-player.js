/* Player check on the TV simulator page (<bridge>/sim): the app runs in the simulator's iframe and
 * is driven only through the simulator's remote buttons, the way a person would use it.
 * Opens the first 继续观看 card whose title contains TITLE, then checks: playback goes through
 * /adcut, no ad segment is loaded across the first cut, and the "+10 秒" note goes away.
 * Read-only against the bridge: every write (play records, favourites, skip config) is blocked.
 * Playback here is hls.js; the TV's native player still has to be checked on the device.
 * Run: NODE_PATH=<puppeteer-core dir> BRIDGE=http://<bridge>:8788 TITLE=<part of a title in 继续观看> node test/sim-player.js
 * Optional: SHOTS=<dir> for screenshots, SIM_HTML=sim/index.html to test the local simulator page. */
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const BRIDGE = process.env.BRIDGE || 'http://127.0.0.1:8788';
const TITLE = process.env.TITLE || '';
const SHOTS = process.env.SHOTS || '';
const SIM_HTML = process.env.SIM_HTML || '';   /* test a local sim/index.html instead of the bridge's */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log((c ? '  ok   ' : '  FAIL ') + m); if (!c) fails++; };
const waitFor = async (what, fn, ms = 40000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(200); }
  ok(false, 'timeout: ' + what); return false;
};

(async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: 'new',
    /* the last flag is for SIM_HTML: Chrome takes a page answered by this script for a public one
       and then blocks its requests to a bridge on the LAN */
    args: ['--no-sandbox', '--window-size=2600,1300', '--autoplay-policy=no-user-gesture-required', '--mute-audio',
      '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 2600, height: 1300 });
  const errs = []; page.on('pageerror', (e) => errs.push(String(e)));
  const playlists = []; const segments = []; let blocked = 0; let cutText = '';
  page.on('response', async (r) => { if (/\/adcut\?/.test(r.url()) && r.status() === 200) cutText = await r.text().catch(() => ''); });
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const u = r.url();
    if (u.startsWith(BRIDGE) && r.method() !== 'GET' && !/\/probe$/.test(u)) {
      blocked++; return r.respond({ status: 200, contentType: 'application/json', body: 'null' });
    }
    if (SIM_HTML && u === BRIDGE + '/sim') return r.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(SIM_HTML) });
    if (/\/adcut\?/.test(u)) playlists.push('adcut'); else if (/\.m3u8(\?|$)/.test(u)) playlists.push('original');
    else if (/\.ts(\?|$)/.test(u)) segments.push(u);
    r.continue();
  });
  await page.goto(BRIDGE + '/sim', { waitUntil: 'load', timeout: 60000 });
  const app = () => page.frames().find((f) => /\/tv\/index\.html/.test(f.url()));
  await waitFor('app in the simulator', async () => { const f = app(); return !!f && f.evaluate(() => !!window.HLS_SHIM && !!document.querySelector('.view.active')); });
  const tv = app();
  const press = (k) => page.click('#remote button.k[data-k="' + k + '"]');   /* a click on the drawn remote */
  const view = () => tv.evaluate(() => (document.querySelector('.view.active') || {}).id);
  const video = () => tv.evaluate(() => { const v = document.getElementById('video'); return { t: v.currentTime, dur: v.duration || 0, paused: v.paused, ready: v.readyState }; });
  const label = () => tv.evaluate(() => document.getElementById('osd-state').textContent);
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: SHOTS + '/' + name + '.png' }); };

  /* home: move right along the 继续观看 row to the wanted card, OK */
  await waitFor('a focused record card', () => tv.evaluate(() => !!document.querySelector('.card-record.focus')), 30000);
  for (let i = 0; i < 12; i++) {
    const text = await tv.evaluate(() => (document.querySelector('.focus') || {}).textContent || '');
    if (text.indexOf(TITLE) >= 0) break;
    await press(39); await sleep(250);
  }
  const card = await tv.evaluate(() => (document.querySelector('.focus') || {}).textContent || '');
  ok(card.indexOf(TITLE) >= 0, 'focused the 继续观看 card: ' + card.replace(/\s+/g, ' ').slice(0, 40));
  await shot('1-home');
  await press(13);
  await waitFor('player view', async () => (await view()) === 'player');
  await waitFor('playback', async () => { const v = await video(); return v.ready >= 3 && v.dur > 0 && !v.paused; });
  let v = await video();
  const title = await tv.evaluate(() => document.getElementById('osd-title').textContent);
  console.log('       playing: ' + title + ' at ' + v.t.toFixed(0) + ' s of ' + v.dur.toFixed(1) + ' s; playlist requests: ' + playlists.join(','));
  ok(playlists[0] === 'adcut' && playlists.indexOf('original') < 0, 'the 继续观看 card plays through /adcut only');

  /* where the first ad block was cut: the first #EXT-X-DISCONTINUITY inside the cut playlist */
  let at = 0, seamAt = -1;
  for (const line of cutText.split('\n')) {
    if (line.startsWith('#EXT-X-DISCONTINUITY') && at > 1) { seamAt = at; break; }
    if (line.startsWith('#EXTINF:')) at += parseFloat(line.slice(8));
  }
  ok(seamAt > 0, 'the cut playlist has a cut at ' + seamAt.toFixed(1) + ' s');
  ok(!/adjump/.test(cutText), 'the cut playlist lists no ad segment');

  /* go to ~20 s before the cut with the remote: ⏪/⏩ are 60 s, ◀/▶ are 10 s */
  const target = seamAt - 20;
  for (let i = 0; i < 60; i++) {
    v = await video();
    const d = target - v.t;
    if (Math.abs(d) <= 6) break;
    await press(Math.abs(d) >= 45 ? (d > 0 ? 417 : 412) : (d > 0 ? 39 : 37));
    await sleep(350);
  }
  await waitFor('playing before the cut', async () => { const x = await video(); return x.ready >= 3 && !x.paused; });
  v = await video();
  console.log('       positioned at ' + v.t.toFixed(1) + ' s, cut at ' + seamAt.toFixed(1) + ' s');
  ok(Math.abs(v.t - target) < 15, 'reached the place before the cut with the remote keys');
  segments.length = 0;
  let last = v.t, stall = 0, worst = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    await sleep(500);
    v = await video();
    if (v.t - last < 0.05) { stall += 0.5; worst = Math.max(worst, stall); } else stall = 0;
    last = v.t;
    if (v.t > seamAt + 8) break;
  }
  await shot('2-after-cut');
  ok(v.t > seamAt + 8, 'playback ran across the cut (now ' + v.t.toFixed(1) + ' s)');
  ok(worst <= 3, 'no stall longer than 3 s at the cut (worst ' + worst + ' s)');
  ok(segments.length > 0 && !segments.some((s) => /adjump/.test(s)), 'none of the ' + segments.length + ' segments loaded across the cut is an ad');

  /* the "+10 秒" note: one ▶ on the remote, inside the buffer */
  await waitFor('buffer ahead', () => tv.evaluate(() => { const x = document.getElementById('video'); return x.buffered.length && x.buffered.end(x.buffered.length - 1) - x.currentTime > 25; }));
  /* every text the centre label takes (with hls.js, "缓冲中…" replaces the note within a moment) */
  await tv.evaluate(() => {
    const s = document.getElementById('osd-state'); window.__labels = [];
    new MutationObserver(() => window.__labels.push(s.textContent)).observe(s, { childList: true, characterData: true, subtree: true });
  });
  const before = (await video()).t;
  await press(39);
  await sleep(3000);
  const labels = await tv.evaluate(() => window.__labels);
  const l1 = await label(); const after = (await video()).t;
  await shot('3-after-seek');
  console.log('       ▶ once: label went ' + JSON.stringify(labels) + ', is now ' + JSON.stringify(l1) + '; position ' + before.toFixed(1) + ' -> ' + after.toFixed(1));
  ok(/\+10/.test(labels[0] || ''), 'the note shows on ▶');
  ok(l1 === '', 'the note is gone 3 s later');
  ok(after - before > 9 && after - before < 16, 'one ▶ moved the position by 10 s plus 3 s of playing, not more');
  /* the same key from the computer keyboard, with the simulator page (not the TV) in focus */
  await page.click('#side h1');
  const kb0 = (await video()).t;
  await page.keyboard.press('ArrowRight');
  await sleep(3000);
  const kb1 = (await video()).t;
  ok(kb1 - kb0 > 9 && kb1 - kb0 < 16, 'one → on the keyboard moved the position by 10 s, not more (' + kb0.toFixed(1) + ' -> ' + kb1.toFixed(1) + ')');
  ok(errs.length === 0, 'no page errors ' + JSON.stringify(errs.slice(0, 2)));
  console.log('       blocked writes: ' + blocked);
  await browser.close();
  console.log(fails ? fails + ' FAILED' : 'all ok');
  process.exit(fails ? 1 : 0);
})();
