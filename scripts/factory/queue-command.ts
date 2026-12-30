import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { baseChangedAfterEvidence } from './base-change.ts';
import {
  observeLandings,
  readRecheckState,
  recheckHold,
  rechecks,
} from './base-recheck.ts';
import { batchRollups, rateProblem } from './github-reads.ts';
import { closesPartial, closesPartialReason } from './closing-keywords.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { landingOwner } from './mergify-landed.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import type { QueueNotify } from './mergify-notice.ts';
import { preQueueChecks } from './pr-check-notices.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { CHECK_REQUEST, isLandingBase, ownerOf, PRODUCT } from './project.ts';
import {
  gateRunLinks,
  isQueueGateFaultReason,
  type QueueGate,
} from './queue-gate.ts';
import { json, type Runner } from './runner.ts';
import { refreshQueueHold } from './workflow-refresh-state.ts';

export const isQueueCommand = (body: string) => {
  const verb = productQueueEngine().parseCommand?.(body);
  return verb === 'queue' || verb === 'requeue';
};
const ACK_MS = 5 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

type Command = 'queue' | 'requeue';

interface Request {
  number: number;
  head: string;
  command: Command;
  id: number;
  at: number;
  automatic?: { owner: string | null };
  retry?: { posted: boolean; owner: string | null; told: string[] };
}

export interface QueuePull {
  mergeable?: boolean | null;
  node_id?: string;
  number?: number;
  draft?: boolean;
  state?: string;
  body?: string | null;
  labels?: { name: string }[];
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  base?: { ref?: string };
}

interface QueueDeps {
  paths: Paths;
  run: Runner;
}

const commentsPath = (number: number) =>
  `repos/${PRODUCT.repo}/issues/${number}/comments`;

const commentPath = (id: number) =>
  `repos/${PRODUCT.repo}/issues/comments/${id}`;

function readRequests(file: string): Request[] {
  const rows = JSON.parse(readFileSync(file, 'utf8')) as Request[];
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (row) =>
        positiveId(row?.number) &&
        positiveId(row.id) &&
        typeof row.head === 'string' &&
        SHA.test(row.head) &&
        Number.isFinite(row.at) &&
        Number.isFinite(new Date(row.at).getTime()) &&
        (row.command === 'queue' || row.command === 'requeue') &&
        (row.automatic === undefined ||
          (row.automatic !== null &&
            (row.automatic.owner === null ||
              (typeof row.automatic.owner === 'string' &&
                SESSION.test(row.automatic.owner))))) &&
        (row.retry === undefined ||
          (typeof row.retry?.posted === 'boolean' &&
            (row.retry.owner === null || typeof row.retry.owner === 'string') &&
            Array.isArray(row.retry.told))),
    )
  )
    throw new Error('invalid queue request state');
  return rows;
}

/** Read under queue-commands.lock before reserving a workflow refresh close. */
export function hasPendingQueueCommand(
  root: string,
  number: number,
  head: string,
  options?: { since?: number; commands?: readonly Command[] },
) {
  const file = join(root, 'queue-commands.json');
  return (
    existsSync(file) &&
    readRequests(file).some(
      (row) =>
        row.number === number &&
        row.head === head &&
        (options?.commands?.includes(row.command) ||
          (options?.since !== undefined
            ? row.at >= options.since
            : options?.commands === undefined)),
    )
  );
}

const REQUESTED_FILE = 'queue-requested.json';
/** How long a posted queue command keeps its head counted as queued. */
const REQUESTED_MS = 48 * 60 * 60_000;

type Requested = Record<string, { head: string; at: number }>;

function readRequested(root: string): Requested {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(root, REQUESTED_FILE), 'utf8'),
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const rows: Requested = {};
    for (const [number, row] of Object.entries(value))
      if (
        /^[1-9]\d{0,6}$/.test(number) &&
        typeof row?.head === 'string' &&
        SHA.test(row.head) &&
        Number.isFinite(row.at)
      )
        rows[number] = { head: row.head, at: row.at };
    return rows;
  } catch {
    return {};
  }
}

/**
 * Keep the latest posted queue command of each pull request after the
 * acknowledgement watch drops it: Mergify can wait on checks for hours before
 * it labels the pull request `queued`, and the workflow refresh must not close
 * it meanwhile (issue 505).
 */
function recordQueueRequested(
  file: string,
  number: number,
  head: string,
  at: number,
) {
  const root = dirname(file);
  const rows = readRequested(root);
  for (const [key, row] of Object.entries(rows))
    if (at - row.at > REQUESTED_MS) delete rows[key];
  rows[String(number)] = { head, at };
  saveRequests(join(root, REQUESTED_FILE), rows);
}

/**
 * Whether the factory asked Mergify to queue this exact head, still pending
 * or acknowledged within 48 hours. The caller rules out a dequeue.
 */
export function queueRequested(
  root: string,
  number: number,
  head: string,
  now: number,
) {
  if (hasPendingQueueCommand(root, number, head)) return true;
  const row = readRequested(root)[String(number)];
  return row?.head === head && now - row.at <= REQUESTED_MS;
}

/** When the factory asked Mergify to queue this exact head, within 48 hours. */
export function queueRequestedAt(
  root: string,
  number: number,
  head: string,
  now: number,
): number | undefined {
  const row = readRequested(root)[String(number)];
  return row?.head === head && now - row.at <= REQUESTED_MS
    ? row.at
    : undefined;
}

function saveRequests(file: string, rows: Request[] | Requested) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(rows), { mode: 0o600 });
  renameSync(temp, file);
}

export function readQueuePull(run: Runner, number: number): QueuePull {
  return json<QueuePull>(run, 'gh', [
    'api',
    `repos/${PRODUCT.repo}/pulls/${number}`,
  ]);
}

/**
 * The head to queue, when the pull request may be queued: open, ready, on a
 * landing base (the product's base or a release branch) and, when `base` is
 * given, still on the base an earlier read saw.
 */
function eligibleHead(
  pull: QueuePull,
  number: number,
  base?: string,
): string | undefined {
  const head = pull.head?.sha;
  if (
    pull.number === number &&
    pull.state === 'open' &&
    pull.draft === false &&
    isLandingBase(pull.base?.ref) &&
    (base === undefined || pull.base.ref === base) &&
    pull.head?.repo?.full_name === PRODUCT.repo &&
    typeof head === 'string' &&
    SHA.test(head) &&
    Array.isArray(pull.labels) &&
    !pull.labels.some(({ name }) => name === 'hold' || name === 'queued')
  )
    return head;
}

function postComment(run: Runner, number: number, body: string) {
  return json<{ id?: unknown; created_at?: string }>(run, 'gh', [
    'api',
    '--method',
    'POST',
    commentsPath(number),
    '-f',
    `body=${body}`,
  ]);
}

interface AutomaticRequest {
  /** Reserve this head durably before the write. False declines the request. */
  reserve: (pull: QueuePull) => boolean;
  /** Notify the owning builder session when Mergify acknowledges; defaults to true. */
  notifyOwner?: boolean;
  /** Allow an automatic requeue to supersede an older pre-dequeue `queue` row. */
  supersedeQueueBefore?: number;
  /** Recovery has its own durable failure notice. Never resend an ambiguous write. */
  once?: boolean;
}

// The red hook has already checked the member and head. It needs the
// command lock for its reservation and the ordinary acknowledgement receipt.
interface CheckedRetry {
  reserveCheckedHead: () => boolean;
}

export function submitQueueCommand(
  deps: QueueDeps,
  number: number,
  head: string,
  command: Command,
  reason?: string,
): number;
export function submitQueueCommand(
  deps: QueueDeps,
  number: number,
  head: string,
  command: Command,
  reason: string | undefined,
  automatic: AutomaticRequest | CheckedRetry,
): number | null;
/** Callers that already checked the pull request supply the head they verified. */
export function submitQueueCommand(
  { paths, run }: QueueDeps,
  number: number,
  head: string,
  command: Command,
  reason?: string,
  automatic?: AutomaticRequest | CheckedRetry,
): number | null {
  if (!positiveId(number) || !SHA.test(head))
    throw new Error('invalid pull request number or head');
  ensureRoot(paths);
  return withLock(join(paths.root, 'queue-commands.lock'), () => {
    const hold = refreshQueueHold(paths.root, number, head);
    if (hold) {
      if (automatic) return null;
      throw new Error(hold);
    }
    const file = join(paths.root, 'queue-commands.json');
    const rows = existsSync(file) ? readRequests(file) : [];
    let auto: Request['automatic'];
    if (automatic && 'reserveCheckedHead' in automatic) {
      if (
        command !== 'queue' ||
        reason ||
        rows.some((row) => row.number === number && row.head === head) ||
        !automatic.reserveCheckedHead()
      )
        return null;
    } else if (automatic) {
      const blocking = rows.some(
        (row) =>
          row.number === number &&
          row.head === head &&
          !(
            command === 'requeue' &&
            automatic.supersedeQueueBefore !== undefined &&
            (row.command === 'queue' || automatic.once) &&
            row.at < automatic.supersedeQueueBefore
          ),
      );
      if (blocking) return null;
      const pull = readQueuePull(run, number);
      if (eligibleHead(pull, number) !== head || !automatic.reserve(pull))
        return null;
      if (automatic.once) auto = { owner: null };
      else if (automatic.notifyOwner !== false) {
        const owner = ownerOf(pull.body);
        auto = { owner: owner && SESSION.test(owner) ? owner : null };
      }
    } else if (command === 'queue' && !reason) {
      const posted = rows.find(
        (row) => row.number === number && row.head === head && row.automatic,
      );
      if (posted) return posted.id;
    }
    if (reason) postComment(run, number, reason);
    const engine = productQueueEngine(run);
    const pullRef = { repo: PRODUCT.repo, number, head };
    const submitted =
      command === 'requeue' && engine.requeue
        ? engine.requeue(pullRef)
        : engine.admit(pullRef, head);
    if (submitted.kind !== 'queued')
      throw new Error(
        submitted.kind === 'failed'
          ? submitted.error
          : 'GitHub did not return a queue comment receipt',
      );
    const at = Date.parse(submitted.createdAt ?? '');
    if (!positiveId(submitted.commentId) || !Number.isFinite(at))
      throw new Error('GitHub did not return a queue comment receipt');
    // A newer operator request on this PR supersedes an earlier one, but any
    // notice owed for a retry that already happened still needs to go out.
    saveRequests(file, [
      ...rows.filter((row) => row.number !== number || row.retry),
      {
        number,
        head,
        command,
        id: submitted.commentId,
        at,
        ...(auto ? { automatic: auto } : {}),
      },
    ]);
    recordQueueRequested(file, number, head, at);
    return submitted.commentId;
  });
}

export function queueCommand(
  command: Command,
  args: string[],
  deps: QueueDeps & {
    out: (line: string) => void;
    err: (line: string) => void;
    /** The project's queue gate; absent for a project without one. */
    gate?: QueueGate;
    /** The project's requested checks; `CHECK_REQUEST` when absent. */
    checkRequest?: CheckRequestSettings | null;
    now?: Date;
  },
): number {
  const [raw, flag, reason] = args;
  const number = Number(raw);
  if (
    !raw ||
    !/^[1-9]\d*$/.test(raw) ||
    !positiveId(number) ||
    (args.length !== 1 &&
      (args.length !== 3 ||
        flag !== '--reason' ||
        !reason?.trim() ||
        /@mergify(?:io)?\b/i.test(reason)))
  ) {
    deps.err(`usage: crewmill ${command} <pr> [--reason <text>]`);
    return 2;
  }
  try {
    const pull = readQueuePull(deps.run, number);
    const head = eligibleHead(pull, number);
    if (!head) {
      deps.err(
        `#${number} is not an open, ready, unheld pull request into ${PRODUCT.base} or a release branch from this repository outside the queue.`,
      );
      return 1;
    }
    const hold = refreshQueueHold(deps.paths.root, number, head);
    if (hold) {
      deps.err(hold);
      return 1;
    }
    // GitHub would close a Part-of issue when this head lands (issue 505).
    const closing = batchRollups(deps.run, [number], {
      includeContexts: false,
    }).get(number);
    if (!closing || closing.head !== head || !closing.closingIssues) {
      deps.err(
        `#${number}: could not read the issues it closes on landing, so nothing was posted.`,
      );
      return 1;
    }
    const partial = closesPartial(pull.body, closing.closingIssues);
    if (partial.length) {
      deps.err(
        `#${number} at ${head} is not queued: ${closesPartialReason(partial)}`,
      );
      return 1;
    }
    const moved = baseChangedAfterEvidence(deps.run, number, head);
    if (moved) {
      deps.err(`#${number} is not queued: ${moved}.`);
      return 1;
    }
    // A landing that moved source files since its checks passed on this
    // head sends it back to them (base-recheck.ts), as the automatic pass does.
    const settings =
      deps.checkRequest === undefined ? CHECK_REQUEST : deps.checkRequest;
    if (rechecks(settings)) {
      const now = deps.now ?? new Date();
      observeLandings({
        root: deps.paths.root,
        run: deps.run,
        settings,
        now,
        out: deps.out,
      });
      const branch = pull.head?.ref ?? '';
      // A run with no pull request on it counts for each of its branch's.
      const branchPulls = json<unknown[]>(deps.run, 'gh', [
        'api',
        `repos/${PRODUCT.repo}/pulls?state=open&head=${encodeURIComponent(`${PRODUCT.owner}:${branch}`)}&per_page=2`,
      ]);
      if (!Array.isArray(branchPulls))
        throw new Error('unreadable pull requests of the branch');
      const held = recheckHold(
        {
          root: deps.paths.root,
          run: deps.run,
          settings,
          now,
          write: true,
          out: deps.out,
        },
        {
          number,
          head,
          branch,
          base: pull.base?.ref ?? '',
          labels: pull.labels,
        },
        preQueueChecks(
          deps.run,
          { number, headRefOid: head, headRefName: branch },
          branchPulls.length > 1,
          readRecheckState(deps.paths.root).moved &&
            pull.base?.ref === PRODUCT.base
            ? settings
            : null,
        ),
      );
      if (held) {
        deps.err(
          `#${number} at ${head} is not queued: ${held}. ${
            command === 'queue'
              ? 'The factory queues it once they pass.'
              : 'Run requeue again once they pass.'
          }`,
        );
        return 1;
      }
    }
    if (deps.gate) {
      let gate;
      try {
        gate = deps.gate(
          number,
          head,
          pull.head!.ref!,
          false,
          pull.base?.ref ?? PRODUCT.base,
        );
      } catch (error) {
        deps.err(
          `#${number}: the queue gate could not run, so nothing was posted: ${(error as Error).message}`,
        );
        return 1;
      }
      if (gate.state !== 'passed') {
        const next =
          command === 'queue'
            ? 'The factory queues it once the head is approved and the gate passes.'
            : 'Run requeue again once the gate passes.';
        const why =
          gate.waiting === 'capacity'
            ? ' (waiting on capacity)'
            : gate.waiting === 'running'
              ? ' (running proofs)'
              : gate.waiting === 'fault'
                ? isQueueGateFaultReason(gate.reason)
                  ? ` (gate fault: ${gate.reason})`
                  : ' (gate fault)'
                : '';
        deps.err(
          gate.state === 'pending'
            ? `#${number}: the queue gate has not passed ${head} yet${why}. ${next}`
            : `#${number}: the queue gate failed for ${head}. ${gateRunLinks(gate.runs)}`.trim(),
        );
        return 1;
      }
      // The gate takes a while: a push since then has not been through it.
      if (
        eligibleHead(
          readQueuePull(deps.run, number),
          number,
          pull.base?.ref,
        ) !== head
      ) {
        deps.err(
          `#${number} changed while the queue gate ran; nothing was posted.`,
        );
        return 1;
      }
    }
    const id = submitQueueCommand(deps, number, head, command, reason);
    deps.out(
      `Posted ${command} for #${number}: https://github.com/${PRODUCT.repo}/pull/${number}#issuecomment-${id}`,
    );
    return 0;
  } catch {
    deps.err(
      `Could not confirm ${command} for #${number}. Check the pull request before resubmitting.`,
    );
    return 1;
  }
}

function acknowledged(run: Runner, request: Request): boolean {
  // Mergify acknowledges receipt with a thumbs-up on the command itself,
  // even when its queue conditions will keep the PR waiting.
  const pages = json<{ user?: { login?: string }; content?: string }[][]>(
    run,
    'gh',
    [
      'api',
      `${commentPath(request.id)}/reactions?content=%2B1&per_page=100`,
      '--paginate',
      '--slurp',
    ],
  );
  const bot = productQueueEngine(run).bot;
  if (!bot) return false;
  return pages
    .flat()
    .some(
      (reaction) => reaction.user?.login === bot && reaction.content === '+1',
    );
}

interface Comment {
  id?: number;
  body?: string | null;
  user?: { login?: string };
}

/** The bot can also acknowledge a command from a status or refusal comment. */
function queueReply(
  run: Runner,
  request: Request,
): 'acknowledged' | 'superseded' | 'unanswered' {
  const engine = productQueueEngine(run);
  const since = new Date(request.at - 1_000).toISOString();
  const pages = json<Comment[][]>(run, 'gh', [
    'api',
    `${commentsPath(request.number)}?since=${since}&per_page=100`,
    '--paginate',
    '--slurp',
  ]);
  const comments = pages.flat();
  const original = comments.find(({ id }) => id === request.id);
  const login = original?.user?.login;
  if (
    !login ||
    typeof original.body !== 'string' ||
    original.body.trim() !== original.body ||
    engine.parseCommand?.(original.body) !== request.command
  )
    return 'superseded';
  // Require the whole comment ID, rather than a prefix of a different ID.
  const link = `https://github.com/${PRODUCT.repo}/pull/${request.number}#issuecomment-${request.id}`;
  const replied = comments.some((comment) => {
    if (Boolean(engine.bot) && comment.user?.login === engine.bot) {
      const body = comment.body ?? '';
      const index = body.indexOf(link);
      if (index >= 0 && !/\d/.test(body.charAt(index + link.length)))
        return true;
    }
    return false;
  });
  const overridden = comments.some(
    (comment) =>
      comment.user?.login === login &&
      positiveId(comment.id) &&
      comment.id > request.id &&
      Boolean(engine.parseCommand?.(comment.body ?? '')),
  );
  if (overridden) return 'superseded';
  return replied || acknowledged(run, request) ? 'acknowledged' : 'unanswered';
}

interface WatchDeps extends QueueDeps {
  now: Date;
  write: boolean;
  /** The role of a pull request's owner session (sessionOwner in mergify-landed.ts). */
  owner: (number: number, pull: object) => string | null;
  notify: QueueNotify;
  notifyBuilder?: (owner: string, message: string) => boolean | 'absent';
  out: (line: string) => void;
}

/** Check only commands submitted through the CLI or the factory's queue writers. */
export function watchQueueCommands(deps: WatchDeps): boolean {
  const { paths, run, now, out } = deps;
  const file = join(paths.root, 'queue-commands.json');
  const due = (row: Request) => now.getTime() - row.at >= ACK_MS;
  if (
    !deps.write ||
    !existsSync(file) ||
    existsSync(join(paths.root, 'mergify-landed.off'))
  )
    return true;
  try {
    return withLock(join(paths.root, 'queue-commands.lock'), () => {
      let rows = readRequests(file);
      const save = () => saveRequests(file, rows);
      const finish = (id: number) => {
        rows = rows.filter((row) => row.id !== id);
        save();
      };
      const pending = rows.filter((row) => row.automatic || due(row));
      if (pending.some((row) => !row.retry) && rateProblem(run)) return true;
      let ok = true;
      for (const row of pending) {
        const { id, number, command } = row;
        try {
          if (row.automatic) {
            const pull = readQueuePull(run, number);
            if (
              pull.state !== 'open' ||
              pull.head?.sha !== row.head ||
              !row.automatic.owner ||
              ownerOf(pull.body) !== row.automatic.owner
            ) {
              finish(id);
              continue;
            }
            const queued = pull.labels?.some(({ name }) => name === 'queued');
            if (!queued && !due(row)) continue;
            const reply = queued ? 'acknowledged' : queueReply(run, row);
            if (reply === 'superseded') {
              finish(id);
              continue;
            }
            const status = queued
              ? 'Mergify queued'
              : reply === 'acknowledged'
                ? 'Mergify acknowledged the factory queue request for'
                : 'Mergify did not acknowledge the factory queue request for';
            const message = `${status} ${PRODUCT.repo}#${number} at ${row.head}. https://github.com/${PRODUCT.repo}/pull/${number}#issuecomment-${id}`;
            const sent = deps.notifyBuilder?.(row.automatic.owner, message);
            if (sent === true || sent === 'absent') finish(id);
            else ok = false;
            continue;
          }
          if (!row.retry) {
            if (queueReply(run, row) !== 'unanswered') {
              finish(id);
              continue;
            }
            const pull = readQueuePull(run, number);
            if (eligibleHead(pull, number) !== row.head) {
              finish(id);
              continue;
            }
            // Reserve before GitHub sees the retry. A lost response may still
            // mean the write happened, so a later watch only sends the notice.
            row.retry = {
              posted: false,
              owner: landingOwner(pull, deps.owner(number, pull)),
              told: [],
            };
            save();
            try {
              const engine = productQueueEngine(run);
              const pullRef = { repo: PRODUCT.repo, number, head: row.head };
              const retried =
                command === 'requeue' && engine.requeue
                  ? engine.requeue(pullRef)
                  : engine.admit(pullRef, row.head);
              if (retried.kind !== 'queued') throw new Error('retry failed');
              row.retry.posted = true;
              save();
            } catch {
              ok = false;
            }
          }
          const retry = row.retry;
          const result = retry.posted
            ? 'The factory posted one standalone retry.'
            : 'GitHub did not confirm the factory’s one retry. Check the pull request before resubmitting.';
          const message = `Mergify did not acknowledge ${command} on ${PRODUCT.repo}#${number} within five minutes (comment ${id}). ${result}`;
          for (const role of [retry.owner, 'lead']) {
            if (!role || retry.told.includes(role)) continue;
            const sent = deps.notify(role, message);
            if (sent === true || (sent === 'absent' && role !== 'lead')) {
              retry.told.push(role);
              save();
            } else {
              ok = false;
            }
          }
          out(message);
          if (
            retry.told.includes('lead') &&
            (!retry.owner || retry.told.includes(retry.owner))
          )
            finish(id);
        } catch {
          out(
            `Could not check the queue command on #${number} (comment ${id}).`,
          );
          ok = false;
        }
      }
      return ok;
    });
  } catch {
    out('Could not read or update the queue command watch state.');
    return false;
  }
}
