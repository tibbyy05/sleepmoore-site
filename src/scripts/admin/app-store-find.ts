/* How people find the app, under the App Store numbers: where downloads came from (App Store search,
   browsing, a website, another app), the path from being seen to downloading, referring sites and our
   link tags, where Sleep Moore ranks for sleep keywords in the US App Store, and downloads per country
   since launch. Read through public.admin_appstore_discovery; `asc-sync` fills it from Apple's
   Analytics Reports and Apple's public search. */
import { countryName, esc, fmtDate, icon, int, pct } from './format';

export type Source = { source_type: string; impressions: number | null; page_views: number | null; get_taps: number | null; downloads: number | null; all_downloads: number | null };
type Ref = { source_type?: string; source_info?: string; campaign?: string; downloads: number; page_views: number };
type Rank = { keyword: string; country: string; rank: number | null; total: number; top: string[]; week_ago: number | null; best: number | null };
export type Discovery = {
  state: { requested_at?: string; reports?: string[]; message?: string; waiting?: number; at?: string } | null;
  latest: string | null;
  first: string | null;
  instances: number;
  sources: Source[];
  referrers: Ref[];
  campaigns: Ref[];
  countries_all: { territory: string; downloads: number }[];
  ranks_day: string | null;
  ranks: Rank[];
};

type Ctx = {
  card: (title: string, body: string, o?: { sub?: string; end?: string; cls?: string; id?: string }) => string;
  emptyBox: (text?: string, ico?: string) => string;
  period: () => { label: string };
};

/** Apple's source names in plain words. */
const SOURCE: Record<string, [string, string]> = {
  'App Store search': ['Searching the App Store', 'magnifying-glass'],
  'App Store browse': ['Browsing the App Store', 'squares-four'],
  'Web referrer': ['A link on a website', 'globe'],
  'App referrer': ['A link in another app', 'app-window'],
  Notification: ['An App Store notification', 'bell'],
  'App Clip': ['An App Clip', 'app-window'],
  'Institutional purchase': ['School or business purchase', 'buildings'],
  Unavailable: ['Unknown', 'question'],
};
const sourceName = (s: string) => SOURCE[s]?.[0] ?? (s || 'Unknown');
const day = (iso: string) => fmtDate(new Date(`${iso}T12:00:00`));

export function findHtml(ctx: Ctx, d: Discovery | null) {
  if (!d) return '';
  return `
    <h2 class="app-part">${icon('compass')}How people find the app</h2>
    <div class="grid g2 find-grid">
      ${ctx.card('Where downloads come from', sourcesHtml(ctx, d), { sub: d.latest ? `${ctx.period().label} · Apple’s data up to ${esc(day(d.latest))}` : ctx.period().label })}
      ${ctx.card('Search ranks', ranksHtml(ctx, d), { sub: d.ranks_day ? `US App Store · checked ${esc(day(d.ranks_day))}` : 'US App Store' })}
    </div>
    <div class="grid g2 section-gap find-grid">
      ${ctx.card('Websites, apps and link tags', refsHtml(ctx, d), { sub: ctx.period().label })}
      ${ctx.card('Countries', countriesHtml(ctx, d), { sub: 'since launch' })}
    </div>`;
}

function sourcesHtml(ctx: Ctx, d: Discovery) {
  const st = d.state;
  if (!d.instances && st?.message && /Admin key/.test(st.message)) {
    return `${ctx.emptyBox('One step from you: Apple only switches these reports on for an Admin key. Make one in App Store Connect (Users and Access, Integrations, Team Keys, Admin role) and add it to the sync. It is only needed once.', 'lock-simple')}`;
  }
  if (!d.instances) {
    const asked = st?.requested_at ? ` Asked on ${esc(fmtDate(new Date(st.requested_at)))}.` : '';
    const why = st?.message && !/not built the reports/i.test(st.message) ? `<p class="note app-err">${icon('warning')} ${esc(st.message)}</p>` : '';
    return `${ctx.emptyBox(`Apple is preparing these reports. The first numbers usually arrive one or two days after they are asked for.${asked}`, 'hourglass')}${why}`;
  }
  const rows = d.sources.filter((s) => (s.impressions ?? 0) + (s.page_views ?? 0) + (s.all_downloads ?? 0) > 0);
  if (!rows.length) return ctx.emptyBox('Apple has no App Store visits or downloads for this period. Try a longer period.', 'compass');
  const dl = (s: Source) => s.downloads ?? s.all_downloads ?? 0;
  const total = rows.reduce((a, s) => a + dl(s), 0);
  const seen = rows.reduce((a, s) => a + (s.impressions ?? 0), 0);
  const views = rows.reduce((a, s) => a + (s.page_views ?? 0), 0);
  const best = [...rows].sort((a, b) => dl(b) - dl(a))[0];
  const verdict = total
    ? `Most downloads came from <b>${esc(sourceName(best.source_type).replace(/^A /, "a ").replace(/^Searching/, "searching").replace(/^Browsing/, "browsing"))}</b> (${int(dl(best))} of ${int(total)}).`
    : 'No downloads in this period yet.';
  const top = Math.max(...rows.map(dl), 1);
  return `
    <p class="find-verdict">${verdict}</p>
    <div class="find-path" title="Shown in App Store search results or lists, then the app’s page opened, then downloaded.">
      <div><span class="num">${int(seen)}</span><span class="faint">times seen in search or lists</span></div>${icon('caret-right')}
      <div><span class="num">${int(views)}</span><span class="faint">store page views</span></div>${icon('caret-right')}
      <div><span class="num">${int(total)}</span><span class="faint">downloads${views ? ` (${pct((total / views) * 100)} of page views)` : ''}</span></div>
    </div>
    <div class="funnel find-sources">${rows.sort((a, b) => dl(b) - dl(a) || (b.page_views ?? 0) - (a.page_views ?? 0)).map((s) => `
      <div class="fstep">
        <div class="fstep-top">${icon(SOURCE[s.source_type]?.[1] ?? 'question')}<b>${esc(sourceName(s.source_type))}</b><span class="v">${int(dl(s))}</span></div>
        <div class="fbar"><i style="width:${((dl(s) / top) * 100).toFixed(1)}%"></i></div>
        <div class="fdrop">${[
          s.impressions ? `seen ${int(s.impressions)}×` : '',
          s.page_views ? `${int(s.page_views)} page view${s.page_views === 1 ? '' : 's'}` : '',
          s.page_views && dl(s) ? `${pct((dl(s) / s.page_views) * 100)} downloaded` : '',
        ].filter(Boolean).join(' · ') || 'downloads only'}</div>
      </div>`).join('')}</div>
    <p class="note">${icon('info')} Apple’s own report, a day or two behind. Small numbers can be held back for privacy, so these can read lower than the download count above.</p>`;
}

function ranksHtml(ctx: Ctx, d: Discovery) {
  if (!d.ranks.length) return ctx.emptyBox('The first keyword check runs with the next sync.', 'magnifying-glass');
  const found = d.ranks.filter((r) => r.rank != null);
  const move = (r: Rank) => {
    if (r.week_ago == null && r.rank == null) return '';
    if (r.week_ago == null) return '<span class="faint">new</span>';
    if (r.rank == null) return `<span class="down">was #${int(r.week_ago)}</span>`;
    const diff = r.week_ago - r.rank;
    return diff === 0 ? '<span class="faint">same as last week</span>' : `<span class="${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '▲' : '▼'} ${int(Math.abs(diff))} vs last week</span>`;
  };
  return `
    <p class="find-verdict">${found.length ? `Sleep Moore shows up for <b>${int(found.length)} of ${int(d.ranks.length)}</b> searches.` : `Sleep Moore is not in the top 200 for any of these ${int(d.ranks.length)} searches yet.`}</p>
    <div class="find-ranks">${d.ranks.map((r) => `
      <div class="find-rank${r.rank == null ? ' none' : ''}">
        <span class="kw">${esc(r.keyword)}${r.keyword === 'sleep moore' ? ' <span class="faint">(only if they tap “Search for Sleep moore instead”)</span>' : r.keyword === 'sleep more' ? ' <span class="faint">(what an iPhone shows for “Sleep Moore”)</span>' : ''}</span>
        <span class="rk num">${r.rank == null ? 'not in top 200' : `#${int(r.rank)}`}</span>
        <span class="mv">${move(r)}</span>
        <span class="who faint" title="${esc(r.top.join(', '))}">#1 ${esc(r.top[0] ?? '—')}</span>
      </div>`).join('')}</div>
    <p class="note">${icon('info')} Checked once a day with Apple’s public search, which is close to but not exactly what an iPhone shows. Apple doesn’t share the words people typed before downloading.</p>`;
}

function refsHtml(ctx: Ctx, d: Discovery) {
  const list = (rows: Ref[], name: (r: Ref) => string) => rows.map((r) => `
    <div class="find-ref"><span>${esc(name(r))}</span><span class="faint">${int(r.page_views)} view${r.page_views === 1 ? '' : 's'}</span><b class="num">${int(r.downloads)}</b></div>`).join('');
  const refs = d.referrers, tags = d.campaigns;
  if (!refs.length && !tags.length) {
    return ctx.emptyBox(d.instances
      ? 'No referring website, app or link tag in this period. Apple hides small numbers here, so these appear once a source sends a few people.'
      : 'Appears with Apple’s first reports: which websites and apps send people, and which tagged links (website, YouTube) bring downloads.', 'link');
  }
  return `
    ${refs.length ? `<div class="find-head"><span>Website or app</span><span>Page views</span><span>Downloads</span></div>${list(refs, (r) => r.source_info || sourceName(r.source_type ?? ''))}` : ''}
    ${tags.length ? `<div class="find-head" style="margin-top:14px"><span>Link tag</span><span>Page views</span><span>Downloads</span></div>${list(tags, (r) => r.campaign ?? '')}` : ''}`;
}

function countriesHtml(ctx: Ctx, d: Discovery) {
  const list = d.countries_all;
  if (!list.length) return ctx.emptyBox('No downloads yet.', 'globe');
  const top = Math.max(...list.map((c) => c.downloads), 1);
  const total = list.reduce((a, c) => a + c.downloads, 0);
  return `
    <p class="find-verdict"><b>${int(total)}</b> download${total === 1 ? '' : 's'} from <b>${int(list.length)}</b> countr${list.length === 1 ? 'y' : 'ies'}.</p>
    <div class="funnel store-countries">${list.slice(0, 15).map((c) => `
    <div class="fstep">
      <div class="fstep-top"><b>${esc(countryName(c.territory))}</b><span class="v">${int(c.downloads)}</span></div>
      <div class="fbar"><i style="width:${((c.downloads / top) * 100).toFixed(1)}%"></i></div>
    </div>`).join('')}</div>`;
}
