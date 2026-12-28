// Watch ticks coordinate full main CI and a single replay at a time. The
// workflow's concurrency groups are the second guard against overlapping runs.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pendingFixes, withHeavyRuns } from './heavy-runs.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import type { AttributedLanding, SafetyRevertResult } from './main-revert.ts';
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
import { MAIN_SAFETY } from './project.ts';
import { releaseWindowHold, standingReleases } from './release-ci.ts';
import type { MainSafetySettings } from './project-types.ts';

const POLL_MS = 150_000;
// A stuck active run on an older SHA is replaced only after 6 hours (or the
// configured due window if longer), so normal full runs stay serialized.
const OVERDUE_ACTIVE_MS = 6 * 3_600_000 - 4 * 60_000;
const RETRY_MS = 10 * 60_000;
const REPLAY_CLOCK_SKEW_MS = 5_000;
const MAX_REPLAY_ATTEMPTS = 3;
const REVERT_EXPIRE_MS = 24 * 3_600_000;
const MAX_PENDING_REVERTS = 20;
const REPLAY_NOTICE_MS = 30 * 24 * 3_600_000;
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
  reverts?: AttributedLanding[];
  replayAlerts?: { run: number; at: number }[];
}

interface Deps {
  paths: Paths;
  now: Date;
  github: SafetyGitHub;
  settings?: MainSafetySettings;
  fixes?: () => import('./full-run-fixes.ts').FixDecision;
  personCancelled?: (id: number) => boolean;
  releaseHold: () => string | null;
  /**
   * Why a full safety net waits for another heavy full run (`heavyRunHold`
   * in release-ci.ts) or for a run already queued or in progress for the head
   * of the base it would test (`headRunHold`); replays do not wait for it.
   */
  fullRunHold?: (head: string | undefined) => string | null;
  /** The role of a pull request's owner session (sessionOwner in mergify-landed.ts). */
  owner: (number: number, pull: object) => string | null;
  /**
   * Whether a red run failed only on the Actions budget or artifact quota,
   * counted in that incident instead (actions-budget.ts).
   */
  held?: (run: number) => boolean;
  /** Drive an attributed landing through main-revert.ts when revert is enabled. */
  revert?: (
    landing: AttributedLanding,
    passedLater: boolean,
  ) => SafetyRevertResult;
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

export function mainSafetyLine(root: string, now = new Date()): string {
  // A release window holds the safety net with no trace elsewhere until the
  // nightly's deferral, so the status line names it (issue 505, release flow).
  const window = releaseWindowHold(root, now);
  const held = window ? `; held: ${window}` : '';
  const fixes = pendingFixes(root);
  const waiting =
    fixes && fixes.until > now.getTime()
      ? `; held for fixes ${fixes.pulls.map((id) => '#' + id).join(', ')} until ${new Date(fixes.until).toISOString()}`
      : '';
  return mainSafetyRunLine(root) + held + waiting;
}

function mainSafetyRunLine(root: string): string {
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

/** The routed watch deduplicates these by the red full-run ID. */
export function mainSafetyAlerts(root: string, now: Date): string[] {
  if (existsSync(join(root, 'main-safety.off'))) return [];
  try {
    return (read(root).replayAlerts ?? [])
      .filter(
        ({ run, at }) =>
          Number.isSafeInteger(run) &&
          run > 0 &&
          Number.isSafeInteger(at) &&
          now.getTime() - at < REPLAY_NOTICE_MS,
      )
      .map(
        ({ run }) =>
          `ACTION main-safety-replay-failed run:${run} consecutive-failures 2 safety replay failed twice in a row for this red full run; inspect the replay workflow`,
      );
  } catch {
    return [];
  }
}

function hasPassedLater(
  history: Commit[],
  runs: Run[],
  runId: number,
  sha: string,
): boolean {
  const position = new Map(history.map(({ sha }, index) => [sha, index]));
  return runs.some(
    (run) =>
      run.id > runId &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      (position.get(run.head_sha) ?? -1) >= (position.get(sha) ?? Infinity),
  );
}

function diagnose(
  deps: Deps,
  state: SafetyState,
  history: Commit[],
  runs: Run[],
  settings: MainSafetySettings,
  save: () => void,
) {
  const { github, now } = deps;
  const at = now.getTime();
  const done = (run: Run) => {
    state.diagnosed = Math.max(run.id, state.diagnosed);
    delete state.investigation;
    save();
  };
  // An investigation saved by an older release has no checks, or belongs to a
  // run already marked diagnosed: start again.
  if (
    state.investigation &&
    (!state.investigation.checks ||
      state.investigation.run.id <= state.diagnosed)
  )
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
    // Its tests ran and passed or never started: there is nothing to trace,
    // and the one incident tells the lead.
    if (deps.held?.(red.id)) {
      deps.out(
        `Main CI safety-net run ${red.id} failed only on the Actions budget or artifact quota: held in that incident.`,
      );
      done(red);
      return;
    }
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
  const replayFailed = () => {
    work.replayFailures = (work.replayFailures ?? 0) + 1;
    if (
      work.replayFailures >= 2 &&
      !(state.replayAlerts ?? []).some(({ run }) => run === work.run.id)
    )
      state.replayAlerts = [
        ...(state.replayAlerts ?? []),
        { run: work.run.id, at },
      ].slice(-MAX_PENDING_REVERTS);
  };
  const replay = nextReplay(work, history);
  save();
  if (!replay) {
    // Only a green run that covers the landing says the tests pass: a red run
    // that does not name a test may not have run it.
    const passedLater = (sha: string) =>
      hasPassedLater(history, runs, work.run.id, sha);
    const told = report(deps, work, {
      history,
      passedLater,
      skipped: (commit) => state.skipped[commit.sha] ?? github.skipped(commit),
      revertEnabled: settings.revert,
      queueRevert: (landing) => {
        const list = (state.reverts ??= []);
        if (list.some((item) => item.sha === landing.sha)) return;
        list.push(landing);
        if (list.length > MAX_PENDING_REVERTS)
          state.reverts = list.slice(-MAX_PENDING_REVERTS);
        save();
      },
      save,
    });
    if (told) done(work.run);
    else save();
    return;
  }

  const { sha } = replay;
  const replayContext = {
    history,
    touchingLandings: (base: string, head: string, file: string) =>
      github.touchingLandings(base, head, file),
  };
  const expectedTitle = `Main CI safety replay at ${sha} for ${work.run.id}`;
  const runCreatedAt = Date.parse(work.run.created_at);
  const stalePending =
    work.pending &&
    (work.pending.sha !== sha ||
      (work.pending.runId !== undefined && work.pending.runId !== work.run.id));
  const after =
    work.pending && !stalePending
      ? (work.pending.firstAt ?? work.pending.at) - REPLAY_CLOCK_SKEW_MS
      : Number.POSITIVE_INFINITY;

  // If a pre-existing finished, passing base replay with valid outcomes already
  // exists for this exact incident and SHA, consume it without dispatching a
  // duplicate. A pre-existing run whose log lacks outcomes is marked used and
  // skipped so it cannot fail an active or upcoming dispatch as inconclusive.
  if (work.unconfirmed.length > 0 && Number.isFinite(runCreatedAt)) {
    for (;;) {
      const existing = github.replay(
        work.run.id,
        sha,
        Number.POSITIVE_INFINITY,
        work.usedReplays,
        runCreatedAt,
      );
      if (
        !existing ||
        existing.display_title !== expectedTitle ||
        work.usedReplays?.includes(existing.id) ||
        existing.status !== 'completed' ||
        existing.conclusion !== 'success' ||
        Date.parse(existing.created_at) >= after
      )
        break;
      const existingOutcomes = github.outcomes(existing.id, replay.specs);
      (work.usedReplays ??= []).push(existing.id);
      save();
      if (existingOutcomes) {
        work.replayFailures = 0;
        applyReplay(work, replay, existingOutcomes, replayContext);
        delete work.pending;
        save();
        diagnose(deps, state, history, runs, settings, save);
        return;
      }
    }
  }

  if (!work.pending || stalePending) {
    // This workflow also runs on the release pool.
    if (deps.releaseHold()) return;
    work.pending = { sha, at, firstAt: at, runId: work.run.id, attempts: 1 };
    save(); // A refused or unconfirmed dispatch can be recovered on a later tick.
    if (!github.startReplay(work.run.id, sha, replay.specs))
      deps.out('Main CI safety replay dispatch was not confirmed.');
    return;
  }
  const probe = github.replay(work.run.id, sha, after, work.usedReplays);
  const matchesRequest =
    Boolean(probe) &&
    probe!.display_title === expectedTitle &&
    !work.usedReplays?.includes(probe!.id);
  if (!probe || !matchesRequest) {
    if (at - work.pending.at >= RETRY_MS) {
      const attempts = work.pending.attempts ?? 1;
      if (attempts >= MAX_REPLAY_ATTEMPTS) {
        replayFailed();
        applyReplay(work, replay, null, replayContext);
        delete work.pending;
        save();
        diagnose(deps, state, history, runs, settings, save);
        return;
      }
      if (deps.releaseHold()) return;
      replayFailed();
      work.pending = {
        sha,
        at,
        firstAt: work.pending.firstAt ?? work.pending.at,
        runId: work.run.id,
        attempts: attempts + 1,
      };
      save();
      if (!github.startReplay(work.run.id, sha, replay.specs))
        deps.out('Main CI safety replay dispatch was not confirmed.');
    }
    return;
  }
  if (probe.status !== 'completed') return;
  const outcomes =
    probe.conclusion === 'success'
      ? github.outcomes(probe.id, replay.specs)
      : null;
  (work.usedReplays ??= []).push(probe.id);
  if (outcomes) work.replayFailures = 0;
  else replayFailed();
  // Try the same request again after the first unusable replay. A test
  // failure reported by a successful replay is evidence, not a broken replay.
  if (!outcomes && work.replayFailures === 1) {
    delete work.pending;
    save();
    diagnose(deps, state, history, runs, settings, save);
    return;
  }
  applyReplay(work, replay, outcomes, replayContext);
  delete work.pending;
  save();
  // A new dispatch, or a confirmed notice, can start on this tick.
  diagnose(deps, state, history, runs, settings, save);
}

function processReverts(
  deps: Deps,
  state: SafetyState,
  history: Commit[],
  runs: Run[],
  settings: MainSafetySettings,
  save: () => void,
) {
  if (!settings.revert || !deps.revert || !state.reverts?.length) return;
  const at = deps.now.getTime();
  const kept: AttributedLanding[] = [];
  let changed = false;
  for (const entry of state.reverts) {
    if (at - entry.since > REVERT_EXPIRE_MS) {
      changed = true;
      continue;
    }
    const passedLater = hasPassedLater(history, runs, entry.runId, entry.sha);
    const result = deps.revert(entry, passedLater);
    for (const line of result.lines) deps.out(line);
    if (result.done) changed = true;
    else kept.push(entry);
  }
  if (changed) {
    state.reverts = kept.length ? kept : undefined;
    save();
  }
}

export function mainSafetyTick(deps: Deps): void {
  const { paths, github, now } = deps;
  if (existsSync(join(paths.root, 'main-safety.off'))) return;
  // A project whose CI takes no safety-net dispatch has no safety net.
  if (!github.canStartFull()) return;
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
    const history = github.history();
    // A green release Full CI on a commit of the base can stand for a green
    // full run for that commit, so the safety net need not test it again
    // (process review 2026-12-22 pm, recommendation 3): only when the commit
    // is in the base's first-parent history at or after the newest commit a
    // safety net tested, and the run passed every lane the newest green
    // safety net passed. A red or cancelled release run is never listed.
    const nets = github.fullRuns();
    const reference = [...nets, ...(state.green ? [state.green] : [])]
      .filter(
        (run) => run.status === 'completed' && run.conclusion === 'success',
      )
      .sort((a, b) => b.id - a.id)[0];
    const candidates = reference ? github.releaseRuns() : [];
    const releases = candidates.length
      ? standingReleases(
          candidates,
          // The history is oldest first; positions count from the head.
          history.map(({ sha }) => sha).reverse(),
          nets.map(({ head_sha }) => head_sha),
          (release) => github.covers(release.id, reference!.id),
        )
      : [];
    const runs = [...nets, ...releases].sort((a, b) => b.id - a.id);
    const latest = runs[0] ?? state.latest;
    state.latest = latest;
    state.green =
      runs.find(
        (run) => run.status === 'completed' && run.conclusion === 'success',
      ) ?? state.green;
    const since = latest && between(history, latest.head_sha)?.slice(1);
    const landings = since?.filter((commit) => commit.pull !== undefined);
    state.landings = landings?.length;
    // Bound queue lookups even when restoring an old state. Coverage is still
    // tracked for status and selection-miss reporting.
    let selective = 0;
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
      if (skipped?.length) selective++;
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
    const settings = deps.settings ?? MAIN_SAFETY;
    const dueMs = settings.dueMinutes * 60_000;
    const landingCount = landings?.length ?? 0;
    const fellOffHistory = Boolean(
      latest && since === null && history.length > 0,
    );
    const hasLanding = fellOffHistory || landingCount > 0;
    const fixes = deps.fixes?.() ?? {};
    const cancelled = latest?.conclusion === 'cancelled';
    const completed = Date.parse(latest?.updated_at ?? '');
    const cooling =
      cancelled &&
      Number.isFinite(completed) &&
      at - completed < dueMs &&
      deps.personCancelled?.(latest.id);
    const due =
      fixes.due ||
      (!cooling &&
        (!latest ||
          cancelled ||
          latest.conclusion === 'startup_failure' ||
          (hasLanding && at - Date.parse(latest.created_at) >= dueMs) ||
          fellOffHistory ||
          landingCount >= settings.dueLandings));
    if (
      fixes.hold ||
      (deps.fixes && !fixes.awaiting && !fixes.due && pendingFixes(paths.root))
    )
      withHeavyRuns(paths.root, (heavy) => heavy.fixes(fixes.hold));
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
        !releases.includes(latest) &&
        (latest.status !== 'completed' || latest.conclusion === 'success') &&
        superseded(older, latest)
      ) {
        if (github.cancelFull(older.id))
          deps.out(
            `Cancelled superseded main CI safety net ${older.id} for run ${latest.id}.`,
          );
      }
    }
    const overdueActiveMs = Math.max(dueMs, OVERDUE_ACTIVE_MS);
    const replaceAtDeadline =
      active.length > 0 &&
      active.every(
        (run) =>
          at - Date.parse(run.created_at) >= overdueActiveMs &&
          (between(history, run.head_sha)?.length ?? 0) > 1,
      );
    if (
      !fixes.awaiting &&
      !fixes.hold &&
      due &&
      (active.length === 0 || replaceAtDeadline) &&
      (!state.dispatchAt || at - state.dispatchAt >= RETRY_MS)
    ) {
      // The GitHub reads come first, outside the shared record's lock; under
      // it only the check against the other job's record and this job's own
      // entry, written before the dispatch, so a nightly the other job
      // dispatched a moment ago (which GitHub may not list yet) holds it, and
      // a held one records that it waits, so the nightly lets it go first.
      const outside =
        deps.releaseHold() ?? deps.fullRunHold?.(history.at(-1)?.sha) ?? null;
      const hold = withHeavyRuns(paths.root, (heavy) => {
        const why = outside ?? heavy.hold('safety-net', at);
        if (why) heavy.waiting('safety-net', at);
        else {
          heavy.reserved('safety-net', at);
        }
        return why;
      });
      if (!hold) {
        state.dispatchAt = at;
        save();
        const confirmed = github.startFull();
        if (confirmed && fixes.due)
          withHeavyRuns(paths.root, (heavy) =>
            heavy.confirmed('safety-net', at),
          );
        deps.out(
          confirmed
            ? 'Dispatched full main CI safety net.'
            : 'Full main CI dispatch was not confirmed.',
        );
      }
    }
    save();
    diagnose(deps, state, history, runs, settings, save);
    processReverts(deps, state, history, runs, settings, save);
  });
}
