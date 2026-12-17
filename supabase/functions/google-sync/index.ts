// Reads Google Search Console (sleepmoore.app) and the Sleep Moore YouTube channel's public counters,
// and stores them for the admin dashboard (public.google_save). Runs twice a day from pg_cron, and on
// demand when an admin presses Sync now. Deploy with verify_jwt off: this function checks callers
// itself (the asc-sync cron secret from Vault, or a signed-in admin).
//
// Edge secrets:
//   GOOGLE_SA_JSON  base64 of the service account's JSON key (sleepmoore-dashboard@ai-genda-475423,
//                   added to Search Console as a Restricted user; YouTube Data API enabled on the project)
//   GSC_SITE        optional; the Search Console property, https://sleepmoore.app/ by default
//   YT_CHANNEL_ID   optional; the Sleep Moore channel by default
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const db = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const ANON = Deno.env.get('SUPABASE_ANON_KEY')!;
const ORIGIN = /^https:\/\/(www\.)?sleepmoore\.app$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const SITE = Deno.env.get('GSC_SITE') || 'https://sleepmoore.app/';
const CHANNEL = Deno.env.get('YT_CHANNEL_ID') || 'UCmETfErH0ZrzbD2FHs-GvIQ';
// Search Console keeps 16 months; each run re-reads the last five weeks so late data and corrections land.
const SEARCH_DAYS = 35;

type Json = Record<string, any>;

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

// ---------- Google auth: a service-account JWT exchanged for an access token ----------
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = (s: string) => b64url(new TextEncoder().encode(s));

async function googleToken() {
  const sa = JSON.parse(atob(Deno.env.get('GOOGLE_SA_JSON')!));
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/youtube.readonly',
  };
  const unsigned = `${b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64urlText(JSON.stringify(claims))}`;
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(sig)}` }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${body.error_description ?? body.error ?? res.status}`);
  return body.access_token as string;
}

let token = '';
async function google(url: string, body?: Json): Promise<Json> {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${json.error?.message ?? res.statusText}`.slice(0, 300));
  return json;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
/** ISO 8601 duration (PT8H0M5S) to seconds; live streams in progress report P0D. */
const seconds = (d = '') => {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d);
  return m ? (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + (+(m[4] ?? 0)) : 0;
};

// ---------- One sync ----------
async function sync() {
  const errors: { step: string; message: string }[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); } catch (e) {
      errors.push({ step: name, message: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
  const out: Json = {};
  token = await googleToken();

  // Search Console: totals per day, then per day and query / page / country / device.
  await step('search', async () => {
    const to = new Date(), from = new Date(Date.now() - SEARCH_DAYS * 86400000);
    const site = encodeURIComponent(SITE);
    const q = (dims: string[]) => google(`https://www.googleapis.com/webmasters/v3/sites/${site}/searchAnalytics/query`, {
      startDate: iso(from), endDate: iso(to), dimensions: dims, rowLimit: 25000, dataState: 'all',
    });
    const days = (await q(['date'])).rows ?? [];
    out.search_from = iso(from);
    out.search_to = iso(to);
    out.search_days = days.map((r: Json) => ({ day: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position }));
    out.search_rows = [];
    for (const dim of ['query', 'page', 'country', 'device']) {
      const rows = (await q(['date', dim])).rows ?? [];
      out.search_rows.push(...rows.map((r: Json) => ({ day: r.keys[0], dim, key: r.keys[1], clicks: r.clicks, impressions: r.impressions, position: r.position })));
    }
    // Which page ranks for which search, for the "close to page 1" list: key is query<TAB>page.
    const pairs = (await q(['date', 'query', 'page'])).rows ?? [];
    out.search_rows.push(...pairs.map((r: Json) => ({ day: r.keys[0], dim: 'pair', key: [r.keys[1], r.keys[2]].join('\t'), clicks: r.clicks, impressions: r.impressions, position: r.position })));
    const maps = await step('sitemaps', () => google(`https://www.googleapis.com/webmasters/v3/sites/${site}/sitemaps`));
    out.search = {
      site: SITE,
      sitemaps: (maps?.sitemap ?? []).map((s: Json) => ({
        path: s.path, submitted: s.lastSubmitted, downloaded: s.lastDownloaded, errors: Number(s.errors ?? 0), warnings: Number(s.warnings ?? 0),
        pending: !!s.isPending, urls: (s.contents ?? []).reduce((a: number, c: Json) => a + Number(c.submitted ?? 0), 0),
      })),
    };
  });

  // YouTube: public counters for the channel and every upload, snapshotted once per day (UTC).
  await step('youtube', async () => {
    const today = iso(new Date());
    const ch = (await google(`https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&id=${CHANNEL}`)).items?.[0];
    if (!ch) throw new Error('Channel not found');
    const uploads = ch.contentDetails.relatedPlaylists.uploads;
    const ids: string[] = [];
    let page = '';
    for (let i = 0; i < 10; i++) {
      const pl = await google(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}${page ? `&pageToken=${page}` : ''}`);
      ids.push(...(pl.items ?? []).map((x: Json) => x.contentDetails.videoId));
      page = pl.nextPageToken;
      if (!page) break;
    }
    const videos: Json[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const v = await google(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails,liveStreamingDetails&id=${ids.slice(i, i + 50).join(',')}`);
      videos.push(...(v.items ?? []));
    }
    const s = ch.statistics;
    out.yt_days = [
      { day: today, video_id: 'channel', views: Number(s.viewCount ?? 0), likes: 0, comments: 0, subscribers: s.hiddenSubscriberCount ? null : Number(s.subscriberCount ?? 0) },
      ...videos.map((v) => ({ day: today, video_id: v.id, views: Number(v.statistics.viewCount ?? 0), likes: Number(v.statistics.likeCount ?? 0), comments: Number(v.statistics.commentCount ?? 0), subscribers: null })),
    ];
    out.youtube = {
      channel: { id: CHANNEL, title: ch.snippet.title, thumb: ch.snippet.thumbnails?.default?.url ?? '', videos: Number(s.videoCount ?? 0) },
      videos: videos.map((v) => ({
        id: v.id, title: v.snippet.title, published: v.snippet.publishedAt, thumb: v.snippet.thumbnails?.medium?.url ?? v.snippet.thumbnails?.default?.url ?? '',
        seconds: seconds(v.contentDetails.duration), short: seconds(v.contentDetails.duration) <= 180,
        live: v.snippet.liveBroadcastContent ?? 'none',
      })),
    };
  });

  return { ...out, ok: errors.length === 0, errors };
}

// ---------- Entry ----------
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return reply(req, 405, { error: 'POST only' });

  const secret = req.headers.get('x-sync-secret');
  if (secret) {
    const { data } = await db.rpc('appstore_check_secret', { p_secret: secret });
    if (data !== true) return reply(req, 401, { error: 'bad secret' });
  } else {
    const auth = req.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return reply(req, 401, { error: 'sign in first' });
    const asUser = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data } = await asUser.rpc('appstore_is_admin');
    if (data !== true) return reply(req, 403, { error: 'not allowed' });
  }
  if (!Deno.env.get('GOOGLE_SA_JSON')) return reply(req, 200, { ok: false, errors: [{ step: 'config', message: 'GOOGLE_SA_JSON is not set' }] });

  try {
    const r = await sync();
    const { error } = await db.rpc('google_save', { p: r });
    if (error) throw error;
    return reply(req, 200, { ok: r.ok, search_days: r.search_days?.length ?? 0, search_rows: r.search_rows?.length ?? 0, videos: r.youtube?.videos?.length ?? 0, errors: r.errors });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.rpc('google_save', { p: { ok: false, errors: [{ step: 'sync', message }] } });
    return reply(req, 200, { ok: false, errors: [{ step: 'sync', message }] });
  }
});
