// Watch ticks coordinate full main CI and a single replay at a time. The
// workflow's concurrency groups are the second guard against overlapping runs.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import {
  applyReplay,
  between,
  nextReplay,
  openInvestigation,
  type Investigation,
} from './main-safety-attribution.ts';
import { report, runUrl } from './main-safety-report.ts';
import {
  SHA,
  type Commit,
  type Run,
  type SafetyGitHub,
} from './main-safety-github.ts';

const POLL_MS = 150_000;
// The launchd job ticks every two minutes, and the rate limit above accepts
// alternate ticks. Leave time for the next eligible tick before six hours.
const FULL_DUE_MS = 6 * 3_600_000 - 4 * 60_000;
const RETRY_MS = 10 * 60_000;
const LOG_LIMIT = 200;

interface SafetyState {
  checked: number;
  latest?: Run;
  green?: Run;
  landings?: number;
  selective?: number;
  skipped: Record<string, string[]>;
  retryCoverage?: Record<string, number>;
  dispatchAt?: number;
  diagnosed: number;
  investigation?: Investigation;
}

interface Deps {
  paths: Paths;
  now: Date;
  github: SafetyGitHub;
  releaseHold: () => string | null;
  owner: (number: number) => string | null;
  notify: (
    role: string,
    message: string,
    session?: string,
  ) => boolean | 'absent';
  out: (line: string) => void;
}

const stateFile = (root: string) => join(root, 'main-safety.json');

function read(root: string): SafetyState {
  const file = stateFile(root);
  if (!existsSync(file)) return { checked: 0, skipped: {}, diagnosed: 0 };
  return JSON.parse(readFileSync(file, 'utf8')) as SafetyState;
}

export function mainSafetyLine(root: string): string {
  try {
    const state = read(root);
    if (!state.latest) return 'Full CI on main: no safety-net run recorded';
    const { id, head_sha, status, conclusion, created_at } = state.latest;
    const verdict =
      status === 'completed'
        ? conclusion === 'success'
          ? 'passed'
          : conclusion === 'cancelled'
            ? 'cancelled'
            : 'failed'
        : 'running';
    return `Full CI on main: run ${id} ${verdict} at ${head_sha.slice(0, 8)} (${created_at.slice(0, 16)}Z); ${state.landings ?? '?'} landings since (${state.selective ?? '?'} confirmed selective)`;
  } catch {
    return 'Full CI on main: status unavailable';
  }
}

function diagnose(
  deps: Deps,
  state: SafetyState,
  history: Commit[],
  runs: Run[],
  save: () => void,
) {
  const { github, now } = deps;
  const at = now.getTime();
  const done = (run: Run) => {
    state.diagnosed = Math.max(run.id, state.diagnosed);
    delete state.investigation;
    save();
  };
  // An investigation saved by an older release has no checks: start it again.
  if (state.investigation && !state.investigation.checks)
    delete state.investigation;
  if (!state.investigation) {
    const red = runs
      .filter(
        (run) =>
          run.id > state.diagnosed &&
          run.status === 'completed' &&
          run.conclusion !== 'success' &&
          run.conclusion !== 'cancelled',
      )
      .at(-1);
    if (!red) return;
    // The last green run can be older than the listed runs.
    const earlier =
      state.green && !runs.some(({ id }) => id === state.green!.id)
        ? [...runs, state.green]
        : runs;
    const opened = openInvestigation(github, red, earlier, history);
    if (typeof opened === 'string') {
      if (
        deps.notify(
          'lead',
          `INCIDENT: Main full CI safety-net run ${red.id} at ${red.head_sha} failed. ${opened} Review ${runUrl(red.id)}.`,
        ) === true
      )
        done(red);
      return;
    }
    state.investigation = opened;
    save();
  }

  const work = state.investigation;
  const replay = nextReplay(work, history);
  save();
  if (!replay) {
    // Only a green run that covers the landing says the tests pass: a red run
    // that does not name a test may not have run it.
    const position = new Map(history.map(({ sha }, index) => [sha, index]));
    const passedLater = (sha: string) =>
      runs.some(
        (run) =>
          run.id > work.run.id &&
          run.status === 'completed' &&
          run.conclusion === 'success' &&
          (position.get(run.head_sha) ?? -1) >= (position.get(sha) ?? Infinity),
      );
    const told = report(deps, work, {
      history,
      passedLater,
      skipped: (commit) => state.skipped[commit.sha] ?? github.skipped(commit),
      save,
    });
    if (told) done(work.run);
    else save();
    return;
  }

  const { sha } = replay;
  if (!work.pending || work.pending.sha !== sha) {
    // This workflow also runs on the release pool.
    if (deps.releaseHold()) return;
    work.pending = { sha, at };
    save(); // A refused or unconfirmed dispatch can be recovered on a later tick.
    if (!github.startReplay(work.run.id, sha, replay.specs))
      deps.out('Main CI safety replay dispatch was not confirmed.');
    return;
  }
  const probe = github.replay(work.run.id, sha, work.pending.at - 1000);
  if (!probe) {
    if (at - work.pending.at >= RETRY_MS) {
      delete work.pending;
      save();
    }
    return;
  }
  if (probe.status !== 'completed') return;
  const outcomes =
    probe.conclusion === 'success'
      ? github.outcomes(probe.id, replay.specs)
      : null;
  applyReplay(work, replay, outcomes);
  delete work.pending;
  save();
  // A new dispatch, or a confirmed notice, can start on this tick.
  diagnose(deps, state, history, runs, save);
}

export function mainSafetyTick(deps: Deps): void {
  const { paths, github, now } = deps;
  if (existsSync(join(paths.root, 'main-safety.off'))) return;
  ensureRoot(paths);
  withLock(join(paths.root, 'main-safety.lock'), () => {
    const state = read(paths.root);
    const at = now.getTime();
    if (at - state.checked < POLL_MS) return;
    state.checked = at;
    const file = stateFile(paths.root);
    const save = () => {
      writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
      renameSync(file + '.new', file);
    };
    save();
    const runs = github.fullRuns().sort((a, b) => b.id - a.id);
    const history = github.history();
    const latest = runs[0] ?? state.latest;
    state.latest = latest;
    state.green =
      runs.find(
        (run) => run.status === 'completed' && run.conclusion === 'success',
      ) ?? state.green;
    const since = latest && between(history, latest.head_sha)?.slice(1);
    const landings = since?.filter((commit) => commit.pull !== undefined);
    state.landings = landings?.length;
    // Bound queue lookups even when restoring an old state. Unknown coverage
    // counts toward the dispatch threshold, and never proves a selection miss.
    let selective = 0;
    let unknown = 0;
    let budget = 10;
    const retry = state.retryCoverage ?? {};
    for (const commit of landings?.slice(-LOG_LIMIT) ?? []) {
      let skipped = state.skipped[commit.sha];
      if (
        skipped === undefined &&
        budget > 0 &&
        (retry[commit.sha] ?? 0) <= at
      ) {
        budget--;
        const result = github.skipped(commit);
        if (result !== null) skipped = state.skipped[commit.sha] = result;
        else retry[commit.sha] = at + RETRY_MS;
      }
      if (skipped === undefined) unknown++;
      else if (skipped.length) selective++;
    }
    state.retryCoverage = Object.fromEntries(
      Object.entries(retry).filter(([, retryAt]) => retryAt > at),
    );
    state.selective = landings ? selective : undefined;
    const known = new Set(history.map(({ sha }) => sha));
    state.skipped = Object.fromEntries(
      Object.entries(state.skipped).filter(
        ([sha]) => SHA.test(sha) && known.has(sha),
      ),
    );
    const due =
      !latest ||
      latest.conclusion === 'cancelled' ||
      latest.conclusion === 'startup_failure' ||
      at - Date.parse(latest.created_at) >= FULL_DUE_MS ||
      selective + unknown >= 10;
    const active = runs.filter((run) => run.status !== 'completed');
    const superseded = (older: Run, newer: Run) =>
      older.id < newer.id &&
      older.head_sha !== newer.head_sha &&
      (between(history, older.head_sha, newer.head_sha)?.length ?? 0) > 1;
    // GitHub queues the replacement in the same concurrency group. Cancel an
    // older run only after the API lists the replacement on a descendant SHA.
    for (const older of active) {
      if (
        latest &&
        (latest.status !== 'completed' || latest.conclusion === 'success') &&
        superseded(older, latest)
      ) {
        if (github.cancelFull(older.id))
          deps.out(
            `Cancelled superseded main CI safety net ${older.id} for run ${latest.id}.`,
          );
      }
    }
    const replaceAtDeadline =
      active.length > 0 &&
      active.every(
        (run) =>
          at - Date.parse(run.created_at) >= FULL_DUE_MS &&
          (between(history, run.head_sha)?.length ?? 0) > 1,
      );
    if (
      due &&
      (active.length === 0 || replaceAtDeadline) &&
      (!state.dispatchAt || at - state.dispatchAt >= RETRY_MS)
    ) {
      const hold = deps.releaseHold();
      if (!hold) {
        state.dispatchAt = at;
        save();
        deps.out(
          github.startFull()
            ? 'Dispatched full main CI safety net.'
            : 'Full main CI dispatch was not confirmed.',
        );
      }
    }
    save();
    diagnose(deps, state, history, runs, save);
  });
}
