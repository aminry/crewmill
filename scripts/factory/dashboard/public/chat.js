// The chat view: the conversation with a standalone session's role, read
// every few seconds while the view is open. The server renders the log, with
// every text escaped; this only swaps it in. Sending a message is
// passkey.js's, on the tailnet page only.

const POLL_MS = 3000;

// With several projects the page is about one; its requests say which.
function withProject(path) {
  const project = document.body.dataset.project;
  if (project === undefined) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

const log = document.getElementById('chat-log');
const picker = document.getElementById('chat-role');
const pick = picker?.closest('.chat-pick');
const form = document.getElementById('chat-form');

let role = 'lead';
let version = '';
let loading = false;

const open = () =>
  document.body.dataset.view === 'chat' &&
  document.visibilityState === 'visible';

/** Whether the log shows its end, so new lines keep it there. */
const atEnd = () =>
  !log || log.scrollHeight - log.scrollTop - log.clientHeight < 48;

function note(text) {
  const p = document.createElement('p');
  p.className = 'chat-empty';
  p.textContent = text;
  log.replaceChildren(p);
}

function apply(data) {
  const roles = Array.isArray(data.roles) ? data.roles : [];
  if (picker && pick) {
    const shown = [...picker.options].map((option) => option.value);
    if (shown.join(',') !== roles.join(','))
      picker.replaceChildren(
        ...roles.map((name) => new window.Option(name, name)),
      );
    picker.value = data.role;
    pick.hidden = roles.length < 2 && roles[0] === data.role;
  }
  log.dataset.role = data.role;
  if (form) form.hidden = !data.sendable;
  if (data.version === version) return;
  const follow = !version || atEnd();
  version = data.version;
  log.innerHTML = data.html;
  if (follow) log.scrollTop = log.scrollHeight;
}

async function load() {
  if (!log || loading) return;
  loading = true;
  try {
    const response = await fetch(
      withProject(`/api/chat?role=${encodeURIComponent(role)}`),
      { cache: 'no-store' },
    );
    const data = await response.json();
    if (!response.ok || typeof data.html !== 'string')
      throw new Error(data.error);
    apply(data);
  } catch {
    // The last conversation shown stays; the next poll tries again.
    if (!version)
      note(
        'The conversation could not be read. The page tries again by itself.',
      );
  } finally {
    loading = false;
  }
}

if (log) {
  picker?.addEventListener('change', () => {
    role = picker.value || 'lead';
    version = '';
    void load();
  });
  addEventListener('hashchange', () => {
    if (open()) void load();
  });
  document.addEventListener('visibilitychange', () => {
    if (open()) void load();
  });
  window.addEventListener('factory:chat-refresh', () => void load());
  setInterval(() => {
    if (open()) void load();
  }, POLL_MS);
  if (open()) void load();
}
