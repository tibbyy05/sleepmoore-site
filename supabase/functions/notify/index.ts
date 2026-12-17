// Sends phone alerts (Web Push) to every device that turned them on in admin Settings. Called by
// database triggers through pg_net when a new App Store review or star rating arrives (with the
// asc-sync Vault secret), or by a signed-in admin for "Send a test alert". Deploy with verify_jwt off:
// this function checks callers itself.
//
// Edge secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (base64url P-256 key pair), VAPID_SUBJECT (mailto:).
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const db = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const ANON = Deno.env.get('SUPABASE_ANON_KEY')!;
const ORIGIN = /^https:\/\/(www\.)?sleepmoore\.app$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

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

const stars = (n: number) => '★'.repeat(Math.max(0, Math.min(5, n))) + '☆'.repeat(Math.max(0, 5 - n));

/** What the alert says. `url` is where tapping it opens the dashboard. */
function message(p: Json): { title: string; body: string; url: string; tag: string } {
  if (p.kind === 'review') {
    const text = [p.title, p.body].filter(Boolean).join(' · ');
    return { title: `New ${p.rating}-star review ${stars(p.rating)}`, body: text.slice(0, 180) || 'No text', url: '/admin/#appstore', tag: 'review' };
  }
  if (p.kind === 'rating') {
    return {
      title: `${p.added === 1 ? 'A new star rating' : `${p.added} new star ratings`} on the App Store`,
      body: `Now ${p.count} rating${p.count === 1 ? '' : 's'}${p.avg != null ? `, average ${Number(p.avg).toFixed(1)}` : ''}`,
      url: '/admin/#appstore', tag: 'rating',
    };
  }
  return { title: 'Sleep Moore alerts are on', body: 'You will get a message here when a new App Store review or rating comes in.', url: '/admin/#settings', tag: 'test' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return reply(req, 405, { error: 'POST only' });

  let p: Json = {};
  try { p = await req.json(); } catch { /* empty body */ }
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
    p = { kind: 'test' }; // admins can only send the test message
  }

  webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT')!, Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);
  const { data: targets, error } = await db.rpc('push_targets');
  if (error) return reply(req, 500, { error: error.message });
  const msg = JSON.stringify(message(p));
  let sent = 0, dropped = 0;
  await Promise.all((targets as Json[]).map(async (t) => {
    try {
      await webpush.sendNotification(t, msg, { TTL: 86400, urgency: 'normal' });
      sent++;
      await db.rpc('push_result', { p_endpoint: t.endpoint, p_ok: true });
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      // 404/410: the device turned alerts off or the browser was reset; forget it.
      if (status === 404 || status === 410) { dropped++; await db.rpc('push_result', { p_endpoint: t.endpoint, p_ok: false }); }
      else console.error('push failed', status, e instanceof Error ? e.message : e);
    }
  }));
  return reply(req, 200, { ok: true, devices: (targets as Json[]).length, sent, dropped });
});
