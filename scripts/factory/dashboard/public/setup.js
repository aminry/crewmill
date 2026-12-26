// The setup page's script. The server renders the view; this asks it to read
// the plan again when the owner presses Refresh (and once, when the page has
// never read it), follows that read until it ends, and keeps relative times
// current. It never reads the plan more often than the owner asks.

import { ago } from './time.js';

const POLL_MS = 1500;
const CLOCK_MS = 30_000;

const view = document.getElementById('setup-view');
const button = document.getElementById('setup-refresh');

function withProject(path) {
  const project = document.body.dataset.project;
  if (project === undefined) return path;
  return `${path}?project=${encodeURIComponent(project)}`;
}

function tick() {
  const now = Date.now();
  for (const el of document.querySelectorAll('time[data-rel]')) {
    const iso = el.getAttribute('datetime');
    if (!iso) continue;
    const text = ago(iso, now);
    if (el.textContent !== text) el.textContent = text;
  }
}

let timer;

function apply(payload) {
  if (!payload || typeof payload.html !== 'string') return;
  if (view.innerHTML !== payload.html) {
    // A change preview the owner opened stays open across a redraw.
    const open = new Set(
      [...view.querySelectorAll('details[open][data-key]')].map(
        (el) => el.dataset.key,
      ),
    );
    view.innerHTML = payload.html;
    for (const el of view.querySelectorAll('details[data-key]'))
      if (open.has(el.dataset.key)) el.open = true;
  }
  view.dataset.state = payload.state;
  settle();
  tick();
}

function settle() {
  const running = view.dataset.state === 'running';
  button.disabled = running;
  button.textContent = running ? 'Reading…' : 'Refresh';
  window.clearTimeout(timer);
  if (running) timer = setTimeout(poll, POLL_MS);
}

async function poll() {
  try {
    const response = await fetch(withProject('/api/setup'), {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(String(response.status));
    apply(await response.json());
  } catch {
    // The server may be restarting: try again shortly while a read is going.
    if (view.dataset.state === 'running') timer = setTimeout(poll, POLL_MS);
  }
}

/** Says above the view why a refresh did not start; the next redraw clears it. */
function refused(text) {
  view.querySelector('.setup-refused')?.remove();
  const note = document.createElement('p');
  note.className = 'setup-status setup-refused';
  note.setAttribute('role', 'alert');
  const mark = document.createElement('span');
  mark.className = 'mark wrong';
  mark.setAttribute('aria-hidden', 'true');
  const words = document.createElement('span');
  words.textContent = text;
  note.append(mark, words);
  view.prepend(note);
}

async function refresh() {
  button.disabled = true;
  let response;
  try {
    response = await fetch(withProject('/api/setup/refresh'), {
      method: 'POST',
      cache: 'no-store',
    });
  } catch {
    refused(
      'Could not reach the dashboard, so the plan was not read. Try again once it is back.',
    );
    settle();
    return;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // A refusal may carry no JSON; its status says enough.
  }
  if (response.ok && payload) {
    apply(payload);
    return;
  }
  const reason =
    payload && typeof payload.error === 'string'
      ? payload.error
      : `The dashboard answered ${response.status}.`;
  refused(`The plan was not read: ${reason}`);
  settle();
}

button.addEventListener('click', () => void refresh());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tick();
  if (view.dataset.state === 'running') void poll();
});
setInterval(tick, CLOCK_MS);

settle();
tick();
if (view.dataset.state === 'unread') void refresh();
