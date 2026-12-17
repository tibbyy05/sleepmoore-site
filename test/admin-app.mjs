// Visual and behaviour check for the admin App section without touching the real database: a fake
// signed-in session, and every Supabase call answered from fixtures (App Store downloads, reviews and
// ratings; a beta that is live, 30 days of numbers, builds, testers, feedback with a screenshot). Renders desktop and phone, fails on console
// errors or overflow, then presses Sync now. Needs a server on dist/: SITE_URL=http://localhost:8080
// node test/admin-app.mjs [outDir]
import puppeteer from 'puppeteer-core';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] || 'test/screens';
mkdirSync(out, { recursive: true });
const base = process.env.SITE_URL || 'http://localhost:8080';
const SUPA = 'https://texlatkkshmbyojkjbnc.supabase.co';
const shot = readFileSync(new URL('../public/press/sleep-moore-01-cabin-440.webp', import.meta.url));

const day = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
const series = Array.from({ length: 30 }, (_, i) => {
  const n = 29 - i, k = Math.max(0, 12 - Math.abs(n - 8));
  return { day: day(n), views: k * 6, joined: k * 3, declined: k, installs: k * 3 + (n < 3 ? 4 : 0), sessions: k * 9, crashes: n === 5 ? 2 : 0, feedback: n % 7 === 0 ? 1 : 0, web_clicks: k * 4, web_people: k * 3,
    store_clicks: k * 5, downloads: k * 7 + (n < 14 ? 3 : 0), redownloads: k, app_updates: n === 10 ? 20 : 0, reviews: n === 1 || n === 12 ? 1 : 0 };
});
const sum = (k) => series.reduce((a, s) => a + s[k], 0);
// How people find the app: Apple's sources, referrers and tags, keyword ranks, countries since launch.
const discovery = {
  state: { requested_at: day(20), reports: ['App Store Discovery and Engagement Standard'], message: '' }, latest: day(2), first: day(20), instances: 40,
  sources: [
    { source_type: 'App Store search', impressions: 1840, page_views: 210, get_taps: 64, downloads: 58, all_downloads: 61 },
    { source_type: 'Web referrer', impressions: null, page_views: 74, get_taps: 30, downloads: 27, all_downloads: 27 },
    { source_type: 'App referrer', impressions: null, page_views: 41, get_taps: 12, downloads: 11, all_downloads: 12 },
    { source_type: 'App Store browse', impressions: 960, page_views: 35, get_taps: 6, downloads: 5, all_downloads: 5 },
  ],
  referrers: [{ source_type: 'Web referrer', source_info: 'sleepmoore.app', downloads: 24, page_views: 66 }, { source_type: 'App referrer', source_info: 'YouTube', downloads: 9, page_views: 33 }],
  campaigns: [{ campaign: 'website', downloads: 21, page_views: 58 }, { campaign: 'youtube-ocean', downloads: 6, page_views: 19 }],
  countries_all: [{ territory: 'US', downloads: 74 }, { territory: 'GB', downloads: 12 }, { territory: 'SN', downloads: 1 }],
  ranks_day: day(0),
  ranks: [
    { keyword: 'sleep moore', country: 'us', rank: 1, total: 200, top: ['Sleep Moore: Sound Worlds', 'Hatch Sleep'], week_ago: 1, best: 1 },
    { keyword: 'rain sounds', country: 'us', rank: 38, total: 200, top: ['Rain Rain Sleep Sounds'], week_ago: 52, best: 38 },
    { keyword: 'white noise', country: 'us', rank: 141, total: 200, top: ['White Noise Lite'], week_ago: 120, best: 120 },
    { keyword: 'sleep sounds', country: 'us', rank: null, total: 200, top: ['White Noise Deep Sleep Sounds'], week_ago: null, best: null },
  ],
};
const fixture = {
  state: {
    synced_at: new Date(Date.now() - 42 * 60000).toISOString(), ok: true, errors: [],
    ratings: { at: new Date().toISOString(), avg: 4.7, count: 23, by: { us: { avg: 4.8, count: 18 }, gb: { avg: 4.4, count: 5 } } },
    app: { id: '6837736590', name: 'Sleep Moore', bundle_id: 'app.sleepmoore', sku: 'sleepmoore' },
    groups: [
      { id: 'g1', name: 'Friends', internal: false, link_enabled: true, link: 'https://testflight.apple.com/join/cuHuf5fK', link_limit: 10000, feedback_enabled: true,
        testers: { total: 118, state: { INVITED: 6, ACCEPTED: 21, INSTALLED: 91 }, invite: { PUBLIC_LINK: 109, EMAIL: 9 } } },
      { id: 'g2', name: 'Team', internal: true, link_enabled: false, link: '', link_limit: null, feedback_enabled: true,
        testers: { total: 2, state: { INSTALLED: 2 }, invite: { EMAIL: 2 } } },
    ],
    builds: [
      { id: 'b3', number: '3', version: '1.0', uploaded: new Date(Date.now() - 2 * 86400000).toISOString(), expires: new Date(Date.now() + 88 * 86400000).toISOString(), expired: false, processing: 'VALID', internal_state: 'IN_BETA_TESTING', external_state: 'IN_BETA_TESTING', min_os: '17.0' },
      { id: 'b2', number: '2', version: '1.0', uploaded: new Date(Date.now() - 80 * 86400000).toISOString(), expires: new Date(Date.now() + 10 * 86400000).toISOString(), expired: false, processing: 'VALID', internal_state: 'IN_BETA_TESTING', external_state: 'BETA_APPROVED', min_os: '17.0' },
      { id: 'b1', number: '1', version: '1.0', uploaded: new Date(Date.now() - 100 * 86400000).toISOString(), expires: new Date(Date.now() - 10 * 86400000).toISOString(), expired: true, processing: 'VALID', internal_state: 'EXPIRED', external_state: 'EXPIRED', min_os: '17.0' },
    ],
  },
  series,
  totals: Object.fromEntries(['views', 'joined', 'declined', 'installs', 'sessions', 'crashes', 'feedback', 'web_clicks', 'web_people',
    'store_clicks', 'downloads', 'redownloads', 'app_updates', 'reviews'].map((k) => [k, sum(k)])),
  declines: { not_relevant: 0.2, not_clear: 0.3, not_interesting: 0.5 },
  build_totals: { b3: { installs: 40, sessions: 210, crashes: 0, feedback: 1 }, b2: { installs: 88, sessions: 540, crashes: 2, feedback: 3 } },
  feedback: [
    { id: 'f1', kind: 'screenshot', created_at: new Date(Date.now() - 3 * 3600000).toISOString(), build: '1.0 (3)', comment: 'Love the rain in Rainy Cabin. Could the fire be a little quieter by default?', email: 'tester@example.com', device: 'iPhone 16 Pro', os: '18.1', locale: 'en_US', connection: 'WIFI', battery: 64, uptime_ms: 120000, images: [{ path: 'f1/0.jpg', w: 440, h: 956 }] },
    { id: 'f2', kind: 'crash', created_at: new Date(Date.now() - 2 * 86400000).toISOString(), build: '1.0 (2)', comment: 'It closed when I locked the phone.', email: '', device: 'iPhone 13', os: '17.6', locale: 'en_GB', connection: 'MOBILE_DATA', battery: 21, uptime_ms: 3000, images: [] },
  ],
  feedback_total: 4,
  countries: [
    { territory: 'US', downloads: 310, redownloads: 12, updates: 15 },
    { territory: 'GB', downloads: 64, redownloads: 3, updates: 4 },
    { territory: 'CA', downloads: 22, redownloads: 0, updates: 1 },
  ],
  sales_latest: day(1),
  downloads_total: 512,
  reviews: [
    { id: 'r1', created_at: new Date(Date.now() - 20 * 3600000).toISOString(), rating: 2, title: 'Timer stops the rain too early', body: 'Lovely sounds but the sleep timer cut out after ten minutes even though I set an hour.', territory: 'USA', reply: '', reply_state: '' },
    { id: 'r2', created_at: new Date(Date.now() - 12 * 86400000).toISOString(), rating: 5, title: 'Finally sleeping through', body: 'The Rainy Cabin with the fire turned down is perfect. No ads, no account, just works.', territory: 'GBR', reply: 'Thank you, sleep well!', reply_state: 'PUBLISHED' },
  ],
  reviews_total: 2,
  runs: [
    { started_at: new Date(Date.now() - 42 * 60000).toISOString(), finished_at: new Date().toISOString(), trigger: 'schedule', ok: true, calls: 14, error: '' },
    { started_at: new Date(Date.now() - 222 * 60000).toISOString(), finished_at: new Date().toISOString(), trigger: 'manual', ok: true, calls: 14, error: '' },
  ],
  scheduled: true,
};

// The period before: fewer installs and testers, no crashes, so the arrows and summary have something to say.
const before = { ...fixture, series: series.map((s) => ({ ...s, installs: Math.round(s.installs * 0.7), joined: Math.round(s.joined * 0.8), crashes: 0, downloads: Math.round(s.downloads * 0.5) })) };
before.totals = Object.fromEntries(Object.keys(fixture.totals).map((k) => [k, before.series.reduce((a, s) => a + s[k], 0)]));

const session = {
  access_token: 'test', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'test',
  user: { id: '00000000-0000-0000-0000-000000000000', aud: 'authenticated', role: 'authenticated', email: 'admin@example.com' },
};

const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new', args: ['--no-sandbox'] });
const problems = [];
let synced = 0;
for (const size of [{ name: 'desktop', vp: { width: 1440, height: 1000 } }, { name: 'phone', vp: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } }]) {
  const page = await browser.newPage();
  await page.setViewport(size.vp);
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (!url.startsWith(SUPA)) return req.continue();
    const json = (body, status = 200) => req.respond({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    if (url.includes('/rpc/admin_appstore_discovery')) return json(discovery);
    if (url.includes('/rpc/admin_appstore')) return json(new Date(JSON.parse(req.postData() || '{}').p_to).getTime() < Date.now() - 86400000 ? before : fixture);
    if (url.includes('/rpc/admin_live')) return json({ now: 0, pages: [], minutes: [], feed: [] });
    if (req.method() === 'POST' && url.includes('/storage/v1/object/sign/appstore-feedback')) return json(fixture.feedback.flatMap((f) => f.images.map((i) => i.path)).map((p) => ({ path: p, signedURL: `/object/sign/appstore-feedback/${p}?token=t`, error: null })));
    if (url.includes('/storage/v1/object/sign/')) return req.respond({ status: 200, contentType: 'image/webp', headers: { 'access-control-allow-origin': '*' }, body: shot });
    if (url.includes('/functions/v1/asc-sync')) { synced++; return json({ ok: true, configured: true, calls: 14, points: 96, feedback: 4, errors: [] }); }
    if (url.includes('/auth/v1/user')) return json(session.user);
    return json({});
  });
  await page.evaluateOnNewDocument((s) => { localStorage.setItem('sm-admin-auth', JSON.stringify(s)); localStorage.setItem('sm-no-track', '1'); }, session);
  await page.goto(`${base}/admin/#appstore`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#appstore .app-kpis', { timeout: 10000 }).catch(() => problems.push(`${size.name}: App section did not render`));
  await new Promise((r) => setTimeout(r, 600));
  // TestFlight sits in a closed "Beta testing" panel under the App Store numbers; open it like the owner would.
  if (await page.$eval('[data-beta]', (d) => d.open).catch(() => null) !== false) problems.push(`${size.name}: Beta testing panel should start closed`);
  await page.click('[data-beta] > summary');
  await page.waitForFunction(() => document.querySelector('#app-chart svg'), { timeout: 5000 }).catch(() => {});
  // Screenshots load lazily: bring the first into view and wait for it, as a person scrolling would.
  await page.evaluate(() => document.querySelector('.app-shots img')?.scrollIntoView());
  await page.waitForFunction(() => (document.querySelector('.app-shots img')?.naturalWidth ?? 0) > 0, { timeout: 8000 }).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0));
  const checks = await page.evaluate(() => {
    const v = document.querySelector('#appstore');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      status: v?.textContent?.includes('Live for testers'),
      link: !!v?.querySelector('[data-app-copy]'),
      builds: v?.querySelectorAll('table[data-table="app-builds"] tbody tr').length,
      feedback: v?.querySelectorAll('.app-fb:not(.store-review)').length,
      reviews: v?.querySelectorAll('.store-review').length,
      storeChart: !!v?.querySelector('#store-chart svg'),
      rating: v?.querySelector('.store-kpis .kpi-static .kpi-value')?.textContent?.trim(),
      shot: (v?.querySelector('.app-shots img')?.naturalWidth ?? 0) > 0,
      chart: !!v?.querySelector('#app-chart svg'),
      brief: v?.querySelector('.brief-title')?.textContent ?? '',
      alerts: v?.querySelectorAll('.brief-alerts .pill').length ?? 0,
      deltas: v?.querySelectorAll('.app-kpis:not(.store-kpis) .delta').length ?? 0,
      storeDeltas: v?.querySelectorAll('.store-kpis .delta').length ?? 0,
      buildCard: getComputedStyle(v?.querySelector('table[data-table="app-builds"] tbody tr') ?? document.body).display,
    };
  });
  if (checks.overflow > 0) problems.push(`${size.name}: horizontal overflow ${checks.overflow}px`);
  if (!checks.status) problems.push(`${size.name}: beta status missing`);
  if (!checks.link) problems.push(`${size.name}: public link missing`);
  if (checks.builds !== 3) problems.push(`${size.name}: expected 3 builds, got ${checks.builds}`);
  if (checks.feedback !== 2) problems.push(`${size.name}: expected 2 feedback items, got ${checks.feedback}`);
  if (!checks.shot) problems.push(`${size.name}: screenshot not loaded from storage`);
  if (!checks.chart) problems.push(`${size.name}: chart missing`);
  if (checks.reviews !== 2) problems.push(`${size.name}: expected 2 reviews, got ${checks.reviews}`);
  if (!checks.storeChart) problems.push(`${size.name}: App Store chart missing`);
  if (checks.rating !== '4.7') problems.push(`${size.name}: rating was "${checks.rating}"`);
  if (checks.storeDeltas !== 5) problems.push(`${size.name}: expected 5 arrows on the App Store numbers, got ${checks.storeDeltas}`);
  if (!/^Downloads up \d+% on the week before$/.test(checks.brief)) problems.push(`${size.name}: summary headline was "${checks.brief}"`);
  if (checks.alerts !== 2) problems.push(`${size.name}: expected 2 summary alerts (the new review and the tester's crash report), got ${checks.alerts}`);
  if (checks.deltas !== 8) problems.push(`${size.name}: expected 8 up/down arrows on the numbers, got ${checks.deltas}`);
  if (size.name === 'phone' && checks.buildCard !== 'grid') problems.push(`phone: builds should show as cards, row display is ${checks.buildCard}`);
  // Switching the chart metric must not add duplicate handlers or break the chart.
  await page.click('[data-app-metric="installs"]');
  await page.click('[data-app-metric="web_clicks"]');
  await page.click('[data-store-metric="store_clicks"]');
  if (!(await page.$eval('[data-store-metric="store_clicks"]', (b) => b.getAttribute('aria-pressed') === 'true'))) problems.push(`${size.name}: App Store metric switch failed`);
  if (!(await page.$eval('[data-app-metric="web_clicks"]', (b) => b.getAttribute('aria-pressed') === 'true'))) problems.push(`${size.name}: metric switch failed`);
  await page.screenshot({ path: join(out, `admin-app-${size.name}.png`), fullPage: true });
  if (size.name === 'desktop') {
    await page.click('[data-app-sync]');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.startsWith('Synced'), { timeout: 8000 }).catch(() => problems.push('desktop: sync toast missing'));
    if (synced !== 1) problems.push(`desktop: expected one sync call, got ${synced}`);
  }
  if (errors.length) problems.push(`${size.name}: console errors: ${errors.join(' | ').slice(0, 400)}`);
  await page.close();
}
// Before the migration is applied the database answers PGRST202: the tab must explain, not error.
{
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (!url.startsWith(SUPA)) return req.continue();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors });
    if (url.includes('/rpc/admin_appstore')) return req.respond({ status: 404, contentType: 'application/json', headers: cors, body: JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public.admin_appstore(p_from, p_to, p_tz) in the schema cache' }) });
    return req.respond({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(url.includes('/rpc/admin_live') ? { now: 0, pages: [], minutes: [], feed: [] } : {}) });
  });
  await page.evaluateOnNewDocument((s) => { localStorage.setItem('sm-admin-auth', JSON.stringify(s)); localStorage.setItem('sm-no-track', '1'); }, session);
  await page.goto(`${base}/admin/#appstore`, { waitUntil: 'networkidle0' });
  const text = await page.$eval('#appstore', (v) => v.textContent ?? '');
  if (!text.includes('not set up yet')) problems.push('not-installed: the App tab did not explain the missing setup');
  if (await page.$('#login:not([hidden])')) problems.push('not-installed: the admin was signed out');
  if (errors.length) problems.push(`not-installed: page errors: ${errors.join(' | ').slice(0, 300)}`);
  await page.close();
}
await browser.close();
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('admin App section: App Store and TestFlight rendered from fixtures on desktop and phone, metric switches and Sync now work');
