/**
 * Phone alerts for new "Needs you" items: the bell in the bar turns them on
 * or off for this device. An alert only prompts the owner to look; nothing is
 * answered from it. On an iPhone a page gets push only from the Home Screen,
 * so there the bell explains how.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { Bell, BellOff, BellRing } from './icons.ts';

type State = 'hidden' | 'on' | 'off' | 'blocked' | 'install';

const LABEL: Record<Exclude<State, 'hidden'>, string> = {
  on: 'Alerts on',
  off: 'Alerts',
  blocked: 'Alerts blocked',
  install: 'Alerts',
};
const ARIA: Record<Exclude<State, 'hidden'>, string> = {
  on: 'Phone alerts are on',
  off: 'Turn on phone alerts',
  blocked: 'Phone alerts are blocked in settings',
  install: 'How to get phone alerts',
};

function keyBytes(base64url: string) {
  const text = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

async function post(path: string, body: unknown) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(String(response.status));
}

export function AlertsButton() {
  const [state, setState] = useState<State>('hidden');
  const [busy, setBusy] = useState(false);
  const hint = useRef<HTMLDivElement>(null);
  const ctx = useRef<{
    registration?: ServiceWorkerRegistration;
    subscription?: PushSubscription | null;
    publicKey?: string;
  }>({});

  const current = (): State =>
    Notification.permission === 'denied'
      ? 'blocked'
      : ctx.current.subscription
        ? 'on'
        : 'off';

  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch('/api/push/key', { cache: 'no-store' });
        if (!response.ok) return; // Alerts are off on this server.
        ctx.current.publicKey = (
          (await response.json()) as { publicKey: string }
        ).publicKey;
      } catch {
        return;
      }
      const supported =
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window;
      if (!supported) {
        // On an iPhone, a page gets push only once it is on the Home Screen.
        if (/iPhone|iPad/.test(navigator.userAgent)) setState('install');
        return;
      }
      const registration = await navigator.serviceWorker.register('/sw.js');
      ctx.current.registration = registration;
      ctx.current.subscription =
        await registration.pushManager.getSubscription();
      setState(current());
    })();
  }, []);

  async function toggle() {
    if (state === 'install') {
      hint.current?.togglePopover();
      return;
    }
    const { registration, publicKey } = ctx.current;
    if (!registration || !publicKey) return;
    setBusy(true);
    try {
      const subscription = ctx.current.subscription;
      if (subscription) {
        await post('/api/push/unsubscribe', {
          endpoint: subscription.endpoint,
        });
        await subscription.unsubscribe();
        ctx.current.subscription = null;
      } else if (Notification.permission !== 'denied') {
        if ((await Notification.requestPermission()) === 'granted') {
          const created = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes(publicKey),
          });
          ctx.current.subscription = created;
          await post('/api/push/subscribe', created.toJSON());
        }
      }
    } catch {
      // Left as it was; the button shows the real state below.
      ctx.current.subscription =
        await registration.pushManager.getSubscription();
    } finally {
      setBusy(false);
      setState(current());
    }
  }

  if (state === 'hidden') return null;
  const Icon = state === 'on' ? BellRing : state === 'blocked' ? BellOff : Bell;
  return (
    <>
      <button
        type="button"
        class="alerts"
        aria-pressed={state === 'on'}
        aria-label={ARIA[state]}
        title={ARIA[state]}
        data-state={state}
        disabled={busy}
        onClick={() => void toggle()}
      >
        <Icon aria-hidden="true" />
        <span class="label">{LABEL[state]}</span>
      </button>
      {state === 'install' ? (
        <div ref={hint} class="popover" popover="auto">
          To get alerts on this iPhone, tap Share, then Add to Home Screen, and
          open the dashboard from there.
        </div>
      ) : null}
    </>
  );
}
