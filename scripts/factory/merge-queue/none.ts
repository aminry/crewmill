// The `none` merge-queue engine: today's queue-off path, extracted behind
// MergeQueueEngine. It merges an admitted head directly with
// `--match-head-commit` (retrying on GitHub server errors), updates behind
// branches via `updateFactoryBranch`, and has no queue drafts or queue holds.
import { updateFactoryBranch } from '../factory-branch-update.ts';
import type { Project } from '../project-types.ts';
import type { Runner } from '../runner.ts';
import {
  firstLine,
  noOpRunner,
  plainReason,
  serverError,
  validateEngineTarget,
  type AdmitOptions,
  type AdmitResult,
  type EngineBranchUpdateOptions,
  type MergeQueueEngine,
  type PullRef,
  type QueueNotices,
  type QueueStatus,
} from './engine.ts';

/** A merge GitHub fails with a server error of its own is tried this often in one pass. */
export const MERGE_TRIES = 3;
/** The wait before the second try; each later try waits that much longer again. */
export const MERGE_RETRY_WAIT_MS = 15_000;

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9_[\]-]{1,64}$/;
const short = (sha: string) => (SHA.test(sha) ? sha.slice(0, 8) : 'unknown');
const safeSha = (sha: unknown) =>
  typeof sha === 'string' && SHA.test(sha) ? sha : 'an unknown commit';
const safeLogin = (login: unknown) =>
  typeof login === 'string' && LOGIN.test(login) ? login : 'an unknown login';

/** Blocks the pass, which runs on its own in the tick, for `ms`. */
const sleep = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const noneNotices: QueueNotices = {
  queued: (url, head, base) =>
    `${url} at ${short(head)} is queued to land on ${base}.`,
  dequeued: (url, head, base, reason) =>
    `${url} at ${short(head)} left the merge queue (${reason}). Fix the cause and push, or merge ${base} into the branch and push.`,
  repeated: (message) => `INCIDENT Repeated dequeue: ${message}`,
  ownerless: (message) => `INCIDENT No live PR owner: ${message}`,
  withdrawn: (url, head, why) =>
    `${url} at ${short(head)} was taken out of the merge queue: ${plainReason(why, 'approval no longer holds')}.`,
  unadmitted: (url, head, why) =>
    `INCIDENT ${url} at ${short(head)} was in the merge queue without the factory's admission (${plainReason(why, 'admission rules not met')}).`,
  movedInQueue: (url, admitted, head) =>
    `INCIDENT ${url} was in the merge queue at ${short(head)}, not at ${short(admitted)}, the head the factory admitted.`,
  bypass: (url, sha, base, by) =>
    `INCIDENT ${url} landed on ${base} as ${safeSha(sha)}, merged by ${safeLogin(by)}, outside the factory's admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
  headMoved: (url, admitted, landed) =>
    `INCIDENT ${url} landed at ${short(landed)}, not at ${short(admitted)}, the head the factory admitted. Check what landed.`,
  unanswered: (url) => `The merge queue did not answer for ${url}.`,
  dequeueFailure: () => 'could not dequeue',
  stackDequeueHint:
    'dequeue from the top of that stack and queue them again in order',
  draftWait: (draftNumber) =>
    `your pull request is in the merge queue (draft #${draftNumber}): its page shows the queue state`,
};

export interface NoneEngineOptions {
  repo: string;
  base: string;
  mergeMethod: Project['mergeMethod'];
  requiredChecks: readonly string[];
  project?: Project;
  run?: Runner;
}

export function createNoneEngine(options: NoneEngineOptions): MergeQueueEngine {
  const run = options.run ?? noOpRunner;
  const checks = [...options.requiredChecks];

  return {
    kind: 'none',
    requiresCurrentBase: true,
    enforcesPullRules: true,
    takesForks: false,
    notices: noneNotices,

    admit(
      pull: PullRef,
      head: string,
      admitOptions?: AdmitOptions,
    ): AdmitResult {
      const invalid = validateEngineTarget(options.repo, pull, { head });
      if (invalid) {
        return {
          kind: 'failed',
          error: invalid,
          serverError: false,
          tries: 0,
        };
      }
      const maxTries = admitOptions?.maxTries ?? MERGE_TRIES;
      const retryWaitMs = admitOptions?.retryWaitMs ?? MERGE_RETRY_WAIT_MS;
      const wait = admitOptions?.wait ?? sleep;
      const attempt = () =>
        run('gh', [
          'pr',
          'merge',
          String(pull.number),
          '--repo',
          options.repo,
          `--${options.mergeMethod}`,
          '--match-head-commit',
          head,
        ]);

      let result = attempt();
      let tries = 1;
      while (result.code !== 0 && serverError(result) && tries < maxTries) {
        wait(retryWaitMs * tries);
        const check = admitOptions?.recheck?.();
        if (check?.kind === 'landed') return { kind: 'landed' };
        if (check?.kind === 'moved')
          return { kind: 'moved', reason: check.reason };
        result = attempt();
        tries += 1;
      }
      if (result.code === 0) return { kind: 'landed' };
      return {
        kind: 'failed',
        error: firstLine(result.stderr),
        serverError: serverError(result),
        tries,
      };
    },

    dequeue() {
      return { ok: true };
    },

    status(pull: PullRef): QueueStatus {
      if (pull.merged === true) {
        return {
          kind: 'landed',
          byEngine: false,
          head: pull.head,
          sha: pull.mergeCommitSha,
          mergedBy: pull.mergedBy,
          mergedAt: pull.mergedAt,
        };
      }
      return { kind: 'absent' };
    },

    isDraft() {
      return false;
    },

    requiredChecks() {
      return [...checks];
    },

    freeze(on: boolean) {
      if (on) {
        return {
          ok: false,
          error: 'the none engine does not support freezing direct merges',
        };
      }
      return { ok: true };
    },

    freezeState() {
      return { kind: 'off' };
    },

    mode() {
      return { kind: 'off' };
    },

    updateBranch(updateOptions: EngineBranchUpdateOptions) {
      if (!options.project) {
        return {
          kind: 'unreadable',
          detail: 'no project configuration supplied for branch update',
        };
      }
      return updateFactoryBranch({
        run,
        project: options.project,
        scratch: updateOptions.scratch,
        base: updateOptions.base,
        branch: updateOptions.branch,
        head: updateOptions.head,
        reviewed: updateOptions.reviewed,
        current: updateOptions.current,
        retryable: updateOptions.retryable,
        beforeReviewPush: updateOptions.beforeReviewPush,
      });
    },

    setup: {
      async detect() {
        return {
          lines: [
            `merge queue engine: none (${options.repo}, base ${options.base})`,
          ],
          facts: {
            engine: 'none',
            repo: options.repo,
            base: options.base,
            mergeMethod: options.mergeMethod,
            requiredChecks: [...checks],
          },
        };
      },
      plan() {
        return [];
      },
      async test() {
        return [
          {
            name: 'merge queue (none)',
            ok: true,
            lines: [
              `no merge queue configured for ${options.repo}; admitted heads merge directly with --${options.mergeMethod}`,
            ],
          },
        ];
      },
    },
  };
}
