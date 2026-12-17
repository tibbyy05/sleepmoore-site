/* The Google search and YouTube sections of the admin page. Numbers come from the `google-sync` edge
   function (Search Console and the YouTube Data API, read with a read-only Google service account)
   and are read through public.admin_google.
   Search: clicks, impressions, click rate and average position per day, with the searches, pages,
   countries and devices behind them. YouTube: the channel's public counters, snapshotted twice a
   day, so views in a period are the growth between two snapshots. */
import { alpha2, type AppCtx } from './app-store';
import { lineChart, type Point } from './chart';
import { ago, countryName, esc, fmtDate, icon, int, num, pct } from './format';

type Row = Record<string, any> & { key: string };
type Totals = { clicks: number; impressions: number; position: number | null };
type Sitemap = { path: string; submitted: string; downloaded: string; errors: number; warnings: number; pending: boolean; urls: number };
type Video = { id: string; title: string; published: string; thumb: string; seconds: number; short: boolean; live: string };
type Snap = { views: number; likes: number; comments: number; subscribers: number | null; day: string };
type Data = {
  state: {
    synced_at: string | null; ok: boolean; errors: { step: string; message: string }[];
    search: { site?: string; sitemaps?: Sitemap[] };
    youtube: { channel?: { id: string; title: string; thumb: string; videos: number }; videos?: Video[] };
  } | null;
  search_latest: string | null;
  search_series: { day: string; clicks: number; impressions: number; position: number | null }[];
  search_totals: Totals;
  search_prev: Totals;
  search_rows: Partial<Record<'query' | 'page' | 'country' | 'device', { key: string; clicks: number; impressions: number; position: number | null }[]>>;
  yt_now: Record<string, Snap>;
  yt_before: Record<string, Snap>;
  yt_series: { day: string; views: number; subscribers: number | null }[];
  yt_first: string | null;
};

const SITE = 'https://sleepmoore.app/';
const GSC = `https://search.google.com/search-console/performance/search-analytics?resource_id=${encodeURIComponent(SITE)}`;
const STUDIO = 'https://studio.youtube.com/';

type SearchMetric = 'clicks' | 'impressions' | 'ctr' | 'position';
const SEARCH: { id: SearchMetric; label: string; help: string }[] = [
  { id: 'clicks', label: 'Clicks', help: 'Times someone clicked through to sleepmoore.app from a Google search.' },
  { id: 'impressions', label: 'Impressions', help: 'Times a sleepmoore.app page was shown in Google results, whether or not anyone scrolled to it.' },
  { id: 'ctr', label: 'Click rate', help: 'Clicks divided by impressions.' },
  { id: 'position', label: 'Average position', help: 'Where the site appeared on average in the results. 1 is the top; lower is better.' },
];
let searchMetric: SearchMetric = 'clicks';
let cache: { key: string; at: number; data: Data } | null = null;
let chartOff: (() => void) | null = null;
let bound: { host: HTMLElement; fn: (e: Event) => void } | null = null;
let syncing = false;

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayDate = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const ctr = (t: { clicks: number; impressions: number }) => (t.impressions ? (t.clicks / t.impressions) * 100 : null);

export async function loadGoogle(ctx: AppCtx, force = false) {
  const p = ctx.period();
  const key = `${ymd(p.from)}|${ymd(p.to)}`;
  if (!force && cache && cache.key === key && Date.now() - cache.at < 60000) return cache.data;
  const { data, error } = await ctx.db.rpc('admin_google', { p_from: ymd(p.from), p_to: ymd(p.to) });
  if (error) throw error;
  cache = { key, at: Date.now(), data: data as Data };
  return cache.data;
}

async function load(host: HTMLElement, ctx: AppCtx, force: boolean) {
  if (!host.innerHTML) host.innerHTML = `<div class="card"><div class="card-body"><span class="skel" style="width:40%"></span><span class="skel" style="width:70%;margin-top:12px"></span></div></div>`;
  else host.classList.add('loading-veil');
  try {
    const d = await loadGoogle(ctx, force);
    if (!ctx.isCurrent()) return null;
    host.classList.remove('loading-veil');
    return d;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err?.code === 'PGRST202' || /could not find the function/i.test(err?.message ?? '')) {
      host.classList.remove('loading-veil');
      host.innerHTML = ctx.card('Google data is not set up yet', ctx.emptyBox('The Google tables and sync are not installed on the database yet.', 'magnifying-glass'));
      return null;
    }
    ctx.handleError(e, host);
    return null;
  }
}

function bindClicks(host: HTMLElement, ctx: AppCtx, redraw: () => void) {
  if (bound) bound.host.removeEventListener('click', bound.fn);
  const fn = (e: Event) => {
    const t = e.target as HTMLElement;
    const m = t.closest<HTMLElement>('[data-search-metric]');
    if (m) { searchMetric = m.dataset.searchMetric as SearchMetric; redraw(); return; }
    if (t.closest('[data-google-sync]')) syncNow(host, ctx, redraw);
  };
  host.addEventListener('click', fn);
  bound = { host, fn };
  ctx.onCleanup(() => { host.removeEventListener('click', fn); chartOff?.(); chartOff = null; });
}

async function syncNow(host: HTMLElement, ctx: AppCtx, redraw: () => void) {
  if (syncing) return;
  syncing = true;
  const btn = host.querySelector<HTMLButtonElement>('[data-google-sync]');
  if (btn) { btn.disabled = true; btn.classList.add('is-spinning'); }
  try {
    const { data, error } = await ctx.db.functions.invoke('google-sync', { body: { trigger: 'manual' } });
    if (error) ctx.toast('Sync failed. Try again in a minute.', true);
    else if (data?.ok) ctx.toast(`Synced: ${int(data.search_days)} days of search, ${int(data.videos)} videos`);
    else ctx.toast(`Synced with gaps: ${data?.errors?.[0]?.message ?? 'see the note at the top'}`, true);
  } catch { ctx.toast('Sync failed. Check your connection.', true); }
  syncing = false;
  cache = null;
  if (ctx.isCurrent()) redraw();
}

const syncLine = (d: Data) => {
  const at = d.state?.synced_at;
  return `<div class="g-sync faint">${at ? `Updated ${esc(ago(at))}` : 'Not synced yet'} · <button class="link-btn" type="button" data-google-sync>${icon('arrows-clockwise')}Sync now</button></div>`;
};

const errorCard = (d: Data, step: string, what: string) => {
  const e = d.state?.errors?.find((x) => x.step === step || x.step === 'sync');
  if (!e) return '';
  const perm = /sufficient permission|403/.test(e.message);
  return `<div class="card app-alert"><div class="card-body">${icon('warning-circle')}<div><b>${esc(what)} could not be read on the last sync.</b>
    <p class="faint" style="margin:4px 0 0">${perm ? 'Google has not given the dashboard’s reader access to Search Console yet. Owner: Search Console › Settings › Users and permissions › Add user, sleepmoore-dashboard@ai-genda-475423.iam.gserviceaccount.com, permission Restricted.' : esc(e.message)}</p></div></div></div>`;
};

// ---------- Google search ----------
export async function renderSearch(host: HTMLElement, ctx: AppCtx, force = false) {
  const d = await load(host, ctx, force);
  if (!d) return;
  const redraw = () => renderSearch(host, ctx, false);
  bindClicks(host, ctx, redraw);
  const t = d.search_totals, pt = d.search_prev, compare = ctx.compare();
  const value = (m: SearchMetric, x: Totals) => (m === 'ctr' ? ctr(x) : m === 'position' ? x.position : x[m]);
  const fmt = (m: SearchMetric, v: number | null) => (v == null ? '—' : m === 'ctr' ? pct(v) : m === 'position' ? v.toFixed(1) : num(v));
  const latest = d.search_latest ? fmtDate(dayDate(d.search_latest)) : null;
  const rows = d.search_rows ?? {};
  const tr = ctx.trendTitle('Clicks from Google', t.clicks, pt.clicks);
  const hasData = t.impressions > 0;

  host.innerHTML = `
    ${ctx.brief({ ...tr, facts: [
      `<b class="num">${esc(int(t.impressions))}</b> times shown in Google`,
      `<b class="num">${esc(int(t.clicks))}</b> ${t.clicks === 1 ? 'click' : 'clicks'}`,
      t.position != null ? `average position <b class="num">${esc(t.position.toFixed(1))}</b>` : 'no position yet',
    ] })}
    ${errorCard(d, 'search', 'Search Console')}
    ${hasData ? `<div class="card section-gap-b" id="gsc-opps"><div class="card-head"><h2>Close to page 1</h2><span class="faint">Last 28 days</span></div><div class="card-body"><span class="skel" style="width:60%"></span><span class="skel" style="width:80%;margin-top:10px"></span></div></div>` : ''}
    <div class="card">
      <div class="kpis app-kpis">${SEARCH.map((m) => `
        <button class="kpi" type="button" aria-pressed="${m.id === searchMetric}" data-search-metric="${m.id}" title="${esc(m.help)}">
          <span class="kpi-label">${esc(m.label)}</span>
          <span class="kpi-value num">${esc(fmt(m.id, value(m.id, t)))}</span>
          <span class="kpi-prev">${compare ? `${ctx.delta(value(m.id, t), value(m.id, pt), m.id === 'position')} <span class="faint">vs ${esc(fmt(m.id, value(m.id, pt)))}</span>` : esc(ctx.period().label)}</span>
        </button>`).join('')}
      </div>
      <div class="chart-wrap"><div class="chart" id="search-chart"></div></div>
      <p class="note" style="padding:0 18px 14px;margin:0">${icon('info')} ${esc(SEARCH.find((m) => m.id === searchMetric)!.help)} Google publishes these about two days behind${latest ? `; latest day in: ${esc(latest)}` : ''}. ${syncLine(d)}</p>
    </div>
    <div class="grid g2 section-gap">
      ${ctx.card('What people searched', searchTable(ctx, 'gsc-queries', rows.query ?? [], 'Search', (k) => esc(k)), {
        sub: 'Google hides rare searches, so these add up to less than the total',
        end: ctx.exportBtn('gsc-queries', toRows(rows.query), csvCols('Search')),
      })}
      ${ctx.card('Pages people landed on', searchTable(ctx, 'gsc-pages', rows.page ?? [], 'Page', (k) => {
        const path = k.replace(/^https?:\/\/[^/]+/, '') || '/';
        return `<a href="${esc(k)}" target="_blank" rel="noopener">${esc(path)}</a>`;
      }), { end: ctx.exportBtn('gsc-pages', toRows(rows.page), csvCols('Page')) })}
    </div>
    <div class="grid g2 section-gap">
      ${ctx.card('Countries', bars(ctx, (rows.country ?? []).map((r) => ({ ...r, key: countryName(alpha2(r.key.toUpperCase())) }))), { sub: 'by times shown' })}
      ${ctx.card('Devices', bars(ctx, (rows.device ?? []).map((r) => ({ ...r, key: r.key.charAt(0) + r.key.slice(1).toLowerCase() }))), { sub: 'by times shown' })}
    </div>
    <div class="section-gap">${ctx.card('Sitemaps', sitemaps(ctx, d.state?.search?.sitemaps ?? []), {
      sub: 'The list of pages Google is told about',
      end: `<a class="btn btn-sm btn-ghost" href="${GSC}" target="_blank" rel="noopener">${icon('arrow-up-right')}Open Search Console</a>`,
    })}</div>`;

  chartOff?.();
  const chart = host.querySelector<HTMLElement>('#search-chart')!;
  const pts: Point[] = d.search_series.map((s) => ({
    t: dayDate(s.day),
    v: !d.search_latest || s.day > d.search_latest ? null : searchMetric === 'ctr' ? ctr(s) ?? 0 : searchMetric === 'position' ? s.position : s[searchMetric],
  }));
  chartOff = lineChart(chart, { cur: pts, prev: null, bucket: 'day', fmt: (v) => fmt(searchMetric, v), label: SEARCH.find((m) => m.id === searchMetric)!.label });
  const opps = host.querySelector<HTMLElement>('#gsc-opps');
  if (opps) fillOpportunities(opps, ctx).catch(() => { opps.remove(); });
  if (!hasData) chart.insertAdjacentHTML('beforeend', `<div class="chart-empty">${d.state?.synced_at && !d.state.errors.some((e) => e.step === 'search') ? 'No Google searches showed the site in this period' : 'Waiting for the first Search Console sync'}</div>`);
}

// ---------- Close to page 1 ----------
// Searches where a page already shows on page 1 or 2 (position 4 to 20). Each page is fetched from
// this site and checked for the searched words in its title, headings and text, which gives a
// concrete next step. A heuristic, not a promise: Google weighs much more than words on the page.
const STOP = new Set(['a', 'an', 'and', 'app', 'apps', 'are', 'at', 'best', 'can', 'do', 'for', 'free', 'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'the', 'to', 'vs', 'what', 'when', 'with', 'you', 'your']);
let oppCache: { at: number; html: string } | null = null;

async function fillOpportunities(host: HTMLElement, ctx: AppCtx) {
  if (oppCache && Date.now() - oppCache.at < 600000) { host.querySelector('.card-body')!.innerHTML = oppCache.html; return; }
  const to = new Date(), from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 28);
  const { data, error } = await ctx.db.rpc('admin_google', { p_from: ymd(from), p_to: ymd(new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)) });
  if (error) throw error;
  const pairs = ((data as Data).search_rows as Record<string, { key: string; clicks: number; impressions: number; position: number | null }[]>).pair ?? [];
  const all = pairs.map((r) => { const [query, page] = r.key.split('\t'); return { ...r, query, page }; });
  // A search the site already holds in the top 3 with another page is not an opportunity.
  const best = new Map<string, number>();
  for (const r of all) if (r.position != null) best.set(r.query, Math.min(best.get(r.query) ?? 99, r.position));
  const list = all
    .filter((r) => r.position != null && r.position >= 4 && r.position <= 20 && r.impressions >= 3 && r.page?.startsWith(SITE) && (best.get(r.query) ?? 99) >= 4)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 8);
  let html: string;
  if (!list.length) {
    html = ctx.emptyBox('No searches sit between positions 4 and 20 yet. As Google shows the site more, the ones worth working on appear here.', 'magnifying-glass');
  } else {
    const pages = new Map<string, Promise<{ title: string; heads: string; text: string } | null>>();
    const read = (url: string) => {
      if (!pages.has(url)) pages.set(url, fetch(new URL(url).pathname).then((r) => (r.ok ? r.text() : null)).then((h) => {
        if (!h) return null;
        const doc = new DOMParser().parseFromString(h, 'text/html');
        const txt = (s: string) => Array.from(doc.querySelectorAll(s)).map((n) => n.textContent ?? '').join(' ').toLowerCase();
        return { title: (doc.title + ' ' + (doc.querySelector('meta[name="description"]')?.getAttribute('content') ?? '')).toLowerCase(), heads: txt('h1,h2,h3'), text: txt('main') || txt('body') };
      }).catch(() => null));
      return pages.get(url)!;
    };
    // Which pages the home page links to already, so the advice does not repeat what is done.
    const home = await fetch('/').then((x) => (x.ok ? x.text() : '')).catch(() => '');
    const fromHome = new Set(Array.from(new DOMParser().parseFromString(home, 'text/html').querySelectorAll('a[href^="/"]')).map((a) => a.getAttribute('href')!));
    const rows = await Promise.all(list.map(async (r) => {
      const p = await read(r.page);
      const words = r.query.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length > 1 && !STOP.has(w));
      const has = (hay: string) => (w: string) => hay.includes(w.replace(/s$/, ''));
      let tip = 'Open the page in Search Console to see what else ranks for it.';
      if (p) {
        const missText = words.filter((w) => !has(p.text + ' ' + p.heads + ' ' + p.title)(w));
        const inHeads = words.every(has(p.heads));
        const inTitle = words.every(has(p.title));
        if (missText.length) tip = `The page never says “${missText.join(' ')}”. Add a sentence or section that answers “${r.query}”.`;
        else if (!inTitle && !inHeads) tip = `Put “${r.query}” in the page title or a heading; the words are only in the body now.`;
        else if (!inHeads) tip = `Add a heading that uses “${r.query}”.`;
        else if (!inTitle) tip = `Work “${r.query}” into the page title, which is what people see in the results.`;
        else tip = fromHome.has(new URL(r.page).pathname)
          ? 'The page already uses these words and the home page links to it. A link from a related guide using these words, or a mention on another site, is the next step.'
          : 'The page already uses these words in its title and headings. Link to it from the home page or a guide to lift it.';
      }
      const path = r.page.replace(/^https?:\/\/[^/]+/, '') || '/';
      return `<div class="opp">
        <div class="opp-top"><b>“${esc(r.query)}”</b><span class="pill ${r.position! <= 10 ? 'good' : 'neutral'}">${r.position! <= 10 ? 'Page 1' : 'Page 2'} · position ${esc(r.position!.toFixed(1))}</span></div>
        <div class="faint opp-meta"><a href="${esc(r.page)}" target="_blank" rel="noopener">${esc(path)}</a> · shown ${esc(int(r.impressions))} times · ${esc(int(r.clicks))} ${r.clicks === 1 ? 'click' : 'clicks'}</div>
        <p class="opp-tip">${icon('arrow-right')}${esc(tip)}</p>
      </div>`;
    }));
    html = `<div class="opps">${rows.join('')}</div><p class="note" style="margin:12px 0 0">${icon('info')} Searches where a page shows at position 4 to 20, most-shown first. Moving into the top 3 is where most clicks happen. Tips come from checking each page’s words, so treat them as a starting point.</p>`;
  }
  oppCache = { at: Date.now(), html };
  if (host.isConnected) host.querySelector('.card-body')!.innerHTML = html;
}

const toRows = (list?: { key: string; clicks: number; impressions: number; position: number | null }[]): Row[] => (list ?? []).map((r) => ({ ...r }));
const csvCols = (label: string) => [
  { id: 'key', label, get: (r: Row) => r.key },
  { id: 'clicks', label: 'Clicks', get: (r: Row) => r.clicks },
  { id: 'impressions', label: 'Impressions', get: (r: Row) => r.impressions },
  { id: 'ctr', label: 'Click rate %', get: (r: Row) => (r.impressions ? Math.round((r.clicks / r.impressions) * 1000) / 10 : null) },
  { id: 'position', label: 'Position', get: (r: Row) => r.position },
];

function searchTable(ctx: AppCtx, id: string, list: { key: string; clicks: number; impressions: number; position: number | null }[], label: string, cell: (k: string) => string) {
  if (!list.length) return ctx.emptyBox('Nothing yet for this period.', 'magnifying-glass');
  const cols = csvCols(label).map((c) => ({
    ...c,
    ...(c.id === 'key' ? { html: (r: Row) => `<span class="k"><span>${cell(r.key)}</span></span>` } : {}),
    ...(c.id === 'ctr' ? { label: 'Click rate', fmt: (v: number | null) => pct(v) } : {}),
    ...(c.id === 'position' ? { fmt: (v: number | null) => (v == null ? '—' : v.toFixed(1)) } : {}),
    ...(c.id === 'clicks' || c.id === 'impressions' ? { fmt: (v: number) => int(v) } : {}),
  }));
  return ctx.table(id, toRows(list), cols, { sort: 'impressions', limit: 10 });
}

function bars(ctx: AppCtx, list: { key: string; clicks: number; impressions: number }[]) {
  if (!list.length) return ctx.emptyBox('Nothing yet for this period.', 'globe');
  const top = Math.max(...list.map((c) => c.impressions), 1);
  return `<div class="funnel store-countries">${list.slice(0, 10).map((c) => `
    <div class="fstep">
      <div class="fstep-top"><b>${esc(c.key)}</b><span class="v">${int(c.impressions)}</span></div>
      <div class="fbar"><i style="width:${((c.impressions / top) * 100).toFixed(1)}%"></i></div>
      <div class="fdrop">${int(c.clicks)} ${c.clicks === 1 ? 'click' : 'clicks'}</div>
    </div>`).join('')}</div>`;
}

function sitemaps(ctx: AppCtx, list: Sitemap[]) {
  if (!list.length) return ctx.emptyBox('No sitemap information yet.', 'file-text');
  return `<div class="app-status">${list.map((s) => `
    <div class="app-status-row"><span>${esc(s.path.replace(/^https?:\/\/[^/]+/, ''))} <span class="faint">· ${esc(int(s.urls))} pages · read by Google ${s.downloaded ? esc(ago(s.downloaded)) : 'not yet'}</span></span>
      ${s.errors ? `<span class="pill bad">${icon('x-circle')}${esc(int(s.errors))} errors</span>` : s.warnings ? `<span class="pill warn">${icon('warning-circle')}${esc(int(s.warnings))} warnings</span>` : s.pending ? `<span class="pill neutral">${icon('hourglass')}Pending</span>` : `<span class="pill good">${icon('check-circle')}OK</span>`}
    </div>`).join('')}</div>`;
}

// ---------- YouTube ----------
export async function renderYouTube(host: HTMLElement, ctx: AppCtx, force = false) {
  const d = await load(host, ctx, force);
  if (!d) return;
  const redraw = () => renderYouTube(host, ctx, false);
  bindClicks(host, ctx, redraw);
  const yt = d.state?.youtube ?? {};
  const videos = yt.videos ?? [];
  const now = d.yt_now ?? {}, before = d.yt_before ?? {};
  const ch = now.channel, chBefore = before.channel;
  // Views in the period: growth since the last snapshot before it. Tracking began on yt_first, so a
  // period that starts earlier only counts from then.
  const startedLate = !chBefore;
  const gained = (id: string) => (now[id] ? now[id].views - (before[id]?.views ?? (startedLate ? now[id].views : 0)) : 0);
  const periodViews = ch ? (chBefore ? ch.views - chBefore.views : 0) : 0;
  const subs = ch?.subscribers ?? null;
  const subsGained = ch && chBefore && ch.subscribers != null && chBefore.subscribers != null ? ch.subscribers - chBefore.subscribers : null;
  const first = d.yt_first ? fmtDate(dayDate(d.yt_first)) : null;

  const rows: Row[] = videos.map((v) => ({
    key: v.id, title: v.title, thumb: v.thumb, published: v.published, kind: v.live !== 'none' ? 'Live' : v.short ? 'Short' : 'Video',
    views: now[v.id]?.views ?? 0, period: before[v.id] ? gained(v.id) : null, likes: now[v.id]?.likes ?? 0, comments: now[v.id]?.comments ?? 0,
  }));
  const cols = [
    { id: 'title', label: 'Video', get: (r: Row) => r.title, html: (r: Row) => `<a class="yt-row" href="https://www.youtube.com/watch?v=${esc(r.key)}" target="_blank" rel="noopener">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" width="96" height="54" loading="lazy">` : ''}<span><b>${esc(r.title)}</b><span class="faint">${esc(r.kind)} · ${esc(fmtDate(new Date(r.published)))}</span></span></a>` },
    { id: 'views', label: 'Views', get: (r: Row) => r.views, fmt: (v: number) => int(v) },
    { id: 'period', label: 'In this period', get: (r: Row) => r.period, fmt: (v: number | null) => (v == null ? '—' : `+${int(v)}`) },
    { id: 'likes', label: 'Likes', get: (r: Row) => r.likes, fmt: (v: number) => int(v) },
    { id: 'comments', label: 'Comments', get: (r: Row) => r.comments, fmt: (v: number) => int(v) },
  ];
  const kpi = (label: string, value: string, sub: string, help: string) => `<div class="kpi kpi-static" title="${esc(help)}"><span class="kpi-label">${esc(label)}</span><span class="kpi-value num">${esc(value)}</span><span class="kpi-prev">${sub}</span></div>`;

  host.innerHTML = `
    ${ctx.brief({
      title: startedLate ? `YouTube: ${int(ch?.views ?? 0)} views in total` : periodViews > 0 ? `${int(periodViews)} YouTube ${periodViews === 1 ? 'view' : 'views'} ${ctx.period().label.toLowerCase()}` : `No new YouTube views ${ctx.period().label.toLowerCase()}`,
      tone: periodViews > 0 ? 'up' : 'flat',
      facts: [
        `<b class="num">${esc(subs == null ? '—' : int(subs))}</b> subscribers`,
        `<b class="num">${esc(int(videos.length))}</b> videos`,
        startedLate && first ? `counting daily from ${esc(first)}` : `<b class="num">${esc(int(ch?.views ?? 0))}</b> views all time`,
      ],
    })}
    ${errorCard(d, 'youtube', 'YouTube')}
    <div class="card">
      <div class="kpis app-kpis">
        ${kpi('Views in period', startedLate ? '—' : int(periodViews), startedLate ? `Tracking from ${esc(first ?? 'today')}` : esc(ctx.period().label), 'Growth in the channel’s public view count over the period.')}
        ${kpi('Total views', int(ch?.views ?? 0), 'All time', 'Every view across all videos and streams.')}
        ${kpi('Subscribers', subs == null ? '—' : int(subs), subsGained == null ? 'All time' : `${subsGained >= 0 ? '+' : ''}${esc(int(subsGained))} in period`, 'People subscribed to the channel.')}
        ${kpi('Videos', int(videos.length), `${esc(int(videos.filter((v) => v.short).length))} Shorts`, 'Public uploads on the channel.')}
      </div>
      <div class="chart-wrap"><div class="chart" id="yt-chart"></div></div>
      <p class="note" style="padding:0 18px 14px;margin:0">${icon('info')} Views per day from YouTube’s public counters, read twice a day. Watch time and where viewers came from are in <a href="${STUDIO}" target="_blank" rel="noopener">YouTube Studio</a>. ${syncLine(d)}</p>
    </div>
    <div class="section-gap">${ctx.card('Videos', rows.length ? ctx.table('yt-videos', rows, cols, { sort: 'views', limit: 25 }) : ctx.emptyBox('No videos read yet.', 'play-circle'), {
      sub: yt.channel?.title ?? '',
      end: `${ctx.exportBtn('yt-videos', rows, cols)}<a class="btn btn-sm btn-ghost" href="https://www.youtube.com/channel/${esc(yt.channel?.id ?? '')}" target="_blank" rel="noopener">${icon('arrow-up-right')}Open channel</a>`,
    })}</div>`;

  chartOff?.();
  const chart = host.querySelector<HTMLElement>('#yt-chart')!;
  // Daily views are the difference between consecutive snapshots. A snapshot dated D (UTC, taken
  // early morning and evening) holds the counters at about the end of local day D - 1.
  const snaps = d.yt_series;
  const byDay = new Map<string, number>();
  const dayBefore = (s: string) => { const t = dayDate(s); return ymd(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1)); };
  for (let i = 1; i < snaps.length; i++) byDay.set(dayBefore(snaps[i].day), Math.max(0, snaps[i].views - snaps[i - 1].views));
  const p = ctx.period();
  const pts: Point[] = [];
  const today = ymd(new Date());
  for (let t = new Date(p.from); t < p.to; t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1)) {
    const k = ymd(t);
    pts.push({ t, v: k > today ? null : byDay.has(k) ? byDay.get(k)! : (d.yt_first && k >= d.yt_first && k < today ? 0 : null) });
  }
  chartOff = lineChart(chart, { cur: pts, prev: null, bucket: 'day', fmt: num, label: 'YouTube views' });
  if (!byDay.size) chart.insertAdjacentHTML('beforeend', `<div class="chart-empty">Daily views appear after the second day of tracking${first ? ` (started ${esc(first)})` : ''}</div>`);
}
