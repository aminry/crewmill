import { isGoalGraph, type GoalGraph } from '../../goal/graph.ts';
import { ownerInbox } from '../../inbox.ts';
import { askCardLinks, type AskLink } from '../../ask-links.ts';
import { OPERATIONS_SUBJECT } from '../../project-operations.ts';
import { PRODUCT_REPO } from '../../project.ts';
import {
  observationDeadline,
  type CollectSchedule,
} from '../../collect-schedule.ts';
/**
 * The dashboard's view model: a pure function from `state.json` v1 and the
 * clock to what each screen shows. No formatting and no HTML here, so every
 * rule (which asks the owner sees, what counts as blocked, which station a PR
 * sits at) is tested on plain data.
 */
import { decisionIssue, isOverdueAsk } from '../../issue-decisions.ts';
import { trainName } from '../../landings.ts';
import type { FactoryEvent, FactoryState, Subject } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Default freshness window, extended by a completed paced observation. */
export const STALE_AFTER = 10 * MINUTE;
/** How far back "what landed" and resolved incidents reach. */
export const RECENT = 24 * HOUR;

/**
 * Approval classes that are never answered on the dashboard (G6 condition 6,
 * the lead's ruling): the owner replies to the lead directly.
 */
export const GATED_APPROVALS: Record<string, string> = {
  production: 'Production change',
  secret: 'Secret change',
  billing: 'Billing change',
  data: 'Data change',
  'standing-exception': 'Standing-approval exception',
};

export interface Option {
  id: string;
  label: string;
}

export interface AskView {
  key: string;
  slug?: string;
  issue?: string;
  overdue?: boolean;
  title: string;
  /** Plain-language summary recorded on the ask; never falls back to title. */
  summary?: string;
  question: string;
  /** Collector-fetched Markdown body from the linked GitHub issue comment. */
  body?: string;
  from: string;
  since?: string;
  due?: string;
  options: Option[];
  recommend?: Option;
  /** One-line reason for the recommended option (`--why`). */
  recommendWhy?: string;
  answerKind: string;
  context?: string;
  /** Clickable `https://github.com/` links to the issue, comment and PRs. */
  links: AskLink[];
  /** Set when the ask can only be answered through the lead. */
  gated?: string;
}

export interface AnsweredAskView {
  key: string;
  slug: string;
  title: string;
  answer: string;
  /** Free-text answer recorded with `answer: "other"` on a choice ask. */
  answerText?: string;
  answerLabel: string;
  answeredAt?: string;
  answeredBy?: string;
  relayed?: boolean;
}

export interface TrainView {
  key: string;
  n: string;
  title: string;
  state: string;
  since?: string;
  eta?: string;
  members: number[];
  /** The pull request that carries the train (its `pr:` link), once the collector has linked it. */
  pr?: number;
  sha?: string;
  /** Why a merge queue draft's members are unknown. */
  membersError?: string;
  failureClass?: string;
  fix?: string;
  /** The failed jobs of a red train, as the collector read them (underscores for spaces). */
  failedJobs?: string;
}

export interface PrView {
  key: string;
  n: string;
  title: string;
  role: string;
  state: string;
  since?: string;
  eta?: string;
  reason?: string;
  train?: string;
  /** A draft on GitHub, by GitHub's own flag (the state a PR first showed does not stay). */
  draft: boolean;
  /**
   * Where a PR GitHub holds ready stands in Mergify's merge queue: `ready`
   * (marked ready, not queued yet), or `queued` (Mergify's label: waiting, or
   * checked in a queue draft, which then shows as a train). Absent for a draft.
   */
  queue?: 'ready' | 'queued';
  /** G5's latest verdict on the PR, as the collector read it. */
  g5?: string;
}

export interface DeployView {
  key: string;
  id: string;
  title: string;
  state: string;
  sha: string;
  at?: string;
  smoke?: string;
  smokeOk?: boolean;
  trains: number[];
  prs: number[];
}

export interface GateView {
  key: string;
  title: string;
  state: string;
  sha?: string;
  since?: string;
  /** False when the run never reached the gate itself (a premature dispatch). */
  confirmed?: boolean;
  /** A dispatch that is not a release gate (`gate=false`, the default). */
  ordinary?: boolean;
}

/** Plan tasks and follow-up issues of a wave or an epic, counted apart. */
export interface Counts {
  /** Both together. */
  total: number;
  done: number;
  /** Null where the plan holds none. */
  plan: { done: number; total: number } | null;
  followUps: { open: number; closed: number };
}

export interface EpicView extends Counts {
  id: string;
  title: string;
}

export interface WaveView extends Counts {
  key: string;
  id: string;
  title: string;
  state: string;
  started?: string;
  /** When the wave's last task was done, when the collector records it. */
  finished?: string;
  target?: string;
  epics: EpicView[];
}

export interface IncidentView {
  key: string;
  title: string;
  state: string;
  severity: string;
  summary: string;
  detected?: string;
  resolvedAt?: string;
  fix: number[];
}

export type Station =
  | 'review'
  | 'approved'
  | 'checks'
  | 'train'
  | 'main'
  | 'staging'
  | 'production';

export const STATIONS: { id: Station; label: string }[] = [
  { id: 'review', label: 'Review' },
  { id: 'approved', label: 'Approved' },
  { id: 'checks', label: 'Checks' },
  { id: 'train', label: 'In a train' },
  { id: 'main', label: 'Main' },
  { id: 'staging', label: 'Staging' },
  { id: 'production', label: 'Production' },
];

export type Ticket =
  | { type: 'pr'; pr: PrView }
  | { type: 'train'; train: TrainView }
  | { type: 'gate'; gate: GateView }
  | { type: 'build'; sha?: string; at?: string }
  | { type: 'head'; sha?: string; at?: string; train?: string }
  | { type: 'more'; count: number }
  | { type: 'deploy'; deploy: DeployView; current: boolean };

export interface Freshness {
  /** Collectors past their observation deadline or reporting an error. */
  stale: { name: string; ts?: string; error?: string }[];
  /** When the snapshot itself was written. */
  generatedAt?: string;
  /** The oldest actual observation waiting for its next scheduled pass. */
  pacedAt?: string;
  /** Whether the snapshot itself is past its observation deadline. */
  snapshotStale: boolean;
}

export interface Model {
  environments: {
    staging: boolean;
    production: boolean;
    gate: boolean;
    smoke: boolean;
  };
  now: number;
  operatingSettings?: {
    at: string;
    reason: string;
    operator: string;
    changes: string;
  };
  freshness: Freshness;
  asks: AskView[];
  /** Owner asks answered in the last day, newest first. */
  answeredAsks: AnsweredAskView[];
  openTrains: TrainView[];
  /** PRs with a landing time, soonest first, then those without. */
  queue: PrView[];
  blocked: PrView[];
  landed: TrainView[];
  rail: { station: Station; label: string; tickets: Ticket[] }[];
  production?: DeployView;
  previousDeploys: DeployView[];
  staging?: { sha?: string; at?: string; gate?: GateView };
  /** Main's head: the state's main block, else the newest landed train. */
  main?: { sha?: string; at?: string; train?: string };
  /** The latest production smoke run, when the collector records it. */
  smoke?: { state: string; at?: string; event?: string };
  /** The Mac's heavy slots: how many are held. */
  slots?: { held: number; total: number };
  goals: { id: string; title: string; plan: GoalGraph | { error: string } }[];
  waves: WaveView[];
  incidents: IncidentView[];
  /** Section name to the collector whose data it shows, when that is stale. */
  staleSections: Partial<Record<'landing' | 'production' | 'plan', string>>;
}

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const nums = (value: unknown): number[] =>
  Array.isArray(value)
    ? value
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0)
    : [];

const time = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);

/** The kinds whose events the owner's Log shows. */
const LOG_KINDS = new Set([
  'pr',
  'train',
  'gate',
  'deploy',
  'ask',
  'incident',
  'decision',
  'wave',
  'counter',
]);

/**
 * Whether an event belongs in the owner's Log: what lands, deploys, breaks or
 * asks, and a task when it is done. Collector heartbeats, agents' working and
 * idle, slots, and the plan collector seeding every task are left out; they
 * would bury the rest.
 */
export function showsInLog(event: FactoryEvent) {
  if (event.op === 'collect') return false;
  if (event.subject === OPERATIONS_SUBJECT) return true;
  const kind = event.subject.slice(0, event.subject.indexOf(':'));
  if (kind === 'task') return event.state === 'done';
  return LOG_KINDS.has(kind);
}

/** Whether two SHAs name the same commit, either may be abbreviated. */
export function sameSha(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
}

/**
 * A deploy subject that only points at another (`deploy:production` and
 * `deploy:staging`, which name the current deploy in `fields.deploy`), not a
 * deploy of its own.
 */
export const isPointer = (subject: Subject) =>
  subject.id === 'production' ||
  subject.id === 'staging' ||
  typeof subject.fields?.deploy === 'string';

/** Newest first by the given time; unknown times last. */
const newestFirst =
  <T>(at: (item: T) => string | undefined) =>
  (a: T, b: T) =>
    (time(at(b)) || 0) - (time(at(a)) || 0);

/** PR numbers from typed links (`pr:owner/repo#N`) or bare numbers. */
export function prNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) =>
      typeof item === 'number'
        ? item
        : Number(/#(\d+)$/.exec(String(item))?.[1] ?? NaN),
    )
    .filter((item) => Number.isInteger(item) && item > 0);
}

function subjectsOf(state: FactoryState, kind: string): [string, Subject][] {
  return Object.entries(state.subjects ?? {}).filter(
    ([, subject]) => subject && subject.kind === kind,
  );
}

function options(value: unknown): Option[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const id = str((item as Option | null)?.id);
    const label = str((item as Option | null)?.label);
    return id && label ? [{ id, label }] : [];
  });
}

/** The open asks addressed to the owner, oldest first. */
export function ownerAsks(
  state: FactoryState,
  now: number = Date.now(),
  repository?: string,
): AskView[] {
  const open = new Set(state.asks_open ?? []);
  const repo = state.repository ?? repository ?? PRODUCT_REPO;
  const requests: AskView[] = [];
  // Only holds and published requests here. The dashboard parses live asks
  // below, where it also handles partial options and approval classes.
  const otherItems = ownerInbox(
    { subjects: state.subjects },
    repo,
    new Date(now),
  );
  for (const item of otherItems) {
    const subject = state.subjects?.[item.id];
    if (!subject) continue;
    requests.push({
      key: item.id,
      slug: item.id.replace(':', '-'),
      title:
        item.kind === 'hold'
          ? 'Owner hold ' + item.id
          : item.kind === 'setup'
            ? 'Setup approval'
            : 'Provider sign-in',
      question: item.question,
      from: 'desk',
      since:
        item.kind === 'hold'
          ? (subject.since ?? subject.updated)
          : subject.updated,
      options: [],
      answerKind: item.kind,
      links: [],
      gated: 'Open in the owner shell',
    });
  }
  const decisions = subjectsOf(state, 'ask')
    .filter(
      ([key, subject]) =>
        open.has(key) &&
        subject.state === 'open' &&
        subject.fields?.for === 'owner',
    )
    .map(([key, subject]): AskView => {
      const fields = subject.fields ?? {};
      const opts = options(fields.options);
      const approval = str(fields.approval);
      const bodyEntry = state.ask_bodies?.[key];
      const recommend = opts.find((option) => option.id === fields.recommend);
      const summary = str(fields.summary)?.trim() || undefined;
      const recommendWhy = recommend
        ? str(fields.recommend_why)?.trim() || undefined
        : undefined;
      const askedBy = str(fields.asked_by)?.split(':')[0];
      return {
        key,
        slug: subject.id,
        issue: decisionIssue(subject) ?? undefined,
        overdue: isOverdueAsk(subject.since, now),
        title: subject.title ?? str(fields.question) ?? key,
        ...(summary ? { summary } : {}),
        question: str(fields.question) ?? '',
        ...(bodyEntry &&
        typeof bodyEntry.body === 'string' &&
        bodyEntry.body.trim()
          ? { body: bodyEntry.body }
          : {}),
        from: subject.role ?? askedBy ?? 'agent',
        since: subject.since,
        due: str(fields.due),
        options: opts,
        recommend,
        ...(recommendWhy ? { recommendWhy } : {}),
        answerKind: str(fields.answer_kind) ?? 'choice',
        context: str(fields.context),
        links: askCardLinks(subject, repo, bodyEntry),
        // Any approval class marks the ask as gated, an unknown one too: the
        // safe reading of a tag the dashboard doesn't know is "ask the lead".
        gated: approval
          ? (GATED_APPROVALS[approval] ?? 'Needs the lead')
          : undefined,
      };
    });
  return [...decisions, ...requests].sort(
    (a, b) =>
      Number(b.overdue) - Number(a.overdue) ||
      (time(a.since) || 0) - (time(b.since) || 0),
  );
}

/** Owner asks resolved in the last day, newest first. */
export function answeredOwnerAsks(
  state: FactoryState,
  now: number,
): AnsweredAskView[] {
  return subjectsOf(state, 'ask')
    .filter(
      ([, subject]) =>
        subject.state === 'resolved' && subject.fields?.for === 'owner',
    )
    .map(([key, subject]): AnsweredAskView => {
      const fields = subject.fields ?? {};
      const opts = options(fields.options);
      const answer = str(fields.answer) ?? '';
      const answerText = str(fields.answer_text)?.trim() || undefined;
      const matched = opts.find((o) => o.id === answer);
      const answerLabel =
        matched?.label ??
        (answer === 'other' && answerText
          ? `Other: ${answerText}`
          : str(fields.answer_kind) === 'ack' && answer === 'ack'
            ? 'Acknowledged'
            : answer);
      return {
        key,
        slug: subject.id,
        title: subject.title ?? str(fields.question) ?? key,
        answer,
        ...(answerText ? { answerText } : {}),
        answerLabel,
        answeredAt: str(fields.answered_at) ?? subject.since,
        answeredBy: str(fields.answered_by),
        relayed:
          fields.answered_via !== 'passkey' &&
          str(fields.answered_by)?.startsWith('lead:'),
      };
    })
    .filter((item) => now - time(item.answeredAt) <= RECENT)
    .sort(newestFirst((item) => item.answeredAt));
}

/** The train's own pull request: its `pr:<n>` (or `pr:owner/repo#<n>`) link. */
function trainPr(links: unknown): number | undefined {
  if (!Array.isArray(links)) return undefined;
  for (const link of links) {
    const found = /^pr:(?:.*#)?(\d+)$/.exec(String(link))?.[1];
    if (found) return Number(found);
  }
  return undefined;
}

function trainView(key: string, subject: Subject): TrainView {
  const fields = subject.fields ?? {};
  const state = subject.state ?? 'open';
  return {
    key,
    n: subject.id,
    title: subject.title ?? trainName(subject.id),
    state,
    // A landed train's time is when it landed (`fields.landed_at`), not when
    // the collector last set its state: a backfill sets every train's state
    // on the day it runs.
    since:
      state === 'landed'
        ? (str(fields.landed_at) ?? subject.since)
        : subject.since,
    eta: subject.eta,
    members: nums(fields.members),
    pr: trainPr(subject.links),
    sha: subject.sha ?? str(fields.head),
    failureClass: str(fields.failure_class),
    fix: str(fields.fix),
    failedJobs: str(fields.failed_jobs),
    membersError: str(fields.members_error),
  };
}

function prView(key: string, subject: Subject): PrView {
  const fields = subject.fields ?? {};
  // The collector keeps the state a PR first showed (`draft`) after it is
  // marked ready, so GitHub's flag, which it reads on every pass, decides.
  const draft =
    typeof fields.draft === 'boolean'
      ? fields.draft
      : subject.state === 'draft';
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  return {
    key,
    n: subject.id,
    title: subject.title ?? `PR ${subject.id}`,
    role: subject.role ?? '',
    state: subject.state ?? 'draft',
    since: subject.since,
    eta: subject.eta,
    reason: str(fields.reason),
    train:
      str(fields.train) ?? (fields.train ? String(fields.train) : undefined),
    draft,
    ...(draft ? {} : { queue: labels.includes('queued') ? 'queued' : 'ready' }),
    g5: str(fields.g5Verdict),
  };
}

function deployView(key: string, subject: Subject): DeployView {
  const fields = subject.fields ?? {};
  const smoke = str(fields.smoke);
  const counts = smoke ? /^(\d+)\/(\d+)$/.exec(smoke) : null;
  return {
    key,
    id: subject.id,
    title: subject.title ?? `Deploy ${subject.id}`,
    state: subject.state ?? 'done',
    sha: subject.sha ?? str(fields.sha) ?? '',
    at: str(fields.finished) ?? subject.since,
    smoke,
    smokeOk: smoke ? Boolean(counts && counts[1] === counts[2]) : undefined,
    trains: nums(fields.trains),
    prs: nums(fields.prs),
  };
}

const OPEN_TRAIN = new Set(['open', 'ci', 'red', 'green']);
/** PR states that sit before a train, by station. */
/** How many unreleased trains the rail's Main station lists. */
const MAIN_TRAINS = 4;

const CHECKS_STATES = new Set(['ready', 'queued', 'checking', 'checked']);

/**
 * Where an open PR sits on the rail, from what has happened to it rather
 * than its state alone: a PR is a draft, or ready for
 * Mergify's queue, without that saying anything about progress. A passing pr:check block (or a checks
 * state) puts it at Checks, G5's approval at Approved, anything else at
 * Review; a blocked PR waits where its evidence puts it. Null for a PR that
 * landed or closed.
 */
export function prStation(subject: Subject): Station | null {
  const state = subject.state ?? 'draft';
  if (state === 'landed' || state === 'closed') return null;
  if (state === 'in-train') return 'train';
  const fields = subject.fields ?? {};
  if (CHECKS_STATES.has(state) || fields.blockResult === 'PASS')
    return 'checks';
  if (state === 'approved' || fields.g5Verdict === 'APPROVE') return 'approved';
  return 'review';
}

const WAVE_NAMES: Record<string, string> = {
  'ci-v2': 'CI v2',
};

/**
 * The waves of the plan and the waves that exist only as an issue label, each
 * counting its plan tasks plus its backlog issues. A plan task's own issue is
 * counted by its task. A closed issue counts as done; the backlog keeps the
 * ones it saw open.
 */
function planWaves(state: FactoryState): WaveView[] {
  const tasks = subjectsOf(state, 'task').map(([, s]) => s);
  const followUps = subjectsOf(state, 'issue')
    .map(([, s]) => s)
    .filter(
      (issue) =>
        issue.fields?.backlog === true &&
        str(issue.fields.wave) &&
        !str(issue.fields.plan_id),
    );
  const planned = new Map(
    subjectsOf(state, 'wave').map(([, s]) => [s.id, s] as const),
  );
  const ids = [
    ...planned.keys(),
    ...[...new Set(followUps.map((issue) => String(issue.fields!.wave)))]
      .filter((id) => !planned.has(id))
      .sort(),
  ];
  return ids.map((id): WaveView => {
    const subject = planned.get(id);
    const fields = subject?.fields ?? {};
    const epics = new Map<string, EpicView>();
    const epicOf = (key: string, title: string | undefined) => {
      const epic = epics.get(key) ?? {
        id: key,
        title: key,
        total: 0,
        done: 0,
        plan: null,
        followUps: { open: 0, closed: 0 },
      };
      if (title && epic.title === key)
        epic.title = title.startsWith(`${key} - `)
          ? title.slice(key.length + 3)
          : title;
      epics.set(key, epic);
      return epic;
    };
    for (const task of tasks) {
      if (String(task.fields?.wave ?? '') !== id) continue;
      if (task.state === 'dropped') continue;
      const epic = epicOf(
        str(task.fields?.epic) ?? 'Other',
        str(task.fields?.epic_title),
      );
      const done = task.state === 'done' ? 1 : 0;
      epic.plan = {
        total: (epic.plan?.total ?? 0) + 1,
        done: (epic.plan?.done ?? 0) + done,
      };
      epic.total += 1;
      epic.done += done;
    }
    // By epic, so an epic the plan lacks is added in key order.
    const mine = followUps
      .filter((issue) => issue.fields!.wave === id)
      .sort((a, b) =>
        String(a.fields!.epic ?? '').localeCompare(
          String(b.fields!.epic ?? ''),
        ),
      );
    const count = { open: 0, closed: 0 };
    for (const issue of mine) {
      const epic = epicOf(
        str(issue.fields!.epic) ?? 'Other',
        str(issue.fields!.epic_title),
      );
      const which = issue.state === 'closed' ? 'closed' : 'open';
      epic.followUps[which] += 1;
      count[which] += 1;
      epic.total += 1;
      if (which === 'closed') epic.done += 1;
    }
    const plan = subject
      ? {
          total: Number(fields.tasks_total) || 0,
          done: Number(fields.tasks_done) || 0,
        }
      : null;
    // Follow-ups still open: the wave is not finished, whatever its plan says.
    // A label-only wave with nothing closed yet has not started.
    const stored = subject?.state ?? (subject ? 'next' : 'done');
    const reopened = count.open > 0 && stored === 'done';
    const state = !subject
      ? count.open === 0
        ? 'done'
        : count.closed > 0
          ? 'running'
          : 'not-started'
      : reopened
        ? 'running'
        : stored;
    return {
      key: `wave:${id}`,
      id,
      title:
        subject?.title ??
        WAVE_NAMES[id] ??
        (/^[a-z]+$/.test(id)
          ? id[0]!.toUpperCase() + id.slice(1)
          : `Wave ${id}`),
      state,
      ...(subject
        ? {
            started: str(fields.started),
            finished: reopened ? undefined : str(fields.finished),
            target: str(fields.target),
          }
        : {}),
      total: (plan?.total ?? 0) + count.open + count.closed,
      done: (plan?.done ?? 0) + count.closed,
      plan,
      followUps: count,
      epics: [...epics.values()].sort(
        (a, b) => Number(a.id === 'Other') - Number(b.id === 'Other'),
      ),
    };
  });
}

export function buildModel(
  state: FactoryState,
  now: number,
  collectSchedule?: CollectSchedule,
  repository?: string,
): Model {
  const collectors = Object.entries(state.collectors ?? {});
  const stale = collectors
    .filter(
      ([, health]) =>
        health?.ok === false ||
        !(now <= observationDeadline(health?.ts, STALE_AFTER, collectSchedule)),
    )
    .map(([name, health]) => ({ name, ts: health?.ts, error: health?.error }));
  const staleNames = new Set(stale.map((item) => item.name));
  const pacedAt = collectors
    .filter(
      ([name, health]) =>
        !staleNames.has(name) && now - time(health?.ts) > STALE_AFTER,
    )
    .map(([, health]) => health!.ts!)
    .sort()[0];
  const freshness: Freshness = {
    stale,
    generatedAt: state.generated_at,
    ...(pacedAt ? { pacedAt } : {}),
    snapshotStale: !(
      now <=
      observationDeadline(state.generated_at, STALE_AFTER, collectSchedule)
    ),
  };

  const trains = subjectsOf(state, 'train').map(([key, s]) =>
    trainView(key, s),
  );
  const prSubjects = subjectsOf(state, 'pr');
  // A queue batch stacked on another's pull request keeps naming it after that
  // one has landed: it rides nothing any more.
  const landedPrs = new Set(
    prSubjects
      .filter(([, subject]) => subject.state === 'landed')
      .map(([, subject]) => Number(subject.id)),
  );
  const openTrains = trains
    .filter((train) => OPEN_TRAIN.has(train.state))
    .map((train) => ({
      ...train,
      members: train.members.filter((n) => !landedPrs.has(n)),
    }))
    .sort((a, b) => (time(a.eta) || Infinity) - (time(b.eta) || Infinity));
  const landed = trains
    .filter(
      (train) => train.state === 'landed' && now - time(train.since) <= RECENT,
    )
    .sort(newestFirst((train) => train.since));

  const prs = prSubjects.map(([key, s]) => prView(key, s));
  const blocked = prs
    .filter((pr) => pr.state === 'blocked')
    .sort((a, b) => (time(a.since) || 0) - (time(b.since) || 0));
  const stationOf = new Map(
    prSubjects.map(([key, subject]) => [key, prStation(subject)]),
  );
  const queue = prs
    .filter((pr) =>
      ['review', 'approved', 'checks'].includes(stationOf.get(pr.key) ?? ''),
    )
    .sort(
      (a, b) =>
        (time(a.eta) || Infinity) - (time(b.eta) || Infinity) ||
        (time(a.since) || 0) - (time(b.since) || 0),
    );

  const settings = state.deploymentSettings;
  const environments = {
    staging: !settings || settings.stagingHealth || settings.stagingWorkflow,
    production:
      !settings || settings.productionHealth || settings.productionSmoke,
    gate: !settings || settings.stagingWorkflow,
    smoke: !settings || settings.productionSmoke,
  };
  const deploys = (environments.production ? subjectsOf(state, 'deploy') : [])
    .filter(
      ([, s]) =>
        (s.fields?.env ?? 'production') === 'production' && !isPointer(s),
    )
    .map(([key, s]) => deployView(key, s))
    .filter((deploy) => deploy.state === 'done')
    .sort(newestFirst((deploy) => deploy.at));
  const productionKey = environments.production
    ? state.production?.deploy
    : undefined;
  // What production serves comes first. A build no ledger line names is
  // recorded only by the collector's pointer (`deploy:production`, which
  // `deploys` leaves out), and the newest ledger deploy is then not it.
  const serving = productionKey ? state.subjects?.[productionKey] : undefined;
  const production =
    deploys.find((deploy) => deploy.key === productionKey) ??
    (productionKey && serving
      ? deployView(productionKey, serving)
      : undefined) ??
    deploys[0];
  const previousDeploys = deploys.filter((deploy) => deploy !== production);

  const gates = (environments.gate ? subjectsOf(state, 'gate') : [])
    .filter(([, s]) => s.state !== 'skipped')
    .map(([key, s]): GateView => ({
      key,
      title: s.title ?? `Gate ${s.id}`,
      state: s.state ?? 'running',
      sha: s.sha,
      // When the run finished. `since` is when the ledger recorded it, which
      // for an older run can be later than a newer run's.
      since:
        typeof s.fields?.finished === 'string' ? s.fields.finished : s.since,
      confirmed:
        typeof s.fields?.confirmed === 'boolean'
          ? s.fields.confirmed
          : undefined,
      ...(s.fields?.ordinary === true ? { ordinary: true } : {}),
    }))
    .sort(newestFirst((gate) => gate.since));
  // Staging's gate is the newest gate run on the build staging runs; a gate
  // on another build says nothing about this one.
  const stagingSha = environments.staging ? state.staging?.sha : undefined;
  const staging = stagingSha
    ? {
        sha: stagingSha,
        at: state.staging?.at,
        gate: gates.find((gate) => sameSha(gate.sha, stagingSha)),
      }
    : gates[0]
      ? { sha: gates[0].sha, at: gates[0].since, gate: gates[0] }
      : undefined;

  // Main: its head, then what landed after production's deploy, which
  // production does not run yet.
  const newest = landed[0];
  const main = state.main?.sha
    ? { sha: state.main.sha, at: state.main.at, train: state.main.train }
    : newest
      ? { sha: newest.sha, at: newest.since, train: newest.n }
      : undefined;
  // What main holds that production doesn't run: the collector's list of
  // unreleased trains when it gives one, else the trains landed after
  // production's deploy.
  const productionAt = environments.production
    ? time(production?.at ?? state.production?.at)
    : 0;
  const unreleased = state.main?.unreleased;
  const onMain = !environments.production
    ? []
    : Array.isArray(unreleased)
      ? unreleased
          .map((n) => trains.find((train) => train.n === String(n)))
          .filter((train): train is TrainView => Boolean(train))
          .sort(newestFirst((train) => train.since))
      : landed.filter((train) => !(time(train.since) <= productionAt));

  const smokeSubject = environments.smoke
    ? state.subjects?.['smoke:production']
    : undefined;
  const smoke = smokeSubject
    ? {
        state: smokeSubject.state ?? 'unknown',
        at: str(smokeSubject.fields?.at) ?? smokeSubject.since,
        event: str(smokeSubject.fields?.event),
      }
    : undefined;
  const slotSubjects = subjectsOf(state, 'slot');
  const slots = slotSubjects.length
    ? {
        held: slotSubjects.filter(([, s]) => s.state === 'held').length,
        total: slotSubjects.length,
      }
    : undefined;

  const rail: Model['rail'] = STATIONS.map(({ id, label }) => ({
    station: id,
    label,
    tickets: [] as Ticket[],
  }));
  const at = (station: Station) =>
    rail.find((item) => item.station === station)!.tickets;
  // A PR riding a train shows on the train's ticket; one whose train the
  // state doesn't hold shows on its own.
  const riding = new Set(openTrains.flatMap((train) => train.members));
  for (const [key] of prSubjects) {
    const pr = prs.find((item) => item.key === key)!;
    const station = stationOf.get(key);
    if (!station) continue;
    if (station === 'train' && riding.has(Number(pr.n))) continue;
    at(station).push({ type: 'pr', pr });
  }
  for (const station of ['review', 'approved', 'checks'] as const)
    at(station).sort((a, b) => {
      const pa = (a as { pr: PrView }).pr;
      const pb = (b as { pr: PrView }).pr;
      return (
        Number(pb.state === 'blocked') - Number(pa.state === 'blocked') ||
        (time(pa.eta) || Infinity) - (time(pb.eta) || Infinity) ||
        (time(pa.since) || 0) - (time(pb.since) || 0)
      );
    });
  for (const train of openTrains) at('train').push({ type: 'train', train });
  if (main) at('main').push({ type: 'head', ...main });
  const waiting = onMain.filter(
    (train) =>
      !main || (train.n !== main.train && !sameSha(train.sha, main.sha)),
  );
  for (const train of waiting.slice(0, MAIN_TRAINS))
    at('main').push({ type: 'train', train });
  if (waiting.length > MAIN_TRAINS)
    at('main').push({ type: 'more', count: waiting.length - MAIN_TRAINS });
  // Staging: the build it runs (deployed by the push run), then the gate on
  // that build, if any; the two are separate runs with separate results.
  if (staging) {
    at('staging').push({ type: 'build', sha: staging.sha, at: staging.at });
    if (staging.gate) at('staging').push({ type: 'gate', gate: staging.gate });
  }
  for (const deploy of [production, ...previousDeploys].slice(0, 3))
    if (deploy)
      at('production').push({
        type: 'deploy',
        deploy,
        current: deploy === production,
      });

  const waves = planWaves(state).sort(
    (a, b) =>
      (time(a.target) || Infinity) - (time(b.target) || Infinity) ||
      a.id.localeCompare(b.id),
  );

  const incidents = subjectsOf(state, 'incident')
    .map(([key, subject]): IncidentView => {
      const fields = subject.fields ?? {};
      return {
        key,
        title: subject.title ?? subject.id,
        state: subject.state ?? 'open',
        severity: str(fields.severity) ?? 'ci',
        summary: str(fields.summary) ?? '',
        detected: str(fields.detected) ?? subject.since,
        resolvedAt: str(fields.resolved_at),
        fix: prNumbers(fields.fix),
      };
    })
    .filter(
      (incident) =>
        incident.state !== 'resolved' ||
        now - time(incident.resolvedAt ?? incident.detected) <= RECENT,
    )
    .sort(
      (a, b) =>
        Number(b.state !== 'resolved') - Number(a.state !== 'resolved') ||
        (time(b.detected) || 0) - (time(a.detected) || 0),
    );

  const staleSections: Model['staleSections'] = {};
  if (staleNames.has('github')) staleSections.landing = 'github';
  if (staleNames.has('actions')) staleSections.production = 'actions';
  else if (staleNames.has('production'))
    staleSections.production = 'production';
  if (staleNames.has('plan')) staleSections.plan = 'plan';

  const operation = state.subjects?.[OPERATIONS_SUBJECT];
  const reason = str(operation?.fields?.reason);
  const operator = str(operation?.fields?.operator);
  const changes = operation?.fields?.new;
  const operatingSettings =
    operation?.updated && reason && operator && changes
      ? {
          at: operation.updated,
          reason,
          operator,
          changes: JSON.stringify(changes, null, 2),
        }
      : undefined;
  return {
    now,
    operatingSettings,
    freshness,
    asks: ownerAsks(state, now, repository),
    answeredAsks: answeredOwnerAsks(state, now),
    openTrains,
    queue,
    blocked,
    landed,
    rail: rail.filter(
      ({ station }) =>
        (station !== 'production' && station !== 'staging') ||
        environments[station],
    ),
    environments,
    production,
    previousDeploys,
    staging,
    main,
    smoke,
    slots,
    goals: Object.values(state.subjects ?? {}).flatMap(
      (goal): Model['goals'] => {
        const raw = goal.fields?.goal_plan;
        if (
          goal.kind !== 'issue' ||
          goal.state !== 'open' ||
          !goal.fields?.goal ||
          !raw ||
          typeof raw !== 'object'
        )
          return [];
        const plan =
          'error' in raw && typeof raw.error === 'string'
            ? { error: raw.error }
            : isGoalGraph(raw)
              ? raw
              : null;
        return plan ? [{ id: goal.id, title: goal.title ?? 'Goal', plan }] : [];
      },
    ),
    waves,
    incidents,
    staleSections,
  };
}
