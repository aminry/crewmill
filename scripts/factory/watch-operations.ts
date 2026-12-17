import { dirname, resolve } from 'node:path';
import { PRODUCT, RUNNER_CONFIG } from './project.ts';
import type { Runner } from './runner.ts';
import {
  hookRecord,
  isRecord,
  runWatchHook,
  type RunWatchHook,
} from './watch-hook.ts';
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
  ciAddress: RUNNER_CONFIG.hosts[0]?.address ?? '',
};

const healthUrls = [PRODUCT.health.production, PRODUCT.health.staging].map(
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
): WatchEvidence | null {
  const result = invoke('push-and-nightly', [
    resolve(dirname(state.stateFile)),
    state.now.toISOString(),
    JSON.stringify(watchSettings),
    checkReachability ? 'reachability' : 'push',
  ]);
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

interface Options {
  all?: boolean;
  kinds?: ReadonlySet<string>;
  hardware?: (externalAnswered: boolean, urls?: readonly string[]) => string[];
  fallback?: (failure: MainPushFailure) => string[];
}

export function watchOperations(
  run: Runner,
  state: WatchState,
  { all, kinds, hardware, fallback }: Options,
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
  const evidence = getEvidence(state, checkReachability);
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
    ...(evidence?.main.lines ?? []),
    ...(fallback && evidence ? evidence.main.failures.flatMap(fallback) : []),
    ...(evidence?.reviewGates ?? []),
  ];
  const bypassLines = bypass ? readBypass(state) : [];
  return {
    failed: !evidence,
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
