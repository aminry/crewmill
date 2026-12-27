// The factory event (Phase 2 step 1, .superpowers/program/factory/step1-design.md
// sections 2, 9 and 10): one JSON object per line of events.jsonl. This module
// is the single statement of what a valid event is and who may write what; the
// CLI refuses an invalid event before writing it, and the fold skips and counts
// one that reached the log anyway, since any local process can append.
import { parseCommentRef } from './ask-links.ts';
import {
  PLAN_ID,
  RETIRED_ROLES,
  TASK_PROJECT,
  WRITER_ROLES,
} from './project.ts';
import { OPERATIONS_SUBJECT } from './project-operations.ts';
import { OWNER_DEVICE, passkeyFieldProblem } from './passkey.ts';

export const SCHEMA_VERSION = 1;

export const KINDS = [
  'pr',
  'issue',
  'task',
  'train',
  'gate',
  'deploy',
  'ask',
  'agent',
  'slot',
  'counter',
  'reset',
  'wave',
  'incident',
  'smoke',
  // The product's landing job health, from the actions watch hook.
  'landing',
  'ref',
  'collector',
  // Where a new session of a role started and why (router.ts): the router's
  // only memory of each role's choice. Notes from a collector only.
  'route',
] as const;
export type Kind = (typeof KINDS)[number];

export const OPS = [
  'set',
  'note',
  'ask',
  'resolve',
  'withdraw',
  'collect',
] as const;
export type Op = (typeof OPS)[number];

/** The state vocabulary of each kind. A kind with none takes no `state`. */
export const STATES: Record<Kind, readonly string[]> = {
  pr: [
    'draft',
    'review',
    'changes',
    'approved',
    'ready',
    'queued',
    'checking',
    'checked',
    'in-train',
    'landed',
    'blocked',
    'closed',
  ],
  issue: ['open', 'closed'],
  task: ['next', 'claimed', 'running', 'waiting', 'blocked', 'done', 'dropped'],
  train: ['open', 'ci', 'red', 'green', 'landed', 'closed'],
  // `skipped`: a dispatch that tested nothing; it is not shown.
  gate: ['running', 'passed', 'failed', 'blocked-budget', 'skipped'],
  deploy: ['candidate', 'running', 'done', 'failed', 'rolled-back'],
  // Set only by `ask` (open), `resolve` (resolved) and `withdraw` (withdrawn:
  // overtaken by events, answered by nobody), never by `set`.
  ask: ['open', 'resolved', 'withdrawn'],
  agent: ['working', 'idle', 'waiting', 'paused', 'gone'],
  slot: ['held', 'free'],
  // Step 4: a staging counter the reset job zeroed (step4-design.md).
  counter: ['reset'],
  // One run of one reset recipe on one blocked gate: counted for the owner's
  // cap of 4 a UTC day, and written `started` before the first write.
  reset: ['started', 'done', 'failed'],
  // Computed by the fold from its tasks, never written.
  wave: [],
  incident: ['open', 'mitigated', 'resolved'],
  // The latest production-smoke.yml run (collector-owned).
  smoke: ['passed', 'failed'],
  // Whether the product's landing job can read its history and still deploys
  // (collector-owned, from the actions watch hook).
  landing: ['ok', 'failed'],
  // A named ref, today `ref:main`: the head of main.
  ref: [],
  // Only `collect` heartbeats name a collector.
  collector: [],
  route: [],
};

/**
 * The states a collector may set (section 10.1): only those GitHub, Actions,
 * Paseo, the slots or the plan are the authority on. A collector's other states
 * are ignored by the fold, so an agent's `ready` never flaps back to what the
 * labels suggest.
 */
export const COLLECTOR_STATES: Record<Kind, readonly string[]> = {
  pr: ['landed', 'closed', 'in-train'],
  issue: STATES.issue,
  task: ['next', 'done'],
  train: STATES.train,
  gate: STATES.gate,
  deploy: STATES.deploy,
  ask: [],
  agent: STATES.agent,
  slot: STATES.slot,
  counter: STATES.counter,
  reset: STATES.reset,
  wave: [],
  incident: [],
  smoke: STATES.smoke,
  landing: STATES.landing,
  ref: [],
  collector: [],
  route: [],
};

/**
 * A collector may give a pull request its first state so it shows up before
 * any agent has spoken for it. GitHub may also restore this state on reopen.
 */
export const COLLECTOR_INITIAL_STATES: Partial<
  Record<Kind, readonly string[]>
> = { pr: ['draft', 'review'] };

/**
 * States only the pr:check scheduler sets (step2-design.md section 5), writing
 * as `collector:slots`: where a ready pull request is in its check. Its own
 * `blocked` says why a check could not give a block. No other collector gets
 * these.
 */
export const SCHEDULER_STATES: Record<
  string,
  Partial<Record<Kind, readonly string[]>>
> = {
  slots: { pr: ['queued', 'checking', 'checked', 'blocked'] },
};

/** The workflow states an agent sets through `crewmill-task` (section 10.1). */
export const AGENT_STATES: Record<Kind, readonly string[]> = {
  pr: ['ready', 'blocked', 'changes', 'approved', 'checking'],
  issue: [],
  task: ['claimed', 'running', 'waiting', 'blocked', 'dropped', 'done'],
  train: [],
  gate: [],
  deploy: [],
  ask: [],
  agent: [],
  slot: [],
  counter: [],
  reset: [],
  wave: [],
  incident: STATES.incident,
  smoke: [],
  landing: [],
  ref: [],
  collector: [],
  route: [],
};

/**
 * Observed facts only a collector writes. An agent event that names one has it
 * dropped by the fold, and the CLI refuses it.
 */
export const COLLECTOR_FIELDS = new Set([
  'inbox',
  'desk_limit',
  'labels',
  'draft',
  'reviewReadyAt',
  // How a head's requested checks stand (check-request.ts).
  'requestedChecks',
  'headAt',
  'requiredChecksMissing',
  'routingPaths',
  'reviewGuarded',
  'reviewGates',
  // The required queue checks Mergify waits on for good (approved-waiting.ts).
  'queueDeadChecks',
  // When those checks ended, which starts the 20 minutes (approved-waiting.ts).
  'queueDeadSince',
  // Its entry in the read of a queue no pull request field shows (`github`):
  // an agent's word must not keep a pull request from a refresh or a reopen.
  'queueEntry',
  // The review tier of the head and why: the highest one the pull request has had (review-tier.ts).
  'reviewTier',
  'merged',
  'ci',
  'g6Head',
  'g5Head',
  'g5Verdict',
  'g5Text',
  'headReviews',
  'reviewCarry',
  // Whether each earlier approval carried to the head, and why not, from the
  // gate's carry check (review-facts.ts, CarryDecision). Unlike reviewCarry,
  // which only a passing Review gates check gives, it records refusals too.
  'review_carry',
  'blockMain',
  'blockResult',
  'train',
  'members',
  'head',
  'env',
  'started',
  'finished',
  'smoke',
  'trains',
  'prs',
  'wave',
  'epic',
  'epic_title',
  'depends_on',
  'issue_dependencies',
  // The `Depends on:` lines of an issue that name nothing dispatch reads (collectors/backlog.ts).
  'depends_on_unread',
  'waiting_for_issues',
  // How each ended dependency of an open issue ended (collectors/backlog.ts).
  'dependency_ends',
  // The dependencies an open issue saw end, kept through a pass that could not read main.
  'dependencies_seen_ended',
  'criteria',
  'done_at',
  'target',
  'tasks_total',
  'tasks_done',
  'blocked_from',
  'in_train_from',
  // Why a merge queue draft's members could not be read.
  'members_error',
  // The pull requests a body says it reverts.
  'reverts',
  // The issues whose `Caused by:` line names this pull request (collectors/escapes.ts).
  'escape_issues',
  'ready_sha',
  'ready_by',
  'blockHead',
  'blockCriteria',
  // What a pull request's Refs lines name, and what proved a task (proof.ts).
  'linkCriteria',
  'proved_by',
  'reverted',
  'owner',
  // The builder a pull request names (collectors/github.ts).
  'owner_role',
  'owner_marker_problem',
  'owner_marker_repair',
  // A pull request's head branch, as GitHub has it: the cost report's last way
  // to tell whose a landed pull request was (`platform/...`, `owner/...`).
  'branch',
  'agent',
  'closed_since',
  // The closed sessions Paseo still lists, by role (collectors/local.ts).
  'closed_sessions',
  'listed_sessions',
  'session_details',
  'status',
  'pid',
  'command',
  'hosted',
  'conclusion',
  'build',
  'deploy',
  // The history collector's (landed trains, done tasks).
  'landed_at',
  'issue',
  // The truth collectors' (smoke runs, main's head, gates).
  'at',
  'run',
  // The product landing job's health (collectors/actions.ts, landing:health).
  'landing_reason',
  'failing_since',
  'failed_jobs',
  'ci_activity',
  'limit_reset',
  // The Paseo collector's hour mark of a session's last activity (claims.ts).
  'active_at',
  'checking',
  'event',
  'unreleased',
  'confirmed',
  // Step 5: the backlog's facts about an issue, and what a PR names.
  'backlog',
  'issue_parent',
  'issue_closed_at',
  'issue_closed_as',
  'bundle',
  'bundle_total',
  'bundle_closed',
  'bundle_g6',
  'bundle_pr_problem',
  'goal',
  'task_role',
  // Only main health's collector may publish the task-start pause.
  'paused',
  'pause_until',
  'pause_scope',
  'required_capabilities',
  'size',
  'plan_id',
  'blocked_label',
  'desk_handoff_comment',
  'desk_label_owned',
  // The desk saw its blocked label on a handoff-held issue (desk-issues.ts).
  'desk_label_seen',
  'desk_answers',
  'deferred_label',
  'train_priority',
  'rank',
  'release_critical',
  'flaky',
  'bug',
  'refs',
  'fixedIssues',
  // The issues an open PR's body closes, for any PR (fixedIssues holds them only for a bundle's): what the task runner reads to tell whose PR it is.
  'closes',
  // Step 5: a builder over the token notice (recycle.ts), shown, never acted on.
  'recycle_due',
  // ... and its context size in thousands of tokens, rounded to 10.
  'context_k',
  'context_agent',
  // A gate that has handed over (recycle.ts): its session's 8 characters; the lead replaces it.
  'gate_ready',
  // Older sessions of a role the recycle job only reports, never archives (recycle.ts): their 8 characters, comma-separated.
  'duplicate_seats',
  // Live Paseo sessions of a role, and live builder sessions in this agent's worktree (collectors/local.ts).
  'sessions',
  'cwd_sessions',
  // Live fresh reviews and standing seats during the review-session rollout.
  'review_sessions',
  'standing_sessions',
  // Background tasks the session has running (`paseo ls`: backgroundWork.count).
  'background',
  // Active Paseo schedules/heartbeats targeting this session (`paseo schedule ls --all`).
  'heartbeats',
  'task_idle',
  'draft_wake',
  'quiet_retry',
  'released_claim',
  'pr_recovery',
  'handoff_refs',
  'foreign_head',
  // Fold-managed ask metadata (passkey instance binding & verification receipt).
  'ask_instance',
  'asked_by',
  'answered_via',
  'answered_key',
  // Fold-managed queue-gate outage writer provenance.
  'outage_by',
]);

/**
 * A claim is an agent's word that it is working on an issue: only an agent
 * writes these, and a collector's event naming one is dropped.
 */
export const AGENT_FIELDS = new Set([
  'claimed_by',
  'claimed_at',
  'claim_until',
]);

/** The roles an agent may write as: the factory roster, every builder (builders.ts) among them. */
export const ROLES = WRITER_ROLES;
export type Role = (typeof ROLES)[number];

type RetiredRole = (typeof RETIRED_ROLES)[number];

export const isRetiredRole = (name: string): name is RetiredRole =>
  (RETIRED_ROLES as readonly string[]).includes(name);

function knownRole(role: string, replay: boolean): role is Role | RetiredRole {
  return (
    (ROLES as readonly string[]).includes(role) ||
    (replay && isRetiredRole(role))
  );
}

export type Writer =
  | { type: 'agent'; role: Role | RetiredRole }
  | { type: 'collector'; name: string }
  | { type: 'owner'; device: string }
  | { type: 'seed' };

const NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Who wrote an event, from its `by`. `owner:<device>` is accepted only on an
 * ask `resolve` carrying `fields.passkey`, which the fold verifies against
 * origin/main's committed owner-keys.json (G6 High 2).
 */
export function parseWriter(by: unknown, replay = false): Writer | string {
  if (typeof by !== 'string') return '`by` is missing';
  if (by === 'seed') return { type: 'seed' };
  const [prefix, rest, extra] = by.split(':');
  if (extra !== undefined || !rest) return `\`by\` "${by}" is not <who>:<id>`;
  if (prefix === 'collector')
    return NAME.test(rest)
      ? { type: 'collector', name: rest }
      : `collector name "${rest}" is not valid`;
  if (prefix === 'owner')
    return OWNER_DEVICE.test(rest)
      ? { type: 'owner', device: rest }
      : `owner device "${rest}" is not valid`;
  if (!knownRole(prefix, replay))
    return `role "${prefix}" is not on the roster`;
  if (!/^[0-9a-f]{8}$/.test(rest))
    return `agent ID "${rest}" is not the first 8 hex digits of a Paseo ID`;
  return { type: 'agent', role: prefix };
}

const ID_PATTERNS: Record<Kind, RegExp> = {
  pr: /^[1-9]\d{0,6}$/,
  issue: /^[1-9]\d{0,6}$/,
  task: PLAN_ID.exact,
  // A train's number; `pr-N` for one pull request's landing; `qN` for an open
  // merge queue draft (landings.ts).
  train: /^(?:pr-|q)?[1-9]\d{0,6}$/,
  gate: /^[1-9]\d{0,14}$/,
  deploy: /^[a-z0-9][a-z0-9.-]{0,31}$/,
  ask: /^[a-z0-9][a-z0-9-]{0,63}$/,
  agent: NAME,
  slot: /^[1-9]$/,
  counter: /^[a-z0-9_:.-]{1,128}$/,
  // <gate run id>-<recipe>
  reset: /^[1-9]\d{0,14}-[a-z][a-z0-9-]{0,31}$/,
  wave: /^[a-z0-9][a-z0-9.-]{0,15}$/,
  incident: /^[a-z0-9][a-z0-9-]{0,63}$/,
  smoke: NAME,
  landing: /^health$/,
  ref: NAME,
  collector: NAME,
  route: NAME,
};

export interface Subject {
  kind: Kind;
  id: string;
}

export function parseSubject(subject: unknown): Subject | string {
  if (typeof subject !== 'string') return '`subject` is missing';
  const at = subject.indexOf(':');
  const kind = subject.slice(0, at) as Kind;
  const id = subject.slice(at + 1);
  if (at < 1 || !(KINDS as readonly string[]).includes(kind))
    return `subject "${subject}" has no known kind (${KINDS.join(', ')})`;
  if (!ID_PATTERNS[kind].test(id))
    return `subject "${subject}" has an ID ${kind} subjects never have`;
  return { kind, id };
}

/** Longest text any one string may hold: evidence goes in a file, linked. */
export const MAX_TEXT = 500;

// Tokens that must never reach the log, which every agent and the dashboard
// read. A false positive costs a rephrase; a false negative a rotated secret.
const SECRETS: [string, RegExp][] = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/],
  [
    'a Stripe key',
    /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|\bwhsec_\w{10,}/,
  ],
  ['a Slack token', /\bxox[abpors]-[A-Za-z0-9-]{10,}/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a bearer credential', /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ['a JSON Web Token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./],
  // Cloudflare API tokens: 40 URL-safe characters mixing cases and digits.
  // A commit SHA is lower-case hex, so it never matches.
  [
    'a Cloudflare API token',
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{0,39}[A-Z])(?=[A-Za-z0-9_-]{0,39}[a-z])(?=[A-Za-z0-9_-]{0,39}\d)[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/,
  ],
  // The Cloudflare global API key: 37 hex digits.
  ['a Cloudflare global API key', /(?<![0-9a-f])[0-9a-f]{37}(?![0-9a-f])/],
  [
    'a credential assignment',
    /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{8,}/i,
  ],
  // A command line's flag form, `--token value` (G6).
  [
    'a credential flag',
    /--(?:token|password|passwd|secret|api[_-]?key|auth)[= ]\S{8,}/i,
  ],
];

/** Why a string may not be written, or undefined when it may. */
/** The kind of secret this text looks like it holds, if any, at any length. */
export function secretIn(text: string): string | undefined {
  return SECRETS.find(([, pattern]) => pattern.test(text))?.[0];
}

export function textProblem(where: string, text: string): string | undefined {
  if (text.length > MAX_TEXT)
    return `${where} is ${text.length} characters (at most ${MAX_TEXT}); put the evidence in a file and link it`;
  for (const [name, pattern] of SECRETS)
    if (pattern.test(text))
      return `${where} looks like it holds ${name}; never write secrets to the event log`;
  return undefined;
}

/** Every string inside a value, with a path for the message. */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') yield [path, value];
  else if (Array.isArray(value))
    for (const [index, item] of value.entries())
      yield* strings(item, `${path}[${index}]`);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      yield [`${path} key`, key];
      yield* strings(item, `${path}.${key}`);
    }
}

export const LINK =
  /^(?:pr:[\w.-]+\/[\w.-]+#\d+|pr:\d+#issuecomment-[1-9]\d{0,14}|pr:\d+|issue:\d+#issuecomment-[1-9]\d{0,14}|issue:\d+|comment:[1-9]\d{0,14}|commit:[0-9a-f]{7,40}|run:\d+|file:[^\s]+|url:https:\/\/[^\s]+)$/;

export interface FactoryEvent {
  v: number;
  ts: string;
  by: string;
  op: Op;
  subject: string;
  state?: string;
  role?: string;
  sha?: string;
  title?: string;
  note?: string;
  eta?: string | null;
  fields?: Record<string, unknown>;
  links?: string[];
}

const TOP_LEVEL = new Set([
  'v',
  'ts',
  'by',
  'op',
  'subject',
  'state',
  'role',
  'sha',
  'title',
  'note',
  'eta',
  'fields',
  'links',
]);

const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

export function inboxWriteProblem(
  event: Pick<FactoryEvent, 'subject' | 'by' | 'fields'>,
) {
  if (
    (event.subject.startsWith('ref:inbox-') ||
      Object.hasOwn(event.fields ?? {}, 'inbox')) &&
    event.by !== 'collector:inbox'
  )
    return 'only collector:inbox writes owner requests';
}

/**
 * Why an event is not valid, or undefined when it is. This judges the event on
 * its own; who may set which state is the fold's business (`stateAllowed`).
 */
export function eventProblem(raw: unknown, replay = false): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return 'not a JSON object';
  const event = raw as Record<string, unknown>;
  for (const key of Object.keys(event))
    if (!TOP_LEVEL.has(key)) return `unknown property "${key}"`;
  if (event.v !== SCHEMA_VERSION)
    return `version ${String(event.v)} is not ${SCHEMA_VERSION}`;
  if (
    typeof event.ts !== 'string' ||
    !TS.test(event.ts) ||
    Number.isNaN(Date.parse(event.ts))
  )
    return '`ts` is not a UTC time to the second';
  const writer = parseWriter(event.by, replay);
  if (typeof writer === 'string') return writer;
  if (!(OPS as readonly string[]).includes(event.op as string))
    return `op "${String(event.op)}" is not one of ${OPS.join(', ')}`;
  const subject = parseSubject(event.subject);
  if (typeof subject === 'string') return subject;
  const denied = inboxWriteProblem(event as unknown as FactoryEvent);
  if (denied) return denied;
  const op = event.op as Op;
  if (
    event.subject === OPERATIONS_SUBJECT &&
    (op !== 'set' || event.by !== 'collector:config')
  )
    return 'only the config command writes operating settings events';
  if ((op === 'collect') !== (subject.kind === 'collector'))
    return 'only a `collect` heartbeat names a collector, and it names nothing else';
  if (op === 'collect' && writer.type !== 'collector')
    return 'only a collector writes a `collect` heartbeat';
  if (
    subject.kind === 'route' &&
    (op !== 'note' || writer.type !== 'collector')
  )
    return 'only the router writes a route event, as a collector note';
  if (
    (op === 'ask' || op === 'resolve' || op === 'withdraw') &&
    subject.kind !== 'ask'
  )
    return `\`${op}\` is only for ask subjects`;
  if (subject.kind === 'ask' && (op === 'set' || event.state !== undefined))
    return 'an ask changes only through `ask`, `resolve` and `withdraw`';
  if (
    subject.kind === 'ask' &&
    op === 'note' &&
    (event.fields !== undefined ||
      event.title !== undefined ||
      event.role !== undefined ||
      event.sha !== undefined ||
      event.eta !== undefined)
  )
    return 'a `note` on an ask may not change fields, title, role, sha, or eta';
  if (subject.kind === 'wave' && event.state !== undefined)
    return "a wave's state is computed from its tasks";
  if (event.state !== undefined) {
    if (op !== 'set') return `\`${op}\` carries no state`;
    if (!STATES[subject.kind].includes(event.state as string))
      return `"${String(event.state)}" is not a ${subject.kind} state (${STATES[subject.kind].join(', ') || 'none'})`;
  }
  if (event.role !== undefined && !knownRole(event.role as string, replay))
    return `role "${String(event.role)}" is not on the roster`;
  if (
    event.sha !== undefined &&
    (typeof event.sha !== 'string' || !/^[0-9a-f]{40}$/.test(event.sha))
  )
    return '`sha` is not a full 40-digit commit ID';
  if (
    event.eta !== undefined &&
    event.eta !== null &&
    (typeof event.eta !== 'string' || !TS.test(event.eta))
  )
    return '`eta` is not a UTC time to the second, or null to clear it';
  for (const key of ['title', 'note'] as const)
    if (event[key] !== undefined && typeof event[key] !== 'string')
      return `\`${key}\` is not text`;
  if (
    event.fields !== undefined &&
    (!event.fields ||
      typeof event.fields !== 'object' ||
      Array.isArray(event.fields))
  )
    return '`fields` is not an object';
  if (event.links !== undefined) {
    if (!Array.isArray(event.links)) return '`links` is not a list';
    for (const link of event.links)
      if (typeof link !== 'string' || !LINK.test(link))
        return `link "${String(link)}" is not one of pr:, issue:, commit:, run:, file:, url:https://`;
  }
  if (writer.type === 'owner' && (op !== 'resolve' || subject.kind !== 'ask'))
    return 'an owner identity may only write an ask resolve with a passkey assertion';
  if (event.fields !== undefined) {
    const fieldsObj = event.fields as Record<string, unknown>;
    if (writer.type === 'owner') {
      for (const key of Object.keys(fieldsObj))
        if (key !== 'answer' && key !== 'answer_text' && key !== 'passkey')
          return `owner resolve may not set fields.${key}`;
      const pkProblem = passkeyFieldProblem(fieldsObj.passkey);
      if (pkProblem) return pkProblem;
    } else if (fieldsObj.passkey !== undefined) {
      return 'only an owner resolve may carry fields.passkey';
    }
  } else if (writer.type === 'owner') {
    return 'an owner resolve needs `fields.passkey`';
  }
  const fieldsForTextCheck =
    writer.type === 'owner' && event.fields
      ? Object.fromEntries(
          Object.entries(event.fields as Record<string, unknown>).filter(
            ([k]) => k !== 'passkey',
          ),
        )
      : event.fields;
  for (const [where, text] of [
    ...strings(event.title, 'title'),
    ...strings(event.note, 'note'),
    ...strings(fieldsForTextCheck, 'fields'),
    ...strings(event.links, 'links'),
  ]) {
    const problem = textProblem(where, text);
    if (problem) return problem;
  }
  if (op === 'ask') return askProblem(event.fields, replay);
  if (op === 'resolve') {
    const fieldsObj = event.fields as Record<string, unknown> | undefined;
    const answer = fieldsObj?.answer;
    if (typeof answer !== 'string' || !answer.trim())
      return 'a resolve needs `fields.answer`';
    if (
      fieldsObj?.answer_text !== undefined &&
      (typeof fieldsObj.answer_text !== 'string' ||
        !fieldsObj.answer_text.trim())
    )
      return '`fields.answer_text` must be non-empty text';
  }
  if (op === 'withdraw') {
    const reason = (event.fields as Record<string, unknown> | undefined)
      ?.reason;
    if (typeof reason !== 'string' || !reason.trim())
      return 'a withdraw needs `fields.reason`';
  }
  return undefined;
}

export const ASK_FOR = ['owner', 'lead', 'rm'] as const;
export const ANSWER_KINDS = ['choice', 'text', 'ack'] as const;

/**
 * What an ask would authorize (section 11, G6 condition 6): an owner answer to
 * one of these authorizes nothing until a passkey-verified resolve exists, and
 * the dashboard offers no answer control for it.
 */
export const APPROVALS = [
  'production',
  'secret',
  'billing',
  'data',
  'standing-exception',
] as const;

export interface AskOption {
  id: string;
  label: string;
}

/** An ask's fields (section 9.5): the shape the dashboard renders. */
function askProblem(raw: unknown, replay = false): string | undefined {
  const fields = (raw ?? {}) as Record<string, unknown>;
  if (!(ASK_FOR as readonly string[]).includes(fields.for as string))
    return `an ask's \`for\` is one of ${ASK_FOR.join(', ')}`;
  if (typeof fields.question !== 'string' || !fields.question.trim())
    return 'an ask needs a `question`';
  if (
    !(ANSWER_KINDS as readonly string[]).includes(fields.answer_kind as string)
  )
    return `an ask's \`answer_kind\` is one of ${ANSWER_KINDS.join(', ')}`;
  const options = fields.options;
  if (fields.answer_kind === 'choice') {
    if (!Array.isArray(options) || options.length < 2)
      return 'a choice needs at least two options';
    const ids = new Set<string>();
    for (const option of options as unknown[]) {
      const { id, label } = (option ?? {}) as Record<string, unknown>;
      if (
        typeof id !== 'string' ||
        !/^[\w-]{1,16}$/.test(id) ||
        typeof label !== 'string' ||
        !label.trim()
      )
        return 'every option is {id, label}';
      if (!replay && id === 'other')
        return 'option ID "other" is reserved for free-text answers';
      if (ids.has(id)) return `option ID "${id}" is given twice`;
      ids.add(id);
    }
    if (fields.recommend !== undefined && !ids.has(fields.recommend as string))
      return `the recommended option "${String(fields.recommend)}" is not one of the options`;
  } else if (options !== undefined || fields.recommend !== undefined)
    return 'only a choice has options and a recommendation';
  if (
    fields.summary !== undefined &&
    (typeof fields.summary !== 'string' || !fields.summary.trim())
  )
    return "an ask's `summary` must be non-empty text";
  if (fields.recommend_why !== undefined) {
    if (fields.recommend === undefined)
      return "an ask's `recommend_why` needs a `recommend` option";
    if (
      typeof fields.recommend_why !== 'string' ||
      !fields.recommend_why.trim()
    )
      return "an ask's `recommend_why` must be non-empty text";
  }
  if (
    fields.context !== undefined &&
    (typeof fields.context !== 'string' ||
      (!fields.context.startsWith('file:') && !parseCommentRef(fields.context)))
  )
    return "an ask's `context` is a file: link or a GitHub issue comment link";
  if (
    fields.due !== undefined &&
    (typeof fields.due !== 'string' || !TS.test(fields.due))
  )
    return "an ask's `due` is a UTC time to the second";
  if (
    fields.approval !== undefined &&
    !(APPROVALS as readonly string[]).includes(fields.approval as string)
  )
    return `an ask's \`approval\` is one of ${APPROVALS.join(', ')}`;
  return undefined;
}

/** The collector that publishes automatic Actions budget/quota outages. */
export const QUEUE_OUTAGE_COLLECTOR = 'actions-budget';

const QUEUE_OUTAGE_INCIDENT_ID =
  /^(?:actions-budget-quota|remote-test-line)(?:-|$)/;
const ACTIONS_BUDGET_INCIDENT_ID = /^actions-budget-quota(?:-|$)/;
const QUEUE_OUTAGE_COLLECTOR_STATES = ['open', 'resolved'] as const;

/** Whether an incident subject is read as a queue-gate outage window. */
export function isQueueOutageIncident(subject: Subject | string): boolean {
  const parsed = typeof subject === 'string' ? parseSubject(subject) : subject;
  return (
    typeof parsed !== 'string' &&
    parsed.kind === 'incident' &&
    QUEUE_OUTAGE_INCIDENT_ID.test(parsed.id)
  );
}

/**
 * Who may publish, update or resolve a queue-gate outage incident: the lead
 * (or configured desk role) for any outage kind, and `collector:actions-budget`
 * for `actions-budget-quota*` incidents only.
 */
export function mayWriteQueueOutageIncident(
  writer: Writer,
  id: string,
): boolean {
  if (!QUEUE_OUTAGE_INCIDENT_ID.test(id)) return false;
  if (writer.type === 'agent')
    return writer.role === 'lead' || writer.role === TASK_PROJECT.desk;
  if (writer.type === 'collector')
    return (
      writer.name === QUEUE_OUTAGE_COLLECTOR &&
      ACTIONS_BUDGET_INCIDENT_ID.test(id)
    );
  return false;
}

/**
 * Whether this writer may move a subject of this kind to this state, given the
 * state it is in now (section 10.1).
 */
export function stateAllowed(
  writer: Writer,
  kind: Kind,
  state: string,
  current: string | null,
  id?: string,
): boolean {
  if (
    kind === 'incident' &&
    id !== undefined &&
    QUEUE_OUTAGE_INCIDENT_ID.test(id)
  ) {
    if (!STATES.incident.includes(state)) return false;
    if (!mayWriteQueueOutageIncident(writer, id)) return false;
    if (writer.type === 'collector')
      return (QUEUE_OUTAGE_COLLECTOR_STATES as readonly string[]).includes(
        state,
      );
    return true;
  }
  if (writer.type === 'seed') return true;
  if (writer.type === 'owner') return false;
  // Only the reset job says that staging was changed (step4-design.md).
  if ((kind === 'reset' || kind === 'counter') && !isResetJob(writer))
    return false;
  if (writer.type === 'collector')
    return (
      COLLECTOR_STATES[kind].includes(state) ||
      (SCHEDULER_STATES[writer.name]?.[kind] ?? []).includes(state) ||
      ((current === null ||
        (writer.name === 'github' && kind === 'pr' && current === 'closed')) &&
        (COLLECTOR_INITIAL_STATES[kind] ?? []).includes(state))
    );
  return AGENT_STATES[kind].includes(state);
}

/** The one writer of `reset:` and `counter:` states: `collector:resets`. */
export function isResetJob(writer: Writer) {
  return writer.type === 'collector' && writer.name === 'resets';
}

/** The UTC time now, to the second: the only `ts` an event ever carries. */
export function stamp(now: Date = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
