import { dirname, resolve } from 'node:path';
import { PRODUCT, RUNNER_CONFIG } from './project.ts';
import { mainCIRuns } from './release-ci.ts';
import type { Runner } from './runner.ts';
import {
  hookRecord,
  isRecord,
  runWatchHook,
  type RunWatchHook,
} from './watch-hook.ts';
import { holdBudgetAlerts } from './actions-budget.ts';
import { mergeBypassAlerts } from './mergify-hook.ts';
import { quotaLines, type WatchState } from './watch-probes.ts';

export interface MainPushFailure {
  conclusion: string;
  databaseId: number;
  headSha: string;
  updatedAt: string;
  latest: boolean;
}

export const watchSettings = {
  repo: PRODUCT.repo,
  base: PRODUCT.base,
  ci: PRODUCT.workflows.ci,
  reviewGates: PRODUCT.workflows.reviewGates,
  health: PRODUCT.health,
  // Projects using hosted CI can start with an empty runner list.
  ciAddress: RUNNER_CONFIG?.hosts[0]?.address ?? '',
};

const healthUrls = Object.values(PRODUCT.health ?? {}).map(
  (url) => `https://${new URL(url).hostname}/api/health`,
);

function isFailure(value: unknown): value is MainPushFailure {
  return (
    isRecord(value) &&
    typeof value.conclusion === 'string' &&
    ['failure', 'timed_out', 'startup_failure', 'cancelled'].includes(
      value.conclusion,
    ) &&
    typeof value.databaseId === 'number' &&
    Number.isSafeInteger(value.databaseId) &&
    value.databaseId > 0 &&
    typeof value.headSha === 'string' &&
    /^[0-9a-f]{40}$(?![\s\S])/.test(value.headSha) &&
    typeof value.updatedAt === 'string' &&
    Number.isFinite(Date.parse(value.updatedAt)) &&
    typeof value.latest === 'boolean'
  );
}

export interface WatchEvidence {
  reachability: string[];
  externalAnswered: boolean;
  staging: string[];
  main: { lines: string[]; failures: MainPushFailure[] };
  reviewGates: string[];
  nightly: string[];
}

// These lines can reach an agent session. Accept only the grammar of the
// migrated probes, including the bounded spec name that can come from a log.
const reachabilityAlert =
  /^(?:INCIDENT health-not-ok env:(?:production|staging) not-ok 0|INCIDENT ci-host-unreachable host:ci down 0)$(?![\s\S])/;
const stagingAlert =
  /^ACTION staging-push-red run:[1-9]\d* failed 0$(?![\s\S])/;
const mainAlert =
  /^ACTION main-push-red run:[1-9]\d* failed 0 landings since the last green run: (?:unknown|#\d+(?:\.\.#\d+)?)$(?![\s\S])/;
const reviewAlert = /^ACTION review-gates-red run:[1-9]\d* failed 0$(?![\s\S])/;
const nightlyAlert =
  /^ACTION (?:nightly-red run:[1-9]\d* failed 0|nightly-missing run:[1-9]\d* stale \d+|nightly-unreadable workflow:ci stale \d+|nightly-new-failure (?:job:(?:(?:firefox|webkit)-\d+|browser-suite|lighthouse)|spec:(?:firefox|webkit)\.[a-z0-9][a-z0-9.-]{0,80}\.spec\.ts) red 0)$(?![\s\S])/;

function lines(value: unknown, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((line) => typeof line === 'string' && pattern.test(line))
  );
}

export function readWatchEvidence(
  state: WatchState,
  checkReachability: boolean,
  invoke: RunWatchHook = runWatchHook,
): WatchEvidence | null | undefined {
  const result = invoke('push-and-nightly', [
    resolve(dirname(state.stateFile)),
    state.now.toISOString(),
    JSON.stringify(watchSettings),
    checkReachability ? 'reachability' : 'push',
  ]);
  if (!result) return undefined;
  if (result.code !== 0) return null;
  const evidence = hookRecord(result.stdout);
  if (
    !evidence ||
    !lines(evidence.reachability, reachabilityAlert) ||
    typeof evidence.externalAnswered !== 'boolean' ||
    !lines(evidence.staging, stagingAlert) ||
    !isRecord(evidence.main) ||
    !lines(evidence.main.lines, mainAlert) ||
    !Array.isArray(evidence.main.failures) ||
    !lines(evidence.reviewGates, reviewAlert) ||
    !lines(evidence.nightly, nightlyAlert)
  )
    return null;
  return {
    reachability: evidence.reachability,
    externalAnswered: evidence.externalAnswered,
    staging: evidence.staging,
    main: {
      lines: evidence.main.lines,
      failures: evidence.main.failures.filter(isFailure),
    },
    reviewGates: evidence.reviewGates,
    nightly: evidence.nightly,
  };
}

/** Report push failures since the last green run for products without a watch hook. */
function mainPushLines(run: Runner): string[] | null {
  const runs = mainCIRuns(
    run,
    {
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      workflow: PRODUCT.workflows.ci,
    },
    'push',
  );
  if (!runs) return null;
  const lines: string[] = [];
  for (const item of runs.sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  )) {
    if (item.status !== 'completed') continue;
    if (item.conclusion === 'success') break;
    if (
      ['failure', 'timed_out', 'startup_failure'].includes(
        item.conclusion ?? '',
      )
    )
      lines.push(
        `ACTION main-push-red run:${item.id} failed 0 landings since the last green run: unknown`,
      );
  }
  return lines;
}

interface Options {
  all?: boolean;
  kinds?: ReadonlySet<string>;
  hardware?: (externalAnswered: boolean, urls?: readonly string[]) => string[];
  fallback?: (failure: MainPushFailure) => string[];
  /**
   * Whether to hold a run's alert because its only failure is the Actions
   * budget or artifact quota (actions-budget.ts), and the incident's lines.
   */
  budget?: {
    hold: (kind: string, id: number) => boolean;
    lines: () => string[];
  };
}

export function watchOperations(
  run: Runner,
  state: WatchState,
  { all, kinds, hardware, fallback, budget }: Options,
  getEvidence = readWatchEvidence,
  readBypass = (state: WatchState) =>
    mergeBypassAlerts(
      resolve(dirname(state.stateFile)),
      state.now,
      !!state.cacheMergeProofs,
    ),
) {
  const checkReachability =
    !!all ||
    !!kinds?.has('health-not-ok') ||
    !!kinds?.has('ci-host-unreachable');
  const read = getEvidence(state, checkReachability);
  // Held before anything reads it: a held push to main opens no revert.
  const evidence = read && budget ? holdBudgetAlerts(read, budget.hold) : read;
  const pushed =
    evidence === undefined && (!kinds || kinds.has('main-push-red'))
      ? mainPushLines(run)
      : undefined;
  const main =
    pushed === undefined
      ? (evidence?.main.lines ?? [])
      : pushed && budget
        ? holdBudgetAlerts(
            {
              main: { lines: pushed, failures: [] },
              reviewGates: [],
              nightly: [],
            },
            budget.hold,
          ).main.lines
        : pushed;
  const bypass =
    all ||
    !kinds ||
    kinds.has('merge-bypass') ||
    kinds.has('merge-bypass-unreadable');
  const hw = all
    ? evidence?.externalAnswered
    : !kinds || [...kinds].some((kind) => kind.startsWith('hw-'));
  const lines = [
    ...(evidence?.reachability ?? []),
    ...quotaLines(run),
    ...(evidence?.staging ?? []),
    ...(main ?? []),
    ...(fallback && evidence ? evidence.main.failures.flatMap(fallback) : []),
    ...(evidence?.reviewGates ?? []),
    ...(budget ? budget.lines() : []),
  ];
  const bypassLines = bypass ? readBypass(state) : [];
  return {
    error:
      evidence === null
        ? 'Push and nightly hook failed'
        : main === null
          ? 'Main push CI could not be read'
          : undefined,
    bypassFailed: bypassLines === null,
    lines: [
      ...lines,
      ...(bypassLines ?? []),
      ...(evidence?.nightly ?? []),
      ...(hw && hardware
        ? hardware(
            evidence?.externalAnswered ?? false,
            checkReachability && evidence ? [] : healthUrls,
          )
        : []),
    ],
  };
}
