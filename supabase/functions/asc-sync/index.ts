// Reads TestFlight and App Store data from App Store Connect and stores it for the admin dashboard
// (public.appstore_save). Runs every three hours from pg_cron, and on demand when an admin presses
// "Sync now". Deploy with verify_jwt off: this function checks callers itself (the cron secret from
// Vault, or a signed-in admin).
//
// Apple's metrics endpoints reject `limit` unless grouped or filtered, so they are called without it.
//
// Edge secrets (supabase secrets set ...):
//   ASC_KEY_ID       the API key's ID (App Store Connect > Users and Access > Integrations)
//   ASC_ISSUER_ID    the issuer ID shown on the same page
//   ASC_PRIVATE_KEY  the contents of the downloaded AuthKey_<id>.p8 file
//   ASC_APP_ID       optional; Sleep Moore's Apple ID, 6837736590 by default
//   ASC_VENDOR_NUMBER optional; the vendor number on Payments and Financial Reports (AI-GENDA LLC, 95305652 by default)
//   ASC_SALES_KEY_ID / ASC_SALES_PRIVATE_KEY  optional; a second key with the Sales or Finance role, used
//                    only for the daily sales reports when the main key's role cannot read them
//   ASC_ADMIN_KEY_ID / ASC_ADMIN_PRIVATE_KEY  optional; an Admin key, used only to ask Apple for the
//                    analytics reports the first time (only Admin may). Revoke it once the reports exist.
//
// App Store side: customer reviews (no reviewer names stored), daily Sales Summary reports (downloads,
// redownloads, updates per country; each day fetched once, Apple publishes it the next morning Pacific
// time) and star ratings per storefront from the public iTunes lookup.
//
// How people find the app: Apple's Analytics Reports (App Store Discovery and Engagement, App Store
// Downloads; Standard and Detailed), asked for once and then read one daily instance at a time, and a
// daily keyword rank check against Apple's public search API. Both run after the main save, so a slow
// report download never costs the rest of the sync.
//
// Testers are counted, never stored by name or email. Feedback screenshots are copied into the private
// `appstore-feedback` bucket because Apple's image links expire.
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const db = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const ANON = Deno.env.get('SUPABASE_ANON_KEY')!;

const API = 'https://api.appstoreconnect.apple.com';
const APP_ID = Deno.env.get('ASC_APP_ID') || '6837736590';
const ORIGIN = /^https:\/\/(www\.)?sleepmoore\.app$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const BUCKET = 'appstore-feedback';
const VENDOR = Deno.env.get('ASC_VENDOR_NUMBER') || '95305652';
// Sales reports start when the app went back on sale under AI-GENDA LLC (it was off sale from
// 2026-11-24, the personal vendor 95206634 has no reports for this key); storefronts for star ratings.
const SALES_FROM = '2026-12-07';
const STOREFRONTS = ['us', 'gb', 'ca', 'au', 'ie', 'nz', 'de', 'fr', 'es', 'it', 'nl', 'se', 'in', 'br', 'mx', 'jp'];

type Json = Record<string, any>;
type Point = { kind: 'link' | 'build' | 'app'; entity: string; day: string; v: Json };

// ---------- HTTP plumbing ----------
function cors(req: Request) {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ORIGIN.test(origin) ? origin : 'https://sleepmoore.app',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}
const reply = (req: Request, status: number, body: Json) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

// ---------- App Store Connect auth: an ES256 JWT, valid for 20 minutes ----------
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = (s: string) => b64url(new TextEncoder().encode(s));
const cached = new Map<string, { token: string; exp: number }>();
type KeyName = 'main' | 'sales' | 'admin';
const PREFIX: Record<KeyName, string> = { main: 'ASC_', sales: 'ASC_SALES_', admin: 'ASC_ADMIN_' };
const hasKey = (k: KeyName) => !!(Deno.env.get(PREFIX[k] + 'KEY_ID') && Deno.env.get(PREFIX[k] + 'PRIVATE_KEY'));
const hasSalesKey = () => hasKey('sales');

async function appleToken(which: KeyName = 'main') {
  if (which !== 'main' && !hasKey(which)) which = 'main';
  const now = Math.floor(Date.now() / 1000);
  const hit = cached.get(which);
  if (hit && hit.exp - 60 > now) return hit.token;
  const prefix = PREFIX[which];
  const keyId = Deno.env.get(prefix + 'KEY_ID')!, issuer = Deno.env.get('ASC_ISSUER_ID')!;
  const pem = (Deno.env.get(prefix + 'PRIVATE_KEY') ?? '').replace(/\\n/g, '\n');
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const exp = now + 19 * 60;
  const unsigned = `${b64urlText(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))}.${b64urlText(JSON.stringify({ iss: issuer, iat: now, exp, aud: 'appstoreconnect-v1' }))}`;
  // WebCrypto returns the raw r||s signature, which is exactly what JWS ES256 expects.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned)));
  const token = `${unsigned}.${b64url(sig)}`;
  cached.set(which, { token, exp });
  return token;
}

let calls = 0;
class AppleError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** GET from Apple with a timeout, retrying rate limits and server errors with backoff. */
async function apple(pathOrUrl: string): Promise<Json> {
  return (await appleRes(pathOrUrl)).json();
}

async function appleRes(pathOrUrl: string, which: KeyName = 'main'): Promise<Response> {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
  for (let attempt = 0; ; attempt++) {
    calls++;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${await appleToken(which)}` }, signal: AbortSignal.timeout(20000) });
    if (res.ok) return res;
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < 2) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1500 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, Math.min(wait, 8000)));
      continue;
    }
    let detail = res.statusText;
    try { detail = (await res.json()).errors?.[0]?.detail ?? detail; } catch { /* not JSON */ }
    throw new AppleError(res.status, `${res.status} ${detail}`.slice(0, 300));
  }
}

/** POST JSON to Apple (only used to ask for analytics reports). */
async function applePost(path: string, body: Json, which: KeyName = 'main'): Promise<Json> {
  calls++;
  const res = await fetch(API + path, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${await appleToken(which)}`, 'Content-Type': 'application/json' },
  });
  if (res.ok) return res.json();
  let detail = res.statusText;
  try { detail = (await res.json()).errors?.[0]?.detail ?? detail; } catch { /* not JSON */ }
  throw new AppleError(res.status, `${res.status} ${detail}`.slice(0, 300));
}

/** Follows `links.next` up to a page cap. */
async function all(path: string, maxPages = 10) {
  const data: Json[] = [], included: Json[] = [];
  let next: string | undefined = path;
  for (let i = 0; next && i < maxPages; i++) {
    const page = await apple(next);
    data.push(...(page.data ?? []));
    included.push(...(page.included ?? []));
    next = page.links?.next;
  }
  return { data, included };
}

const day = (iso: string) => iso.slice(0, 10);
const metricPoints = (kind: Point['kind'], entity: string, res: Json): Point[] =>
  (res.data ?? []).flatMap((group: Json) => (group.dataPoints ?? []).map((p: Json) => ({ kind, entity, day: day(p.start), v: p.values ?? {} })));

// ---------- One sync ----------
async function sync(known: Set<string>, salesDays: string[]) {
  const errors: { step: string; message: string }[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); } catch (e) {
      errors.push({ step: name, message: e instanceof Error ? e.message : String(e) });
      // A bad key fails every step the same way: stop early instead of repeating it.
      if (e instanceof AppleError && (e.status === 401 || e.status === 403) && name === 'app') throw e;
      return null;
    }
  };
  const points: Point[] = [];

  const app = await step('app', async () => {
    const a = (await apple(`/v1/apps/${APP_ID}?fields[apps]=name,bundleId,sku,primaryLocale`)).data;
    return { id: a.id, name: a.attributes.name, bundle_id: a.attributes.bundleId, sku: a.attributes.sku };
  });

  const groups = (await step('groups', async () => {
    const { data } = await all(`/v1/apps/${APP_ID}/betaGroups?limit=50&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,publicLinkLimit,publicLinkLimitEnabled,feedbackEnabled,createdDate`);
    return Promise.all(data.map(async (g) => {
      const a = g.attributes;
      // Counts only: how many testers are in each state, and how they joined.
      const testers = await step(`testers ${a.name}`, async () => {
        const { data: ts } = await all(`/v1/betaGroups/${g.id}/betaTesters?limit=200&fields[betaTesters]=inviteType,state`, 50);
        const by = (k: string) => ts.reduce((m: Json, t) => ((m[t.attributes[k] ?? 'UNKNOWN'] = (m[t.attributes[k] ?? 'UNKNOWN'] ?? 0) + 1), m), {});
        return { total: ts.length, state: by('state'), invite: by('inviteType') };
      });
      if (a.publicLinkEnabled || !a.isInternalGroup) {
        await step(`link usage ${a.name}`, async () => {
          points.push(...metricPoints('link', g.id, await apple(`/v1/betaGroups/${g.id}/metrics/publicLinkUsages`)));
        });
      }
      return {
        id: g.id, name: a.name, internal: a.isInternalGroup, created: a.createdDate, feedback_enabled: a.feedbackEnabled,
        link_enabled: !!a.publicLinkEnabled, link: a.publicLink ?? '', link_limit: a.publicLinkLimitEnabled ? a.publicLinkLimit : null,
        testers,
      };
    }));
  })) ?? undefined;

  const builds = (await step('builds', async () => {
    const res = await apple(`/v1/builds?filter[app]=${APP_ID}&sort=-uploadedDate&limit=15&include=buildBetaDetail,preReleaseVersion`
      + '&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,minOsVersion,buildBetaDetail,preReleaseVersion'
      + '&fields[buildBetaDetails]=internalBuildState,externalBuildState&fields[preReleaseVersions]=version,platform');
    const inc = new Map<string, Json>((res.included ?? []).map((x: Json) => [`${x.type}:${x.id}`, x]));
    const list = (res.data ?? []).map((b: Json) => {
      const detail = inc.get(`buildBetaDetails:${b.relationships?.buildBetaDetail?.data?.id}`)?.attributes ?? {};
      const pre = inc.get(`preReleaseVersions:${b.relationships?.preReleaseVersion?.data?.id}`)?.attributes ?? {};
      return {
        id: b.id, number: b.attributes.version, version: pre.version ?? '', platform: pre.platform ?? 'IOS',
        uploaded: b.attributes.uploadedDate, expires: b.attributes.expirationDate, expired: !!b.attributes.expired,
        processing: b.attributes.processingState, min_os: b.attributes.minOsVersion ?? '',
        internal_state: detail.internalBuildState ?? '', external_state: detail.externalBuildState ?? '',
      };
    });
    // Usage for builds testers can still open, plus the newest few.
    await Promise.all(list.filter((b: Json, i: number) => !b.expired || i < 3).map((b: Json) =>
      step(`build usage ${b.number}`, async () => {
        points.push(...metricPoints('build', b.id, await apple(`/v1/builds/${b.id}/metrics/betaBuildUsages`)));
      })));
    return list;
  })) ?? undefined;

  // Apple only returns this per tester (groupBy is required): add the testers up per day, so no
  // individual's usage is stored.
  await step('tester usage', async () => {
    const perTester = metricPoints('app', APP_ID, await apple(`/v1/apps/${APP_ID}/metrics/betaTesterUsages?period=P30D&groupBy=betaTesters&limit=200`));
    const days = new Map<string, Json>();
    for (const p of perTester) {
      const sum = days.get(p.day) ?? {};
      for (const [k, v] of Object.entries(p.v)) if (typeof v === 'number') sum[k] = (sum[k] ?? 0) + v;
      days.set(p.day, sum);
    }
    days.forEach((v, d) => points.push({ kind: 'app', entity: APP_ID, day: d, v }));
  });

  const feedback: Json[] = [];
  const buildName = (id?: string) => {
    const b = builds?.find((x: Json) => x.id === id);
    return b ? `${b.version} (${b.number})` : '';
  };
  const common = (s: Json, kind: 'screenshot' | 'crash') => {
    const a = s.attributes;
    const buildId = s.relationships?.build?.data?.id ?? '';
    return {
      id: s.id, kind, created_at: a.createdDate, build_id: buildId, build: buildName(buildId), comment: a.comment ?? '', email: a.email ?? '',
      device: a.deviceModel ?? '', os: a.osVersion ?? '', locale: a.locale ?? '', connection: a.connectionType ?? '',
      battery: a.batteryPercentage ?? null, uptime_ms: a.appUptimeInMilliseconds ?? null, images: [] as Json[],
    };
  };
  await step('screenshot feedback', async () => {
    const { data } = await all(`/v1/apps/${APP_ID}/betaFeedbackScreenshotSubmissions?sort=-createdDate&limit=50`, 2);
    for (const s of data) {
      const row = common(s, 'screenshot');
      if (!known.has(s.id)) {
        // Copy the images now: Apple's links expire.
        for (const [i, img] of (s.attributes.screenshots ?? []).slice(0, 6).entries()) {
          const ok = await step(`screenshot ${s.id}`, async () => {
            const res = await fetch(img.url, { signal: AbortSignal.timeout(20000) });
            if (!res.ok) throw new Error(`image ${res.status}`);
            const type = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
            const path = `${s.id}/${i}.${type === 'image/png' ? 'png' : 'jpg'}`;
            const { error } = await db.storage.from(BUCKET).upload(path, await res.arrayBuffer(), { contentType: type, upsert: true });
            if (error) throw error;
            return { path, w: img.width ?? null, h: img.height ?? null };
          });
          if (ok) row.images.push(ok);
        }
      }
      feedback.push(row);
    }
  });
  await step('crash feedback', async () => {
    const { data } = await all(`/v1/apps/${APP_ID}/betaFeedbackCrashSubmissions?sort=-createdDate&limit=50`, 2);
    feedback.push(...data.map((s) => common(s, 'crash')));
  });

  // ---------- App Store ----------
  const reviews = (await step('reviews', async () => {
    const { data, included } = await all(`/v1/apps/${APP_ID}/customerReviews?sort=-createdDate&limit=200&include=response`
      + '&fields[customerReviews]=rating,title,body,createdDate,territory,response&fields[customerReviewResponses]=responseBody,state', 5);
    const replies = new Map<string, Json>(included.filter((x) => x.type === 'customerReviewResponses').map((x) => [x.id, x.attributes ?? {}]));
    return data.map((r) => {
      const a = r.attributes, reply = replies.get(r.relationships?.response?.data?.id) ?? {};
      return {
        id: r.id, created_at: a.createdDate, rating: a.rating, title: a.title ?? '', body: a.body ?? '', territory: a.territory ?? '',
        reply: reply.responseBody ?? '', reply_state: reply.state ?? '',
      };
    });
  })) ?? undefined;

  const ratings = (await step('ratings', async () => {
    const by: Json = {};
    await Promise.all(STOREFRONTS.map(async (c) => {
      const res = await fetch(`https://itunes.apple.com/lookup?id=${APP_ID}&country=${c}`, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return;
      const r = (await res.json()).results?.[0];
      if (r?.userRatingCount) by[c] = { avg: r.averageUserRating, count: r.userRatingCount };
    }));
    const list = Object.values(by) as { avg: number; count: number }[];
    const count = list.reduce((a, v) => a + v.count, 0);
    const avg = count ? list.reduce((a, v) => a + v.avg * v.count, 0) / count : null;
    return { at: new Date().toISOString(), avg: avg == null ? null : Math.round(avg * 100) / 100, count, by };
  })) ?? undefined;

  // One Sales Summary report per day not stored yet, newest first. A missing report (404) means no
  // sales that day once it is two days old; a newer one may simply not be published yet.
  const sales: Json[] = [];
  await step('sales', async () => {
    const have = new Set(salesDays);
    const todo: string[] = [];
    for (let t = Date.now() - 86400000; todo.length < 21; t -= 86400000) {
      const d = new Date(t).toISOString().slice(0, 10);
      if (d < SALES_FROM) break;
      if (!have.has(d)) todo.push(d);
    }
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    for (const d of todo) {
      let res: Response;
      try {
        res = await appleRes(`/v1/salesReports?filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY`
          + `&filter[version]=1_1&filter[vendorNumber]=${VENDOR}&filter[reportDate]=${d}`, 'sales');
      } catch (e) {
        if (e instanceof AppleError && e.status === 404) {
          if (d <= twoDaysAgo) sales.push({ day: d, territory: '' });
          continue;
        }
        // Before a day's report is published Apple can answer 500 instead of 404 (seen on the new vendor): try again next run.
        if (e instanceof AppleError && e.status >= 500 && d > twoDaysAgo) continue;
        if (e instanceof AppleError && e.status === 403) {
          throw new Error('The API key cannot read sales reports. Give it the Sales or Finance role, or add a second key with one of them.');
        }
        throw e;
      }
      const text = await new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text();
      const [head, ...lines] = text.trim().split('\n');
      const col: Record<string, number> = Object.fromEntries(head.split('\t').map((h, i) => [h.trim(), i]));
      const per = new Map<string, Json>();
      for (const line of lines) {
        const f = line.split('\t');
        if (f[col['Apple Identifier']]?.trim() !== APP_ID) continue;
        const type = f[col['Product Type Identifier']]?.trim() ?? '';
        const units = Number(f[col['Units']]) || 0;
        const cc = f[col['Country Code']]?.trim() || '??';
        const row = per.get(cc) ?? { day: d, territory: cc, downloads: 0, redownloads: 0, updates: 0 };
        if (/^F?1/.test(type)) row.downloads += units;
        else if (/^F?3/.test(type)) row.redownloads += units;
        else if (/^F?7/.test(type)) row.updates += units;
        per.set(cc, row);
      }
      sales.push({ day: d, territory: '' }, ...per.values());
    }
  });

  // Leave out what could not be read (undefined drops from the JSON), so the last good copy is kept.
  return { ok: errors.length === 0, app: app ?? undefined, groups, builds, points, feedback, reviews, ratings, sales, errors };
}

// ---------- How people find the app ----------
// Apple's report names; Standard covers everyone, Detailed adds the referrer and our campaign tag.
const REPORTS: { re: RegExp; report: 'engagement' | 'downloads' }[] = [
  { re: /^App Store Discovery and Engagement (Standard|Detailed)$/i, report: 'engagement' },
  { re: /^App (Store )?Downloads (Standard|Detailed)$/i, report: 'downloads' },
];
// What people might type to find a sleep sounds app, checked once a day in the US store. This search
// has no spelling correction, but an iPhone turns "sleep moore" into "sleep more" (seen 2026-12-16),
// so "sleep more" is what a person typing our name really gets. First the searches the 1.0.2 store
// text aims at (weak competition, see docs/STORE_LISTING.md in the app repo), then the big ones.
const KEYWORDS = [
  'sleep more', 'sleep moore',
  'thunder sounds', 'train sounds', 'green noise', 'ocean waves', 'bedtime stories', 'fireplace sounds', 'wind sounds',
  'snow sounds', 'cricket sounds', 'fan sounds', 'thunderstorm sounds', 'cozy sounds',
  'sleep sounds', 'rain sounds', 'white noise', 'brown noise', 'pink noise', 'ocean sounds', 'nature sounds', 'fan noise',
  'sleep stories', 'sleep meditation', 'relaxing sounds',
];
const DISCOVERY_BUDGET_MS = 45000; // the scheduler waits 120 s in all
type ReportKind = 'engagement' | 'downloads';

async function discover(begin: Json) {
  const started = Date.now();
  const done = new Set<string>(begin.done ?? []);
  const prev: Json = begin.analytics ?? {};
  const analytics: Json = { ...prev, at: new Date().toISOString(), message: '' };
  const instances: Json[] = [];

  try {
    // Which key may read analytics: the first of main, sales, admin that Apple does not refuse.
    const keys = (['main', 'sales', 'admin'] as KeyName[]).filter((k) => k === 'main' || hasKey(k));
    let which: KeyName | null = null;
    let requests: Json[] = [];
    for (const k of keys) {
      try {
        requests = (await allAs(`/v1/apps/${APP_ID}/analyticsReportRequests?limit=50`, k, 2)).data;
        which = k;
        break;
      } catch (e) {
        if (!(e instanceof AppleError && e.status === 403)) throw e;
      }
    }
    if (!which) throw new Error('No API key may read analytics reports. They need the Admin or Sales and Reports role.');
    analytics.key = which;
    const live = requests.filter((r) => !r.attributes?.stoppedDueToInactivity);
    // An ongoing request for every day from now on, and one snapshot for the days before it.
    // Only an Admin key may ask, and only this once.
    for (const access of ['ONGOING', 'ONE_TIME_SNAPSHOT']) {
      if (requests.some((r) => r.attributes?.accessType === access && (access === 'ONE_TIME_SNAPSHOT' || !r.attributes?.stoppedDueToInactivity))) continue;
      let made: Json;
      try {
        made = await applePost('/v1/analyticsReportRequests', {
          data: { type: 'analyticsReportRequests', attributes: { accessType: access }, relationships: { app: { data: { type: 'apps', id: APP_ID } } } },
        }, hasKey('admin') ? 'admin' : which);
      } catch (e) {
        if (e instanceof AppleError && e.status === 403) {
          throw new Error('Apple only lets an Admin key switch these reports on. Add an Admin key once (ASC_ADMIN_KEY_ID and ASC_ADMIN_PRIVATE_KEY); after that the current keys can read them.');
        }
        throw e;
      }
      live.push(made.data);
      analytics.requested_at = new Date().toISOString();
    }
    analytics.requests = live.map((r) => ({ id: r.id, access: r.attributes?.accessType }));

    // The reports we want under each request, then each daily instance not read yet, newest first.
    const wanted: { id: string; name: string; report: ReportKind; detail: boolean }[] = [];
    for (const r of live) {
      const { data } = await allAs(`/v1/analyticsReportRequests/${r.id}/reports?limit=200`, which, 5);
      for (const rep of data) {
        const name = rep.attributes?.name ?? '';
        const hit = REPORTS.find((x) => x.re.test(name));
        if (hit) wanted.push({ id: rep.id, name, report: hit.report, detail: /Detailed$/i.test(name) });
      }
    }
    analytics.reports = [...new Set(wanted.map((w) => w.name))];
    if (!wanted.length) analytics.message = 'Apple has not built the reports yet. They usually appear a day or two after the first request.';

    const todo: { id: string; day: string; report: ReportKind; detail: boolean }[] = [];
    for (const w of wanted) {
      const { data } = await allAs(`/v1/analyticsReports/${w.id}/instances?filter[granularity]=DAILY&limit=200`, which, 5);
      for (const inst of data) if (!done.has(inst.id)) todo.push({ id: inst.id, day: inst.attributes?.processingDate ?? '', report: w.report, detail: w.detail });
    }
    // Oldest first, so a newer instance for the same day (a correction) is saved last and wins.
    todo.sort((a, b) => a.day.localeCompare(b.day));
    analytics.waiting = todo.length;

    for (const t of todo) {
      if (Date.now() - started > DISCOVERY_BUDGET_MS) break;
      const { data: segs } = await allAs(`/v1/analyticsReportInstances/${t.id}/segments?limit=50`, which, 2);
      const rows: Json[] = [];
      for (const seg of segs) rows.push(...parseReport(await download(seg.attributes?.url), t.report));
      instances.push({ id: t.id, report: t.report, detail: t.detail, day: t.day, rows });
      analytics.waiting--;
    }
  } catch (e) {
    analytics.message = e instanceof AppleError && e.status === 403
      ? `Apple refused to share the analytics reports with the ${analytics.key ?? 'main'} key. It needs the Admin or Sales and Reports role.`
      : (e instanceof AppleError ? `Apple: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 400);
  }

  // Keyword ranks, once a day (Pacific): our place in Apple's first 200 search results.
  const ranks: Json[] = [];
  if (!begin.ranked_today) {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    for (const keyword of KEYWORDS) {
      try {
        const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(keyword)}&country=us&entity=software&limit=200`, { signal: AbortSignal.timeout(10000) });
        if (res.ok) {
          const list: Json[] = (await res.json()).results ?? [];
          const at = list.findIndex((a) => String(a.trackId) === APP_ID);
          ranks.push({ day, keyword, country: 'us', rank: at < 0 ? null : at + 1, total: list.length, top: list.slice(0, 3).map((a) => a.trackName) });
        }
      } catch { /* one keyword missing is fine; the next day fills it */ }
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  const { error } = await db.rpc('appstore_discovery_save', { p: { analytics, instances, ranks } });
  if (error) throw error;
  return { reports: instances.length, rows: instances.reduce((a, i) => a + i.rows.length, 0), ranks: ranks.length, waiting: analytics.waiting ?? 0, message: analytics.message };
}

/** Like all(), with a chosen key. */
async function allAs(path: string, which: KeyName, maxPages = 10) {
  const data: Json[] = [];
  let next: string | undefined = path;
  for (let i = 0; next && i < maxPages; i++) {
    const page = await (await appleRes(next, which)).json();
    data.push(...(page.data ?? []));
    next = page.links?.next;
  }
  return { data };
}

/** A report segment: a gzipped tab-separated file behind a short-lived link. */
async function download(url?: string) {
  if (!url) return '';
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`report file ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  }
  return new TextDecoder().decode(bytes);
}

function parseReport(text: string, report: ReportKind): Json[] {
  const lines = text.replace(/\r/g, '').split('\n').filter(Boolean);
  if (lines.length < 2) return [];
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const head = lines[0].split(sep).map((h) => h.trim().replace(/^"|"$/g, ''));
  const col = (name: string) => head.indexOf(name);
  const c = {
    day: col('Date'), app: col('App Apple Identifier'), event: col('Event'), page: col('Page Type'), source: col('Source Type'),
    info: col('Source Info'), campaign: col('Campaign'), engagement: col('Engagement Type'), dl: col('Download Type'),
    territory: col('Territory'), counts: col('Counts'), uniques: col('Unique Counts'),
  };
  const get = (f: string[], i: number) => (i < 0 ? '' : (f[i] ?? '').trim().replace(/^"|"$/g, ''));
  return lines.slice(1).map((line) => line.split(sep)).filter((f) => c.app < 0 || get(f, c.app) === APP_ID).map((f) => ({
    day: get(f, c.day).slice(0, 10), event: get(f, c.event), page_type: get(f, c.page), source_type: get(f, c.source),
    source_info: get(f, c.info), campaign: get(f, c.campaign), engagement: report === 'downloads' ? get(f, c.dl) : get(f, c.engagement),
    territory: get(f, c.territory), counts: Number(get(f, c.counts)) || 0, uniques: c.uniques < 0 ? null : Number(get(f, c.uniques)) || 0,
  }));
}

// ---------- Entry ----------
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return reply(req, 405, { error: 'POST only' });

  // Who is asking: the scheduler (secret from Vault) or a signed-in admin.
  let trigger: 'schedule' | 'manual';
  const secret = req.headers.get('x-sync-secret');
  if (secret) {
    const { data } = await db.rpc('appstore_check_secret', { p_secret: secret });
    if (data !== true) return reply(req, 401, { error: 'bad secret' });
    trigger = 'schedule';
  } else {
    const auth = req.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return reply(req, 401, { error: 'sign in first' });
    const asUser = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data } = await asUser.rpc('appstore_is_admin');
    if (data !== true) return reply(req, 403, { error: 'not allowed' });
    trigger = 'manual';
  }

  const configured = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY'].every((k) => Deno.env.get(k));
  const { data: begin, error: beginError } = await db.rpc('appstore_begin', { p_trigger: trigger });
  if (beginError) return reply(req, 500, { error: beginError.message });
  if (!begin?.run) return reply(req, 429, { error: 'A sync ran less than a minute ago. Try again shortly.' });

  if (!configured) {
    const errors = [{ step: 'config', message: 'The App Store Connect API key is not set up yet.' }];
    await db.rpc('appstore_save', { p_run: begin.run, p: { ok: false, calls: 0, error: errors[0].message, errors } });
    return reply(req, 200, { ok: false, configured: false, errors });
  }

  calls = 0;
  try {
    const r = await sync(new Set<string>(begin.known ?? []), begin.sales_days ?? []);
    const error = r.errors.map((e) => `${e.step}: ${e.message}`).join('; ');
    const { error: saveError } = await db.rpc('appstore_save', { p_run: begin.run, p: { ...r, calls, error } });
    if (saveError) throw saveError;
    let discovery: Json;
    try {
      const { data: dBegin } = await db.rpc('appstore_discovery_begin');
      discovery = await discover(dBegin ?? {});
    } catch (e) {
      discovery = { message: e instanceof Error ? e.message : String(e) };
    }
    return reply(req, 200, {
      ok: r.ok, configured: true, calls, points: r.points.length, feedback: r.feedback.length,
      reviews: r.reviews?.length ?? 0, sales_days: new Set(r.sales.map((x) => x.day)).size, errors: r.errors, discovery,
    });
  } catch (e) {
    const message = e instanceof AppleError && (e.status === 401 || e.status === 403)
      ? 'Apple refused the API key. Check the key ID, issuer ID and the .p8 file, and that the key has not been revoked.'
      : (e instanceof Error ? e.message : String(e));
    await db.rpc('appstore_save', { p_run: begin.run, p: { ok: false, calls, error: message, errors: [{ step: 'sync', message }] } });
    return reply(req, 200, { ok: false, configured: true, errors: [{ step: 'sync', message }] });
  }
});
