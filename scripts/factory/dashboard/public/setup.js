// The setup page's script. The server renders the view; this asks it to read
// the plan again when the owner presses Refresh (and once, when the page has
// never read it), follows that read until it ends, and keeps relative times
// current. It never reads the plan more often than the owner asks.
// On the tailnet page, Apply asks the server for a challenge over one step's
// shown plan, has the owner's passkey sign it, and follows the run.

import { ago } from './time.js';
import { requestAssertion } from './webauthn.js';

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
  showOutputEnds();
  view.dataset.state = payload.state;
  settle();
  tick();
}

/** Whether the server is reading the plan or applying a step, which the page follows. */
const busy = () =>
  view.dataset.state === 'running' || view.dataset.state === 'applying';

/** An apply's output opens at its end, where setup says how it ended. */
function showOutputEnds() {
  for (const el of view.querySelectorAll('.setup-result pre'))
    el.scrollTop = el.scrollHeight;
}

function settle() {
  const running = busy();
  button.disabled = running;
  button.textContent =
    view.dataset.state === 'applying'
      ? 'Applying…'
      : running
        ? 'Reading…'
        : 'Refresh';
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
    if (busy()) timer = setTimeout(poll, POLL_MS);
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

async function postJson(path, body) {
  const response = await fetch(withProject(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // A refusal may carry no JSON; its status says enough.
  }
  return { ok: response.ok, status: response.status, data };
}

/** Says under a step's Apply why it did not run; the next redraw clears it. */
function applyRefused(card, text, reload) {
  const note = card?.querySelector('.setup-apply-status');
  if (!note) return;
  note.replaceChildren();
  const mark = document.createElement('span');
  mark.className = 'mark wrong';
  mark.setAttribute('aria-hidden', 'true');
  const words = document.createElement('span');
  words.textContent = text;
  note.append(mark, words);
  if (reload) {
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'setup-reload';
    again.textContent = 'Refresh the plan';
    again.addEventListener('click', () => void refresh());
    note.append(again);
  }
  note.hidden = false;
}

const reason = (result) =>
  typeof result.data?.error === 'string'
    ? result.data.error
    : `The dashboard answered ${result.status}.`;

function applyButtons(disabled) {
  for (const el of view.querySelectorAll('button.setup-apply'))
    el.disabled = disabled;
}

async function applyStep(control) {
  const card = control.closest('.setup-step');
  const { step, digest } = control.dataset;
  applyButtons(true);
  try {
    const challenge = await postJson('/api/setup/apply/challenge', {
      step,
      digest,
    });
    if (!challenge.ok) {
      applyRefused(
        card,
        `Not applied: ${reason(challenge)}`,
        challenge.data?.reload === true,
      );
      return;
    }
    let assertion;
    try {
      assertion = await requestAssertion(challenge.data);
    } catch {
      applyRefused(card, 'The passkey was not used, so nothing was applied.');
      return;
    }
    const applied = await postJson('/api/setup/apply', {
      step,
      digest,
      nonce: challenge.data.nonce,
      assertion,
    });
    if (!applied.ok) {
      applyRefused(
        card,
        `Not applied: ${reason(applied)}`,
        applied.data?.reload === true,
      );
      return;
    }
    // The run has started: follow it until it, and the plan read after it, end.
    view.dataset.state = 'applying';
    settle();
    await poll();
  } catch {
    applyRefused(
      card,
      'Could not reach the dashboard, so nothing was applied. Try again once it is back.',
    );
  } finally {
    if (!busy()) applyButtons(false);
  }
}

button.addEventListener('click', () => void refresh());
view.addEventListener('click', (event) => {
  const control =
    event.target instanceof window.Element
      ? event.target.closest('button.setup-apply')
      : null;
  if (control instanceof window.HTMLButtonElement && !control.disabled)
    void applyStep(control);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tick();
  if (busy()) void poll();
});
setInterval(tick, CLOCK_MS);

settle();
tick();
showOutputEnds();
if (view.dataset.state === 'unread') void refresh();
