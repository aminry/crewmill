/**
 * The truth test: does the dashboard show what GitHub, production and Actions
 * say? `gatherTruth` reads them (gh, git, the health endpoints); `compare`
 * lists every place the dashboard's model disagrees. The views are rendered
 * from the model (and tested to be), so a model that agrees means a page
 * that agrees.
 *
 * CI runs `compare` and the parsing on fixtures (test/truth.test.ts); the
 * `truth.ts` script (run by launchd every 15 minutes, installed by install.sh)
 * runs it against the live state and writes `truth-latest.json`, which the
 * page shows: what it found, or that it is clean, with its age.
 */
import { actionsCollector } from '../../collectors/actions.ts';
import { emptyState } from '../../fold.ts';
import { factoryPaths, type Paths } from '../../log.ts';
import { realRunner } from '../../runner.ts';
import type { RunWatchHook } from '../../watch-hook.ts';
import { PRODUCT } from '../../project.ts';
import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { trainName } from '../../landings.ts';
import { LockBusyError, withLock } from '../../lock.ts';
import { REPO } from '../../mergify-landed.ts';
import { RECENT, sameSha, type Model, type PrView } from './model.ts';

export interface Truth {
  /** When it was read. */
  at: string;
  openPrs: {
    n: number;
    draft: boolean;
    /** Carries Mergify's `queued` label. Unread by older snapshots. */
    queued?: boolean;
    createdAt?: string;
  }[];
  /** PRs closed or merged lately: shown as open by a snapshot just before. */
  recentlyClosed?: { n: number; closedAt: string }[];
  /** Train commits on main in the last day (`Train N:` / `Hand Train N:`). */
  landedTrains: { n: string; sha: string; at: string }[];
  /**
   * Pull requests GitHub merged into main lately, with their commits. This is
   * GitHub's own record, so a landing the dashboard's reader of main drops is
   * found.
   */
  mergedPulls: { n: number; sha: string; at: string }[];
  mainSha?: string;
  /** When main's head was committed. */
  mainAt?: string;
  productionSha?: string;
  stagingSha?: string;
  /** The newest gate run on the staging build; null when there is none. */
  stagingGate?: { conclusion: string; at: string } | null;
  /** The newest finished production smoke run. */
  smoke?: { conclusion: string; at: string } | null;
}

export interface Finding {
  view: string;
  check: string;
  truth: string;
  shown: string;
  /** The individual discrepancies behind a grouped display line. */
  parts?: Finding[];
  /** The build whose gate was compared, when this is a gate finding. */
  build?: string;
}

/** A landing this close to the edge of the day's window isn't judged. */
const EDGE = 10 * 60_000;

const GATE_STATE: Record<string, string> = {
  success: 'passed',
  failure: 'failed',
  cancelled: 'failed',
  timed_out: 'failed',
  in_progress: 'running',
  queued: 'running',
};
const SMOKE_STATE: Record<string, string> = {
  success: 'passed',
  failure: 'failed',
  cancelled: 'failed',
  timed_out: 'failed',
};

const short = (sha: string | undefined) => (sha ? sha.slice(0, 8) : 'nothing');
const list = (items: (string | number)[]) =>
  items.length ? items.map((n) => `#${n}`).join(' ') : 'none';

export function compare(model: Model, truth: Truth): Finding[] {
  const found: Finding[] = [];
  const add = (
    view: string,
    check: string,
    truthText: string,
    shown: string,
    extra: Pick<Finding, 'parts' | 'build'> = {},
  ) => found.push({ view, check, truth: truthText, shown, ...extra });
  const addGroup = (
    check: string,
    truthText: string,
    shown: string,
    parts: { shown: string; truth?: string }[],
  ) =>
    add(
      'Landing',
      check,
      truthText,
      shown,
      parts.length > 1
        ? {
            parts: parts.map((part) => ({
              view: 'Landing',
              check,
              truth: part.truth ?? truthText,
              shown: part.shown,
            })),
          }
        : {},
    );

  // Landing: every open PR is on the rail, as a ticket or riding a train.
  const tickets = new Map<number, PrView>();
  const riding = new Set<number>();
  for (const station of model.rail)
    for (const ticket of station.tickets) {
      if (ticket.type === 'pr') tickets.set(Number(ticket.pr.n), ticket.pr);
      if (ticket.type === 'train' && ticket.train.state !== 'landed') {
        for (const n of ticket.train.members) riding.add(n);
        // The train's own pull request is the train on the rail, not a PR missing from it.
        if (ticket.train.pr) riding.add(ticket.train.pr);
      }
    }
  // What changed just before or after the snapshot isn't the page's fault:
  // the collector writes every 2 minutes.
  const stateAt =
    Date.parse(model.freshness.generatedAt ?? '') || Date.parse(truth.at);
  const settled = (at: string | undefined) =>
    !at || Date.parse(at) <= stateAt - EDGE;
  const open = new Set(truth.openPrs.map((pr) => pr.n));
  const lately = new Set(
    (truth.recentlyClosed ?? [])
      .filter((pr) => !settled(pr.closedAt))
      .map((pr) => pr.n),
  );
  const missing = truth.openPrs
    .filter(
      (pr) => settled(pr.createdAt) && !tickets.has(pr.n) && !riding.has(pr.n),
    )
    .map((pr) => pr.n);
  if (missing.length)
    addGroup(
      'open PRs on the rail',
      `${truth.openPrs.length} open`,
      `missing ${list(missing)}`,
      missing.map((n) => ({ shown: `missing #${n}` })),
    );
  const closed = [...tickets.keys(), ...riding].filter(
    (n) => !open.has(n) && !lately.has(n),
  );
  if (closed.length)
    addGroup(
      'open PRs on the rail',
      'not open',
      list([...new Set(closed)]),
      [...new Set(closed)].map((n) => ({ shown: `#${n}` })),
    );
  const badges = truth.openPrs.filter(
    (pr) => tickets.has(pr.n) && tickets.get(pr.n)!.draft !== pr.draft,
  );
  if (badges.length)
    addGroup(
      'draft badges',
      badges.map((pr) => `#${pr.n} ${pr.draft ? 'draft' : 'ready'}`).join(', '),
      `wrong on ${list(badges.map((pr) => pr.n))}`,
      badges.map((pr) => ({
        shown: `wrong on #${pr.n}`,
        truth: `#${pr.n} ${pr.draft ? 'draft' : 'ready'}`,
      })),
    );
  // A PR ready for Mergify shows `queued` once Mergify labelled it, else `ready`.
  const queueBadges = truth.openPrs.filter(
    (pr) =>
      !pr.draft &&
      pr.queued !== undefined &&
      tickets.has(pr.n) &&
      tickets.get(pr.n)!.queue !== (pr.queued ? 'queued' : 'ready'),
  );
  if (queueBadges.length)
    addGroup(
      'queue badges',
      queueBadges
        .map((pr) => `#${pr.n} ${pr.queued ? 'queued' : 'ready'}`)
        .join(', '),
      `wrong on ${list(queueBadges.map((pr) => pr.n))}`,
      queueBadges.map((pr) => ({
        shown: `wrong on #${pr.n}`,
        truth: `#${pr.n} ${pr.queued ? 'queued' : 'ready'}`,
      })),
    );

  // Landed: the trains that landed in the last day, away from its edges.
  const now = Date.parse(truth.at);
  const inside = (at: string) => {
    const age = now - Date.parse(at);
    return age >= 0 && age <= RECENT - EDGE && settled(at);
  };
  const truthTrains = truth.landedTrains
    .filter((train) => inside(train.at))
    .map((train) => train.n);
  const shownTrains = new Set(model.landed.map((train) => train.n));
  const notShown = truthTrains.filter((n) => !shownTrains.has(n));
  if (notShown.length)
    addGroup(
      'trains landed in the last day',
      `${truthTrains.length} landed`,
      `missing ${notShown.map((n) => `Train ${n}`).join(', ')}`,
      notShown.map((n) => ({ shown: `missing Train ${n}` })),
    );
  // Whatever landed it (a train, the merge queue, a hand), a pull request
  // merged into main has a landing row with that commit.
  const merged = 'pull requests merged into main in the last day';
  const rowless = truth.mergedPulls.filter(
    (pull) =>
      inside(pull.at) &&
      !model.landed.some((row) => sameSha(row.sha, pull.sha)),
  );
  if (rowless.length)
    addGroup(
      merged,
      `${truth.mergedPulls.filter((pull) => inside(pull.at)).length} merged`,
      `no landing for ${rowless.map((pull) => `#${pull.n}`).join(', ')}`,
      rowless.map((pull) => ({ shown: `no landing for #${pull.n}` })),
    );
  const unmerged = model.landed.filter(
    (row) =>
      row.n.startsWith('pr-') &&
      !truth.mergedPulls.some(
        (pull) =>
          sameSha(row.sha, pull.sha) &&
          now - Date.parse(pull.at) <= RECENT + EDGE,
      ),
  );
  if (unmerged.length)
    addGroup(
      merged,
      'only what GitHub merged in it',
      `${unmerged.map((row) => trainName(row.n)).join(', ')} as landed, though it was not`,
      unmerged.map((row) => ({
        shown: `${trainName(row.n)} as landed, though it was not`,
      })),
    );
  // And the reverse: every train shown as landed in the last day did land
  // in it (a train from November shown as landed minutes ago is a finding).
  const landedInDay = new Set(
    truth.landedTrains
      .filter((train) => now - Date.parse(train.at) <= RECENT + EDGE)
      .map((train) => train.n),
  );
  const notLanded = model.landed
    .map((train) => train.n)
    // A pull request's own landing is checked against GitHub above.
    .filter((n) => !n.startsWith('pr-') && !landedInDay.has(n));
  if (notLanded.length) {
    const first = notLanded
      .slice(0, 6)
      .map((n) => `Train ${n}`)
      .join(', ');
    const more =
      notLanded.length > 6 ? ` and ${notLanded.length - 6} more` : '';
    addGroup(
      'trains landed in the last day',
      `only the ${landedInDay.size} that landed in it`,
      `${first}${more} as landed, though they did not`,
      notLanded.map((n) => ({
        shown: `Train ${n} as landed, though they did not`,
      })),
    );
  }

  if (
    truth.mainSha &&
    settled(truth.mainAt) &&
    !sameSha(model.main?.sha, truth.mainSha)
  )
    add('Landing', 'main’s head', short(truth.mainSha), short(model.main?.sha));
  if (
    truth.productionSha &&
    !sameSha(model.production?.sha, truth.productionSha)
  )
    add(
      'Brief',
      'the build production runs',
      short(truth.productionSha),
      short(model.production?.sha),
    );
  if (truth.stagingSha && !sameSha(model.staging?.sha, truth.stagingSha))
    add(
      'Brief',
      'the build staging runs',
      short(truth.stagingSha),
      short(model.staging?.sha),
    );

  if (truth.stagingGate !== undefined) {
    const expected = truth.stagingGate
      ? (GATE_STATE[truth.stagingGate.conclusion] ??
        truth.stagingGate.conclusion)
      : 'none';
    const shown = model.staging?.gate?.state ?? 'none';
    if (expected !== shown)
      add('Brief', 'the gate on the staging build', expected, shown, {
        build: truth.stagingSha,
      });
  }
  if (truth.smoke) {
    const expected =
      SMOKE_STATE[truth.smoke.conclusion] ?? truth.smoke.conclusion;
    const deploySmoke =
      model.production?.smokeOk === true
        ? 'passed'
        : model.production?.smokeOk === false
          ? 'failed'
          : 'not reported';
    const shown = model.smoke?.state ?? deploySmoke;
    if (expected !== shown)
      add(
        'Brief',
        'the production smoke',
        `${expected} at ${truth.smoke.at}`,
        shown,
      );
  }
  return found;
}

// ------------------------------------------------------------- reading it

export type Run = (command: string, args: string[]) => Promise<string>;
export type GetJson = (url: string) => Promise<unknown>;

const TRAIN = /^(?:Hand )?Train (\d+):/;

/**
 * The pull requests merged into main since `since`. Closed ones are read newest
 * update first until a page reaches before it (`updated_at` is never before
 * `merged_at`). A list by number or creation misses an old pull request merged
 * today, and the check then says it was not merged (2026-12-07).
 * The list can change between two reads: what is updated moves to the front and
 * shifts the rest down, so one can be met twice (kept once) or move ahead of the
 * pages already read (page 1 is read again).
 */
export async function mergedSince(
  run: Run,
  since: number,
  base = PRODUCT.base,
) {
  const found = new Map<number, Truth['mergedPulls'][number]>();
  const read = async (page: number) => {
    const listed = JSON.parse(
      await run('gh', [
        'api',
        `repos/${REPO}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`,
      ]),
    ) as {
      number: number;
      merged_at: string | null;
      merge_commit_sha: string | null;
      updated_at: string;
    }[];
    for (const pull of listed)
      if (
        pull.merged_at &&
        pull.merge_commit_sha &&
        Date.parse(pull.merged_at) >= since
      )
        found.set(pull.number, {
          n: pull.number,
          sha: pull.merge_commit_sha,
          at: pull.merged_at,
        });
    return listed;
  };
  for (let page = 1; page <= 20; page++) {
    const listed = await read(page);
    if (listed.length < 100 || Date.parse(listed.at(-1)!.updated_at) < since) {
      if (page > 1) await read(1);
      return [...found.values()];
    }
  }
  throw new Error('the closed pull requests of the last day were not all read');
}

interface RestOpenPull {
  number: number;
  draft?: boolean;
  created_at?: string;
  labels?: { name: string }[];
}

/**
 * Every open pull request via GitHub REST (zero GraphQL cost).
 * Fails closed if more than 10 pages (1000 open PRs) are returned.
 */
export async function openPulls(run: Run): Promise<Truth['openPrs']> {
  const byNumber = new Map<number, Truth['openPrs'][number]>();
  for (let page = 1; page <= 10; page += 1) {
    const listed = JSON.parse(
      await run('gh', [
        'api',
        `repos/${REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`,
      ]),
    ) as RestOpenPull[];
    for (const pr of listed)
      byNumber.set(pr.number, {
        n: pr.number,
        draft: Boolean(pr.draft),
        queued: (pr.labels ?? []).some((label) => label.name === 'queued'),
        createdAt: pr.created_at,
      });
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error('the open pull requests did not fit in 10 REST pages');
}

/** Reads the truth from gh, git (in `repo`, fetched first) and the health endpoints. */
export async function gatherTruth(
  run: Run,
  getJson: GetJson,
  now = Date.now(),
  actions?: { paths: Paths; invoke?: RunWatchHook },
): Promise<Truth> {
  const since = new Date(now - RECENT).toISOString();
  const json = <T>(text: string) => JSON.parse(text) as T;
  const { health, workflows } = PRODUCT;
  const stagingWorkflow = health?.staging && workflows.staging;
  const [
    openPrs,
    closed,
    mergedPulls,
    log,
    head,
    production,
    staging,
    smokeRuns,
    stagingRuns,
  ] = await Promise.all([
    openPulls(run),
    run('gh', [
      'api',
      `repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=50`,
    ]),
    mergedSince(run, now - RECENT - EDGE),
    run('git', [
      'log',
      `origin/${PRODUCT.base}`,
      `--since=${since}`,
      '--format=%H%x09%cI%x09%s',
    ]),
    run('git', ['log', '-1', '--format=%H%x09%cI', `origin/${PRODUCT.base}`]),
    health?.production ? getJson(health.production) : undefined,
    health?.staging ? getJson(health.staging) : undefined,
    workflows.productionSmoke
      ? run('gh', [
          'run',
          'list',
          '--workflow',
          workflows.productionSmoke,
          '--status',
          'completed',
          '--limit',
          '1',
          '--json',
          'conclusion,createdAt',
        ])
      : '[]',
    stagingWorkflow
      ? run('gh', [
          'run',
          'list',
          '--workflow',
          stagingWorkflow,
          // Only a dispatch is a gate: a landing or push run of the same
          // workflow would push the gate out of a plain list of 40.
          '--event',
          'workflow_dispatch',
          '--limit',
          '40',
          '--json',
          'databaseId,headSha,event,conclusion,status,createdAt',
        ])
      : '[]',
  ]);
  const build = (value: unknown) => {
    const health = value as { build?: unknown } | null;
    return typeof health?.build === 'string' ? health.build : undefined;
  };
  const stagingSha = build(staging);
  // A gate is a dispatched staging run; the push deploy is a workflow_run.
  const dispatches = json<
    {
      databaseId: number;
      headSha: string;
      event: string;
      conclusion: string;
      status: string;
      createdAt: string;
    }[]
  >(stagingRuns)
    .filter(
      (item) =>
        item.event === 'workflow_dispatch' &&
        stagingSha !== undefined &&
        sameSha(item.headSha, stagingSha),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  // A dispatch can succeed and run no hosted test (staging's budgets, or a
  // superseded build): the newest run that tested something counts.
  let gate: Truth['stagingGate'] = null;
  for (const item of dispatches) {
    if (item.status === 'completed' && item.conclusion === 'success') {
      const { jobs } = JSON.parse(
        await run('gh', [
          'run',
          'view',
          String(item.databaseId),
          '--json',
          'jobs',
        ]),
      ) as {
        jobs?: { steps?: { name: string; conclusion: string }[] }[];
      };
      const tested = jobs?.some((job) =>
        job.steps?.some(
          (step) =>
            step.name === 'Run hosted staging suite' &&
            step.conclusion === 'success',
        ),
      );
      if (!tested) continue;
    }
    let conclusion =
      item.status === 'completed' ? item.conclusion : item.status;
    if (item.status === 'completed' && item.conclusion === 'failure') {
      // Empty history forces the actions hook to inspect completed gates
      // independently of the dashboard's stored classification.
      const result = actionsCollector(actions?.invoke).collect({
        paths: actions?.paths ?? factoryPaths(),
        now: new Date(now),
        state: emptyState(),
        env: process.env,
        run: realRunner,
      });
      const matches = result.observations.filter(
        (entry) => entry.subject === `gate:${item.databaseId}`,
      );
      const observed = matches.length === 1 ? matches[0] : undefined;
      if (observed?.state === 'blocked-budget') conclusion = 'blocked-budget';
      else if (observed?.state !== 'failed')
        throw new ListUnavailable(
          `truth: cannot classify staging gate ${item.databaseId}`,
        );
    }
    gate = { conclusion, at: item.createdAt };
    break;
  }
  const smoke = json<{ conclusion: string; createdAt: string }[]>(smokeRuns)[0];
  const [mainSha, mainAt] = head.trim().split('\t');
  return {
    at: new Date(now).toISOString(),
    openPrs,
    recentlyClosed: json<{ number: number; closed_at?: string | null }[]>(
      closed,
    )
      .filter((pr): pr is { number: number; closed_at: string } =>
        Boolean(pr.closed_at),
      )
      .map((pr) => ({ n: pr.number, closedAt: pr.closed_at })),
    mergedPulls,
    landedTrains: log
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const [sha, at, subject] = line.split('\t');
        const match = TRAIN.exec(subject ?? '');
        return match && sha && at
          ? [{ n: match[1]!, sha, at: new Date(at).toISOString() }]
          : [];
      }),
    mainSha: mainSha || undefined,
    mainAt: mainAt ? new Date(mainAt).toISOString() : undefined,
    productionSha: build(production),
    stagingSha,
    stagingGate: stagingWorkflow ? gate : undefined,
    smoke: !workflows.productionSmoke
      ? undefined
      : smoke
        ? { conclusion: smoke.conclusion, at: smoke.createdAt }
        : null,
  };
}

/**
 * How git reports that another process moved the remote-tracking ref while
 * this fetch was updating it: Homebrew git 2.53 says "incorrect old value
 * provided", Apple git 2.54 says "cannot lock ref ... is at X but expected Y".
 * The product checkout shares its git dir with other checkouts and jobs, so a
 * second fetch of the same branch can land at the same moment (#285).
 */
const REF_RACE =
  /incorrect old value provided|cannot lock ref '[^']+': is at [0-9a-f]+ but expected [0-9a-f]+/;

/** How long to wait before the one retry: long enough for the other fetch to finish. */
export const REF_RACE_RETRY_MS = 2_000;

const errorText = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  const stderr = (error as { stderr?: unknown }).stderr;
  return typeof stderr === 'string'
    ? `${error.message}\n${stderr}`
    : error.message;
};

/**
 * Fetch the product's base branch. A fetch that loses the race for the
 * remote-tracking ref to another fetch is retried once after a short wait,
 * and only a second failure (or any other error) is thrown. Returns whether
 * it retried, so the job can say so in its log.
 */
export async function fetchBase(
  run: Run,
  base: string,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ retried: boolean }> {
  const args = ['fetch', '--quiet', 'origin', base];
  try {
    await run('git', args);
    return { retried: false };
  } catch (error) {
    if (!REF_RACE.test(errorText(error))) throw error;
    await wait(REF_RACE_RETRY_MS);
    await run('git', args);
    return { retried: true };
  }
}

export interface StateSnapshot {
  model: Model;
  generatedAt?: string;
}

export interface RecheckResult {
  truth: Truth;
  findings: Finding[];
  stateAt?: string;
  rechecked: boolean;
  refreshFailed?: true;
}

/**
 * Compare the dashboard model against live truth. When any mismatch appears on
 * the first read, run `collectFresh` once, reload the state, re-gather live
 * truth, and compare again so short collector lag (e.g. a PR's draft or queue
 * badge changing between 2-minute collect ticks) does not turn the check red.
 * Keep the initial observations if the refresh did not complete, marking
 * them unconfirmed so they cannot produce a mismatch verdict.
 */
export async function checkWithRecheck(deps: {
  readState: () => StateSnapshot | null;
  gather: () => Promise<Truth>;
  collectFresh: () => Promise<void | boolean>;
  onCollectError?: (error: unknown) => void;
}): Promise<RecheckResult | null> {
  const first = deps.readState();
  if (!first) return null;
  const firstTruth = await deps.gather();
  const firstFindings = compare(first.model, firstTruth);
  if (firstFindings.length === 0)
    return {
      truth: firstTruth,
      findings: firstFindings,
      stateAt: first.generatedAt,
      rechecked: false,
    };
  let refreshed = false;
  try {
    refreshed = (await deps.collectFresh()) !== false;
  } catch (error) {
    deps.onCollectError?.(error);
    if (!(error instanceof LockBusyError)) throw error;
  }
  const second = refreshed ? deps.readState() : null;
  if (!second)
    return {
      truth: firstTruth,
      findings: firstFindings,
      stateAt: first.generatedAt,
      rechecked: true,
      refreshFailed: true,
    };
  const secondTruth = await deps.gather();
  return {
    truth: secondTruth,
    findings: compare(second.model, secondTruth),
    stateAt: second.generatedAt,
    rechecked: true,
  };
}

export interface TruthReport {
  at: string;
  stateAt?: string;
  /** The observed snapshot may be newer than the successful confirmation history during a deferral. */
  observedStateAt?: string;
  findings: Finding[];
  /** Missing in reports written before confirmation across passes. */
  pendingFindings?: Finding[];
  deferred?: true;
  deferredSince?: string;
}

export function readTruthReport(path: string): TruthReport | undefined {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8')) as TruthReport;
    if (typeof report?.at === 'string' && Array.isArray(report.findings))
      return report;
  } catch {
    // A missing or unreadable previous report cannot confirm a finding.
  }
}

const DEFERRAL_LIMIT_MS = 60 * 60_000;

export function truthDeferralExpired(report: TruthReport): boolean {
  return (
    report.deferred === true &&
    Date.parse(report.at) - Date.parse(report.deferredSince ?? '') >=
      DEFERRAL_LIMIT_MS
  );
}

export function truthExitCode(report: TruthReport): number {
  return report.findings.length || truthDeferralExpired(report) ? 1 : 0;
}

function sameFinding(old: Finding, finding: Finding): boolean {
  return (
    old?.view === finding.view &&
    old.check === finding.check &&
    old.shown === finding.shown &&
    (old.build === finding.build || sameSha(old.build, finding.build)) &&
    // The expected badge value distinguishes opposite transitions on a PR;
    // the expected gate value distinguishes transitions on the same build.
    // Other truth text can contain changing counts, SHAs and timestamps.
    (![
      'draft badges',
      'queue badges',
      'the gate on the staging build',
    ].includes(finding.check) ||
      old.truth === finding.truth)
  );
}

/**
 * A change can occur even between a fresh collect and the second truth
 * read. Confirm a finding only when it also appeared after a successful
 * refresh on an earlier snapshot. A failed refresh preserves that evidence.
 */
export function confirmTruth(
  result: RecheckResult,
  previous?: TruthReport,
): TruthReport {
  const prior =
    previous &&
    Array.isArray(previous.pendingFindings) &&
    Array.isArray(previous.findings)
      ? previous
      : undefined;
  const pendingFindings: Finding[] = [];
  const observations = result.findings.flatMap(
    (finding) => finding.parts ?? [finding],
  );
  const report: TruthReport = {
    at: result.truth.at,
    stateAt: result.stateAt,
    observedStateAt: result.stateAt,
    findings: [],
    pendingFindings,
  };
  const newer =
    Date.parse(result.stateAt ?? '') > Date.parse(prior?.stateAt ?? '');
  if (result.refreshFailed) {
    // Keep the last successfully checked snapshot and its evidence until
    // another refresh succeeds. A first deferred observation is display
    // information only, with no successful snapshot to confirm against.
    // A newer initial snapshot can show a previously confirmed finding has
    // cleared, even if another discrepancy still needs a fresh collect.
    const confirmed = prior?.findings ?? [];
    return {
      ...report,
      stateAt: prior?.stateAt,
      findings: newer
        ? confirmed.filter((old) =>
            observations.some((finding) => sameFinding(old, finding)),
          )
        : confirmed,
      pendingFindings: prior?.pendingFindings ?? observations,
      deferred: true,
      deferredSince: prior?.deferredSince ?? report.at,
    };
  }
  const earlier = [
    ...(prior?.findings ?? []),
    ...(newer ? (prior?.pendingFindings ?? []) : []),
  ];
  for (const finding of observations) {
    const confirmed = earlier.some((old) => sameFinding(old, finding));
    if (confirmed) report.findings.push(finding);
    else pendingFindings.push(finding);
  }
  return report;
}

/** Only one writer can consume confirmation history at a time. A manual
 * check can finish after the timer's newer observation, so compare both
 * times before replacing the report under the lock. */
export function updateTruthReport(
  path: string,
  result: RecheckResult,
  timeoutMs = 30_000,
): { report: TruthReport; written: boolean } {
  return withLock(
    `${path}.lock`,
    () => {
      const previous = readTruthReport(path);
      const observedAt = Date.parse(result.stateAt ?? '');
      const priorObservedAt = Date.parse(
        previous?.observedStateAt ?? previous?.stateAt ?? '',
      );
      if (
        previous &&
        (Date.parse(result.truth.at) <= Date.parse(previous.at) ||
          (Number.isFinite(priorObservedAt) &&
            (!Number.isFinite(observedAt) || observedAt < priorObservedAt)))
      )
        return { report: previous, written: false };
      const report = {
        ...confirmTruth(result, previous),
        rechecked: result.rechecked,
        truth: result.truth,
      };
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', {
          mode: 0o600,
          flag: 'wx',
        });
        chmodSync(temp, 0o600);
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
      return { report, written: true };
    },
    { timeoutMs },
  );
}

export class ListUnavailable extends Error {}

export function pullList(command: string, args: string[]) {
  return (
    command === 'gh' &&
    args[0] === 'api' &&
    args[1]?.startsWith(`repos/${REPO}/pulls?`)
  );
}

export function truthList(command: string, args: string[]) {
  return (
    pullList(command, args) ||
    (command === 'gh' && args[0] === 'run' && args[1] === 'list')
  );
}

export function retryLists(
  run: Run,
  pause = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Run {
  let verified: Promise<string> | undefined;
  return async (command, args) => {
    if (!truthList(command, args)) return run(command, args);
    for (let attempt = 0; ; attempt++) {
      try {
        const output = await run(command, args);
        if (pullList(command, args)) verified = Promise.resolve(output);
        return output;
      } catch (error) {
        const child = error as { code?: string; killed?: boolean };
        if (child?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
        const answer = child?.killed
          ? 'timed out after 14s'
          : (errorText(error).trim().split(/\r?\n/).at(-1) ?? '');
        if (/HTTP 404/i.test(answer)) {
          if (!pullList(command, args)) throw error;
          verified ??= run('gh', ['api', `repos/${REPO}`]);
          await verified;
        } else if (
          !/HTTP 5\d\d|timeout|timed out|ETIMEDOUT|context deadline exceeded|secondary rate limit/i.test(
            answer,
          )
        )
          throw error;
        if (attempt === 2)
          throw new ListUnavailable(`truth: gh ${args.join(' ')}: ${answer}`);
        await pause(5000 * (attempt + 1));
      }
    }
  };
}

export function listFailureExit(
  error: unknown,
  path: string,
  now = Date.now(),
) {
  if (!(error instanceof ListUnavailable)) throw error;
  console.error(error.message);
  const prior = readTruthReport(path);
  return prior &&
    truthExitCode(prior) === 0 &&
    now - Date.parse(prior.deferredSince ?? prior.at) < DEFERRAL_LIMIT_MS
    ? 0
    : 1;
}
