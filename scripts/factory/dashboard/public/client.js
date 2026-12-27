// The dashboard page's script: the sections, live updates, and the clock.
// The server renders every view; this only swaps them in. Live updates come
// as server-sent events; when the stream is down (a phone asleep, the Mac
// restarting) the page asks every 30 seconds instead.

import { ago, until } from './time.js';

// The chat view is the page's own, filled in by chat.js, when the project has one.
const VIEWS = [
  'brief',
  'landing',
  'plan',
  'log',
  ...(document.getElementById('view-chat') ? ['chat'] : []),
];
const POLL_MS = 30_000;
const CLOCK_MS = 30_000;

// With several projects the page is about one; its requests say which.
function withProject(path) {
  const project = document.body.dataset.project;
  if (project === undefined) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

// --- sections -------------------------------------------------------------

function current() {
  const name = location.hash.slice(1);
  if (name.startsWith('plan/goal-')) return 'plan';
  return VIEWS.includes(name) ? name : 'brief';
}

function show(view) {
  document.body.dataset.view = view;
  for (const link of document.querySelectorAll('a[data-view]')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

addEventListener('hashchange', () => {
  const name = location.hash.slice(1);
  show(current());
  if (!name || VIEWS.includes(name)) scrollTo(0, 0);
});
show(current());

// --- relative times ------------------------------------------------------

function tick() {
  const now = Date.now();
  for (const el of document.querySelectorAll('time[data-rel]')) {
    const iso = el.getAttribute('datetime');
    if (!iso) continue;
    const text = el.dataset.rel === 'until' ? until(iso, now) : ago(iso, now);
    if (el.textContent !== text) el.textContent = text;
  }
}

// --- live updates ---------------------------------------------------------

// The version the page was rendered at; a message with it changes nothing.
let version = Number(document.body.dataset.version) || 0;

function keys(root) {
  return new Set(
    [...root.querySelectorAll('[data-key]')].map((el) => el.dataset.key),
  );
}

function setCount(needs) {
  for (const link of document.querySelectorAll('a[data-view="brief"]')) {
    let badge = link.querySelector('.count');
    if (!needs) {
      badge?.remove();
      continue;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'count';
      link.append(badge);
    }
    badge.textContent = String(needs);
    badge.setAttribute(
      'aria-label',
      `${needs} ${needs === 1 ? 'ask' : 'asks'}`,
    );
  }
}

function apply(payload) {
  if (!payload || typeof payload.version !== 'number') return;
  // The switcher shows the other projects too, so it can change while this
  // project's own version has not.
  const projects = document.getElementById('projects');
  if (
    projects &&
    typeof payload.projects === 'string' &&
    projects.innerHTML !== payload.projects
  )
    projects.innerHTML = payload.projects;
  if (payload.version === version) return;
  version = payload.version;
  for (const view of VIEWS) {
    const root = document.getElementById(`view-${view}`);
    if (!root || typeof payload[view] !== 'string') continue;
    if (root.innerHTML === payload[view]) continue;
    const before = keys(root);
    const drafts = new Map();
    if (view === 'brief') {
      for (const card of root.querySelectorAll('article.ask[data-ask-slug]')) {
        const slug = card.dataset.askSlug;
        const note = card.querySelector('.ask-note')?.value ?? '';
        const text = card.querySelector('.ask-text')?.value ?? '';
        const otherText = card.querySelector('.ask-other-text')?.value ?? '';
        const pendingAnswer = card.dataset.pendingAnswer ?? '';
        const pendingText = card.dataset.pendingText;
        const pendingLabel = card.dataset.pendingLabel ?? '';
        if (slug && (note || text || otherText || pendingAnswer))
          drafts.set(slug, {
            note,
            text,
            otherText,
            pendingAnswer,
            pendingText,
            pendingLabel,
          });
      }
    }
    const timelines = [
      ...root.querySelectorAll('.goal-task:has(details[open])'),
    ].map((el) => el.id);
    root.innerHTML = payload[view];
    for (const id of timelines) {
      const panel = document.getElementById(id)?.querySelector('details');
      if (panel) panel.open = true;
    }
    if (drafts.size) {
      for (const card of root.querySelectorAll('article.ask[data-ask-slug]')) {
        const saved = drafts.get(card.dataset.askSlug);
        if (!saved) continue;
        const note = card.querySelector('.ask-note');
        const text = card.querySelector('.ask-text');
        const otherText = card.querySelector('.ask-other-text');
        if (note && saved.note) note.value = saved.note;
        if (text && saved.text) text.value = saved.text;
        if (otherText && saved.otherText) otherText.value = saved.otherText;
        if (saved.pendingAnswer && saved.pendingLabel) {
          card.dataset.pendingAnswer = saved.pendingAnswer;
          if (saved.pendingText !== undefined)
            card.dataset.pendingText = saved.pendingText;
          card.dataset.pendingLabel = saved.pendingLabel;
        }
      }
      if (view === 'brief')
        window.dispatchEvent(new window.CustomEvent('factory:brief-updated'));
    }
    // New items rise in; redraws of known items do not.
    for (const el of root.querySelectorAll('[data-key]')) {
      if (before.has(el.dataset.key)) continue;
      el.classList.add('rise');
      setTimeout(() => el.classList.remove('rise'), 4000);
    }
  }
  const fresh = document.getElementById('fresh');
  if (
    fresh &&
    typeof payload.fresh === 'string' &&
    fresh.innerHTML !== payload.fresh
  )
    fresh.innerHTML = payload.fresh;
  setCount(payload.needs ?? 0);
  tick();
}

function connected(up) {
  if (up) delete document.body.dataset.conn;
  else document.body.dataset.conn = 'down';
  const label = document.querySelector('#fresh .conn');
  if (label) label.textContent = up ? 'Live' : 'Reconnecting';
}

async function poll() {
  try {
    const response = await fetch(withProject('/api/views'), {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(String(response.status));
    apply(await response.json());
    return true;
  } catch {
    return false;
  }
}

let stream;
function connect() {
  stream?.close();
  stream = new EventSource(withProject('/api/stream'));
  stream.addEventListener('views', (event) => {
    connected(true);
    try {
      apply(JSON.parse(event.data));
    } catch {
      // A malformed message is skipped; the next one or the poll recovers.
    }
  });
  stream.addEventListener('open', () => connected(true));
  stream.addEventListener('error', () => {
    connected(false);
    // The browser retries an interrupted stream by itself; one it closed
    // (a refused or failed response) is reopened here.
    if (stream.readyState === EventSource.CLOSED) setTimeout(connect, 5000);
  });
}

setInterval(() => {
  if (stream?.readyState !== EventSource.OPEN) poll();
}, POLL_MS);
setInterval(tick, CLOCK_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tick();
  poll();
  if (!stream || stream.readyState === EventSource.CLOSED) connect();
});

window.addEventListener('factory:refresh', () => {
  void poll();
});

connect();
tick();
