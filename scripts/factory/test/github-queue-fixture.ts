import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import type { GitHubLandingQueue, LandingQueue } from '../project-types.ts';
import type { RunResult } from '../runner.ts';

// The readers outside the merge job on the `github` merge-queue engine: a
// switch for the product's `landing.queue`, and GitHub's answers to the
// engine's reads, from its recorded responses (fixtures/github-queue/README.md).
// This module imports no project module, so a test's `vi.mock('../project.ts')`
// factory can import it:
//
//   vi.mock('../project.ts', async (original) =>
//     (await import('./github-queue-fixture.ts')).withLandingQueue(
//       await original(),
//     ),
//   );

export const GITHUB_QUEUE: GitHubLandingQueue = {
  engine: 'github',
  branchPrefix: 'gh-readonly-queue/',
};

/**
 * The product's `landing.queue` and the factory repository's while set; unset,
 * the example project's own.
 */
export const landing: { queue?: LandingQueue; factory?: LandingQueue } = {};

/**
 * The project module with `PRODUCT_LANDING_QUEUE` and `FACTORY.landingQueue`
 * read from `landing` at each use.
 */
export function withLandingQueue<
  T extends { PRODUCT_LANDING_QUEUE: unknown; FACTORY: object },
>(real: T): T {
  return Object.defineProperties(
    { ...real },
    {
      PRODUCT_LANDING_QUEUE: {
        enumerable: true,
        get: () => landing.queue ?? real.PRODUCT_LANDING_QUEUE,
      },
      FACTORY: {
        enumerable: true,
        get: () =>
          landing.factory
            ? { ...real.FACTORY, landingQueue: landing.factory }
            : real.FACTORY,
      },
    },
  );
}

/**
 * Runs each test of the enclosing block with the product, and with `factory`
 * the factory repository too, on GitHub's queue.
 */
export function onGitHubQueue(options: { factory?: boolean } = {}) {
  beforeEach(() => {
    landing.queue = GITHUB_QUEUE;
    if (options.factory) landing.factory = GITHUB_QUEUE;
  });
  afterEach(() => {
    delete landing.queue;
    delete landing.factory;
  });
}

const recorded = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'fixtures/github-queue', name),
      'utf8',
    ),
  ) as Record<string, unknown>;

const ok = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

const graphqlQuery = (args: readonly string[]) =>
  args[0] === 'api' && args[1] === 'graphql'
    ? (args.find((arg) => arg.startsWith('query='))?.slice('query='.length) ??
      '')
    : null;

/** Whether a command is the engine's read of the base's queue. */
export const isQueueRead = (args: readonly string[]) =>
  graphqlQuery(args)?.includes('mergeQueue(branch') === true;

/** Whether a command is the engine's read of one pull request. */
export const isPullRead = (args: readonly string[]) =>
  graphqlQuery(args)?.includes('pullRequest(number') === true;

/** The pull request number a pull request read asks for. */
export const pullReadNumber = (args: readonly string[]) =>
  Number(
    args.find((arg) => arg.startsWith('number='))?.slice('number='.length),
  );

/**
 * GitHub's answer to the queue read with these entries, by pull request
 * number: `QUEUED` waits its turn, `AWAITING_CHECKS` is tested.
 */
export function queueAnswer(entries: Record<number, string>): RunResult {
  const answer = recorded('queue-one.json') as {
    data: {
      repository: {
        mergeQueue: { entries: { nodes: unknown[] } };
      };
    };
  };
  answer.data.repository.mergeQueue.entries.nodes = Object.entries(entries).map(
    ([number, state]) => ({
      state,
      pullRequest: { number: Number(number) },
    }),
  );
  return ok(answer);
}

/**
 * GitHub's answer to the pull request read of one the queue merged at
 * `merge`, or, with `byQueue` false, one somebody merged by hand while it was
 * out of the queue.
 */
export function landedPullAnswer(
  number: number,
  merge: string,
  byQueue = true,
): RunResult {
  const answer = recorded('pull-landed.json') as {
    data: {
      repository: {
        pullRequest: {
          number: number;
          mergeCommit: { oid: string };
          timelineItems: {
            nodes: { reason?: string; beforeCommit?: { oid: string } }[];
          };
        };
      };
    };
  };
  const pull = answer.data.repository.pullRequest;
  pull.number = number;
  pull.mergeCommit.oid = merge;
  for (const event of pull.timelineItems.nodes)
    if (event.beforeCommit) {
      event.beforeCommit.oid = merge;
      if (!byQueue) event.reason = 'manual';
    }
  return ok(answer);
}
