// The task check-in's diagnosis (issue 3, rule 6): what a session's pull
// requests wait on when it has not answered its elapsed-time check-in, read
// from facts the factory already keeps (pr-mover.json, written by the watch
// tick's mover pass) and the heads' CI runs (runner-pools.ts), so the
// session is woken with its next step, or the lead gets one line that says
// why instead of a list to look into.
import {
  contractFailures,
  contractHome,
  readContracts,
  type Contracts,
} from './contract-notices.ts';
import type { Paths } from './log.ts';
import {
  readMoverFile,
  type MoverRecord,
  type MoverState,
} from './pr-mover.ts';
import { FACTORY, PRODUCT } from './project.ts';
import {
  headPoolWaits,
  poolWaitText,
  type PoolLimits,
  type PoolWait,
} from './runner-pools.ts';
import type { Runner } from './runner.ts';
import {
  backstopHeadKey,
  elapsedTime,
  readTaskCosts,
  type BackstopPool,
} from './task-runner.ts';

/** At most this many of a session's pull requests have their runs read. */
export const DIAGNOSED_PULLS = 3;

/** The part of an open pull request the diagnosis reads. */
export interface DiagnosedPull {
  repo: string;
  number: number;
  head: string | null;
  draft: boolean;
}

/** What the factory knows of one pull request's current head. */
export interface PullDiagnosis {
  pull: DiagnosedPull;
  /** The mover's record of this very head (product pull requests only). */
  mover?: Pick<MoverRecord, 'state' | 'since' | 'owner'>;
  /** The longest capacity wait of the head's jobs, when one is past its pool's limit. */
  pool?: PoolWait;
  /** The contract suites that failed on this head (factory pull requests, contract-notices.ts). */
  contractRed?: string[];
}

/** The next step a mover state asks of the pull request's owner, or null when it is not the owner's. */
export function ownerStep(state: MoverState): string | null {
  switch (state) {
    case 'draft-red':
      return 'its checks are red on this head: fix them and push';
    case 'changes':
      return 'a gate asked for changes on this head: answer the verdict';
    case 'review-blocked':
      return 'its owed review cannot be asked: complete the Self-check in its body';
    case 'approved-dirty':
      return `it is approved but conflicts with ${PRODUCT.base}: merge ${PRODUCT.base} and push`;
    case 'approved-waiting':
      return 'it is approved and green: take your landing step';
    case 'working':
      return 'nothing is due from the factory: push your next change, or record what you wait for in the handover';
    default:
      // held, queued, in-review and review-owed are the lead's, the queue's,
      // a gate's or the factory's.
      return null;
  }
}

/** The next step a red contract run asks of a factory pull request's owner. */
export const contractStep = (contexts: readonly string[]) =>
  `its contract runs failed on this head (${contexts.join(', ')}): read the log the contract notice named, fix the cause and push`;

const ref = (pull: DiagnosedPull) =>
  `${pull.repo === FACTORY.repo ? 'factory ' : ''}#${pull.number}`;

/**
 * The pull requests' facts: each head's mover record, and, for at most
 * DIAGNOSED_PULLS of them, its longest capacity wait. A read that fails
 * leaves that fact out, never the line.
 */
export function diagnosePulls(
  deps: {
    paths: Paths;
    run: Runner;
    limits: PoolLimits;
    /** False reads no runs: the mover's local record and `known` only. */
    readRuns?: boolean;
    /** The waits an earlier read found, by `<repo>#<number>`, used when no runs are read. */
    known?: Readonly<Record<string, BackstopPool>>;
    /** The contract results (default: the factory project's home on this installation). */
    contracts?: Contracts | null;
  },
  pulls: readonly DiagnosedPull[],
  now: Date,
): PullDiagnosis[] {
  let mover: ReturnType<typeof readMoverFile>['file'] | undefined;
  try {
    mover = readMoverFile(deps.paths).file;
  } catch {
    // No mover state is a missing fact, not a failed check-in.
  }
  let contracts: Contracts | null = null;
  try {
    contracts =
      deps.contracts === undefined
        ? readContracts(contractHome(deps.paths))
        : deps.contracts;
  } catch {
    // No contract state is a missing fact too.
  }
  return pulls.map((pull, index) => {
    const found: PullDiagnosis = { pull };
    // A red contract run on the current head is the owner's to fix, not a
    // wait (issue 190).
    const red =
      contracts && pull.repo === FACTORY.repo && pull.head
        ? contractFailures(contracts.state, pull.number, pull.head)
        : [];
    if (red.length) found.contractRed = red.map(({ context }) => context);
    const record =
      pull.repo === PRODUCT.repo ? mover?.prs[String(pull.number)] : undefined;
    if (record && pull.head && record.head === pull.head)
      found.mover = {
        state: record.state,
        since: record.since,
        owner: record.owner,
      };
    const kept = deps.known?.[`${pull.repo}#${pull.number}`];
    // The wait an earlier read found, for this very head, counted to now.
    const keptWait = (): PoolWait | undefined => {
      if (!kept || !pull.head || kept.head !== pull.head) return undefined;
      const waitedMs = now.getTime() - Date.parse(kept.since);
      if (!Number.isFinite(waitedMs) || waitedMs < 0) return undefined;
      return {
        runId: 0,
        jobId: 0,
        job: null,
        labels: kept.labels,
        waitedMs,
        total: kept.total,
        free: kept.free,
        ...(kept.orgUnreadable ? { orgUnreadable: true as const } : {}),
      };
    };
    if (deps.readRuns === false) {
      const wait = keptWait();
      if (wait) found.pool = wait;
    } else if (pull.head && index < DIAGNOSED_PULLS) {
      let waits: PoolWait[] | null;
      try {
        waits = headPoolWaits(deps.run, pull.repo, pull.head, now, deps.limits);
      } catch {
        waits = null;
      }
      // A read that failed keeps what the earlier one found.
      const wait = waits ? waits[0] : keptWait();
      if (wait) found.pool = wait;
    }
    return found;
  });
}

/** "#4007 (draft, head d69d133, draft-red for 43m, waiting 43 min on runner pool ...: 0 of 2 runners free)" */
export function pullText(found: PullDiagnosis, now: Date): string {
  const { pull, mover, pool, contractRed } = found;
  const parts = [pull.draft ? 'draft' : 'ready'];
  if (pull.head) parts.push(`head ${pull.head.slice(0, 7)}`);
  if (contractRed?.length) parts.push('contract-red');
  if (mover) {
    const age = now.getTime() - Date.parse(mover.since);
    parts.push(
      Number.isFinite(age) && age >= 0
        ? `${mover.state} for ${elapsedTime(age)}`
        : mover.state,
    );
  }
  if (pool) parts.push(poolWaitText(pool));
  return `${ref(pull)} (${parts.join(', ')})`;
}

const reply = (session: string) =>
  `In the current section of your handover, add one line starting TASK BACKSTOP ${session} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`;

/**
 * The wake an idle session gets in place of a lead line (rule 6): its
 * pull requests' state and the step each asks of it, then the reply the
 * check-in still waits for.
 */
export function wakeMessage(
  session: string,
  issue: string,
  /** Null when the session's pull requests could not be read. */
  facts: readonly PullDiagnosis[] | null,
  now: Date,
): string {
  if (!facts)
    return `CHECK-IN: your elapsed-time check-in on issue ${issue} has no answer in your handover yet. ${reply(session)}`;
  const steps = facts.slice(0, 5).map((found) => {
    const step =
      (found.mover ? ownerStep(found.mover.state) : null) ??
      (found.contractRed?.length ? contractStep(found.contractRed) : null);
    const pool = found.pool
      ? `; ${poolWaitText(found.pool)}, which is the pool's wait, not yours`
      : '';
    return `${pullText({ pull: found.pull, ...(found.mover ? { mover: found.mover } : {}), ...(found.contractRed ? { contractRed: found.contractRed } : {}) }, now)}${step ? `: ${step}` : ''}${pool}.`;
  });
  const work = facts.length
    ? steps.join(' ')
    : 'You have no open pull request.';
  return `CHECK-IN: your elapsed-time check-in on issue ${issue} has no answer in your handover yet. ${work} ${reply(session)}`;
}

/**
 * The waits a read found, to keep on the check-in record for its retries.
 * Only keys the record's reader accepts (`backstopHeadKey`), at most 20, as
 * `pullHeads` keeps them: one it rejects would void the whole cost book.
 */
export function keptPools(
  facts: readonly PullDiagnosis[],
  now: Date,
): Record<string, BackstopPool> {
  return Object.fromEntries(
    facts
      .flatMap(({ pull, pool }) =>
        pool && pull.head && backstopHeadKey(`${pull.repo}#${pull.number}`)
          ? [
              [
                `${pull.repo}#${pull.number}`,
                {
                  head: pull.head,
                  since: new Date(now.getTime() - pool.waitedMs).toISOString(),
                  labels: pool.labels
                    .slice(0, 20)
                    .map((one) => one.slice(0, 64)),
                  total: pool.total,
                  free: pool.free,
                  ...(pool.orgUnreadable
                    ? { orgUnreadable: true as const }
                    : {}),
                },
              ],
            ]
          : [],
      )
      .slice(0, 20),
  );
}

/**
 * The sessions the check-in found silent (rule 6): woken with no answer
 * after another reply wait, or closed or gone without one. The seat routing
 * treats such an owner as no live one, so its pull request can be handed
 * on; the record goes when the session's task ends.
 */
export function silentSessions(root: string): ReadonlySet<string> {
  return new Set(silentSince(root).keys());
}

/** The same sessions, each with when the check-in found it silent. */
export function silentSince(root: string): ReadonlyMap<string, string> {
  return new Map(
    Object.entries(readTaskCosts(root).backstops ?? {}).flatMap(
      ([id, notice]): [string, string][] =>
        notice.silentAt === undefined ? [] : [[id, notice.silentAt]],
    ),
  );
}
