import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  batchRollups,
  openPullsRest,
  rateProblem,
  type ListedPull,
} from './collectors/github.ts';
import type { Paths } from './log.ts';
import { issueComments, queueSince } from './mergify-landed.ts';
import { greenPreQueueChecksSince } from './pr-check-notices.ts';
import { ownerOf, PRODUCT } from './project.ts';
import {
  gateRunLinks,
  QUEUE_GATE_OFF,
  type QueueGate,
  type QueueGateResult,
} from './queue-gate.ts';
import {
  readQueuePull,
  submitQueueCommand,
  type QueuePull,
} from './queue-command.ts';
import {
  judgeQueueGateFailures,
  judgeQueueWait,
  recordQueueWait,
  sendQueueGateAlerts,
} from './queue-wait.ts';
import { reviewFacts } from './review-facts.ts';
import { finalReviewHeads } from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

const sha = /^[a-f0-9]{40}$/;
const QUEUE_COMMAND = /^@mergify(?:io)? (queue|requeue|dequeue)$/i;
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
}

/** A pass calls the gate no more once its calls have held it this long. */
const GATE_MS_PER_PASS = 180_000;

interface Entry {
  attempted?: string[];
  dequeue?: { event: number; head: string };
  gateDispatches?: string[];
  /** Heads whose queue gate failure the builder has been told of. */
  gateFailures?: string[];
  /** The head the queue gate runs for, so a push or a close stops its runs. */
  proof?: GateHead;
  /** Replaced or closed heads whose runs are still to be stopped. */
  stops?: GateHead[];
  /** When the factory first saw Review gates pass on a head. */
  approved?: { head: string; at: string };
  /** A head held after its approval: its wait says nothing of the gate. */
  heldHead?: string;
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
}

function matchesHead(pull: QueuePull, number: number, head: string): boolean {
  return (
    pull.number === number &&
    pull.state === 'open' &&
    pull.base?.ref === PRODUCT.base &&
    pull.head?.repo?.full_name === PRODUCT.repo &&
    pull.head.sha === head &&
    !!pull.head.ref &&
    !pull.head.ref.startsWith(PRODUCT.mergeQueue.branchPrefix) &&
    Array.isArray(pull.labels)
  );
}

function matches(pull: QueuePull, number: number, head: string): boolean {
  return (
    matchesHead(pull, number, head) &&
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
      Date.parse(at) >= approvedAt && QUEUE_COMMAND.test(body.trim()),
  );
  const action =
    command && QUEUE_COMMAND.exec(command.body.trim())?.[1]?.toLowerCase();
  if (
    action === 'dequeue' ||
    (!action && !candidate.labels.some(({ name }) => name === 'queued'))
  )
    return;
  const fresh = readQueuePull(run, number);
  if (
    !matchesHead(fresh, number, head) ||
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
  const check = batchRollups(run, [number]).get(number);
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

function markReady(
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
      if (entry.proof && entry.proof.head !== current) {
        entry.stops = [...(entry.stops ?? []), entry.proof];
        delete entry.proof;
        save();
      }
      for (const retired of entry.stops ?? []) {
        if (gateMs >= GATE_MS_PER_PASS) return;
        try {
          // A branch forced back to the head wants its runs again.
          if (retired.head !== current)
            callGate(number, retired.head, retired.branch, true);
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
    const candidates = pulls.filter(
      (pull) =>
        Number.isSafeInteger(pull.number) &&
        pull.number > 0 &&
        sha.test(pull.headRefOid) &&
        pull.baseRefName === PRODUCT.base &&
        !pull.foreignHead &&
        !pull.headRefName.startsWith(PRODUCT.mergeQueue.branchPrefix),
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
          !entries[number]?.attempted?.includes(head)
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
    );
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
      if (queueGate && entry.approved?.head === head && withheld(labels)) {
        entry.heldHead = head;
        save();
      }
    }
    if (queueGate && write) {
      const requested = finalReviewHeads(paths, PRODUCT.repo);
      for (const candidate of unblocked) {
        const { number, headRefOid: head, headRefName: branch } = candidate;
        const check = checks.get(number);
        const approved = check?.head === head && check.gatePassed;
        if (!approved && !requested.has(`${number} ${head}`)) continue;
        if (gateMs >= GATE_MS_PER_PASS) break;
        const entry = (entries[number] ??= {});
        if (approved && entry.approved?.head !== head) {
          entry.approved = { head, at: now.toISOString() };
        }
        entry.proof = { head, branch };
        save();
        try {
          const gate = callGate(number, head, branch);
          gates.set(number, gate);
          if (gate.state !== 'passed')
            out(`auto-queue: #${number} at ${head}: queue gate ${gate.state}`);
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
      try {
        const checkedSince = greenPreQueueChecksSince(
          run,
          candidate,
          (branchCounts.get(candidate.headRefName) ?? 0) > 1,
        );
        if (checkedSince === null) continue;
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
            Date.parse(at) >= since && QUEUE_COMMAND.test(body.trim()),
        );
        if (previousRequest) {
          const entry = (entries[number] ??= {});
          entry.attempted = [...(entry.attempted ?? []), head];
          save();
          continue;
        }

        const pull = readQueuePull(run, number);
        if (
          !matches(pull, number, head) ||
          !allowedByDequeue(number, head, pull.labels!)
        )
          continue;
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
                !matches(fresh, number, head) ||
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
            });
        }
      } catch {
        ok = false;
        out(
          `auto-queue: #${number} at ${head}: could not confirm queue progress`,
        );
      }
    }
    if (queueGate && write) {
      const waiting = unblocked.flatMap(({ number, headRefOid: head }) => {
        const entry = entries[number];
        return entry?.approved?.head === head &&
          !entry.attempted?.includes(head) &&
          entry.heldHead !== head &&
          gates.get(number)?.state === 'pending'
          ? [Date.parse(entry.approved.at)]
          : [];
      });
      judgeQueueWait(paths, waiting, now);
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
