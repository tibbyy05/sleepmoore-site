/* Phone alerts for the admin: Web Push through the browser's own push service, so no email and no
   extra app. Turning them on stores this device's subscription (public.admin_push_save); database
   triggers call the `notify` edge function when a new App Store review or rating arrives.
   On iPhone, Apple only allows web alerts from a page added to the Home Screen. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ago, esc, icon } from './format';

// The public half of the VAPID key pair; the private half is the edge secret VAPID_PRIVATE_KEY.
const VAPID_PUBLIC = 'BJ394BtWCDC9VHZjVtp5KRUqxg3KEbcrysR86HLIiwpcgqF8-7m1pw54bnQeyLjf5GiT-s6b2I7YMKHn2ZubYqw';

type Device = { endpoint: string; label: string; created_at: string; last_ok: string | null };

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIos() ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'This device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? (standalone() ? 'Home Screen app' : 'Safari') : '';
  return [os, br].filter(Boolean).join(' · ');
}

const key = (b64: string) => {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

/** Registers the admin service worker (it only handles alerts). Safe to call on every load. */
export function registerAdminWorker() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' }).catch(() => { /* private mode */ });
}

async function current() {
  if (!supported()) return null;
  const reg = await navigator.serviceWorker.getRegistration('/admin/');
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** The Settings card. `toast` shows a short message at the bottom. */
export async function renderPushCard(host: HTMLElement, db: SupabaseClient, toast: (m: string, bad?: boolean) => void) {
  const draw = async () => {
    const sub = await current().catch(() => null);
    const { data } = await db.rpc('admin_push_devices');
    const devices = (data ?? []) as Device[];
    const here = sub ? devices.find((d) => d.endpoint === sub.endpoint) : undefined;
    let action: string;
    if (!supported() || (isIos() && !standalone())) {
      action = isIos()
        ? `<p class="faint" style="margin:0">On iPhone, alerts work from the Home Screen app: in Safari tap ${icon('export')} Share, then <b>Add to Home Screen</b>. Open <b>SM Admin</b> from your Home Screen, sign in, come back here and tap Turn on.</p>`
        : `<p class="faint" style="margin:0">This browser cannot show alerts. Use Chrome, Edge, Firefox or Safari.</p>`;
    } else if (Notification.permission === 'denied') {
      action = `<p class="faint" style="margin:0">Alerts are blocked for this site in the browser settings. Allow notifications for sleepmoore.app, then reload.</p>`;
    } else if (here) {
      action = `<div class="push-actions"><button class="btn" type="button" data-push-test>${icon('check-circle')}Send a test alert</button><button class="btn btn-ghost" type="button" data-push-off>Turn off on this device</button></div>`;
    } else {
      action = `<div class="push-actions"><button class="btn btn-primary" type="button" data-push-on>${icon('check')}Turn on alerts on this device</button></div>`;
    }
    host.innerHTML = `<div class="card-head"><h2>Phone alerts</h2></div>
      <div class="card-body">
        <p style="margin-top:0">A message on this device the moment a new App Store review or star rating comes in. No email.</p>
        ${action}
        ${devices.length ? `<div class="app-status" style="margin-top:14px">${devices.map((d) => `
          <div class="app-status-row"><span>${esc(d.label || 'Device')}${sub && d.endpoint === sub.endpoint ? ' <span class="faint">(this one)</span>' : ''} <span class="faint">· on since ${esc(ago(d.created_at))}${d.last_ok ? ` · last alert ${esc(ago(d.last_ok))}` : ''}</span></span>
            <button class="link-btn" type="button" data-push-remove="${esc(d.endpoint)}">Remove</button></div>`).join('')}</div>` : ''}
      </div>`;
  };

  host.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    const btn = t.closest<HTMLButtonElement>('button');
    if (!btn) return;
    try {
      if (btn.matches('[data-push-on]')) {
        btn.disabled = true;
        if ((await Notification.requestPermission()) !== 'granted') { toast('Alerts were not allowed', true); return draw(); }
        const reg = await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' });
        await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(VAPID_PUBLIC) });
        const { error } = await db.rpc('admin_push_save', { p: { ...sub.toJSON(), label: deviceLabel() } });
        if (error) throw error;
        toast('Alerts are on. Sending a test…');
        await db.functions.invoke('notify', { body: { kind: 'test' } });
      } else if (btn.matches('[data-push-test]')) {
        btn.disabled = true;
        const { data, error } = await db.functions.invoke('notify', { body: { kind: 'test' } });
        if (error) throw error;
        toast(`Test sent to ${data?.sent ?? 0} device${data?.sent === 1 ? '' : 's'}`);
      } else if (btn.matches('[data-push-off]')) {
        const sub = await current();
        if (sub) { await db.rpc('admin_push_remove', { p_endpoint: sub.endpoint }); await sub.unsubscribe(); }
        toast('Alerts are off on this device');
      } else if (btn.dataset.pushRemove) {
        await db.rpc('admin_push_remove', { p_endpoint: btn.dataset.pushRemove });
        toast('Device removed');
      } else return;
    } catch (err) {
      console.error(err);
      toast(`Could not change alerts: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    safeDraw();
  });
  // Never leave the card blank: show it at once, and say what went wrong if this device trips.
  const safeDraw = () => draw().catch((err) => {
    console.error(err);
    host.innerHTML = `<div class="card-head"><h2>Phone alerts</h2></div><div class="card-body"><p style="margin:0">Alerts could not be set up on this device (${esc(err instanceof Error ? err.message : String(err))}). Close the app and open it again.</p></div>`;
  });
  host.innerHTML = `<div class="card-head"><h2>Phone alerts</h2></div><div class="card-body"><p class="faint" style="margin:0">Checking this device…</p></div>`;
  await safeDraw();
}
