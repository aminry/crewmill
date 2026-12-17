// Phone alerts for new "Needs you" items: the bell in the top bar turns them
// on or off for this device. An alert only prompts the owner to look; nothing
// is answered from it.

const button = document.getElementById('alerts');
const hint = document.getElementById('alerts-hint');

function show(state) {
  const on = state === 'on';
  button.hidden = false;
  button.setAttribute('aria-pressed', String(on));
  button.dataset.state = state;
  const label = {
    on: 'Alerts on',
    off: 'Alerts',
    blocked: 'Alerts blocked',
    install: 'Alerts',
  }[state];
  button.querySelector('.label').textContent = label;
  button.setAttribute(
    'aria-label',
    {
      on: 'Phone alerts are on',
      off: 'Turn on phone alerts',
      blocked: 'Phone alerts are blocked in settings',
      install: 'How to get phone alerts',
    }[state],
  );
}

function keyBytes(base64url) {
  const text = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(String(response.status));
}

async function setUp() {
  if (!button) return;
  let publicKey;
  try {
    const response = await fetch('/api/push/key', { cache: 'no-store' });
    if (!response.ok) return; // Alerts are off on this server.
    ({ publicKey } = await response.json());
  } catch {
    return;
  }
  const supported =
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  if (!supported) {
    // On an iPhone, a page gets push only once it is on the Home Screen.
    if (/iPhone|iPad/.test(navigator.userAgent) && hint) {
      show('install');
      button.addEventListener('click', () => hint.togglePopover());
    }
    return;
  }
  const registration = await navigator.serviceWorker.register('/sw.js');
  let subscription = await registration.pushManager.getSubscription();
  const state = () =>
    Notification.permission === 'denied'
      ? 'blocked'
      : subscription
        ? 'on'
        : 'off';
  show(state());
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (subscription) {
        await post('/api/push/unsubscribe', {
          endpoint: subscription.endpoint,
        });
        await subscription.unsubscribe();
        subscription = null;
      } else if (Notification.permission !== 'denied') {
        if ((await Notification.requestPermission()) === 'granted') {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes(publicKey),
          });
          await post('/api/push/subscribe', subscription.toJSON());
        }
      }
    } catch {
      // Left as it was; the button shows the real state below.
      subscription = await registration.pushManager.getSubscription();
    } finally {
      button.disabled = false;
      show(state());
    }
  });
}

void setUp();
