// The fold (step1-design.md sections 2, 9 and 10): the current state of every
// subject is its events in order. It is resumable: a snapshot (state.json)
// holds the fold up to a byte offset, and a reader folds only the lines after
// it. Bad lines are skipped and counted, never fatal: the log is never
// rewritten, and `crewmill doctor` reports them.
import type { AskBodyEntry } from './ask-links.ts';
import {
  type AskOption,
  type FactoryEvent,
  AGENT_FIELDS,
  COLLECTOR_FIELDS,
  inboxWriteProblem,
  eventProblem,
  isQueueOutageIncident,
  isResetJob,
  mayWriteQueueOutageIncident,
  numberedSubject,
  parseSubject,
  parseWriter,
  SCHEMA_VERSION,
  stateAllowed,
  type Kind,
  type Writer,
} from './schema.ts';
import { isBuilderRole, PRODUCT_REPO, TASK_PROJECT } from './project.ts';
import { narrowsWait } from './dependency-ref.ts';
import {
  decisionIssue,
  linkedIssue,
  type IssueAnswer,
} from './issue-decisions.ts';
import {
  buildAskChallengePayload,
  loadOwnerKeysFromGit,
  passkeyFieldProblem,
  shortFingerprint,
  verifyPasskeyAssertion,
  type OwnerKey,
  type PasskeyField,
  type RevokedOwnerKey,
} from './passkey.ts';

export interface SubjectState {
  kind: Kind;
  id: string;
  title: string | null;
  state: string | null;
  /** When the current state was set. */
  since: string | null;
  /** The last event of any kind. */
  updated: string;
  /** Most recent actionable collector change on a pull request. */
  prActivity?: { at: string; changes: string[] };
  sha: string | null;
  role: string | null;
  eta: string | null;
  /** `collector:<name>` for an estimate, or the role that set it. */
  eta_by: string | null;
  fields: Record<string, unknown>;
  links: string[];
  notes: number;
  /** The issue selected by the opening event, before any later note adds links. */
  askIssue?: string | null;
  foreignDecision?: boolean;
  issueAnswer?: IssueAnswer;
}

export interface Deployed {
  deploy: string;
  sha: string | null;
  at: string | null;
}

export interface Problem {
  /** The line's number in the log, from 1. */
  line: number;
  reason: string;
}

export interface DeploymentSettings {
  stagingHealth: boolean;
  productionHealth: boolean;
  stagingWorkflow: boolean;
  productionSmoke: boolean;
}

export interface FactoryState {
  /** Absent until the first successful listing. Missing numbers then wait for evidence. */
  inventory?: Inventory;
  legacyItems?: Record<string, true>;
  /** Kept out of live lookups. Cost reports count earlier landings by date. */
  historicalSubjects?: Record<string, SubjectState>;
  repositoryId?: number;
  /** Older issue creation dates can survive a transfer into a higher number. */
  issueArrival?: Record<string, string>;
  deploymentSettings?: DeploymentSettings;
  /** Product repository slug (`owner/repo`) written into state.json by writeSnapshot. */
  repository?: string;
  /** Collector-fetched Markdown comment bodies for open asks (never written to events.jsonl). */
  ask_bodies?: Record<string, AskBodyEntry>;
  v: number;
  generated_at: string | null;
  /** The byte offset of events.jsonl folded up to (G5 change 3). */
  log_offset: number;
  /** The log file's identity: a different one means the snapshot is void. */
  log_id: string;
  log_lines: number;
  /** Signed revocations already reflected in this snapshot. */
  owner_key_revocations?: string;
  /** Repository and legacy-proof policy under which this snapshot was folded. */
  owner_log_scope?: string;
  /** Reopened ask subjects and their opening lines after invalidating compromised answers. */
  reopened_owner_decisions?: Record<string, number>;
  production: Deployed | null;
  staging: Deployed | null;
  /** The head of main (the history collector's `ref:main`), and the trains not yet in production. */
  main: {
    sha: string | null;
    at: string | null;
    train: string | null;
    unreleased: string[] | null;
  } | null;
  /** `since` is the first heartbeat of the collector's current `ok`: when it began to fail, or to work. A state.json from before it has none: read it as `ts`. */
  collectors: Record<
    string,
    { ts: string; ok: boolean; error: string | null; since?: string }
  >;
  subjects: Record<string, SubjectState>;
  asks_open: string[];
  problems: {
    /** Lines that are not a valid event. */
    malformed: number;
    /** Valid events, or parts of them, a writer may not make: skipped. */
    ignored: number;
    /** The most recent of both, newest last. */
    recent: Problem[];
  };
}

const RECENT_PROBLEMS = 50;

export function emptyState(): FactoryState {
  return {
    v: SCHEMA_VERSION,
    generated_at: null,
    log_offset: 0,
    log_id: '',
    log_lines: 0,
    production: null,
    staging: null,
    main: null,
    collectors: {},
    subjects: {},
    asks_open: [],
    problems: { malformed: 0, ignored: 0, recent: [] },
  };
}

const trackedPullLabels = (value: unknown) =>
  Array.isArray(value)
    ? ['queued', 'dequeued', 'hold']
        .filter((label) => value.includes(label))
        .join(',')
    : '';

/** Only changes a waiting builder can act on; a title, note or label edit is not enough. */
function pullSignals(subject: SubjectState) {
  const fields = subject.fields;
  return {
    review: [
      fields.g5Head,
      fields.g5Verdict,
      fields.g6Head,
      JSON.stringify(fields.reviewCarry ?? null),
    ].join(' '),
    checks: fields.ci,
    // GitHub's queue shows in no label: the collector's read of it does.
    queue: [
      fields.train,
      trackedPullLabels(fields.labels),
      fields.queueEntry === 'none' ? undefined : fields.queueEntry,
    ].join(' '),
    landing: ['closed', 'landed'].includes(subject.state ?? '')
      ? subject.state
      : undefined,
  };
}

function problem(
  state: FactoryState,
  kind: 'malformed' | 'ignored',
  line: number,
  reason: string,
) {
  state.problems[kind] += 1;
  state.problems.recent.push({ line, reason });
  if (state.problems.recent.length > RECENT_PROBLEMS)
    state.problems.recent.splice(
      0,
      state.problems.recent.length - RECENT_PROBLEMS,
    );
}

export interface CheckedRevocation extends Pick<
  RevokedOwnerKey,
  'key' | 'reason'
> {
  throughLine: number;
}

export interface FoldOptions {
  /** 1-based line number of this event in events.jsonl. */
  line?: number;
  /**
   * Registered owner passkeys used to verify `owner:<device>` resolves.
   * When omitted, loaded lazily from origin/main's committed owner-keys.json
   * only when an `owner:` resolve event is encountered (G6 V2).
   */
  ownerKeys?: readonly OwnerKey[] | (() => readonly OwnerKey[]);
  ownerRevocations?: readonly CheckedRevocation[];
  /** Legacy assertions were supported only for the installation's root log. */
  allowLegacyOwnerProof?: boolean;
  /** Optional configured tailnet origin to enforce alongside the event's origin. */
  ownerOrigin?: string;
  /** Optional callback receiving every problem without the 50-entry recent cap. */
  onProblem?: (
    kind: 'malformed' | 'ignored',
    entry: Problem,
    raw: unknown,
  ) => void;
}

/**
 * Reports may consult retired numbers, never live dispatch. A reused number
 * always selects its current record, with no mixing of links across histories.
 * Missing creation times remain unknown in the operational projection.
 */
export function reportingState(state: FactoryState): FactoryState {
  if (!state.historicalSubjects) return state;
  const subjects = { ...state.subjects };
  for (const [key, row] of Object.entries(state.historicalSubjects)) {
    if (!key.startsWith('legacy#')) continue;
    const name = key.slice('legacy#'.length);
    const items =
      row.kind === 'issue' ? state.inventory?.issue : state.inventory?.pr;
    if (!subjects[name] && !items?.[name]) subjects[name] = row;
  }
  return { ...state, subjects };
}

export type Inventory = Partial<Record<'pr' | 'issue', Record<string, string>>>;

export function inventoryKind(by: string) {
  if (by === 'collector:github') return 'pr';
  if (by === 'collector:backlog') return 'issue';
  return undefined;
}

// Issue and PR numbers share one increasing sequence. A transferred issue
// retains its earlier created_at, but could not have this number before a
// lower number was allocated here. Keep GitHub's original date separately.
function issueArrivals(inventory: Inventory) {
  const entries = [
    ...Object.entries(inventory.issue ?? {}),
    ...Object.entries(inventory.pr ?? {}),
  ];
  const number = (key: string) => Number(key.split(':')[1]);
  const arrival: Record<string, string> = {};
  let latest = -Infinity;
  for (const [key, date] of entries.sort(([a], [b]) => number(a) - number(b))) {
    latest = Math.max(latest, Date.parse(date));
    if (key.startsWith('issue:') && latest > Date.parse(date))
      arrival[key] = new Date(latest).toISOString();
  }
  return arrival;
}

// Cost and stop records are separate, pre-existing slug-keyed files. No
// event may use that convention, including report readers of the raw log.
export function belongsToBook(
  row: Pick<FactoryEvent, 'subject' | 'ts'> & { repository?: string },
  state: FactoryState,
  historyOnly = false,
) {
  if (row.repository !== undefined)
    return row.repository.toLowerCase() === PRODUCT_REPO.toLowerCase();
  return belongsToProduct(
    { subject: row.subject, ts: row.ts },
    state.inventory,
    state.issueArrival,
    undefined,
    historyOnly,
  );
}

export function belongsToProduct(
  event: Pick<FactoryEvent, 'subject' | 'ts' | 'repository'>,
  inventory?: Inventory,
  arrival?: FactoryState['issueArrival'],
  identity?: number,
  historyOnly = false,
) {
  if (event.repository !== undefined)
    return (
      typeof event.repository === 'number' && event.repository === identity
    );
  if (typeof event.subject !== 'string') return false;
  const items = event.subject.startsWith('issue:')
    ? inventory?.issue
    : event.subject.startsWith('pr:') || event.subject.startsWith('train:pr-')
      ? inventory?.pr
      : undefined;
  if (!items) return true;
  const created =
    arrival?.[event.subject] ??
    items[event.subject.replace(/^train:pr-/, 'pr:')];
  if (!created) return historyOnly;
  return Date.parse(event.ts) >= Date.parse(created) - 3 * 60_000;
}

/** Creation times in a later listing also decide the earlier, untagged lines. */
export function readInventory(state: FactoryState, lines: readonly string[]) {
  let replay = false;
  let changed = false;
  for (const text of lines) {
    if (!text.includes('"inventory"')) continue;
    let event: FactoryEvent;
    try {
      event = JSON.parse(text) as FactoryEvent;
    } catch {
      continue;
    }
    if (
      !event?.inventory ||
      eventProblem(event, true) ||
      !belongsToProduct(event, undefined, undefined, state.repositoryId)
    )
      continue;
    const kind = inventoryKind(event.by);
    if (!kind) continue;
    changed = true;
    const known = (state.inventory ??= {});
    const before = known[kind];
    if (!before && state.log_lines) replay = true;
    const items = (known[kind] ??= {});
    for (const [key, at] of Object.entries(event.inventory)) {
      if (state.legacyItems?.[key] && items[key] !== at) replay = true;
      items[key] = at;
    }
  }
  if (changed && state.inventory) {
    const arrival = issueArrivals(state.inventory);
    for (const key of Object.keys(arrival))
      if (
        state.legacyItems?.[key] &&
        state.issueArrival?.[key] !== arrival[key]
      )
        replay = true;
    state.issueArrival = arrival;
  }
  return replay;
}

/** Fold more lines into `state`, which it changes. */
export function foldLines(
  state: FactoryState,
  lines: string[],
  options: FoldOptions = {},
) {
  readInventory(state, lines);
  let cachedKeys: readonly OwnerKey[] | undefined;
  const getOwnerKeys = (): readonly OwnerKey[] => {
    if (cachedKeys !== undefined) return cachedKeys;
    if (typeof options.ownerKeys === 'function')
      cachedKeys = options.ownerKeys();
    else if (options.ownerKeys !== undefined) cachedKeys = options.ownerKeys;
    else cachedKeys = loadOwnerKeysFromGit().keys;
    return cachedKeys;
  };
  for (const text of lines) {
    state.log_lines += 1;
    const line = state.log_lines;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      const reason = 'not JSON (a torn or hand-edited line)';
      problem(state, 'malformed', line, reason);
      options.onProblem?.('malformed', { line, reason }, undefined);
      continue;
    }
    const invalid = eventProblem(raw, true);
    if (invalid) {
      problem(state, 'malformed', line, invalid);
      options.onProblem?.('malformed', { line, reason: invalid }, raw);
      continue;
    }
    const event = raw as FactoryEvent;
    if (!event.repository && numberedSubject(event.subject))
      (state.legacyItems ??= {})[event.subject.replace(/^train:pr-/, 'pr:')] =
        true;
    if (
      event.op !== 'ask' &&
      !belongsToProduct(
        event,
        state.inventory,
        state.issueArrival,
        state.repositoryId,
      )
    ) {
      if (/^(issue|pr):/.test(event.subject)) {
        const key = (event.repository ?? 'legacy') + '#' + event.subject;
        const archive = (state.historicalSubjects ??= {});
        const history = emptyState();
        if (archive[key]) history.subjects[event.subject] = archive[key];
        applyEvent(history, event, { line });
        if (history.subjects[event.subject])
          archive[key] = history.subjects[event.subject];
      }
      continue;
    }
    for (const reason of applyEvent(state, event, {
      line,
      ownerKeys: getOwnerKeys,
      ownerRevocations: options.ownerRevocations,
      ownerOrigin: options.ownerOrigin,
      allowLegacyOwnerProof: options.allowLegacyOwnerProof,
    })) {
      problem(state, 'ignored', line, reason);
      options.onProblem?.('ignored', { line, reason }, raw);
    }
  }
  finish(state);
}

/**
 * The one claim write a collector makes: the recycle job passes a held claim to
 * the session that replaced its holder, a session of the same role.
 */
function handsOver(
  writer: Writer,
  subject: SubjectState,
  fields: Record<string, unknown>,
) {
  const from = subject.fields.claimed_by;
  const to = fields.claimed_by;
  if (
    writer.type !== 'collector' ||
    writer.name !== 'recycle' ||
    typeof from !== 'string' ||
    typeof to !== 'string'
  )
    return false;
  const next = parseWriter(to, true);
  return (
    typeof next !== 'string' &&
    next.type === 'agent' &&
    from.startsWith(`${next.role}:`)
  );
}

/** Recycle may clear only the claim it found on the session it archived. */
function releasesClaim(
  writer: Writer,
  subject: SubjectState,
  fields: Record<string, unknown>,
) {
  return (
    writer.type === 'collector' &&
    writer.name === 'recycle' &&
    subject.kind === 'issue' &&
    typeof fields.released_claim === 'string' &&
    fields.released_claim === subject.fields.claimed_by &&
    [...AGENT_FIELDS].every((key) => fields[key] === null)
  );
}

/** Who may answer an ask for whom (comms-rule.md: the lead, the RM, or the owner with a passkey). */
export function mayResolve(writer: Writer, forWhom: unknown) {
  if (writer.type === 'owner') return forWhom === 'owner';
  if (writer.type !== 'agent') return false;
  if (forWhom === 'rm') return writer.role === 'rm' || writer.role === 'lead';
  return writer.role === 'lead';
}

/** Whether a writer may withdraw an open ask: only the lead. */
export function mayWithdraw(writer: Writer) {
  return writer.type === 'agent' && writer.role === 'lead';
}

const writerLabel = (writer: Writer) =>
  writer.type === 'agent'
    ? writer.role
    : writer.type === 'collector'
      ? `collector:${writer.name}`
      : writer.type === 'owner'
        ? `owner:${writer.device}`
        : 'seed';

/**
 * Apply one valid event. Returns the parts the writer may not make; the rest
 * of the event still applies.
 */
export function applyEvent(
  state: FactoryState,
  event: FactoryEvent,
  options: FoldOptions = {},
): string[] {
  const denied = inboxWriteProblem(event);
  if (denied) return [denied];
  const writer = parseWriter(event.by, true) as Writer;
  const { kind, id } = parseSubject(event.subject) as {
    kind: Kind;
    id: string;
  };
  const ignored: string[] = [];

  if (event.op === 'collect') {
    const fields = event.fields ?? {};
    const ok = fields.ok !== false;
    const before = state.collectors[id];
    state.collectors[id] = {
      ts: event.ts,
      ok,
      error: typeof fields.error === 'string' ? fields.error : null,
      since:
        before && before.ok === ok ? (before.since ?? before.ts) : event.ts,
    };
    return ignored;
  }

  const previous = state.subjects[event.subject];
  const existing =
    previous?.state === 'landed' &&
    kind === 'pr' &&
    event.by === 'collector:github' &&
    event.fields?.github_open === true
      ? undefined
      : previous;
  if (event.op === 'withdraw') {
    // An ask overtaken by events leaves Needs you without an answer that was
    // never given: only the lead withdraws, and it is recorded as withdrawn.
    if (existing?.state !== 'open')
      return [`${event.subject} is not an open ask, so it cannot be withdrawn`];
    if (!mayWithdraw(writer))
      return [`${writerLabel(writer)} may not withdraw an ask`];
    existing.state = 'withdrawn';
    existing.since = event.ts;
    existing.updated = event.ts;
    existing.fields.withdrawn_by = event.by;
    existing.fields.withdrawn_at = event.ts;
    existing.fields.withdrawn_reason = (event.fields?.reason as string).trim();
    if (event.note) existing.notes += 1;
    mergeLinks(existing, event.links);
    return ignored;
  }
  if (event.op === 'resolve') {
    if (existing?.state !== 'open')
      return [`${event.subject} is not an open ask, so it cannot be resolved`];
    if (!mayResolve(writer, existing.fields.for))
      return [
        `${writerLabel(writer)} may not answer an ask for ${String(existing.fields.for)}`,
      ];
    const kindOf = existing.fields.answer_kind;
    const rawAnswer = event.fields?.answer as string;
    const answer = kindOf === 'text' ? rawAnswer : rawAnswer.trim();
    const rawAnswerText = event.fields?.answer_text;
    const answerText =
      typeof rawAnswerText === 'string' && rawAnswerText.trim()
        ? rawAnswerText.trim()
        : undefined;
    if (rawAnswerText !== undefined && !answerText)
      return [`${event.subject} fields.answer_text must be non-empty text`];
    const optionsList = (existing.fields.options ?? []) as AskOption[];
    const matchedOption = optionsList.find((option) => option.id === answer);
    const isOther = kindOf === 'choice' && !matchedOption && answer === 'other';
    if (kindOf === 'choice' && !matchedOption && !isOther)
      return [
        `"${answer}" is not one of ${event.subject}'s options or "other"`,
      ];
    if (isOther && !answerText)
      return [`${event.subject} with answer "other" needs fields.answer_text`];
    if (!isOther && rawAnswerText !== undefined)
      return [
        `${event.subject} only accepts fields.answer_text when answer is "other"`,
      ];
    if (kindOf === 'ack' && answer !== 'ack')
      return [`${event.subject} takes only the answer "ack"`];
    if (kindOf === 'text' && !answer.trim())
      return [`${event.subject} needs non-empty answer text`];
    // Verify the originally signed target, even if the opening no longer
    // routes an answer to this installation's issue.
    const issue = existing.askIssue ?? decisionIssue(existing);
    const destination =
      writer.type === 'owner'
        ? (event.fields?.passkey as PasskeyField | undefined)?.issue
        : event.fields?.issue;
    if (
      destination !== undefined &&
      (destination !== issue || existing.fields.for !== 'owner')
    )
      return [
        `answer for ${event.subject} names a different issue than its opening`,
      ];
    if (writer.type === 'owner') {
      // G6 condition 6: approval-class asks are never answered via passkey.
      if (existing.fields.approval !== undefined)
        return [
          `unverified owner resolve for ${event.subject}: approval asks (${String(existing.fields.approval)}) cannot be answered through the dashboard (G6 condition 6)`,
        ];
      const pkProblem = passkeyFieldProblem(event.fields?.passkey);
      if (pkProblem)
        return [`unverified owner resolve for ${event.subject}: ${pkProblem}`];
      const passkey = event.fields!.passkey as PasskeyField;
      const repository = PRODUCT_REPO.toLowerCase();
      if (
        passkey.repository === undefined
          ? options.allowLegacyOwnerProof === false
          : passkey.repository !== repository
      )
        return [
          `unverified owner resolve for ${event.subject}: passkey proof does not belong to this repository`,
        ];
      const instance = existing.fields.ask_instance;
      if (
        typeof instance !== 'number' ||
        !Number.isSafeInteger(instance) ||
        instance < 1
      )
        return [
          `unverified owner resolve for ${event.subject}: ask has no recorded instance`,
        ];
      if (kindOf !== 'choice' && kindOf !== 'text' && kindOf !== 'ack')
        return [
          `unverified owner resolve for ${event.subject}: unknown answer_kind`,
        ];
      const payload = buildAskChallengePayload({
        repository: passkey.repository === undefined ? undefined : repository,
        ask: id,
        instance,
        question: String(existing.fields.question ?? ''),
        options: optionsList,
        answer_kind: kindOf,
        answer,
        ...(answerText !== undefined ? { answer_text: answerText } : {}),
        note: event.note ?? '',
        origin: passkey.origin,
        nonce: passkey.nonce,
        expires_at: passkey.expires_at,
        issue: passkey.issue,
      });
      const revoked = options.ownerRevocations?.find(
        (entry) => entry.key.credential_id === passkey.credential_id,
      );
      const line = options.line ?? state.log_lines;
      if (revoked && line > revoked.throughLine)
        return [
          `unverified owner resolve for ${event.subject}: revoked passkey after its signed log checkpoint`,
        ];
      const keys = revoked
        ? [revoked.key]
        : typeof options.ownerKeys === 'function'
          ? options.ownerKeys()
          : (options.ownerKeys ?? loadOwnerKeysFromGit().keys);
      const checked = verifyPasskeyAssertion(passkey, payload, keys, {
        expectedOrigin: options.ownerOrigin,
      });
      if (!checked.ok)
        return [
          `unverified owner resolve for ${event.subject}: ${checked.reason}`,
        ];
      if (checked.key.device !== writer.device)
        return [
          `unverified owner resolve for ${event.subject}: credential belongs to owner:${checked.key.device}, not ${event.by}`,
        ];
      if (revoked?.reason === 'compromised') {
        (state.reopened_owner_decisions ??= {})[event.subject] = instance;
        return [
          `unverified owner resolve for ${event.subject}: signed by a compromised owner passkey`,
        ];
      }
      existing.fields.answered_via = 'passkey';
      existing.fields.answered_key = shortFingerprint(checked.key.fingerprint);
    }
    existing.state = 'resolved';
    existing.since = event.ts;
    existing.updated = event.ts;
    existing.fields.answer = answer;
    if (answerText !== undefined) existing.fields.answer_text = answerText;
    existing.fields.answered_by = event.by;
    existing.fields.answered_at = event.ts;
    existing.askIssue = issue;
    if (destination !== undefined) {
      existing.issueAnswer = {
        line: options.line ?? state.log_lines,
        answer,
        label: matchedOption?.label,
        ...(answerText !== undefined ? { text: answerText } : {}),
        ...(event.note ? { note: event.note } : {}),
        via: writer.type === 'owner' ? 'passkey' : 'desk',
      };
    }
    if (event.note) existing.notes += 1;
    mergeLinks(existing, event.links);
    return ignored;
  }

  if (event.op === 'ask') {
    if (existing)
      return [
        `${event.subject} was already asked; a new question needs a new slug`,
      ];
    // The reset job raises its own Needs-you items (step4-design.md).
    if (writer.type !== 'agent' && !isResetJob(writer))
      return [`${writerLabel(writer)} may not ask`];
  }

  const queueOutage = isQueueOutageIncident({ kind, id });
  if (queueOutage) {
    if (!mayWriteQueueOutageIncident(writer, id))
      return [
        `${writerLabel(writer)} may not change queue-gate outage incident ${event.subject}`,
      ];
    if (
      event.state !== undefined &&
      !stateAllowed(writer, kind, event.state, existing?.state ?? null, id)
    )
      return [
        `${writerLabel(writer)} may not move a ${kind} to "${event.state}"`,
      ];
  }

  const subject: SubjectState = existing ?? {
    kind,
    id,
    title: null,
    state: null,
    since: null,
    updated: event.ts,
    sha: null,
    role: null,
    eta: null,
    eta_by: null,
    fields: {},
    links: [],
    notes: 0,
  };
  state.subjects[event.subject] = subject;
  subject.updated = event.ts;
  const previousPull =
    kind === 'pr' && writer.type === 'collector' && event.op === 'set'
      ? pullSignals(subject)
      : undefined;

  if (event.op === 'ask') {
    subject.askIssue = linkedIssue(event.links);
    delete subject.foreignDecision;
    if (subject.askIssue) {
      const subjectKey = 'issue:' + subject.askIssue;
      if (!event.repository) (state.legacyItems ??= {})[subjectKey] = true;
      if (
        !belongsToProduct(
          { ...event, subject: subjectKey },
          state.inventory,
          state.issueArrival,
          state.repositoryId,
        )
      )
        subject.foreignDecision = true;
    }
    const instance =
      options.line !== undefined
        ? options.line
        : state.log_lines > 0
          ? state.log_lines
          : 1;
    subject.fields = {
      ...event.fields,
      ask_instance: instance,
      asked_by: event.by,
    };
    subject.title = event.title ?? (event.fields?.question as string);
    subject.state = 'open';
    subject.since = event.ts;
  } else if (event.fields) {
    const claimant = subject.fields.claimed_by;
    if (kind === 'ask' && event.op === 'note') {
      ignored.push('a note on an ask may not change fields');
    } else {
      const handover =
        handsOver(writer, subject, event.fields) ||
        releasesClaim(writer, subject, event.fields);
      for (const [key, value] of Object.entries(event.fields)) {
        if (key === 'outage_by') {
          ignored.push('fields.outage_by is managed by the fold');
          continue;
        }
        const deskCollector =
          writer.type === 'collector' && writer.name === 'desk-issues';
        if (
          [
            'desk_handoff',
            'desk_handoff_comment',
            'desk_handoff_cleared',
            'desk_label_owned',
            'desk_label_seen',
            'desk_answers',
          ].includes(key) &&
          (kind !== 'issue' ||
            (!deskCollector &&
              !(
                key === 'desk_handoff' &&
                writer.type === 'agent' &&
                writer.role === TASK_PROJECT.desk
              ) &&
              // The seat hand-off releases a lead handoff held only for an
              // approved pull request's base merge (issue 505); it never sets one.
              !(
                key === 'desk_handoff' &&
                value === null &&
                writer.type === 'collector' &&
                (writer.name === 'recycle' || writer.name === 'doctor')
              )))
        ) {
          ignored.push(`only the desk writes fields.${key} on an issue`);
          continue;
        }
        if (['waiting_on', 'waiting_role', 'waiting_resume_pr'].includes(key)) {
          const mayWrite =
            kind === 'issue' &&
            ((writer.type === 'collector' &&
              writer.name === 'dependency-notices' &&
              (value === null ||
                // Dropping the refs that landed: a strict, non-empty subset
                // of the wait the issue holds.
                (key === 'waiting_on' &&
                  narrowsWait(
                    subject.fields.waiting_on,
                    value,
                    subject.id,
                  )))) ||
              (writer.type === 'agent' &&
                isBuilderRole(writer.role) &&
                claimant === event.by &&
                (key !== 'waiting_role' ||
                  value === null ||
                  value === writer.role)));
          if (!mayWrite) {
            ignored.push(
              `only the claiming builder may write fields.${key}, and only the dependency watcher may clear it on delivery`,
            );
            continue;
          }
        }
        // The head its owner asked checks for (check-request.ts): only the
        // pull request's collected owner, whatever its role, or the lead
        // records one (a builder when no owner is collected yet), and only on
        // a pull request.
        const owner = subject.fields.owner;
        if (
          (key === 'checks_requested_head' || key === 'checks_requested_at') &&
          (kind !== 'pr' ||
            writer.type !== 'agent' ||
            !(
              writer.role === 'lead' ||
              (typeof owner === 'string'
                ? owner.replace(/-/g, '').slice(0, 8).toLowerCase() ===
                  event.by.split(':')[1]
                : isBuilderRole(writer.role))
            ))
        ) {
          ignored.push(
            `only the pull request's owner or the lead writes fields.${key} on a pull request`,
          );
          continue;
        }
        // Only the lead asks a free slot to adopt a pull request (task-adopt.ts).
        if (
          key === 'adopt_request' &&
          !(writer.type === 'agent' && writer.role === 'lead')
        ) {
          ignored.push('only the lead writes fields.adopt_request');
          continue;
        }
        if (writer.type === 'agent' && COLLECTOR_FIELDS.has(key)) {
          ignored.push(`only a collector writes fields.${key}`);
          continue;
        }
        if (writer.type === 'collector' && AGENT_FIELDS.has(key) && !handover) {
          ignored.push(`only an agent writes fields.${key}`);
          continue;
        }
        // A claim names its writer's own role; the lead and the RM may
        // reassign or end any (`crewmill-task release --force`).
        if (
          writer.type === 'agent' &&
          key === 'claimed_by' &&
          typeof value === 'string' &&
          !value.startsWith(`${writer.role}:`) &&
          writer.role !== 'lead' &&
          writer.role !== 'rm'
        ) {
          ignored.push(
            `${writer.role} may not claim for ${value.split(':')[0]}`,
          );
          continue;
        }
        // A wait follows a same-role recycle and survives a release, so the
        // task runner does not start the issue again before its dependency
        // ends (dependency-notices clears it then). Another role's claim ends it.
        if (
          kind === 'issue' &&
          key === 'claimed_by' &&
          typeof subject.fields.waiting_role === 'string' &&
          typeof value === 'string' &&
          !value.startsWith(`${subject.fields.waiting_role}:`)
        ) {
          delete subject.fields.waiting_on;
          delete subject.fields.waiting_role;
          delete subject.fields.waiting_resume_pr;
        }
        if (key === 'desk_handoff' && value === null)
          subject.fields.desk_handoff_cleared = event.ts;
        // The label the desk saw belongs to the hold it saw it under: a new
        // or released hold starts unseen (desk-issues.ts).
        if (
          key === 'desk_handoff' &&
          value !== subject.fields.desk_handoff &&
          !(event.fields && 'desk_label_seen' in event.fields)
        )
          delete subject.fields.desk_label_seen;
        if (value === null) delete subject.fields[key];
        else subject.fields[key] = value;
      }
    }
  }

  // A heavy slot the Mac no longer has: nothing observes it again, so it would
  // stay as it was last seen, and every reader would go on counting it.
  const slotCount = event.fields?.slots;
  if (
    kind === 'slot' &&
    writer.type === 'collector' &&
    typeof slotCount === 'number'
  ) {
    for (const [key, other] of Object.entries(state.subjects))
      if (other.kind === 'slot' && Number(other.id) > slotCount)
        delete state.subjects[key];
  }

  if (event.state !== undefined && event.state !== subject.state) {
    // Two hand-backs: an agent unblocking restores the state before `blocked`,
    // and a train that closed unmerged hands its members back to the state
    // they had before `in-train`, which only a collector sees happen.
    const restoring =
      (writer.type === 'agent' &&
        subject.state === 'blocked' &&
        event.state === subject.fields.blocked_from) ||
      (writer.type === 'collector' &&
        subject.state === 'in-train' &&
        event.state === subject.fields.in_train_from);
    if (
      stateAllowed(writer, kind, event.state, subject.state, id) ||
      restoring
    ) {
      if (event.state === 'blocked')
        subject.fields.blocked_from = subject.state;
      else delete subject.fields.blocked_from;
      // Blocked while in a train keeps what the train is to hand back.
      if (event.state === 'in-train') {
        // A pull request first seen inside a train had been reviewed.
        if (subject.state !== 'blocked')
          subject.fields.in_train_from = subject.state ?? 'review';
      } else if (event.state !== 'blocked') delete subject.fields.in_train_from;
      subject.state = event.state;
      subject.since = event.ts;
      // An ETA a person gave stands only for the state it was given in.
      if (subject.eta_by && !subject.eta_by.startsWith('collector:')) {
        subject.eta = null;
        subject.eta_by = null;
      }
    } else
      ignored.push(
        `${writerLabel(writer)} may not move a ${kind} to "${event.state}"`,
      );
  }

  // Which head an agent declared ready, and who did, also when it says ready
  // again for a new head: the collector moves `sha` to the current head, and
  // the scheduler checks only a head its agent named (step2-design.md
  // section 3, G6's roster condition).
  if (
    writer.type === 'agent' &&
    event.state === 'ready' &&
    subject.state === 'ready'
  ) {
    subject.fields.ready_sha = event.sha ?? null;
    subject.fields.ready_by = event.by;
  }

  if (event.eta !== undefined) {
    if (kind === 'ask' && event.op === 'note') {
      ignored.push('a note on an ask may not change eta');
    } else if (writer.type === 'collector') {
      // An estimate fills in only where no person has given an ETA (G5).
      if (!subject.eta_by || subject.eta_by.startsWith('collector:')) {
        subject.eta = event.eta;
        subject.eta_by = event.eta === null ? null : `collector:${writer.name}`;
      }
    } else {
      subject.eta = event.eta;
      subject.eta_by = event.eta === null ? null : writerLabel(writer);
    }
  }

  if (event.title !== undefined && event.op !== 'ask') {
    if (kind === 'ask' && event.op === 'note')
      ignored.push('a note on an ask may not change title');
    else subject.title = event.title;
  }
  if (event.sha !== undefined) {
    if (kind === 'ask' && event.op === 'note')
      ignored.push('a note on an ask may not change sha');
    else subject.sha = event.sha;
  }
  if (event.role !== undefined) {
    if (kind === 'ask' && event.op === 'note')
      ignored.push('a note on an ask may not change role');
    else subject.role = event.role;
  }
  if (queueOutage) subject.fields.outage_by = event.by;
  if (event.note !== undefined) subject.notes += 1;
  mergeLinks(subject, event.links);
  if (previousPull) {
    const next = pullSignals(subject);
    const changes = (Object.keys(next) as (keyof typeof next)[]).filter(
      (key) =>
        next[key] !== previousPull[key] &&
        (key !== 'checks' ||
          next.checks === 'success' ||
          next.checks === 'failure'),
    );
    if (changes.length) subject.prActivity = { at: event.ts, changes };
  }
  return ignored;
}

function mergeLinks(subject: SubjectState, links: string[] | undefined) {
  for (const link of links ?? [])
    if (!subject.links.includes(link)) subject.links.push(link);
}

/** The views every reader wants and should not compute: asks, deploys, waves. */
function finish(state: FactoryState) {
  const subjects = Object.values(state.subjects);
  state.asks_open = subjects
    .filter((subject) => subject.kind === 'ask' && subject.state === 'open')
    .map((subject) => `ask:${subject.id}`)
    .sort();

  if (state.reopened_owner_decisions)
    for (const [subject, instance] of Object.entries(
      state.reopened_owner_decisions,
    ))
      if (
        state.subjects[subject]?.state !== 'open' ||
        state.subjects[subject]?.fields.ask_instance !== instance
      )
        delete state.reopened_owner_decisions[subject];

  const head = state.subjects['ref:main'];
  state.main = head
    ? {
        sha: head.sha,
        at: typeof head.fields.at === 'string' ? head.fields.at : null,
        train: typeof head.fields.train === 'string' ? head.fields.train : null,
        // Null when production's build was not known (unknown is not "none").
        unreleased: Array.isArray(head.fields.unreleased)
          ? (head.fields.unreleased as string[])
          : null,
      }
    : null;

  for (const env of ['production', 'staging'] as const) {
    // The deploys collector keeps `deploy:<env>` as what the environment
    // serves now, from its health endpoint; that is the answer when present.
    const serving = state.subjects[`deploy:${env}`];
    if (serving?.state === 'done') {
      state[env] = {
        deploy:
          typeof serving.fields.deploy === 'string'
            ? serving.fields.deploy
            : `deploy:${env}`,
        sha: serving.sha,
        at:
          typeof serving.fields.finished === 'string'
            ? serving.fields.finished
            : serving.since,
      };
      continue;
    }
    let best: Deployed | null = null;
    for (const subject of subjects) {
      if (
        subject.kind !== 'deploy' ||
        subject.state !== 'done' ||
        subject.fields.env !== env
      )
        continue;
      const at =
        typeof subject.fields.finished === 'string'
          ? subject.fields.finished
          : subject.since;
      if (!best || (at ?? '') > (best.at ?? ''))
        best = { deploy: `deploy:${subject.id}`, sha: subject.sha, at };
    }
    state[env] = best;
  }

  // A wave's counts and state come from its tasks (Design's schema review 3).
  const waves = new Map<string, SubjectState[]>();
  for (const subject of subjects)
    if (subject.kind === 'task' && typeof subject.fields.wave === 'string') {
      const list = waves.get(subject.fields.wave) ?? [];
      list.push(subject);
      waves.set(subject.fields.wave, list);
    }
  for (const [waveId, tasks] of waves) {
    const key = `wave:${waveId}`;
    if (!parseSubjectOk(key)) continue;
    const wave: SubjectState = state.subjects[key] ?? {
      kind: 'wave',
      id: waveId,
      title: `Wave ${waveId}`,
      state: null,
      since: null,
      updated: tasks[0].updated,
      sha: null,
      role: null,
      eta: null,
      eta_by: null,
      fields: {},
      links: [],
      notes: 0,
    };
    const done = tasks.filter((task) => task.state === 'done').length;
    // When a task really moved: a done task's own done_at (its issue's
    // closing, its landing) over the time the factory happened to see it.
    const when = (task: SubjectState) =>
      typeof task.fields.done_at === 'string'
        ? task.fields.done_at
        : (task.since ?? task.updated);
    const started = tasks
      .filter((task) => task.state !== 'next' && task.state !== null)
      .map(when)
      .sort()[0];
    const live = tasks.filter((task) => task.state !== 'dropped').length;
    const next =
      live > 0 && done === live ? 'done' : started ? 'running' : 'next';
    if (wave.state !== next) {
      wave.state = next;
      wave.since =
        next === 'done' ? tasks.map(when).sort().at(-1)! : (started ?? null);
    }
    wave.fields.tasks_total = live;
    wave.fields.tasks_done = done;
    if (started) wave.fields.started = started;
    else delete wave.fields.started;
    wave.updated = tasks
      .map((task) => task.updated)
      .sort()
      .at(-1)!;
    state.subjects[key] = wave;
  }
}

const parseSubjectOk = (subject: string) =>
  typeof parseSubject(subject) !== 'string';
