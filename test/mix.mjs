// The shared mix page (/mix/): renders a good link and broken ones at phone and desktop sizes,
// presses Play and checks the Web Audio layers really start at the link's levels, then pauses.
// Fails on horizontal overflow, console errors, or a name that turned into markup.
// Usage, with a server on dist/ running (`npm run serve`): node test/mix.mjs [outDir]
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] || 'test/screens';
mkdirSync(out, { recursive: true });
const base = process.env.SITE_URL || 'http://localhost:8080';
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const failures = [];
const fail = (m) => failures.push(m);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const LINKS = {
  good: '/mix/?shared=rain:75,fire:70,wind:0&w=rainy-cabin&n=My%20cabin',
  // Sounds the site lacks (brainwaves), an unknown id, a world the site lacks, and a name that tries to be markup.
  mixed: '/mix/?shared=ocean:80,delta:40,bogus:90,wind:45,rain-pond:30&w=lighthouse-point&n=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3ESea%20night',
  nameless: '/mix/?shared=snow:60,fire:75',
  broken: '/mix/?shared=rain:&w=rainy-cabin',
  empty: '/mix/',
};
const sizes = [
  { name: 'phone', viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
  { name: 'desktop', viewport: { width: 1440, height: 900, deviceScaleFactor: 1 } },
];

for (const s of sizes) {
  for (const [key, path] of Object.entries(LINKS)) {
    const page = await browser.newPage();
    await page.setViewport(s.viewport);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('dialog', (d) => { fail(`${key}: a dialog opened (${d.message()})`); d.dismiss(); });
    await page.goto(base + path, { waitUntil: 'networkidle0' });
    await page.evaluateHandle('document.fonts.ready');
    await wait(2200);
    const info = await page.evaluate(() => ({
      h1: document.querySelector('h1')?.textContent?.trim(),
      broken: document.querySelector('[data-mix]')?.classList.contains('is-broken'),
      rows: [...document.querySelectorAll('[data-mix-levels] li')].map((li) => li.textContent?.trim()),
      open: document.querySelector('[data-mix-open]')?.getAttribute('href'),
      layers: document.querySelector('[data-mix]')?.getAttribute('data-layers'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      injected: !!document.querySelector('.mix-hero h1 img, [data-mix-levels] img'),
      title: document.title,
    }));
    if (info.overflow > 0) fail(`${key} ${s.name}: page scrolls sideways by ${info.overflow}px`);
    if (info.injected) fail(`${key} ${s.name}: the mix name became markup`);
    if ((key === 'broken' || key === 'empty') !== !!info.broken) fail(`${key} ${s.name}: broken state is ${info.broken}`);
    console.log(`${key} ${s.name}:`, JSON.stringify(info));
    await page.screenshot({ path: join(out, `mix-${key}-${s.name}.png`) });
    if (key === 'good') await page.screenshot({ path: join(out, `mix-${key}-${s.name}-full.png`), fullPage: true });

    if (key === 'good' || key === 'mixed') {
      await page.click('.mix-play');
      let audio = null;
      for (let i = 0; i < 40 && !(audio && audio.playing); i++) {
        await wait(250);
        audio = await page.evaluate(() => {
          const sm = window.__sleepMoore;
          return { playing: sm.playing, current: sm.current, ctx: sm.ctx?.state, time: sm.ctx?.currentTime, live: Object.fromEntries(Object.entries(sm.live).map(([id, l]) => [id, l.level])), problem: sm.problem };
        });
      }
      await wait(1500);
      const after = await page.evaluate(() => ({ time: window.__sleepMoore.ctx?.currentTime, label: document.querySelector('.mix-play [data-label]')?.textContent, state: document.querySelector('[data-mix-state]')?.textContent }));
      console.log(`  play:`, JSON.stringify(audio), JSON.stringify(after));
      const want = key === 'good' ? { rain: 75, fire: 70 } : { ocean: 80, wind: 45 };
      if (!audio?.playing || audio.current !== 'shared-mix') fail(`${key} ${s.name}: play did not start (${JSON.stringify(audio)})`);
      else if (JSON.stringify(audio.live) !== JSON.stringify(want)) fail(`${key} ${s.name}: live layers ${JSON.stringify(audio.live)}, wanted ${JSON.stringify(want)}`);
      if (!(after.time > (audio?.time ?? 0))) fail(`${key} ${s.name}: the audio clock is not moving`);
      await page.screenshot({ path: join(out, `mix-${key}-${s.name}-playing.png`) });
      await page.click('.mix-play');
      await wait(400);
      if (await page.evaluate(() => window.__sleepMoore.playing)) fail(`${key} ${s.name}: pause did not stop it`);
    }
    if (errors.length) fail(`${key} ${s.name}: console errors: ${errors.join(' | ')}`);
    await page.close();
  }
}
await browser.close();
if (failures.length) { console.error(`\n${failures.length} problem(s):\n- ` + failures.join('\n- ')); process.exit(1); }
console.log('mix page ok');
