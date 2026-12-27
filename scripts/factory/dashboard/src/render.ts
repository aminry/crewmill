/**
 * The dashboard's HTML, rendered on the server from the view model, so the
 * page needs no build step and every view is tested as text. The browser
 * swaps a view's HTML when a new snapshot arrives (`public/client.js`).
 *
 * Every string that comes from the state is escaped with `esc`.
 */
import { isGoalGraph, type TaskNode } from '../../goal/graph.ts';
import { safeGithubUrl } from '../../ask-links.ts';
import { parseHttpsOrigin } from '../../passkey.ts';
import { DASHBOARD_NAME, PRODUCT } from '../../project.ts';
import { trainName } from '../../landings.ts';
import { renderMarkdown } from './markdown.ts';
import {
  showsInLog,
  type AnsweredAskView,
  type AskView,
  type IncidentView,
  type Model,
  type PrView,
  type Ticket,
  type TrainView,
  type WaveView,
  type Counts,
} from './model.ts';
import {
  age,
  ago,
  clockTime,
  longDate,
  otherDay,
  seattleTime,
  shortDate,
  truthSourceLabel,
  until,
  type Clock,
} from './format.ts';
import type { FactoryEvent, FactoryState, LoggedEvent } from './types.ts';
import { truthDeferralExpired, type TruthReport } from './truth.ts';
export type { TruthReport } from './truth.ts';

export type ViewName = 'brief' | 'landing' | 'plan' | 'log';
export const VIEWS: { id: ViewName; label: string }[] = [
  { id: 'brief', label: 'Brief' },
  { id: 'landing', label: 'Landing' },
  { id: 'plan', label: 'Plan' },
  { id: 'log', label: 'Log' },
];

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const esc = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]!);

const sha8 = (sha: string | undefined) => esc((sha ?? '').slice(0, 8));
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** A status shape, with its meaning for screen readers. */
type MarkKind = 'running' | 'next' | 'waiting' | 'done' | 'blocked' | 'wrong';
const MARK_LABEL: Record<MarkKind, string> = {
  running: 'Running',
  next: 'Next',
  waiting: 'Waiting',
  done: 'Done',
  blocked: 'Blocked',
  wrong: 'Went wrong',
};
const mark = (kind: MarkKind) =>
  `<span class="mark ${kind}" role="img" aria-label="${MARK_LABEL[kind]}"></span>`;

/** A relative time the page's clock keeps current. */
const rel = (iso: string | undefined, now: number) =>
  iso
    ? `<time datetime="${esc(iso)}" data-rel="ago">${esc(ago(iso, now))}</time>`
    : '';
const relUntil = (iso: string | undefined, now: number) =>
  iso
    ? `<time datetime="${esc(iso)}" data-rel="until">${esc(until(iso, now))}</time>`
    : '';
/** A clock time alone, where a relative time beside it gives the day. */
const clockOnly = (iso: string | undefined, clock: Clock) =>
  iso
    ? `<time datetime="${esc(iso)}">${esc(clockTime(iso, clock))}</time>`
    : '';
/** A clock time, with the day when it is not today. */
const at = (iso: string | undefined, clock: Clock) =>
  iso
    ? `<time datetime="${esc(iso)}">${otherDay(iso, clock) ? `${esc(shortDate(iso, clock))}, ` : ''}${esc(clockTime(iso, clock))}</time>`
    : '';

export const wordmark = `<span class="wordmark"><svg viewBox="0 0 40 40" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M31 21 30 33 6 34 5 8 29 6 30 12 M6 9 7 32 28 33" stroke="var(--ink)" stroke-width="2.4"/><path d="m14 23 22-8m-8-4 9 4-5 9" stroke="var(--accent)" stroke-width="2.8"/></svg>${esc(PRODUCT.name)}<span class="room">Factory</span></span>`;

const stroke = (width: number) =>
  `<svg class="stroke" width="${width}" height="7" viewBox="0 0 64 7" preserveAspectRatio="none" aria-hidden="true"><path d="M1 4.6c9-1.9 18-2.4 27-1.8 9 .6 16 1.3 24 .5 4-.4 7-.9 11-1.6" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>`;

const ICONS: Record<ViewName, string> = {
  brief:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4.5h11l3 3v12H5z"/><path d="M8.5 10h7M8.5 13.5h7M8.5 17h4"/></svg>',
  landing:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h13M12 7l5 5-5 5"/><path d="M20 5v14"/></svg>',
  plan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h9M4 12h14M4 18h6"/><circle cx="17" cy="6" r="1.5"/></svg>',
  log: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="8"/></svg>',
};

const CHAT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5.5h14v10H10l-4 3.5v-3.5H5z"/><path d="M8.5 9.5h7M8.5 12.5h4.5"/></svg>';

const BELL =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>';

const COLLECTOR_NAMES: Record<string, string> = {
  github: 'GitHub',
  actions: 'Actions',
  deploys: 'Deploys',
  paseo: 'Paseo',
  plan: 'Plan',
  production: 'Production',
  slots: 'Slots',
};
const collectorName = (name: string) => COLLECTOR_NAMES[name] ?? name;

const section = (
  id: string,
  title: string,
  aside: string,
  body: string,
  extra = '',
) =>
  `<section class="block${extra}" aria-labelledby="${id}"><header class="head"><h2 class="title" id="${id}">${title}</h2>${aside ? `<span class="aside">${aside}</span>` : ''}</header>${body}</section>`;

/** A section's note when its collector has fallen behind. */
function staleNote(model: Model, key: keyof Model['staleSections']) {
  const name = model.staleSections[key];
  if (!name) return '';
  const health = model.freshness.stale.find((item) => item.name === name);
  // How old the data is, and the collector's own word on why: a skipped run
  // (a low rate limit) is not a failure, so the page doesn't call it one.
  const text = `${
    health?.ts
      ? `${collectorName(name)} data ${age(health.ts, model.now)} old`
      : `No ${collectorName(name)} data yet`
  }${health?.error ? ` (${health.error})` : ''}`;
  return `<p class="stale" role="note">${mark('wrong')}<span>${esc(text)}</span></p>`;
}

// ---------------------------------------------------------------- the bar

export function renderFresh(model: Model | null) {
  if (!model)
    return `<span class="fresh"><span class="live" aria-hidden="true"></span><span class="conn">Live</span><span class="long"> · no data yet</span></span>`;
  const { freshness, now } = model;
  const behind = freshness.snapshotStale
    ? `data ${age(freshness.generatedAt, now)} old`
    : freshness.stale.length
      ? `${freshness.stale.map((item) => collectorName(item.name)).join(', ')} behind`
      : freshness.pacedAt
        ? `collection ${age(freshness.pacedAt, now)} old`
        : `data ${age(freshness.generatedAt, now)} old`;
  const late = freshness.snapshotStale || freshness.stale.length > 0;
  return `<span class="fresh${late ? ' late' : ''}"><span class="live" aria-hidden="true"></span><span class="conn">Live</span><span class="long"> · ${esc(behind)}</span></span>`;
}

function nav(
  className: string,
  current: ViewName,
  needs: number,
  chat: boolean,
) {
  return `<nav class="${className}" aria-label="Sections">${VIEWS.map(
    ({ id, label }) =>
      `<a href="#${id}" data-view="${id}"${id === current ? ' aria-current="page"' : ''}>${ICONS[id]}<span>${label}</span>${
        id === 'brief' && needs
          ? `<span class="count" aria-label="${plural(needs, 'ask')}">${needs}</span>`
          : ''
      }</a>`,
  ).join(
    '',
  )}${chat ? `<a href="#chat" data-view="chat">${CHAT_ICON}<span>Chat</span></a>` : ''}</nav>`;
}

// -------------------------------------------------------------- the brief

/** The one-sentence briefing, as HTML. */
export function briefing(model: Model, clock: Clock) {
  const parts: string[] = [];
  const needs = model.asks.length;
  parts.push(
    needs
      ? `<span class="hl">${needs === 1 ? '1 thing needs you.' : `${needs} things need you.`}</span>`
      : 'Nothing needs you.',
  );
  const red = model.openTrains.find((train) => train.state === 'red');
  const next = model.openTrains.find((train) => train.state !== 'red');
  if (red)
    parts.push(`<span class="pen">${esc(trainName(red.n))} is red.</span>`);
  if (next)
    parts.push(
      next.eta
        ? `${esc(trainName(next.n))} lands about ${at(next.eta, clock)}.`
        : `${esc(trainName(next.n))} is in CI.`,
    );
  else if (!red) {
    const due = model.queue.find((pr) => pr.eta);
    parts.push(
      due
        ? `The next train is due about ${at(due.eta, clock)}.`
        : 'No train is running.',
    );
  }
  const prod = model.production;
  if (prod)
    parts.push(
      prod.smokeOk === false
        ? `Production runs <span class="mono">${sha8(prod.sha)}</span>, <span class="pen">smoke ${esc(prod.smoke)}</span>.`
        : `Production runs <span class="mono">${sha8(prod.sha)}</span>${prod.smoke ? `, ${esc(prod.smoke)} smoke` : ''}.`,
    );
  return parts.join(' ');
}

function tailnetAskUrl(
  tailnetOrigin: string | undefined,
  slug: string,
  project?: string,
): string | null {
  if (!tailnetOrigin) return null;
  const parsed = parseHttpsOrigin(tailnetOrigin);
  if (!parsed) return null;
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return `${parsed.origin}/${query}#ask-${encodeURIComponent(slug)}`;
}

interface AskCardRenderOptions {
  passkey?: boolean;
  tailnetOrigin?: string;
  project?: string;
}

function askCard(
  ask: AskView,
  clock: Clock,
  options: AskCardRenderOptions = {},
) {
  const passkey = Boolean(options.passkey);
  const slug = ask.slug ?? ask.key.replace(/^ask:/, '');
  const summary = ask.summary
    ? `<p class="ask-summary">${esc(ask.summary)}</p>`
    : '<p class="ask-summary no-summary">No summary recorded.</p>';
  const bodySource =
    ask.body && ask.body.trim()
      ? ask.body
      : ask.question && ask.question.trim() !== ask.title.trim()
        ? ask.question
        : '';
  const body = bodySource
    ? `<div class="ask-body">${renderMarkdown(bodySource)}</div>`
    : '';
  const issueNote = ask.issue
    ? `<p class="reply-note">The answer will be posted on issue #${esc(ask.issue)}. Any note goes to the next builder.</p>`
    : '';
  let answer: string;
  if (ask.gated) {
    // G6 condition 6: approval-class asks never get an answer control, even on tailnet.
    answer = `${issueNote}<p class="gate-note"><b>${esc(ask.gated)}.</b> Give your approval in the desk session.</p>`;
  } else if (passkey) {
    const noteInput = `<label class="ask-note-wrap"><span class="sr-only">Optional note</span><input type="text" class="ask-note" maxlength="500" placeholder="Optional note (signed with your answer)" autocomplete="off"></label>`;
    let controls = '';
    if (ask.answerKind === 'choice' && ask.options.length) {
      const optionRows = `<ul class="options options-live" aria-label="Options">${ask.options
        .map((option) => {
          const rec = option.id === ask.recommend?.id;
          const why =
            rec && ask.recommendWhy
              ? `<span class="option-why">${esc(ask.recommendWhy)}</span>`
              : '';
          return `<li class="option${rec ? ' recommended' : ''}"><button type="button" class="option-btn" data-option-id="${esc(option.id)}" data-option-label="${esc(option.label)}"><span class="option-body"><span class="option-head"><span class="option-label">${esc(option.label)}</span>${
            rec ? '<span class="rec">Recommended</span>' : ''
          }</span>${why}</span></button></li>`;
        })
        .join('')}</ul>`;
      const otherInput = `<div class="ask-other-wrap"><label class="ask-other-label" for="ask-other-${esc(slug)}">Other answer</label><div class="ask-text-wrap"><input type="text" id="ask-other-${esc(slug)}" class="ask-other-text" maxlength="500" placeholder="Write another answer" autocomplete="off"><button type="button" class="option-btn ask-other-btn" data-answer-other="true">Use other answer</button></div></div>`;
      controls = `${optionRows}${otherInput}`;
    } else if (ask.answerKind === 'ack') {
      controls =
        '<div class="ask-actions"><button type="button" class="option-btn" data-option-id="ack" data-option-label="Acknowledge">Acknowledge</button></div>';
    } else if (ask.answerKind === 'text') {
      controls =
        '<div class="ask-text-wrap"><input type="text" class="ask-text" maxlength="500" placeholder="Your answer" autocomplete="off"><button type="button" class="option-btn" data-answer-text="true">Review answer</button></div>';
    }
    const confirmBox =
      '<div class="ask-confirm" hidden><p class="ask-confirm-summary">Confirm your answer: <strong class="ask-confirm-choice"></strong></p><p class="ask-confirm-note" hidden></p><div class="ask-confirm-actions"><button type="button" class="ask-confirm-submit">Confirm with passkey</button><button type="button" class="ask-confirm-back">Back</button></div></div>';
    answer = `<div class="ask-controls">${controls}${noteInput}</div>${confirmBox}${issueNote}<p class="reply-note">Answer here with your passkey or in the desk session.</p><p class="ask-status" role="status" aria-live="polite"></p>`;
  } else {
    const tailnetUrl = tailnetAskUrl(
      options.tailnetOrigin,
      slug,
      options.project,
    );
    const tailnetAction = tailnetUrl
      ? `<div class="ask-local-action"><a class="ask-passkey-link" href="${esc(tailnetUrl)}" rel="noopener noreferrer">Answer with your passkey</a></div>`
      : '';
    answer = `${
      ask.options.length
        ? `<ul class="options" aria-label="Options">${ask.options
            .map((option) => {
              const rec = option.id === ask.recommend?.id;
              const why =
                rec && ask.recommendWhy
                  ? `<p class="option-why">${esc(ask.recommendWhy)}</p>`
                  : '';
              return `<li class="option${rec ? ' recommended' : ''}"><div class="option-body"><div class="option-head"><span class="option-label">${esc(option.label)}</span>${
                rec ? '<span class="rec">Recommended</span>' : ''
              }</div>${why}</div></li>`;
            })
            .join('')}</ul>`
        : ''
    }${tailnetAction}${issueNote}<p class="reply-note">${
      tailnetUrl
        ? 'This Mac’s view is read-only. Open the tailnet card above to answer with your passkey, or reply in the desk session.'
        : 'Answer on the tailnet URL with your passkey or in the desk session.'
    }</p>`;
  }
  const safeLinks = (ask.links ?? []).flatMap((link) => {
    const safe = safeGithubUrl(link.url);
    return safe ? [{ ...link, url: safe }] : [];
  });
  const links = safeLinks.length
    ? `<div class="ask-links" aria-label="Links">${safeLinks
        .map(
          (link) =>
            `<a class="ask-link" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a>`,
        )
        .join('')}</div>`
    : '';
  const who = [
    `<span>Asked by ${esc(ask.from)}</span>`,
    ask.since
      ? `<span aria-hidden="true">·</span><time datetime="${esc(ask.since)}">${esc(seattleTime(ask.since))}</time>`
      : '',
    ask.overdue
      ? '<span aria-hidden="true">·</span><strong class="pen">Overdue</strong>'
      : '',
    ask.due
      ? `<span aria-hidden="true">·</span><span class="pen">Due ${relUntil(ask.due, clock.now)}</span>`
      : '',
  ]
    .filter(Boolean)
    .join('');
  const slugAttr =
    passkey && !ask.gated
      ? ` data-ask-slug="${esc(slug)}" data-answer-kind="${esc(ask.answerKind)}"`
      : '';
  return `<article class="ask sheet" id="ask-${esc(slug)}" data-key="${esc(ask.key)}"${slugAttr}><h3><span class="hl">${esc(ask.title)}</span></h3>${summary}${body}${answer}${links}<div class="who">${who}</div></article>`;
}

function answeredList(items: AnsweredAskView[], clock: Clock) {
  if (!items.length) return '';
  return `<div class="answered-asks"><h3 class="answered-head">Answered</h3><ul class="sheet rows">${items
    .map((item) => {
      const when = item.answeredAt
        ? `<time datetime="${esc(item.answeredAt)}">${esc(seattleTime(item.answeredAt))}</time>`
        : '';
      const sub = item.answeredAt ? rel(item.answeredAt, clock.now) : '';
      return row(
        'answered',
        `answered:${item.key}`,
        when,
        sub,
        'done',
        esc(item.title),
        esc(
          item.answerLabel +
            (item.relayed ? ' · Relayed by the desk (unverified)' : ''),
        ),
      );
    })
    .join('')}</ul></div>`;
}

function row(
  cls: string,
  key: string,
  when: string,
  sub: string,
  markKind: MarkKind,
  title: string,
  detail: string,
  tail = '',
) {
  return `<li class="row${cls ? ` ${cls}` : ''}" data-key="${esc(key)}"><div class="when">${when}<small>${sub}</small></div>${mark(markKind)}<div class="what"><b>${title}</b>${detail ? `<span>${detail}</span>` : ''}</div>${tail ? `<div class="tail">${tail}</div>` : ''}</li>`;
}

/**
 * A train by its title up to the colon (the collector's titles end with the
 * member list, which the row shows on its own): "Hand Train 244", or, when
 * the title names no train, "Train 231 · UI batch 6".
 */
export function trainLabel(train: { n: string; title: string }) {
  // A pull request's own landing: its number, then its whole title.
  if (train.n.startsWith('pr-'))
    return `${trainName(train.n)} · ${train.title.replace(/\s*\(#\d+\)$/, '')}`;
  const label = train.title.replace(/:.*$/s, '').trim();
  return /\bTrain\s+\d+/i.test(label) ? label : `Train ${train.n} · ${label}`;
}

const members = (list: number[]) => list.map((n) => `#${n}`).join(' ');
/** How many PR numbers a phone Landed row shows before counting the rest. */
const PHONE_MEMBERS_SHOWN = 4;
/** Full member list on wide views; first four plus "+N" on narrow phone rows. */
export function landedMembers(list: number[]) {
  if (list.length <= PHONE_MEMBERS_SHOWN) return esc(members(list));
  const head = members(list.slice(0, PHONE_MEMBERS_SHOWN));
  const tail = members(list.slice(PHONE_MEMBERS_SHOWN));
  const extra = list.length - PHONE_MEMBERS_SHOWN;
  return `${esc(head)}<span class="members-rest"> ${esc(tail)}</span><span class="members-more"> +${extra}</span>`;
}
const prTitle = (pr: PrView) => `#${esc(pr.n)} ${esc(pr.title)}`;
const trainTitle = (train: TrainView) =>
  `${esc(trainName(train.n))}${train.members.length ? ` · ${plural(train.members.length, 'PR')}` : ''}`;
/** A train's second line: its members, or why they are unknown. */
const trainMembersLine = (train: TrainView) =>
  train.membersError
    ? `<span class="pen">${esc(train.membersError)}</span>`
    : esc(members(train.members));
const STATE_WORDS: Record<string, string> = {
  open: 'open',
  ci: 'in CI',
  red: 'red',
  green: 'green',
  review: 'in review',
  changes: 'changes asked',
  approved: 'approved',
  ready: 'ready',
  queued: 'queued',
  checking: 'in checks',
  checked: 'checked',
  blocked: 'blocked',
};
const stateWord = (state: string) => STATE_WORDS[state] ?? state;

/** What a red train says it is: its class once the RM set one, else which jobs failed. */
function redWord(train: TrainView) {
  if (train.failureClass) return train.failureClass;
  const jobs = (train.failedJobs ?? '').split(',').filter(Boolean);
  return jobs.length
    ? `Failed: ${jobs.map((job) => job.replace(/_/g, ' ')).join(', ')}`
    : 'Failed';
}

function trainRow(train: TrainView, clock: Clock) {
  if (train.state === 'red')
    return row(
      'red',
      train.key,
      'Red',
      esc(ago(train.since, clock.now)),
      'wrong',
      trainTitle(train),
      `<span class="pen">${esc(redWord(train))}${train.fix ? ` · fix ${esc(train.fix)}` : ''}</span>${train.membersError ? ` <span class="pen">${esc(train.membersError)}</span>` : ''}`,
    );
  return row(
    '',
    train.key,
    train.eta ? clockOnly(train.eta, clock) : '—',
    train.eta ? relUntil(train.eta, clock.now) : esc(stateWord(train.state)),
    'running',
    trainTitle(train),
    trainMembersLine(train),
    `<span class="chip">${esc(stateWord(train.state))} ${esc(age(train.since, clock.now))}</span>`,
  );
}

/** How many landed trains the Landed tab lists before it counts the rest. */
const LANDED_TAB_SHOWN = 12;

function landingRows(model: Model, clock: Clock, landedLimit: number) {
  const rows: string[] = [];
  for (const train of model.openTrains) rows.push(trainRow(train, clock));
  // A blocked PR is listed once, under Held, even if it has a landing time.
  for (const pr of model.queue.filter(
    (item) => item.eta && item.state !== 'blocked',
  ))
    rows.push(
      row(
        '',
        pr.key,
        clockOnly(pr.eta, clock),
        relUntil(pr.eta, clock.now),
        'next',
        prTitle(pr),
        esc(pr.role),
        `<span class="chip">${esc(stateWord(pr.state))}</span>`,
      ),
    );
  for (const pr of model.blocked)
    rows.push(
      row(
        'held',
        pr.key,
        'Held',
        rel(pr.since, clock.now),
        'blocked',
        prTitle(pr),
        `<span class="pen">${esc(pr.reason ?? 'Blocked')}</span>`,
        pr.role ? `<span class="chip">${esc(pr.role)}</span>` : '',
      ),
    );
  const landed = model.landed.slice(0, landedLimit);
  const out = rows.length
    ? rows.join('')
    : '<li class="empty">Nothing is on its way right now.</li>';
  const landedRows = landed.length
    ? `<li class="split" role="presentation">Landed in the last day</li>${landed
        .map((train) =>
          row(
            'landed',
            train.key,
            clockOnly(train.since, clock),
            rel(train.since, clock.now),
            'done',
            esc(trainLabel(train)),
            // A pull request's own landing already says its number.
            train.n.startsWith('pr-') ? '' : landedMembers(train.members),
          ),
        )
        .join('')}`
    : '';
  return `<ul class="sheet rows">${out}${landedRows}</ul>`;
}

const GATE_WORDS: Record<string, string> = {
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  'blocked-budget': 'stopped on budget',
};
const GATE_WRONG = new Set(['failed', 'blocked-budget']);

/**
 * A gate's result in words; a run that never reached the gate says so, and so
 * does one that is no release gate (the release command would refuse it).
 */
function gateWord(gate: {
  state: string;
  confirmed?: boolean;
  ordinary?: boolean;
}) {
  if (gate.ordinary && gate.state !== 'running')
    return `${gate.state === 'passed' ? 'hosted tests passed' : 'failed'}, not a release gate`;
  if (gate.state === 'failed' && gate.confirmed === false)
    return 'failed before the gate ran';
  return GATE_WORDS[gate.state] ?? gate.state;
}

/** The production smoke: the latest run, else the deploy's own result. */
function smokeLine(model: Model, clock: Clock) {
  const smoke = model.smoke;
  if (smoke) {
    const wrong = smoke.state !== 'passed';
    return `<span class="${wrong ? 'pen' : ''}">Smoke ${esc(smoke.state)}</span> ${rel(smoke.at, clock.now)}`;
  }
  const prod = model.production;
  if (prod?.smoke)
    return `<span class="${prod.smokeOk ? '' : 'pen'}">Smoke ${esc(prod.smoke)}</span>`;
  return model.environments.smoke ? 'Smoke not reported' : '';
}

function productionCard(model: Model, clock: Clock) {
  const prod = model.production;
  const previous = model.previousDeploys.slice(0, 2);
  const staging = model.staging;
  if (!prod && !staging)
    return '<div class="sheet prod"><p class="empty">No deploy recorded yet.</p></div>';
  const summary = [
    smokeLine(model, clock),
    prod?.trains.length
      ? `${prod.trains.length === 1 ? 'train' : 'trains'} ${esc(prod.trains.join(', '))}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const head = prod
    ? `<div class="kicker">Deploy ${esc(prod.id)} · ${rel(prod.at, clock.now)}</div><div class="sha mono">${sha8(prod.sha)}</div>${summary ? `<div class="muted">${summary}</div>` : ''}`
    : model.environments.production
      ? '<p class="empty">No production deploy recorded yet.</p>'
      : '';
  const lines = [
    ...previous.map(
      (deploy) =>
        `<li><span><span class="mono">${sha8(deploy.sha)}</span>${deploy.trains.length ? ` · ${esc(deploy.trains.map((n) => `T${n}`).join(', '))}` : ''}</span><span class="muted">${at(deploy.at, clock)}</span></li>`,
    ),
    ...(staging
      ? [
          `<li><span>Staging <span class="mono">${sha8(staging.sha)}</span></span><span class="muted">deployed ${at(staging.at, clock)}</span></li>`,
          ...(model.environments.gate
            ? [
                `<li class="gate"><span>Gate on <span class="mono">${sha8(staging.sha)}</span></span>${
                  staging.gate
                    ? `<span class="${GATE_WRONG.has(staging.gate.state) ? 'pen' : 'muted'}">${esc(gateWord(staging.gate))}</span>`
                    : '<span class="muted">none yet</span>'
                }</li>`,
              ]
            : []),
        ]
      : []),
  ].join('');
  return `<div class="sheet prod">${head}${lines ? `<ul>${lines}</ul>` : ''}</div>`;
}

function meter(done: number, total: number, state: string) {
  const share = total ? Math.min(1, done / total) : 0;
  return `<div class="meter ${esc(state)}" role="img" aria-label="${done} of ${total} done"><i style="width:${(share * 100).toFixed(2)}%"></i></div>`;
}

const WAVE_STATE: Record<string, string> = {
  running: 'Running',
  next: 'Next',
  'not-started': 'Not started',
  done: 'Done',
};

/**
 * `plan 49/50 · follow-ups 3 open, 2 done` (leaving out `, n done` when none
 * are closed); empty where there is no follow-up, so a count from the plan
 * alone reads as before.
 */
function split(counts: Counts) {
  const { plan, followUps } = counts;
  if (!followUps.open && !followUps.closed) return '';
  const follow = followUps.closed
    ? `follow-ups ${followUps.open} open, ${followUps.closed} done`
    : `follow-ups ${followUps.open} open`;
  return plan ? `plan ${plan.done}/${plan.total} · ${follow}` : follow;
}

const splitLine = (counts: Counts) =>
  split(counts) ? `<p class="counts">${esc(split(counts))}</p>` : '';

function waveSummary(wave: WaveView, clock: Clock) {
  return `<div class="wave ${esc(wave.state)}"><div class="top"><b>${esc(wave.title)}</b><span class="muted">${wave.done}/${wave.total}</span></div>${meter(wave.done, wave.total, wave.state)}${splitLine(wave)}<div class="top sub"><span>${esc(WAVE_STATE[wave.state] ?? wave.state)}</span>${wave.target ? `<span>Target ${esc(shortDate(wave.target, clock))}</span>` : ''}</div></div>`;
}

/** Whether a summary only says its title again (a collector often sets both). */
export function repeats(summary: string, title: string) {
  const plain = (text: string) =>
    text
      .toLowerCase()
      .replace(/[\s.,;:!]+/g, ' ')
      .trim();
  const a = plain(summary);
  const b = plain(title);
  return a === b || b.startsWith(a) || a.startsWith(b);
}

function incidentList(incidents: IncidentView[], clock: Clock) {
  if (!incidents.length)
    return '<div class="sheet incidents"><p class="empty">No incidents in the last day.</p></div>';
  return `<ul class="sheet incidents">${incidents
    .map((incident) => {
      const fixed = incident.state === 'resolved';
      const fixes = incident.fix.length
        ? ` in ${incident.fix.map((n) => `#${n}`).join(', ')}`
        : '';
      const note = fixed
        ? `Fixed${fixes}${incident.resolvedAt ? ` · ${at(incident.resolvedAt, clock)}` : ''}`
        : `${incident.state === 'mitigated' ? 'Mitigated, fixing' : 'Open'}${fixes}`;
      return `<li class="incident" data-key="${esc(incident.key)}">${mark(fixed ? 'done' : 'wrong')}<div><h3>${esc(incident.title)}</h3>${
        incident.summary && !repeats(incident.summary, incident.title)
          ? `<p>${esc(incident.summary)}</p>`
          : ''
      }<div class="note${fixed ? '' : ' pen'}">${note}</div></div></li>`;
    })
    .join('')}</ul>`;
}

/** The last operating settings change: why, who, and the settings it left, inset like the other side cards. */
function settingsCard(settings: NonNullable<Model['operatingSettings']>) {
  return `<div class="sheet settings"><p>${esc(settings.reason)} <span class="muted by">· ${esc(settings.operator)}</span></p><details><summary>Settings after change</summary><pre>${esc(settings.changes)}</pre></details></div>`;
}

function renderBrief(
  model: Model,
  clock: Clock,
  generatedAt?: string,
  note = '',
  options: AskCardRenderOptions = {},
) {
  const asks = model.asks.length
    ? `<div class="asks">${model.asks.map((ask) => askCard(ask, clock, options)).join('')}</div>`
    : '<div class="sheet empty-asks"><p>Nothing needs you right now. New asks show here first.</p></div>';
  const answered = answeredList(model.answeredAsks, clock);
  const waves = model.waves.filter((wave) => wave.state !== 'done');
  const operatingSettings = model.operatingSettings;
  return `<div class="brief">
<div class="lede"><div class="kicker date">${esc(longDate(generatedAt ?? clock.now, clock))} · ${at(generatedAt ?? new Date(clock.now).toISOString(), clock)}</div><h1>${briefing(model, clock)}</h1>${stroke(120)}${note}</div>
<div class="col">
${section('needs', 'Waiting on you', model.asks.length ? `${model.asks.length} open` : '', asks + answered)}
${section('next', 'Landing next', 'Times are yours', staleNote(model, 'landing') + landingRows(model, clock, 4))}
</div>
<aside class="side">
${model.environments.production || model.environments.staging ? section('prod', model.environments.production ? 'In production' : 'Staging', '', staleNote(model, 'production') + productionCard(model, clock)) : ''}
${section('plan-brief', 'The plan', '', staleNote(model, 'plan') + (waves.length ? `<div class="sheet waves">${waves.map((wave) => waveSummary(wave, clock)).join('')}</div>` : '<div class="sheet waves"><p class="empty">No plan data yet.</p></div>'))}
${operatingSettings ? section('operating-settings', 'Operating settings', at(operatingSettings.at, clock), settingsCard(operatingSettings)) : ''}
${section('incidents-brief', 'Incidents', 'last day', incidentList(model.incidents, clock))}
</aside>
</div>`;
}

// ------------------------------------------------------------ the landing

function ticket(item: Ticket, clock: Clock) {
  switch (item.type) {
    case 'pr': {
      const { pr } = item;
      const blocked = pr.state === 'blocked';
      const note = blocked
        ? esc(pr.reason ?? 'Blocked')
        : pr.g5 === 'CHANGES'
          ? 'G5 asked for changes'
          : '';
      return `<li class="ticket${blocked ? ' blocked' : ''}" data-key="${esc(pr.key)}"><div class="top"><b class="name">${prTitle(pr)}</b>${pr.draft ? '<span class="badge">draft</span>' : pr.queue ? `<span class="badge">${pr.queue}</span>` : ''}</div><div class="meta"><span>${esc(pr.role)}</span>${
        pr.eta && !blocked
          ? `<strong>${at(pr.eta, clock)}</strong>`
          : `<span>${rel(pr.since, clock.now)}</span>`
      }</div>${note ? `<p class="reason">${note}</p>` : ''}</li>`;
    }
    case 'train': {
      const { train } = item;
      const shown = train.members.slice(0, 4);
      const more = train.members.length - shown.length;
      const landed = train.state === 'landed';
      const numbers = shown.map((n) => `<span>#${n}</span>`);
      // The count goes with the last number, so it never wraps alone.
      if (more > 0)
        numbers.push(
          `<span class="last">${numbers.pop()}<span class="chip">+${more}</span></span>`,
        );
      return `<li class="ticket train${train.state === 'red' ? ' blocked' : landed ? '' : ' current'}" data-key="${esc(train.key)}"><b class="name">${landed ? esc(trainLabel(train)) : trainTitle(train)}</b><div class="meta">${
        landed
          ? `<span>Landed</span><span>${at(train.since, clock)}</span>`
          : `<span>${esc(stateWord(train.state))} ${esc(age(train.since, clock.now))}</span>${train.eta ? `<strong>${at(train.eta, clock)}</strong>` : ''}`
      }</div>${
        !landed && shown.length
          ? `<div class="members">${numbers.join('')}</div>`
          : ''
      }${train.state === 'red' ? `<p class="reason">${esc(redWord(train))}</p>` : ''}</li>`;
    }
    case 'gate': {
      const { gate } = item;
      const failed = gate.state === 'failed' || gate.state === 'blocked-budget';
      const early = gate.state === 'failed' && gate.confirmed === false;
      // The reason line carries what the word would otherwise say at length.
      const word = gate.ordinary
        ? (GATE_WORDS[gate.state] ?? gate.state)
        : early
          ? 'failed'
          : gateWord(gate);
      const reason = gate.ordinary
        ? 'not a release gate'
        : early
          ? 'before the gate ran'
          : '';
      return `<li class="ticket${failed ? ' blocked' : ''}" data-key="${esc(gate.key)}"><b class="name">${gate.ordinary ? 'Staging run on' : 'Gate on'} <span class="mono">${sha8(gate.sha)}</span></b><div class="meta"><span>${esc(word)}</span><span>${rel(gate.since, clock.now)}</span></div>${reason ? `<p class="reason">${reason}</p>` : ''}</li>`;
    }
    case 'build':
      return `<li class="ticket current" data-key="build:${esc(item.sha ?? '')}"><b class="name"><span class="mono">${sha8(item.sha)}</span></b><div class="meta"><span>Deployed</span><span>${at(item.at, clock)}</span></div></li>`;
    case 'more':
      return `<li class="more" data-key="more:main"><span class="muted">+${item.count} more not in production</span></li>`;
    case 'head':
      return `<li class="ticket current" data-key="main:${esc(item.sha ?? '')}"><b class="name">Head <span class="mono">${sha8(item.sha)}</span></b><div class="meta"><span>${item.train ? esc(trainName(item.train)) : 'main'}</span><span>${at(item.at, clock)}</span></div></li>`;
    case 'deploy': {
      const { deploy, current } = item;
      return `<li class="ticket deploy${current ? ' current' : ''}${deploy.smokeOk === false ? ' blocked' : ''}" data-key="${esc(deploy.key)}"><b class="name mono">${sha8(deploy.sha)}</b><div class="meta"><span>${deploy.id === 'production' ? 'Not in the ledger' : `Deploy ${esc(deploy.id)}`}</span><span>${at(deploy.at, clock)}</span></div>${
        current && deploy.smoke
          ? `<div class="meta"><span class="${deploy.smokeOk === false ? 'pen' : ''}">Smoke ${esc(deploy.smoke)}</span></div>`
          : ''
      }</li>`;
    }
  }
}

/** The Mac's heavy slots in one line, instead of their every change. */
function slotsLine(model: Model) {
  const slots = model.slots;
  if (!slots) return '';
  return `<p class="slots">Heavy slots: ${slots.held} of ${slots.total} in use</p>`;
}

/** A station's count: its tickets, and what its "+N more" stands for. */
function stationCount(tickets: Ticket[]) {
  return tickets.reduce(
    (sum, item) => sum + (item.type === 'more' ? item.count : 1),
    0,
  );
}

function renderLanding(model: Model, clock: Clock) {
  const next = model.openTrains.find(
    (train) => train.eta && train.state !== 'red',
  );
  const aside = next
    ? `Next landing ${at(next.eta, clock)} · ${relUntil(next.eta, clock.now)}`
    : '';
  const rail = `<ol class="sheet rail-line" style="--stations:${model.rail.length}">${model.rail
    .map(
      (station) =>
        `<li class="station ${station.station}${station.tickets.length ? ' has' : ''}"><h3>${esc(station.label)} <small>${stationCount(station.tickets)}</small></h3><span class="stop" aria-hidden="true"></span>${
          station.tickets.length
            ? `<ul class="tickets">${station.tickets.map((item) => ticket(item, clock)).join('')}</ul>`
            : '<p class="none">None</p>'
        }</li>`,
    )
    .join('')}</ol>`;
  // A busy day lands dozens of trains: the newest are listed and the rest
  // counted, so the tab stays a screen or two long on a phone.
  const hidden = Math.max(0, model.landed.length - LANDED_TAB_SHOWN);
  const landed = model.landed.length
    ? `<ul class="sheet rows">${model.landed
        .slice(0, LANDED_TAB_SHOWN)
        .map((train) =>
          row(
            'landed',
            train.key,
            clockOnly(train.since, clock),
            rel(train.since, clock.now),
            'done',
            esc(trainLabel(train)),
            // A pull request's own landing already says its number.
            train.n.startsWith('pr-') ? '' : landedMembers(train.members),
            train.sha
              ? `<span class="chip mono">${sha8(train.sha)}</span>`
              : '',
          ),
        )
        .join('')}${
        hidden
          ? `<li class="rest muted">+${hidden} more landed in the last day</li>`
          : ''
      }</ul>`
    : '<div class="sheet"><p class="empty">Nothing landed in the last day.</p></div>';
  return `<div class="landing">
${section('line', 'On the line', aside, staleNote(model, 'landing') + rail + slotsLine(model))}
${section('landed', 'Landed', 'last day', landed)}
</div>`;
}

// ---------------------------------------------------------------- the plan

const DAY = 86_400_000;
const dayOf = (date: string | undefined) =>
  date
    ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00Z` : date)
    : NaN;

/** The plan as a Gantt: a bar per wave, dotted targets, the "now" line. */
export function gantt(waves: WaveView[], clock: Clock) {
  // Only real dates are drawn. A wave's bar runs from its start (its own, or
  // the target of the dated wave before it) to its target if it has one, else
  // its finish if the collector records it, else, while it is running, to
  // now. A wave without those keeps its row and says what it knows; with no
  // bar at all there is no timeline (the caller shows the waves' progress).
  let previousTarget = NaN;
  const spans = waves.map((wave) => {
    const target = dayOf(wave.target);
    // A wave that exists only as a label has no dates to borrow either.
    const start = Number.isFinite(dayOf(wave.started))
      ? dayOf(wave.started)
      : wave.plan
        ? previousTarget
        : NaN;
    if (Number.isFinite(target)) previousTarget = target;
    const end = Number.isFinite(target)
      ? target
      : Number.isFinite(dayOf(wave.finished))
        ? dayOf(wave.finished)
        : wave.state === 'running'
          ? clock.now
          : NaN;
    return Number.isFinite(end) && Number.isFinite(start)
      ? { wave, start, end: Math.max(end, start + DAY) }
      : { wave, start: NaN, end: NaN };
  });
  const dated = spans.filter((span) => Number.isFinite(span.start));
  if (!dated.length) return '';
  const first = Math.min(...dated.map((span) => span.start), clock.now);
  const last = Math.max(...dated.map((span) => span.end), clock.now + DAY);
  // Weekly ticks from the first day, with a margin on each side that keeps
  // the first week's label clear of the edge.
  const pad = Math.max(DAY, (last - first) * 0.1);
  const from = first - pad;
  const to = last + pad;
  const x = (t: number) => (((t - from) / (to - from)) * 100).toFixed(2);
  const ticks: number[] = [];
  for (let t = first; t <= to; t += 7 * DAY) ticks.push(t);
  const nowX = x(clock.now);
  // A label is centred on its week line; one too near an edge is left out.
  const labelled = ticks.filter((t) => Number(x(t)) >= 8 && Number(x(t)) <= 92);
  const axis = `<div class="axis" aria-hidden="true">${labelled
    .map(
      (t) =>
        `<span style="left:${x(t)}%">${esc(shortDate(new Date(t).toISOString(), clock))}</span>`,
    )
    .join('')}</div>`;
  const grid = ticks
    .map((t) => `<i class="tick" style="left:${x(t)}%"></i>`)
    .join('');
  const rows = spans
    .map(({ wave, start, end }) => {
      const share = wave.total ? Math.min(1, wave.done / wave.total) : 0;
      // "tasks" only where the count is the plan's alone.
      const label = `${wave.title}: ${wave.done} of ${wave.total} ${split(wave) ? '' : 'tasks '}done${wave.target ? `, target ${shortDate(wave.target, clock)}` : ''}`;
      // On a phone the label keeps only "Wave 2a"; the rest is for wider screens.
      const [short, ...rest] = wave.title.split(/ · |: /);
      return `<li class="lane ${esc(wave.state)}"><div class="label"><b>${esc(short)}${rest.length ? `<span class="rest"> · ${esc(rest.join(' · '))}</span>` : ''}</b><small>${wave.done}/${wave.total}</small></div><div class="track" role="img" aria-label="${esc(label)}">${grid}${
        Number.isFinite(start)
          ? `<span class="span" style="left:${x(start)}%;width:calc(${x(end)}% - ${x(start)}%)"><i style="width:${(share * 100).toFixed(2)}%"></i></span>`
          : `<span class="undated"${
              Number.isFinite(dayOf(wave.started))
                ? ` style="left:${x(dayOf(wave.started))}%"`
                : ''
            }>${
              Number.isFinite(dayOf(wave.started))
                ? `Started ${esc(shortDate(wave.started, clock))}`
                : 'No dates in the plan'
            }</span>`
      }${
        Number.isFinite(dayOf(wave.target))
          ? `<i class="target" style="left:${x(dayOf(wave.target))}%"></i>`
          : ''
      }<i class="now" style="left:${nowX}%"></i></div></li>`;
    })
    .join('');
  return `<div class="sheet gantt"><div class="chart-head"><span class="label"></span>${axis}</div><ol class="lanes">${rows}</ol><p class="legend">${spans.some(({ wave }) => Number.isFinite(dayOf(wave.target))) ? '<span class="key target"></span>Target' : ''}<span class="key now"></span>Now</p></div>`;
}

function goalTask(
  task: TaskNode,
  goalID: string,
  index: number,
  critical: string[],
  events: LoggedEvent[],
  state: FactoryState,
  clock: Clock,
) {
  const path = critical[index] === task.key;
  const id = 'plan/goal-' + goalID + '-' + task.key;
  const links = task.depends
    .map(
      (key) =>
        `<a href="#plan/goal-${esc(goalID)}-${esc(key)}" class="${path && critical[index - 1] === key ? 'critical-edge' : ''}">↑ ${esc(key)}</a>`,
    )
    .join(' ');
  const kind = Object.hasOwn(MARK_LABEL, task.state)
    ? (task.state as MarkKind)
    : 'waiting';
  const label = `${mark(kind)} <strong>${esc(task.title)}</strong><small>${esc(task.key)} · ${esc(task.role)} · ${esc(task.size)} · ${esc(task.state)}${task.pr ? ' · PR #' + esc(task.pr) : ''}</small>`;
  const timeline = task.pr
    ? events
        .filter(({ event }) => event.subject === 'pr:' + task.pr)
        .map((entry) => renderEvent(entry, state, clock))
        .join('')
    : '';
  return `<div class="goal-task${path ? ' critical' : ''}" id="${esc(id)}">${links ? '<div class="depends" aria-label="Depends on">' + links + '</div>' : ''}${task.pr ? `<details><summary>${label}</summary><ol class="stream">${timeline || '<li>No recent events for this pull request.</li>'}</ol></details>` : `<div>${label}</div>`}</div>`;
}

function goalGraphs(state: FactoryState, events: LoggedEvent[], clock: Clock) {
  return Object.values(state.subjects ?? {})
    .map((goal) => {
      const plan = goal.fields?.goal_plan;
      if (
        goal.kind !== 'issue' ||
        goal.state !== 'open' ||
        !goal.fields?.goal ||
        !plan ||
        typeof plan !== 'object'
      )
        return '';
      const title = esc(goal.title ?? 'Goal') + ' #' + esc(goal.id);
      if ('error' in plan && typeof plan.error === 'string')
        return `<article class="sheet goal"><h3>${title}</h3><p class="goal-error">${mark('wrong')} ${esc(plan.error)}</p></article>`;
      if (!isGoalGraph(plan)) return '';
      const steps = plan.steps
        .map((layer, index) => {
          const tasks = layer
            .map((task) => {
              return goalTask(
                task,
                goal.id,
                index,
                plan.critical,
                events,
                state,
                clock,
              );
            })
            .join('');
          return `<li><h4>Step ${index + 1} · Width ${layer.length}</h4><div class="goal-layer">${tasks}</div></li>`;
        })
        .join('');
      return `<article class="sheet goal"><h3>${title}</h3><p>Critical path · ${plan.critical.map(esc).join(' → ')}</p><ol>${steps}</ol></article>`;
    })
    .join('');
}

function renderPlan(
  model: Model,
  clock: Clock,
  state: FactoryState,
  events: LoggedEvent[],
) {
  const graphs = goalGraphs(state, events, clock);
  if (!model.waves.length)
    return `<div class="plan">${section('plan-title', 'The plan', '', staleNote(model, 'plan') + (graphs || '<div class="sheet"><p class="empty">No plan data yet. The plan collector fills this in.</p></div>'))}</div>`;
  const epics = model.waves
    .filter((wave) => wave.state !== 'done' && wave.epics.length)
    .map((wave) => {
      // A single-epic card whose wave breakdown matches its sole epic says the
      // count once, on the epic row, rather than repeating it under the heading.
      const waveSplit =
        wave.epics.length === 1 && split(wave) === split(wave.epics[0]!)
          ? ''
          : splitLine(wave);
      return `<div class="sheet epics"><h3>${esc(wave.title)}</h3>${waveSplit}<ul>${wave.epics
        .map(
          (epic) =>
            `<li class="epic"><div class="top"><span><b>${esc(epic.id)}</b> ${esc(epic.title === epic.id ? '' : epic.title)}</span><span class="muted">${epic.done}/${epic.total}</span></div>${meter(epic.done, epic.total, epic.done === epic.total ? 'done' : wave.state)}${splitLine(epic)}</li>`,
        )
        .join('')}</ul></div>`;
    })
    .join('');
  const chart = gantt(model.waves, clock);
  const plan = chart
    ? section('plan-title', 'The plan', '', staleNote(model, 'plan') + chart)
    : section(
        'plan-title',
        'The plan',
        'No dates in the plan yet',
        staleNote(model, 'plan') +
          `<div class="sheet waves">${model.waves.map((wave) => waveSummary(wave, clock)).join('')}</div>`,
      );
  return `<div class="plan">
${plan}
${graphs}
${epics ? section('epics', 'By epic', '', `<div class="epic-grid">${epics}</div>`) : ''}
</div>`;
}

// ----------------------------------------------------------------- the log

const DONE_STATES = new Set([
  'landed',
  'passed',
  'done',
  'resolved',
  'green',
  'merged',
]);
const WRONG_STATES = new Set([
  'red',
  'failed',
  'rolled-back',
  'blocked-budget',
  'open-incident',
]);
const RUNNING_STATES = new Set([
  'ci',
  'running',
  'checking',
  'working',
  'held',
  'in-train',
]);

function who(by: string | undefined) {
  if (!by) return '';
  const [role, rest] = by.split(':');
  if (role === 'collector') return collectorName(rest ?? '');
  if (role === 'owner') return 'you';
  return role ?? '';
}

function subjectTitle(event: FactoryEvent, state: FactoryState | null) {
  const subject = state?.subjects?.[event.subject];
  const [kind, id] = event.subject.split(/:(.*)/s);
  const title = subject?.title ?? event.title;
  if (kind === 'pr') return `#${id}${title ? ` ${title}` : ''}`;
  if (kind === 'train')
    return title ? `${trainName(id!)} · ${title}` : trainName(id!);
  return title ?? event.subject;
}

/** One line of the Log tab, or '' for events the owner needn't see. */
export function renderEvent(
  logged: LoggedEvent,
  state: FactoryState | null,
  clock: Clock,
) {
  const { event } = logged;
  if (!showsInLog(event)) return '';
  const title = esc(subjectTitle(event, state));
  let kind: MarkKind = 'next';
  let text: string;
  const forOwner = state?.subjects?.[event.subject]?.fields?.for === 'owner';
  switch (event.op) {
    case 'ask':
      kind = 'waiting';
      text = forOwner
        ? `New ask for you: <span class="hl">${title}</span>`
        : `New ask: ${title}`;
      break;
    case 'resolve':
      kind = 'done';
      text = `Answered: ${title}`;
      break;
    case 'withdraw':
      // Taken off the list unanswered: said so, not shown as an answer.
      kind = 'blocked';
      text = `Withdrawn: ${title}`;
      break;
    case 'note':
      text = `${title}`;
      break;
    default: {
      const value = event.state;
      if (value && DONE_STATES.has(value)) kind = 'done';
      else if (value && WRONG_STATES.has(value)) kind = 'wrong';
      else if (value === 'blocked') kind = 'blocked';
      else if (value && RUNNING_STATES.has(value)) kind = 'running';
      text = value
        ? `${title} <span class="state${kind === 'wrong' || kind === 'blocked' ? ' pen' : ''}">${esc(stateWord(value))}</span>`
        : title;
    }
  }
  // A withdrawal's reason is its note.
  const reason =
    event.op === 'withdraw' && typeof event.fields?.reason === 'string'
      ? event.fields.reason
      : undefined;
  const noteText = event.note ?? reason;
  const note = noteText ? `<p>${esc(noteText)}</p>` : '';
  const by = who(event.by);
  return `<li class="ev" data-key="ev:${logged.at}"><time datetime="${esc(event.ts)}" class="when">${esc(clockTime(event.ts, clock))}</time>${mark(kind)}<div class="what"><div>${text}</div>${note}${by ? `<small>${esc(by)}</small>` : ''}</div></li>`;
}

function renderLog(
  model: Model,
  clock: Clock,
  events: LoggedEvent[],
  state: FactoryState | null,
) {
  const lines = events
    .slice()
    .reverse()
    .map((logged) => renderEvent(logged, state, clock))
    .filter(Boolean)
    .join('');
  return `<div class="log">
${section('stream', 'Live', 'newest first', `<ol class="sheet stream" aria-live="polite">${lines || '<li class="empty">No events yet.</li>'}</ol>`)}
${section('incidents', 'Incidents', 'last day', incidentList(model.incidents, clock), ' side')}
</div>`;
}

// ------------------------------------------------------------ the whole page

export interface Views {
  fresh: string;
  needs: number;
  brief: string;
  landing: string;
  plan: string;
  log: string;
}

export type Snapshot =
  | { status: 'ok'; state: FactoryState }
  | { status: 'empty' }
  | { status: 'error'; message: string };

function emptyView(title: string, text: string) {
  return `<div class="empty-view"><h1>${esc(title)}</h1>${stroke(120)}<p>${text}</p></div>`;
}

/** Every view's HTML for one snapshot. */
/**
 * How old a truth report may be and still count: the check runs every 15
 * minutes, so one older than this means it has stopped.
 */
export const TRUTH_STALE_AFTER = 2 * 3_600_000;

/**
 * The Brief's line about the truth check: what it found while its report is
 * fresh, that it is clean (with its age, as the proof the page was checked),
 * or that it has not run lately.
 */
function truthNote(
  report: TruthReport | undefined,
  now: number,
  settings: FactoryState['deploymentSettings'],
) {
  if (!report) return '';
  const sources = truthSourceLabel(settings);
  const age = now - Date.parse(report.at);
  if (!(age <= TRUTH_STALE_AFTER))
    return `<div class="truth" role="note">${mark('wrong')}<div><p>The check of this page against ${sources} last ran ${rel(report.at, now)}, and has not run since, so its answer may be out of date.</p></div></div>`;
  const deferred = report.deferred
    ? `<p>The check against ${sources} ${rel(report.at, now)} was deferred until the state can be refreshed.${report.deferredSince ? ` Deferred since ${rel(report.deferredSince, now)}.` : ''}</p>`
    : '';
  const expired = truthDeferralExpired(report)
    ? '<p>No successful refresh for at least one hour.</p>'
    : '';
  const pendingCheck =
    report.deferred && report.stateAt
      ? 'The last successful check'
      : `The check against ${sources} ${rel(report.at, now)}`;
  const pending = report.pendingFindings?.length
    ? `<p>${pendingCheck} found differences awaiting confirmation on the next pass (${esc([...new Set(report.pendingFindings.map((finding) => finding.check))].join(', '))}).</p>`
    : '';
  if (report.deferred && !report.findings.length)
    return expired
      ? `<div class="truth" role="note">${mark('wrong')}<div>${deferred}${expired}${pending}</div></div>`
      : deferred + pending;
  if (!report.findings.length && report.pendingFindings?.length) return pending;
  if (!report.findings.length)
    return `<p class="truth-ok">Checked against ${sources} ${rel(report.at, now)}: no differences.</p>`;
  const items = report.findings
    .slice(0, 4)
    .map(
      (finding) =>
        `<li>${esc(finding.view)}, ${esc(finding.check)}: shows ${esc(finding.shown)}; truth ${esc(finding.truth)}</li>`,
    )
    .join('');
  const findingSources = truthSourceLabel(settings, 'or');
  const more =
    report.findings.length > 4
      ? `<li>and ${report.findings.length - 4} more</li>`
      : '';
  const check = report.deferred
    ? 'last successful check'
    : `check of ${rel(report.at, now)}`;
  return `<div class="truth" role="note">${mark('wrong')}<div>${deferred}${expired}<p>The ${check} found this page showing ${report.findings.length === 1 ? 'one thing' : `${report.findings.length} things`} differently from ${findingSources}:</p><ul>${items}${more}</ul>${pending}</div></div>`;
}

const SETUP_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6h10M9 12h10M9 18h10"/><path d="m4 6 1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/></svg>';

const setupHref = (project?: string) =>
  `/setup${project === undefined ? '' : `?project=${encodeURIComponent(project)}`}`;

/** The dashboard's link to the setup page, in its bar on wider screens. */
export function setupLink(project?: string) {
  return `<a class="alerts setup-link" href="${setupHref(project)}" aria-label="Setup">${SETUP_ICON}<span class="label" aria-hidden="true">Setup</span></a>`;
}

/** The same link under every view on a phone, whose bar has no room for it. */
function setupFooter(project?: string) {
  return `<p class="setup-more"><a href="${setupHref(project)}">${SETUP_ICON}<span>Setup</span></a><span class="muted">What setup finds, asks and would change</span></p>`;
}

export interface RenderOptions {
  /** True only on the tailnet listener when passkey answering is enabled (G6 B, V5). */
  passkey?: boolean;
  /** Configured tailnet HTTPS origin for local-page passkey links (never request Host). */
  tailnetOrigin?: string;
  /** The project this page is about, when the installation has several. */
  project?: string;
  /** The project switcher's HTML (`renderSwitcher`), when the installation has several. */
  switcher?: string;
  /** The chat view's frame (`renderChatShell`), when the project has a chat page. */
  chat?: string;
  /** Whether the bar links to the project's setup page. */
  setup?: boolean;
}

/**
 * The project switcher of an installation with several projects: one link
 * each, with how many items wait for the owner in it. The page the owner is on
 * is marked current. A project id is an id of the registry (letters, digits,
 * dots, dashes), escaped all the same.
 */
export function renderSwitcher(
  projects: readonly { id: string; needs: number }[],
  current: string,
  path = '/',
) {
  return projects
    .map(({ id, needs }) => {
      const here = id === current;
      return `<a class="project${here ? ' current' : ''}" href="${path}?project=${encodeURIComponent(id)}"${here ? ' aria-current="page"' : ''}>${esc(id)}${needs ? `<span class="count" aria-label="${needs} waiting for you">${needs}</span>` : ''}</a>`;
    })
    .join('');
}

export function renderViews(
  snapshot: Snapshot,
  model: Model | null,
  events: LoggedEvent[],
  clock: Clock,
  truth?: TruthReport,
  options: RenderOptions = {},
): Views {
  if (snapshot.status !== 'ok' || !model) {
    const view =
      snapshot.status === 'error'
        ? emptyView(
            'The factory’s state can’t be read.',
            `${esc(snapshot.message)}. The page tries again by itself.`,
          )
        : emptyView(
            'No data yet.',
            'The factory’s collector hasn’t written its state yet. This page fills in by itself once it does.',
          );
    return {
      fresh: renderFresh(null),
      needs: 0,
      brief: view,
      landing: view,
      plan: view,
      log: view,
    };
  }
  const state = snapshot.state;
  return {
    fresh: renderFresh(model),
    needs: model.asks.length,
    brief: renderBrief(
      model,
      clock,
      state.generated_at,
      truthNote(truth, clock.now, state.deploymentSettings),
      {
        passkey: Boolean(options.passkey),
        tailnetOrigin: options.tailnetOrigin,
        project: options.project,
      },
    ),
    landing: renderLanding(model, clock),
    plan: renderPlan(model, clock, state, events),
    log: renderLog(model, clock, events, state),
  };
}

export function renderPage(
  views: Views,
  assetVersion: string,
  version: number,
  options: RenderOptions = {},
) {
  const v = esc(assetVersion);
  const passkey = Boolean(options.passkey);
  const chat = options.chat !== undefined;
  const passkeyScript = passkey
    ? `\n<script type="module" src="/assets/passkey.js?v=${v}"></script>`
    : '';
  const passkeyControl = passkey
    ? `<button type="button" class="alerts passkey-btn" id="passkey-register" popovertarget="passkey-popover">Passkeys</button>
<div id="passkey-popover" class="alerts-hint passkey-popover" popover>
  <h3>Owner passkeys</h3>
  <label class="passkey-field"><span>Device name</span><input type="text" id="passkey-device" placeholder="iphone or mac" pattern="[a-z0-9][a-z0-9-]{0,31}" maxlength="32" autocomplete="off"></label>
  <button type="button" class="option-btn" id="passkey-create">Add a device</button>
  <label class="passkey-field"><span>Registered device</span><select id="passkey-remove-target"></select></label>
  <label class="passkey-field"><span>Reason for removal</span><select id="passkey-remove-reason">
    <option value="removed">Routine removal</option>
    <option value="compromised">Compromised passkey</option>
  </select></label>
  <p id="passkey-compromised-warning" hidden>Compromise invalidates all answers from this passkey and reopens affected decisions.</p>
  <button type="button" class="option-btn" id="passkey-remove">Remove a device</button>
  <p class="ask-status" id="passkey-reg-status" role="status" aria-live="polite"></p>
  <button type="button" class="option-btn" id="passkey-confirm" hidden>Confirm with a registered passkey</button>
  <a id="passkey-pr" target="_blank" rel="noopener noreferrer" hidden>Open factory pull request</a>
  <details>
    <summary>Lost all registered passkeys?</summary>
    <p>Enter a device name above and download a public recovery entry for a manually reviewed pull request.</p>
    <button type="button" class="option-btn" id="passkey-recovery">Download recovery entry</button>
  </details>
</div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f6f1e7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#24211e" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="referrer" content="no-referrer">
<title>${esc(DASHBOARD_NAME)}</title>
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/icon-180.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="Factory">
<link rel="preload" href="/fonts/display.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/inter-tight.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/dashboard.css?v=${v}">
<script type="module" src="/assets/client.js?v=${v}"></script>
<script type="module" src="/assets/alerts.js?v=${v}"></script>${options.chat === undefined ? '' : `\n<script type="module" src="/assets/chat.js?v=${v}"></script>`}${passkeyScript}
</head>
<body data-view="brief" data-version="${version}"${options.project === undefined ? '' : ` data-project="${esc(options.project)}"`}>
<header class="topbar">${wordmark}${options.switcher === undefined ? '' : `<nav class="projects" id="projects" aria-label="Projects">${options.switcher}</nav>`}${nav('top-tabs', 'brief', views.needs, chat)}<span id="fresh">${views.fresh}</span>${options.setup ? setupLink(options.project) : ''}${passkeyControl}<button type="button" class="alerts" id="alerts" hidden aria-pressed="false">${BELL}<span class="label">Alerts</span></button><div id="alerts-hint" class="alerts-hint" popover>To get alerts on this iPhone, tap Share, then Add to Home Screen, and open the dashboard from there.</div></header>
<main>
${VIEWS.map(({ id, label }) => `<div class="view" id="view-${id}" data-view="${id}" aria-label="${label}">${views[id]}</div>`).join('\n')}${chat ? `\n<div class="view" id="view-chat" data-view="chat" aria-label="Chat">${options.chat}</div>` : ''}${options.setup ? `\n${setupFooter(options.project)}` : ''}
</main>
${nav('tabs', 'brief', views.needs, chat)}
</body>
</html>
`;
}
