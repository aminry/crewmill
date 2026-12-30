import { refreshQueueHold } from './workflow-refresh-state.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  batchRollups,
  openPullsRest,
  rateProblem,
  type ListedPull,
} from './github-reads.ts';
import type { Paths } from './log.ts';
import { baseChangedAfterEvidence } from './base-change.ts';
import { labelUrgency } from './revert-lane.ts';
import { issueComments, queueSince } from './mergify-landed.ts';
import { preQueueChecks } from './pr-check-notices.ts';
import type { CheckRequestSettings } from './project-types.ts';
import {
  CHECK_REQUEST,
  isLandingBase,
  ownerOf,
  PRODUCT,
  PROJECT_CONFIG,
} from './project.ts';
import {
  observeLandings,
  pruneRechecks,
  readRecheckState,
  recheckHold,
  rechecks,
  type RecheckDeps,
} from './base-recheck.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { queueMaxCapacityWaitMinutes } from './project-operations.ts';
import {
  gateRunLinks,
  isQueueGateFaultReason,
  QUEUE_GATE_OFF,
  type QueueGate,
  type QueueGateResult,
  type QueueGateWaiting,
} from './queue-gate.ts';
import {
  readQueuePull,
  submitQueueCommand,
  type QueuePull,
} from './queue-command.ts';
import {
  judgeQueueGateFailures,
  judgeQueueWait,
  readQueueGateFailures,
  recordQueueWait,
  sendQueueGateAlerts,
  type WaitInterval,
} from './queue-wait.ts';
import { closesPartial, closesPartialReason } from './closing-keywords.ts';
import { reviewFacts, reviewsOnHead } from './review-facts.ts';
import { foldInNotice, foldInReason, pendingFoldIns } from './fold-in-hold.ts';
import { finalReviewHeads } from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

const sha = /^[a-f0-9]{40}$/;
const queueEngine = productQueueEngine();
const REVIEW_GATE_GRACE_MS = 15 * 60_000;
const holdLabels = new Set([
  'hold',
  'do-not-queue',
  PRODUCT.labels.blocked,
  'queued',
]);
const withheld = (labels: { name: string }[]) =>
  labels.some(({ name }) => holdLabels.has(name));
const hasDequeue = (labels: { name: string }[]) =>
  labels.some(({ name }) => name === 'dequeued');

interface GateHead {
  head: string;
  branch: string;
  /** The pull request's base when the gate ran; absent in older records (the main base). */
  base?: string;
}

/** A pass calls the gate no more once its calls have held it this long. */
const GATE_MS_PER_PASS = 180_000;

export type GateWaitKind = QueueGateWaiting | 'gate';

interface GateWait {
  head: string;
  /** Active wait reason while pending or faulted; absent once passed. */
  kind?: GateWaitKind;
  /** Machine-readable fault reason reported by the hook when kind is `fault`. */
  reason?: string;
  /** When the current wait kind began (epoch ms). */
  since?: number;
  /** When the gate state was last observed for this head (epoch ms). */
  observedAt: number;
  /** Non-fault running-proof intervals (and legacy excluded intervals) excluded from the trip. */
  excluded: WaitInterval[];
  /** Capacity-wait intervals, excused only up to queueGate.maxCapacityWaitMinutes. */
  capacity?: WaitInterval[];
}

interface Entry {
  attempted?: string[];
  dequeue?: { event: number; head: string };
  gateDispatches?: string[];
  /** Heads whose queue gate failure the builder has been told of. */
  gateFailures?: string[];
  /** The head the queue gate runs for, so a push or a close stops its runs. */
  proof?: GateHead & { pending?: boolean };
  /** Replaced or closed heads whose runs are still to be stopped. */
  stops?: GateHead[];
  /** When the factory first saw Review gates pass on a head. */
  approved?: { head: string; at: string };
  /** A head held after its approval: its wait says nothing of the gate. */
  heldHead?: string;
  /** Wait state for the current head: what it waits on and non-fault intervals. */
  gateWait?: GateWait;
  /** Heads whose closing reference to a Part-of issue the owner has been told of. */
  closingNotices?: string[];
  /** A head refused because its base changed after its evidence (`baseChangedAfterEvidence`). */
  baseMoved?: string;
  /** Heads held for pending fold-ins whose owner has been told (fold-in-hold.ts). */
  foldInNotices?: string[];
}

interface Deps {
  paths: Paths;
  run: Runner;
  write: boolean;
  now?: Date;
  out: (line: string) => void;
  /** The project's queue gate; absent for a project without one. */
  gate?: QueueGate;
  /** Tells the pull request's owning session; false when it was not delivered. */
  notify?: (owner: string | null, message: string) => boolean;
  /** The project's requested checks; `CHECK_REQUEST` when absent. */
  checkRequest?: CheckRequestSettings | null;
}

/**
 * The pull request is still the one listed: same head, open, and on the
 * landing base it was listed with, so one retargeted since is not queued onto
 * a base its checks never ran against.
 */
function matchesHead(
  pull: QueuePull,
  number: number,
  head: string,
  base: string,
): boolean {
  return (
    pull.number === number &&
    pull.state === 'open' &&
    isLandingBase(base) &&
    pull.base?.ref === base &&
    pull.head?.repo?.full_name === PRODUCT.repo &&
    pull.head.sha === head &&
    !!pull.head.ref &&
    !queueEngine.isDraft({ branch: pull.head.ref }) &&
    Array.isArray(pull.labels)
  );
}

function matches(
  pull: QueuePull,
  number: number,
  head: string,
  base: string,
): boolean {
  return (
    matchesHead(pull, number, head, base) &&
    pull.mergeable === true &&
    !withheld(pull.labels!)
  );
}

const recoveryAllowed = (labels: { name: string }[]) =>
  !labels.some(
    ({ name }) =>
      name !== 'queued' && (holdLabels.has(name) || name === 'dequeued'),
  );

function recoverReviewGate(
  { run, write, out, now = new Date() }: Deps,
  candidate: ListedPull,
  reserve: () => void,
): boolean | undefined {
  const { number, headRefOid: head } = candidate;
  const comments = issueComments(run, number);
  if (!comments) throw new Error('could not read comments');
  const trusted = comments
    .filter(({ author }) => author === PRODUCT.owner)
    .reverse();
  const verdict = trusted.find(
    (comment) => reviewFacts(number, [comment]).g5Head,
  );
  if (!verdict) return;
  const g5 = reviewFacts(number, [verdict]);
  const approvedAt = Date.parse(verdict.at);
  if (
    g5.g5Head !== head ||
    g5.g5Verdict !== 'APPROVE' ||
    !Number.isFinite(approvedAt) ||
    now.getTime() - approvedAt <= REVIEW_GATE_GRACE_MS
  )
    return;

  // A trusted queue request may still be waiting for admission and a label.
  const command = trusted.find(
    ({ body, at }) =>
      Date.parse(at) >= approvedAt && Boolean(queueEngine.parseCommand?.(body)),
  );
  const action =
    command && (queueEngine.parseCommand?.(command.body) ?? undefined);
  if (
    action === 'dequeue' ||
    (!action && !candidate.labels.some(({ name }) => name === 'queued'))
  )
    return;
  const fresh = readQueuePull(run, number);
  if (
    !matchesHead(fresh, number, head, candidate.baseRefName ?? '') ||
    fresh.draft !== false ||
    !recoveryAllowed(fresh.labels!) ||
    (!action && !fresh.labels!.some(({ name }) => name === 'queued'))
  )
    return;

  if (!write) {
    out(
      `auto-queue: #${number} at ${head}: would dispatch missing Review gates`,
    );
    return;
  }
  // The gate may have appeared while we verified comments and queue intent.
  const check = batchRollups(run, [number], { includeContexts: false }).get(
    number,
  );
  if (check?.head !== head || !check.gateMissing) return;

  // Reserve before the write so a lost response cannot launch a second run.
  reserve();
  const result = run('gh', [
    'api',
    '--method',
    'POST',
    `repos/${PRODUCT.repo}/actions/workflows/${PRODUCT.workflows.reviewGates}/dispatches`,
    '-f',
    `ref=${PRODUCT.base}`,
    '-f',
    `inputs[pr]=${number}`,
  ]);
  out(
    `auto-queue: #${number} at ${head}: ${
      result.code === 0
        ? 'dispatched missing Review gates'
        : 'could not confirm Review gates dispatch (attempt recorded)'
    }`,
  );
  return result.code === 0;
}

function latestDequeueLabel(run: Runner, number: number): number | undefined {
  const pages = json<
    { id: number; event: string; label?: { name: string } }[][]
  >(run, 'gh', [
    'api',
    `repos/${PRODUCT.repo}/issues/${number}/events?per_page=100`,
    '--paginate',
    '--slurp',
  ]);
  return pages.flat().reduce<number | undefined>((last, event) => {
    if (
      event.event !== 'labeled' ||
      event.label?.name !== 'dequeued' ||
      !Number.isSafeInteger(event.id) ||
      event.id < 1
    )
      return last;
    return Math.max(last ?? 0, event.id);
  }, undefined);
}

/**
 * Mark a draft ready for review, confirmed on this exact head. Auto-queue and
 * the pull request mover (pr-mover.ts, `approved-waiting`) both take this step.
 */
export function markReady(
  run: Runner,
  pull: QueuePull,
  number: number,
  head: string,
): boolean {
  if (!pull.node_id || !/^[a-zA-Z0-9_=+-]{1,100}$/.test(pull.node_id))
    return false;
  const result = json<{
    data?: {
      markPullRequestReadyForReview?: {
        pullRequest?: { number: number; isDraft: boolean; headRefOid: string };
      };
    };
    errors?: unknown[];
  }>(run, 'gh', [
    'api',
    'graphql',
    '-f',
    'query=mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { number isDraft headRefOid } } }',
    '-f',
    `id=${pull.node_id}`,
  ]);
  const ready = result.data?.markPullRequestReadyForReview?.pullRequest;
  return (
    !result.errors?.length &&
    ready?.number === number &&
    ready.isDraft === false &&
    ready.headRefOid === head
  );
}

function gateFailureNotice(number: number, head: string, runs: number[]) {
  return `The queue gate failed for ${PRODUCT.repo}#${number} at ${head}, so the factory will not queue this head. Push a fix and request review of the new head, or rerun the failed lane for this head if it is a flake; the factory queues it once approved and the gate passes. ${gateRunLinks(runs)}`.trim();
}

const minutesSince = (since: number, now: Date) =>
  Math.max(0, Math.round((now.getTime() - since) / 6_000) / 10);

function addInterval(
  intervals: WaitInterval[],
  start: number,
  end: number,
): WaitInterval[] {
  const valid = intervals.filter(
    (item) =>
      typeof item?.start === 'number' &&
      typeof item?.end === 'number' &&
      Number.isFinite(item.start) &&
      Number.isFinite(item.end) &&
      item.end > item.start,
  );
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    return valid;
  const sorted = [...valid, { start, end }].sort((a, b) => a.start - b.start);
  const merged: WaitInterval[] = [];
  for (const next of sorted) {
    const last = merged.at(-1);
    if (last && last.end >= next.start) last.end = Math.max(last.end, next.end);
    else merged.push({ ...next });
  }
  return merged;
}

function recordGateWaitState(
  entry: Entry,
  head: string,
  kind: GateWaitKind | undefined,
  nowMs: number,
  reason?: string,
): void {
  const prev = entry.gateWait?.head === head ? entry.gateWait : undefined;
  const baseExcluded = Array.isArray(prev?.excluded) ? prev.excluded : [];
  const baseCapacity = Array.isArray(prev?.capacity) ? prev.capacity : [];
  const excluded =
    prev?.kind === 'running' && nowMs > prev.observedAt
      ? addInterval(baseExcluded, prev.observedAt, nowMs)
      : [...baseExcluded];
  const capacity =
    prev?.kind === 'capacity' && nowMs > prev.observedAt
      ? addInterval(baseCapacity, prev.observedAt, nowMs)
      : [...baseCapacity];
  if (kind === undefined) {
    if (excluded.length || capacity.length)
      entry.gateWait = {
        head,
        observedAt: nowMs,
        excluded,
        ...(capacity.length ? { capacity } : {}),
      };
    else delete entry.gateWait;
    return;
  }
  const since =
    prev?.kind === kind && prev.since !== undefined ? prev.since : nowMs;
  const faultReason =
    kind === 'fault' && isQueueGateFaultReason(reason) ? reason : undefined;
  entry.gateWait = {
    head,
    kind,
    ...(faultReason ? { reason: faultReason } : {}),
    since,
    observedAt: nowMs,
    excluded,
    ...(capacity.length ? { capacity } : {}),
  };
}

function capacityWaitMs(wait: GateWait, since: number, nowMs: number): number {
  const intervals = addInterval(
    Array.isArray(wait.capacity) ? wait.capacity : [],
    since,
    nowMs,
  );
  return intervals.reduce((sum, { start, end }) => {
    const stop = Math.min(end, nowMs);
    return stop > start ? sum + (stop - start) : sum;
  }, 0);
}

const WAIT_ORDER: readonly [GateWaitKind, string][] = [
  ['fault', 'waiting on gate fault'],
  ['gate', 'waiting on gate'],
  ['capacity', 'waiting on capacity'],
  ['running', 'running proofs'],
];
const MAX_STATUS_HEADS = 5;

/** `crewmill status`: whether the queue gate is on or off and what pending heads wait on. */
export function queueGateStatusLine(
  root: string,
  now: Date,
  maxCapacityWaitMinutes = queueMaxCapacityWaitMinutes(PROJECT_CONFIG),
): string {
  if (existsSync(join(root, QUEUE_GATE_OFF)))
    return `Queue gate: off (${QUEUE_GATE_OFF})`;
  try {
    const file = join(root, 'auto-queue.json');
    const entries: Record<string, Entry> = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Entry>)
      : {};
    if (!entries || Array.isArray(entries) || typeof entries !== 'object')
      return 'Queue gate: status unavailable';
    const nowMs = now.getTime();
    const groups = new Map<
      GateWaitKind,
      { number: number; elapsedMs: number; reason?: string }[]
    >();
    for (const [raw, entry] of Object.entries(entries)) {
      if (!/^[1-9]\d*$/.test(raw)) continue;
      const number = Number(raw);
      const wait = entry?.gateWait;
      if (
        !wait ||
        typeof wait.head !== 'string' ||
        !sha.test(wait.head) ||
        entry.attempted?.includes(wait.head) ||
        !WAIT_ORDER.some(([kind]) => kind === wait.kind)
      )
        continue;
      const since =
        typeof wait.since === 'number' && Number.isFinite(wait.since)
          ? wait.since
          : typeof wait.observedAt === 'number' &&
              Number.isFinite(wait.observedAt)
            ? wait.observedAt
            : nowMs;
      const kind = wait.kind!;
      const elapsedMs =
        kind === 'capacity'
          ? capacityWaitMs(wait, since, nowMs)
          : Math.max(0, nowMs - since);
      const reason =
        kind === 'fault' && isQueueGateFaultReason(wait.reason)
          ? wait.reason
          : undefined;
      groups.set(kind, [
        ...(groups.get(kind) ?? []),
        { number, elapsedMs, ...(reason ? { reason } : {}) },
      ]);
    }
    const parts: string[] = [];
    for (const [kind, label] of WAIT_ORDER) {
      const items = groups.get(kind);
      if (!items?.length) continue;
      items.sort((a, b) => b.elapsedMs - a.elapsedMs || a.number - b.number);
      const shown = items
        .slice(0, MAX_STATUS_HEADS)
        .map(({ number, elapsedMs, reason }) => {
          const minutes = Math.max(0, Math.round(elapsedMs / 60_000));
          const extra =
            kind === 'capacity' && minutes > maxCapacityWaitMinutes
              ? ` past ${maxCapacityWaitMinutes} min bound`
              : kind === 'fault' && reason
                ? `: ${reason}`
                : '';
          return `#${number} ${minutes} min${extra}`;
        });
      const more = items.length - shown.length;
      if (more > 0) shown.push(`+${more} more`);
      parts.push(`${items.length} ${label} (${shown.join(', ')})`);
    }
    const failures = readQueueGateFailures(root);
    if (failures > 0)
      parts.push(
        `hook failed ${failures} ${failures === 1 ? 'pass' : 'passes'} in a row`,
      );
    return parts.length
      ? `Queue gate: ${parts.join('; ')}`
      : 'Queue gate: on, no heads waiting';
  } catch {
    return 'Queue gate: status unavailable';
  }
}

/**
 * The head of each pull request whose queue gate failed and whose builder was
 * told, as `<number> <head>`. A read error throws.
 */
export function queueGateFailures(paths: Paths): Set<string> {
  const file = join(paths.root, 'auto-queue.json');
  if (!existsSync(file)) return new Set();
  const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    Entry
  >;
  return new Set(
    Object.entries(entries).flatMap(([number, { gateFailures }]) =>
      (gateFailures ?? []).map((head) => `${number} ${head}`),
    ),
  );
}

/** The most urgent first by their labels (`labelUrgency`), in listed order within a level. */
export function urgentFirst<T extends { labels: readonly { name: string }[] }>(
  pulls: readonly T[],
): T[] {
  return pulls
    .map((pull, index) => ({ pull, index, rank: labelUrgency(pull.labels) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(({ pull }) => pull);
}

/** Scheduled under the auto-queue lock. The queue writer takes its own lock. */
export function autoQueue(deps: Deps): boolean {
  const { paths, out, write, now = new Date() } = deps;
  const run: Runner = (command, args) =>
    deps.run(command, args, { timeoutMs: 15_000 });
  if (existsSync(join(paths.root, 'mergify-landed.off'))) return true;
  // Switched off, by hand or by the wait measure: queue as without a gate.
  const queueGate = existsSync(join(paths.root, QUEUE_GATE_OFF))
    ? undefined
    : deps.gate;
  try {
    const limited = rateProblem(run);
    if (limited) {
      out(`auto-queue: ${limited}`);
      return true;
    }
    if (queueSince(run) === null) return true;

    const file = join(paths.root, 'auto-queue.json');
    const entries: Record<string, Entry> = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : {};
    if (!entries || Array.isArray(entries) || typeof entries !== 'object')
      throw new Error('invalid automatic queue state');
    const save = () => {
      if (write) writePrivate(file, JSON.stringify(entries));
    };
    const pulls = openPullsRest(run);
    const open = new Set(pulls.map(({ number }) => String(number)));
    let ok = true;
    // A landing that moved source files sends approved heads checked before
    // it back to their checks (base-recheck.ts).
    const settings =
      deps.checkRequest === undefined ? CHECK_REQUEST : deps.checkRequest;
    const recheck: RecheckDeps | undefined = rechecks(settings)
      ? {
          root: paths.root,
          // Its label request sends a body.
          run: (command, args, options) =>
            deps.run(command, args, { timeoutMs: 15_000, ...options }),
          settings,
          now,
          write,
          out,
        }
      : undefined;
    // Unread, a landing that moved files may be missed: nothing into the
    // base is queued this pass.
    let landingsUnread = false;
    if (recheck && write)
      try {
        observeLandings({
          root: paths.root,
          run: recheck.run,
          settings: recheck.settings!,
          now,
          out,
        });
        pruneRechecks(
          paths.root,
          new Map(pulls.map(({ number, headRefOid }) => [number, headRefOid])),
        );
      } catch {
        ok = false;
        landingsUnread = true;
        out(
          'auto-queue: could not read the landings on the base for re-checks',
        );
      }
    const movedSources =
      recheck && !landingsUnread && readRecheckState(paths.root).moved;
    // The tick waits for every call: a slow or hung hook must not hold the
    // passes after this one, while quick answers starve no pull request.
    let gateMs = 0;
    let gateFailure: string | undefined;
    const callGate: QueueGate = (...args) => {
      const started = performance.now();
      try {
        return deps.gate!(...args);
      } finally {
        gateMs += performance.now() - started;
      }
    };
    const failedGate = (what: string, error: unknown) => {
      ok = false;
      gateFailure = (error as Error).message;
      out(`auto-queue: ${what}: ${gateFailure}`);
    };
    // Stops the runs of heads that will not be queued, also while the gate is
    // off. A head is forgotten only once its stop succeeded.
    const retire = (number: number, entry: Entry, current?: string) => {
      if (!deps.gate || !write) return;
      if (entry.gateWait && entry.gateWait.head !== current) {
        delete entry.gateWait;
        save();
      }
      if (entry.proof && entry.proof.head !== current) {
        const { head, branch, base } = entry.proof;
        entry.stops = [
          ...(entry.stops ?? []),
          { head, branch, ...(base ? { base } : {}) },
        ];
        delete entry.proof;
        save();
      }
      for (const retired of entry.stops ?? []) {
        if (gateMs >= GATE_MS_PER_PASS) return;
        try {
          // A branch forced back to the head wants its runs again.
          if (retired.head !== current)
            callGate(
              number,
              retired.head,
              retired.branch,
              true,
              retired.base ?? PRODUCT.base,
            );
          entry.stops = entry.stops!.filter((other) => other !== retired);
          if (!entry.stops.length) delete entry.stops;
          save();
        } catch (error) {
          failedGate(
            `#${number}: could not stop the queue gate of ${retired.head}`,
            error,
          );
        }
      }
    };
    const closed = Object.keys(entries).filter((number) => !open.has(number));
    for (const number of closed) {
      const entry = entries[number]!;
      retire(Number(number), entry);
      // Only the stops outlive the pull request: reopened, it starts afresh.
      if (deps.gate && write && entry.stops)
        entries[number] = { stops: entry.stops };
      else delete entries[number];
    }
    if (closed.length) save();

    const branchCounts = new Map<string, number>();
    for (const pull of pulls) {
      if (!pull.foreignHead)
        branchCounts.set(
          pull.headRefName,
          (branchCounts.get(pull.headRefName) ?? 0) + 1,
        );
    }
    // The most urgent first (release-critical, then main-red or
    // train-priority, which a fast-lane revert carries), in listed order
    // within a level: the queue gate's time per pass goes to them first, and
    // their queue requests come first (owner, 2026-12-23).
    const candidates = urgentFirst(
      pulls.filter(
        (pull) =>
          Number.isSafeInteger(pull.number) &&
          pull.number > 0 &&
          sha.test(pull.headRefOid) &&
          isLandingBase(pull.baseRefName) &&
          !pull.foreignHead &&
          !queueEngine.isDraft({ branch: pull.headRefName }),
      ),
    );
    // Observe the label even when CI is still running. This pins the label to
    // the head where we first observed it and detects a fresh dequeue on a new head.
    const allowedByDequeue = (
      number: number,
      head: string,
      labels: { name: string }[],
    ) => {
      if (!hasDequeue(labels)) return true;
      const event = latestDequeueLabel(run, number);
      if (event === undefined) return false;
      const entry = (entries[number] ??= {});
      if (entry.dequeue?.event === event) return entry.dequeue.head !== head;
      entry.dequeue = { event, head };
      save();
      return false;
    };
    const unblocked = candidates.filter((pull) => {
      try {
        const { number, headRefOid: head, labels } = pull;
        return (
          allowedByDequeue(number, head, labels) &&
          !withheld(labels) &&
          !entries[number]?.attempted?.includes(head) &&
          entries[number]?.baseMoved !== head
        );
      } catch {
        out(`auto-queue: #${pull.number}: could not verify the dequeue label`);
        ok = false;
        return false;
      }
    });
    const recoverable = candidates.filter(
      ({ number, headRefOid, labels, isDraft }) =>
        !isDraft &&
        recoveryAllowed(labels) &&
        !entries[number]?.gateDispatches?.includes(headRefOid),
    );
    const checks = batchRollups(
      run,
      [...unblocked, ...recoverable].map(({ number }) => number),
      { includeContexts: false },
    );
    // GitHub would close a Part-of issue when this head lands (issue 505).
    // A list it did not read whole holds the head too, as `crewmill queue` does.
    const closesPartialOf = (candidate: { number: number; body: string }) => {
      const check = checks.get(candidate.number);
      if (!check?.closingIssues) return 'unreadable' as const;
      const partial = closesPartial(candidate.body, check.closingIssues);
      return partial.length ? partial : null;
    };
    for (const candidate of recoverable) {
      const { number, headRefOid: head } = candidate;
      const check = checks.get(number);
      if (check?.head !== head || !check.gateMissing) continue;
      try {
        const recovered = recoverReviewGate({ ...deps, run }, candidate, () => {
          const entry = (entries[number] ??= {});
          entry.gateDispatches = [...(entry.gateDispatches ?? []), head];
          save();
        });
        if (recovered === false) ok = false;
      } catch {
        ok = false;
        out(
          `auto-queue: #${number} at ${head}: could not verify missing Review gates`,
        );
      }
    }
    // The gate starts when the final G5 is requested, beside the reviews, and
    // not only once the head is approved; a new head stops the old one's runs.
    const gates = new Map<number, QueueGateResult>();
    for (const { number, headRefOid: head, labels } of candidates) {
      const entry = entries[number];
      if (!entry) continue;
      retire(number, entry, head);
      if (deps.gate && entry.approved?.head === head && withheld(labels)) {
        entry.heldHead = head;
        save();
      }
      if (
        write &&
        entry.gateWait?.head === head &&
        (withheld(labels) ||
          entry.attempted?.includes(head) ||
          (hasDequeue(labels) && entry.dequeue?.head === head))
      ) {
        delete entry.gateWait;
        save();
      }
    }
    if (queueGate && write) {
      const requested = finalReviewHeads(
        paths,
        PRODUCT.repo,
        Math.min(...unblocked.map(({ number }) => number)),
      );
      const nowMs = now.getTime();
      for (const candidate of unblocked) {
        const { number, headRefOid: head, headRefName: branch } = candidate;
        const check = checks.get(number);
        if (closesPartialOf(candidate)) continue;
        const approved = check?.head === head && check.gatePassed;
        if (!approved && !requested.has(`${number} ${head}`)) {
          if (entries[number]?.gateWait?.head === head) {
            delete entries[number]!.gateWait;
            save();
          }
          continue;
        }
        const entry = (entries[number] ??= {});
        if (approved && entry.approved?.head !== head) {
          entry.approved = { head, at: now.toISOString() };
        }
        if (gateMs >= GATE_MS_PER_PASS) {
          recordGateWaitState(entry, head, 'fault', nowMs);
          save();
          continue;
        }
        const base = candidate.baseRefName ?? PRODUCT.base;
        entry.proof = {
          head,
          branch,
          base,
          pending: entry.proof?.head === head ? entry.proof.pending : undefined,
        };
        save();
        try {
          const gate = callGate(number, head, branch, false, base);
          gates.set(number, gate);
          const pending = gate.state === 'pending';
          if (gate.state === 'pending')
            recordGateWaitState(
              entry,
              head,
              gate.waiting ?? 'gate',
              nowMs,
              gate.reason,
            );
          else if (gate.state === 'passed')
            recordGateWaitState(entry, head, undefined, nowMs);
          else if (entry.gateWait?.head === head) delete entry.gateWait;
          entry.proof.pending = pending;
          save();
          if (gate.state !== 'passed') {
            const faultReason =
              gate.waiting === 'fault' && isQueueGateFaultReason(gate.reason)
                ? `: ${gate.reason}`
                : '';
            const detail =
              gate.state === 'pending' && gate.waiting
                ? ` (${gate.waiting}${faultReason})`
                : '';
            out(
              `auto-queue: #${number} at ${head}: queue gate ${gate.state}${detail}`,
            );
          }
          if (
            gate.state === 'failed' &&
            !entry.gateFailures?.includes(head) &&
            deps.notify?.(
              ownerOf(candidate.body) ?? null,
              gateFailureNotice(number, head, gate.runs),
            )
          ) {
            entry.gateFailures = [...(entry.gateFailures ?? []), head];
            save();
          }
        } catch (error) {
          entry.proof.pending = true;
          recordGateWaitState(entry, head, 'fault', nowMs);
          save();
          failedGate(
            `#${number} at ${head}: could not run the queue gate`,
            error,
          );
        }
      }
    }
    for (const candidate of unblocked) {
      const { number, headRefOid: head } = candidate;
      const check = checks.get(number);
      if (
        !check?.gatePassed ||
        check.head !== head ||
        check.mergeable !== 'MERGEABLE'
      )
        continue;
      const partial = closesPartialOf(candidate);
      if (partial === 'unreadable') {
        out(
          `auto-queue: #${number} at ${head}: not queued: could not read the issues it closes on landing; will retry`,
        );
        continue;
      }
      if (partial) {
        const entry = (entries[number] ??= {});
        if (!entry.closingNotices?.includes(head)) {
          const reason = closesPartialReason(partial);
          out(`auto-queue: #${number} at ${head}: not queued: ${reason}`);
          if (
            !write ||
            deps.notify?.(
              ownerOf(candidate.body) ?? null,
              `#${number} at ${head} is not queued: ${reason}`,
            ) !== false
          ) {
            if (write) {
              entry.closingNotices = [...(entry.closingNotices ?? []), head];
              save();
            }
          }
        }
        continue;
      }
      const recheckOf = () => ({
        ...recheck!,
        lead: (message: string) => deps.notify?.(null, message) === true,
        tell: (message: string) =>
          deps.notify?.(ownerOf(candidate.body) ?? null, message) === true,
      });
      const recheckPull = {
        number,
        head,
        branch: candidate.headRefName,
        base: candidate.baseRefName ?? '',
        labels: candidate.labels,
      };
      try {
        const checked = preQueueChecks(
          run,
          candidate,
          (branchCounts.get(candidate.headRefName) ?? 0) > 1,
          movedSources && recheckPull.base === PRODUCT.base ? settings : null,
        );
        if (
          !checked ||
          (!movedSources && checked.result !== 'green') ||
          checked.running
        ) {
          // Observe failures and deadlines only. A label request or a reopen
          // must go through the admission guards below.
          if (recheck && !landingsUnread)
            recheckHold(
              { ...recheckOf(), observeOnly: true },
              recheckPull,
              checked,
            );
          continue;
        }
        const checkedSince = checked.since;
        const comments = issueComments(run, number);
        if (!comments) throw new Error('could not read comments');
        const trusted = comments.filter(
          ({ author }) => author === PRODUCT.owner,
        );
        const g5 = reviewFacts(number, trusted);
        const since = trusted.reduce((earliest, comment) => {
          const when = Date.parse(comment.at);
          const review = reviewFacts(number, [comment]);
          return Number.isFinite(when) &&
            (review.g5Head === head || review.g6Head === head)
            ? Math.min(earliest, when)
            : earliest;
        }, checkedSince);
        const previousRequest = trusted.some(
          ({ body, at }) =>
            Date.parse(at) >= since &&
            Boolean(queueEngine.parseCommand?.(body)),
        );
        if (previousRequest) {
          const entry = (entries[number] ??= {});
          entry.attempted = [...(entry.attempted ?? []), head];
          if (entry.gateWait?.head === head) delete entry.gateWait;
          save();
          continue;
        }
        // An approval that lists fold-in items holds its exact head until a
        // newer head or the lead's release (fold-in-hold.ts).
        const foldIns = pendingFoldIns(
          reviewsOnHead(
            number,
            head,
            PRODUCT.owner,
            comments.map(({ body, author, at }, index) => ({
              body,
              author,
              createdAt: at,
              id: index + 1,
            })),
          ),
          head,
        );
        if (foldIns.length) {
          const entry = (entries[number] ??= {});
          if (!entry.foldInNotices?.includes(head)) {
            out(
              `auto-queue: #${number} at ${head}: not queued: ${foldInReason(foldIns)}`,
            );
            if (
              write &&
              deps.notify?.(
                ownerOf(candidate.body) ?? null,
                foldInNotice(number, head, foldIns),
              ) !== false
            ) {
              entry.foldInNotices = [...(entry.foldInNotices ?? []), head];
              save();
            }
          }
          continue;
        }

        const pull = readQueuePull(run, number);
        if (
          !matches(pull, number, head, candidate.baseRefName ?? '') ||
          !allowedByDequeue(number, head, pull.labels!)
        )
          continue;
        const moved = baseChangedAfterEvidence(run, number, head, comments);
        if (moved) {
          out(`auto-queue: #${number} at ${head}: not queued: ${moved}`);
          if (write) {
            (entries[number] ??= {}).baseMoved = head;
            save();
          }
          continue;
        }
        if (pull.draft === true) {
          // Notes can get a green gate without a G5 verdict, and an earlier
          // head's carried verdict cannot authorize promotion of a draft.
          if (
            g5.g5Head !== head ||
            g5.g5Verdict !== 'APPROVE' ||
            check.reviewCarry?.g5
          )
            continue;
        } else if (pull.draft !== false) {
          continue;
        }

        // Last, since asking the checks again costs a run.
        const held =
          refreshQueueHold(paths.root, number, head) ??
          (landingsUnread && recheckPull.base === PRODUCT.base
            ? 'could not read the landings on the base for its re-check; will retry'
            : recheck
              ? recheckHold(recheckOf(), recheckPull, checked)
              : null);
        if (held) {
          out(`auto-queue: #${number} at ${head}: not queued: ${held}`);
          continue;
        }
        if (checked.result !== 'green') continue;
        if (!write) {
          out(
            `auto-queue: #${number} at ${head}: would ${queueGate ? 'run the queue gate, then ' : ''}${pull.draft ? 'mark ready and ' : ''}request queue entry`,
          );
          continue;
        }
        if (queueGate && gates.get(number)?.state !== 'passed') continue;
        if (pull.draft && !markReady(run, pull, number, head))
          throw new Error('could not confirm ready on approved head');
        const id = submitQueueCommand(
          { paths, run },
          number,
          head,
          'queue',
          undefined,
          {
            reserve: (fresh) => {
              if (
                !matches(fresh, number, head, candidate.baseRefName ?? '') ||
                !allowedByDequeue(number, head, fresh.labels!)
              )
                return false;
              const entry = (entries[number] ??= {});
              entry.attempted = [...(entry.attempted ?? []), head];
              save();
              return true;
            },
          },
        );
        if (id === null) continue;
        out(
          `auto-queue: #${number} at ${head}: requested queue entry (comment ${id})`,
        );
        const entry = entries[number];
        const excluded =
          entry?.gateWait?.head === head ? entry.gateWait.excluded : [];
        const capacity =
          entry?.gateWait?.head === head ? (entry.gateWait.capacity ?? []) : [];
        if (
          queueGate &&
          entry &&
          entry.heldHead !== head &&
          !entry.gateFailures?.includes(head)
        ) {
          // The last approval: the latest verdict on this head, or, for a
          // carried approval, when Review gates was first seen passing.
          const verdicts = trusted
            .filter((comment) => {
              const review = reviewFacts(number, [comment]);
              return review.g5Head === head || review.g6Head === head;
            })
            .map(({ at }) => Date.parse(at))
            .filter(Number.isFinite);
          const since = verdicts.length
            ? Math.max(...verdicts)
            : Date.parse(entry.approved?.at ?? '');
          if (Number.isFinite(since))
            recordQueueWait(paths, {
              at: now.toISOString(),
              number,
              head,
              minutes: minutesSince(since, now),
              approvedAt: since,
              ...(excluded.length ? { excluded } : {}),
              ...(capacity.length ? { capacity } : {}),
            });
        }
        if (entry?.gateWait?.head === head) {
          delete entry.gateWait;
          save();
        }
      } catch {
        ok = false;
        out(
          `auto-queue: #${number} at ${head}: could not confirm queue progress`,
        );
      }
    }
    if (queueGate && write) {
      const pending = unblocked.flatMap(({ number, headRefOid: head }) => {
        const entry = entries[number];
        const wait = entry?.gateWait;
        if (
          wait?.head !== head ||
          !wait.kind ||
          entry?.attempted?.includes(head)
        )
          return [];
        const since =
          entry.approved?.head === head &&
          entry.heldHead !== head &&
          !entry.gateFailures?.includes(head)
            ? Date.parse(entry.approved.at)
            : undefined;
        const reason =
          wait.kind === 'fault' && isQueueGateFaultReason(wait.reason)
            ? wait.reason
            : undefined;
        return [
          {
            number,
            head,
            since: Number.isFinite(since) ? since : undefined,
            ...(wait.excluded.length ? { excluded: wait.excluded } : {}),
            ...(wait.capacity?.length ? { capacity: wait.capacity } : {}),
            ...(reason ? { reason } : {}),
          },
        ];
      });
      judgeQueueWait(paths, pending, now);
    }
    // Stops run also while the gate is off, so their failures count too, and
    // an alert the lead has not had is sent again.
    if (deps.gate && write) {
      judgeQueueGateFailures(paths, gateFailure);
      const sent = sendQueueGateAlerts(paths, (message) => {
        out(`auto-queue: ${message}`);
        return !!deps.notify?.(null, message);
      });
      if (!sent) ok = false;
    }
    return ok;
  } catch {
    out('auto-queue: could not read GitHub or update queue state');
    return false;
  }
}
