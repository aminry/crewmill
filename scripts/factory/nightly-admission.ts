import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  isId,
  isNightly,
  heavyRunHold,
  isRelease,
  mainCIRuns,
  releaseBranchRuns,
  releaseHold,
  releaseWindowHold,
  releaseWindowKey,
  RELEASE_STATE_UNREADABLE,
  type CIProject,
  type CIRun,
} from './release-ci.ts';
import type { Runner } from './runner.ts';
import { fixRunAt, withHeavyRuns } from './heavy-runs.ts';
import { isRecord } from './watch-hook.ts';

const HOUR = 3_600_000;
const DUE_DELAY = 5 * 60_000;
const RETRY = 30 * 60_000;
const WINDOW = 30 * HOUR;
const DAY = 24 * HOUR;

function nightlyDay(at: number) {
  return Math.floor((at - 3 * HOUR) / DAY) * DAY + 3 * HOUR;
}

interface NightlyState {
  firstObserved?: number;
  fixesDay?: number;
  latestPassed?: number;
  deferredDay?: number;
  deferredReason?: string;
  dispatchAt?: number;
  skipped?: { day: number; at: number; releaseId: number; reason: string };
  cancelled?: number[];
}

const stateFile = (root: string) => join(root, 'nightly-admission.json');

function isNightlyState(value: unknown, now: number): value is NightlyState {
  if (!isRecord(value)) return false;
  const timestamp = (at: unknown): at is number =>
    typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at <= now;
  if (
    [
      value.firstObserved,
      value.latestPassed,
      value.deferredDay,
      value.dispatchAt,
      value.fixesDay,
    ].some((at) => at !== undefined && !timestamp(at))
  )
    return false;
  if (
    value.deferredReason !== undefined &&
    typeof value.deferredReason !== 'string'
  )
    return false;
  if (
    value.cancelled !== undefined &&
    (!Array.isArray(value.cancelled) || !value.cancelled.every(isId))
  )
    return false;
  const skipped = value.skipped;
  return (
    skipped === undefined ||
    (isRecord(skipped) &&
      timestamp(skipped.day) &&
      timestamp(skipped.at) &&
      isId(skipped.releaseId) &&
      typeof skipped.reason === 'string')
  );
}

function read(root: string, now: number): NightlyState | null {
  try {
    const value: unknown = JSON.parse(readFileSync(stateFile(root), 'utf8'));
    return isNightlyState(value, now) ? value : null;
  } catch {
    return null;
  }
}

function save(root: string, state: NightlyState) {
  const file = stateFile(root);
  const temp = `${file}.${process.pid}.new`;
  try {
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function completedNightlies(runs: CIRun[]) {
  return runs.filter((item) => {
    if (
      !isNightly(item) ||
      item.status !== 'completed' ||
      item.conclusion !== 'success'
    )
      return false;
    if (item.event !== 'schedule') return true;
    // On existing installations a successful scheduled duplicate may have
    // skipped every suite. Apply the existing same-day dedup rules to it.
    const created = Date.parse(item.created_at);
    return !runs.some(
      (other) =>
        other.id !== item.id &&
        isNightly(other) &&
        other.conclusion !== 'cancelled' &&
        nightlyDay(Date.parse(other.created_at)) === nightlyDay(created) &&
        (other.event === 'workflow_dispatch'
          ? Date.parse(other.created_at) <= Date.parse(item.updated_at)
          : Date.parse(other.created_at) < created ||
            (Date.parse(other.created_at) === created && other.id < item.id)),
    );
  });
}

export function nightlyAdmission({
  root,
  now,
  run,
  project,
  fixes,
  freeze,
  out,
}: {
  root: string;
  now: Date;
  run: Runner;
  project: CIProject & { pool: string };
  fixes?: (
    dispatches: CIRun[] | null,
    schedules: CIRun[] | null,
  ) => import('./full-run-fixes.ts').FixDecision;
  freeze: () => boolean | null;
  out: (line: string) => void;
}) {
  const at = now.getTime();
  const day = nightlyDay(at);
  const state = read(root, at) ?? {};
  state.firstObserved ??= at;
  const dispatches = mainCIRuns(run, project, 'workflow_dispatch');
  const schedules = mainCIRuns(run, project, 'schedule');
  if (dispatches && schedules) {
    const passed = completedNightlies([...dispatches, ...schedules]);
    const latestPassed = Math.max(
      state.latestPassed ?? 0,
      ...passed
        .map((item) => Date.parse(item.updated_at))
        .filter((completed) => completed <= at),
    );
    if (latestPassed) state.latestPassed = latestPassed;
    state.firstObserved = Math.min(
      state.firstObserved,
      ...[...dispatches, ...schedules]
        .filter(isNightly)
        .map((item) => Date.parse(item.created_at)),
    );
  }
  save(root, state);
  if (at - day < DUE_DELAY || existsSync(join(root, 'nightly-dispatch.off')))
    return;
  // Today's nightly started or was credited, and none waits in the queue to
  // be preempted: nothing to hold or record (a hold read now would only log a
  // deferral for every later heavy run of the day).
  if (dispatches && schedules) {
    const today = [...dispatches, ...schedules].filter(
      (item) => isNightly(item) && !state.cancelled?.includes(item.id),
    );
    if (
      !today.some((item) => item.status === 'queued') &&
      (state.skipped?.day === day ||
        today.some((item) => Date.parse(item.created_at) >= day))
    )
      return;
  }
  const branches = dispatches && releaseBranchRuns(run, project);
  const hold =
    releaseWindowHold(root, now) ??
    releaseHold(
      dispatches && branches ? [...dispatches, ...branches] : null,
      freeze(),
    ) ??
    heavyRunHold(dispatches, 'nightly');
  if (hold === RELEASE_STATE_UNREADABLE) return;
  if (hold) {
    // A refresh of the window's end time is the same deferral.
    if (
      state.deferredDay !== day ||
      releaseWindowKey(state.deferredReason ?? '') !== releaseWindowKey(hold)
    ) {
      state.deferredDay = day;
      state.deferredReason = hold;
      out(`Deferred the nightly: ${hold}.`);
    }
    // A schedule may still fire during rollout. Preempt only nightlies that
    // have not started, and record the exact cancellation to suppress the red.
    if (dispatches && schedules) {
      for (const nightly of [...dispatches, ...schedules].filter(isNightly)) {
        if (
          nightly.status !== 'queued' ||
          state.cancelled?.includes(nightly.id)
        )
          continue;
        const result = run(
          'gh',
          ['run', 'cancel', String(nightly.id), '-R', project.repo],
          { timeoutMs: 10_000 },
        );
        if (result.code === 0) {
          state.cancelled = [...(state.cancelled ?? []).slice(-49), nightly.id];
          save(root, state);
          out(`Cancelled queued nightly ${nightly.id}: ${hold}.`);
        }
      }
    }
    save(root, state);
    return;
  }
  // Preempt queued runs for release priority above, even on a credited day.
  const decision = fixes?.(dispatches, schedules);
  if (decision?.awaiting) return;
  if (decision?.hold) {
    withHeavyRuns(root, (heavy) => heavy.fixes(decision.hold));
    state.fixesDay = day;
    save(root, state);
    return;
  }
  if ((fixRunAt(root) ?? 0) >= day + DUE_DELAY && !decision?.due) {
    state.fixesDay = day;
    save(root, state);
    return;
  }
  if (state.fixesDay !== undefined) {
    delete state.fixesDay;
    save(root, state);
  }
  if (!dispatches || !schedules || state.skipped?.day === day) return;
  const nightlies = [...dispatches, ...schedules].filter(
    (item) => isNightly(item) && !state.cancelled?.includes(item.id),
  );
  if (nightlies.some((item) => Date.parse(item.created_at) >= day)) return;
  if (state.dispatchAt && at - state.dispatchAt < RETRY) return;

  if (state.deferredDay === day) {
    const full = dispatches.find(
      (item) =>
        isRelease(item) &&
        item.status === 'completed' &&
        item.conclusion === 'success' &&
        Date.parse(item.updated_at) >= day,
    );
    if (full) {
      const ref = project.base.split('/').map(encodeURIComponent).join('/');
      const answer = run(
        'gh',
        [
          'api',
          `repos/${project.repo}/git/ref/heads/${ref}`,
          '--jq',
          '.object.sha',
        ],
        { timeoutMs: 10_000 },
      );
      if (answer.code === 0 && answer.stdout.trim() === full.head_sha) {
        state.skipped = {
          day,
          at,
          releaseId: full.id,
          reason: state.deferredReason ?? 'release priority',
        };
        save(root, state);
        out(
          `Skipped the nightly: release run ${full.id} passed on the current base (${state.skipped.reason}).`,
        );
        return;
      }
    }
  }

  // The safety net may have been dispatched (or be due and waiting) in the
  // other job: GitHub may not list it yet.
  const admitted = withHeavyRuns(root, (heavy) => {
    const waits = heavy.hold('nightly', at);
    if (waits) {
      if (state.deferredDay !== day || state.deferredReason !== waits) {
        state.deferredDay = day;
        state.deferredReason = waits;
        out(`Deferred the nightly: ${waits}.`);
      }
      return false;
    }
    heavy.reserved('nightly', at);
    return true;
  });
  if (!admitted) {
    save(root, state);
    return;
  }
  state.dispatchAt = at;
  save(root, state);
  for (const nightly of nightlies) {
    if (nightly.status === 'completed') continue;
    const result = run(
      'gh',
      ['run', 'cancel', String(nightly.id), '-R', project.repo],
      { timeoutMs: 10_000 },
    );
    if (result.code === 0) {
      state.cancelled = [...(state.cancelled ?? []).slice(-49), nightly.id];
      save(root, state);
    }
  }
  const sent = run(
    'gh',
    [
      'workflow',
      'run',
      project.workflow,
      '-R',
      project.repo,
      '--ref',
      project.base,
      '-f',
      'nightly=true',
      '-f',
      `pool=${project.pool}`,
    ],
    { timeoutMs: 20_000 },
  );
  if (sent.code === 0 && decision?.due)
    withHeavyRuns(root, (heavy) => heavy.confirmed('nightly', at));
  out(
    sent.code === 0
      ? 'Dispatched the nightly on the current base.'
      : 'Nightly dispatch was not confirmed; retrying in 30 minutes.',
  );
}

export function nightlyPriorityLines(
  root: string,
  now: Date,
  legacy: string[],
) {
  const state = read(root, now.getTime());
  if (!state) return legacy;
  const last =
    Math.max(
      state.latestPassed ?? 0,
      state.skipped?.at ?? 0,
      state.fixesDay === undefined ? 0 : state.fixesDay + DUE_DELAY,
    ) || state.firstObserved;
  // With no usable timestamp, only the product probe knows how long the
  // dispatcher or API has been unavailable.
  if (last === undefined) return legacy;
  const age = now.getTime() - last;
  const lines = legacy.filter((line) => {
    if (/^ACTION nightly-(missing|unreadable) /u.test(line)) return false;
    const id = Number(/^ACTION nightly-red run:(\d+) /u.exec(line)?.[1]);
    return !isId(id) || !state.cancelled?.includes(id);
  });
  if (age >= WINDOW)
    lines.push(
      `INCIDENT nightly-overdue workflow:ci stale ${Math.floor(age / 60_000)} no passing nightly or recorded release substitute in 30 hours`,
    );
  return lines;
}
