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
import { PRODUCT } from '../../project.ts';
import { trainName } from '../../landings.ts';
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
  const add = (view: string, check: string, truthText: string, shown: string) =>
    found.push({ view, check, truth: truthText, shown });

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
    add(
      'Landing',
      'open PRs on the rail',
      `${truth.openPrs.length} open`,
      `missing ${list(missing)}`,
    );
  const closed = [...tickets.keys(), ...riding].filter(
    (n) => !open.has(n) && !lately.has(n),
  );
  if (closed.length)
    add(
      'Landing',
      'open PRs on the rail',
      'not open',
      list([...new Set(closed)]),
    );
  const badges = truth.openPrs
    .filter((pr) => tickets.has(pr.n) && tickets.get(pr.n)!.draft !== pr.draft)
    .map((pr) => pr.n);
  if (badges.length)
    add(
      'Landing',
      'draft badges',
      'GitHub’s draft flag',
      `wrong on ${list(badges)}`,
    );
  // A PR ready for Mergify shows `queued` once Mergify labelled it, else `ready`.
  const queueBadges = truth.openPrs
    .filter(
      (pr) =>
        !pr.draft &&
        pr.queued !== undefined &&
        tickets.has(pr.n) &&
        tickets.get(pr.n)!.queue !== (pr.queued ? 'queued' : 'ready'),
    )
    .map((pr) => pr.n);
  if (queueBadges.length)
    add(
      'Landing',
      'queue badges',
      'ready, or queued by Mergify’s label',
      `wrong on ${list(queueBadges)}`,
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
    add(
      'Landing',
      'trains landed in the last day',
      `${truthTrains.length} landed`,
      `missing ${notShown.map((n) => `Train ${n}`).join(', ')}`,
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
    add(
      'Landing',
      merged,
      `${truth.mergedPulls.filter((pull) => inside(pull.at)).length} merged`,
      `no landing for ${rowless.map((pull) => `#${pull.n}`).join(', ')}`,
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
    add(
      'Landing',
      merged,
      'only what GitHub merged in it',
      `${unmerged.map((row) => trainName(row.n)).join(', ')} as landed, though it was not`,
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
    add(
      'Landing',
      'trains landed in the last day',
      `only the ${landedInDay.size} that landed in it`,
      `${first}${more} as landed, though they did not`,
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
      add('Brief', 'the gate on the staging build', expected, shown);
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
 * today, and the check then says it was not merged (#1932, 2026-12-07).
 * The list can change between two reads: what is updated moves to the front and
 * shifts the rest down, so one can be met twice (kept once) or move ahead of the
 * pages already read (page 1 is read again).
 */
export async function mergedSince(run: Run, since: number) {
  const found = new Map<number, Truth['mergedPulls'][number]>();
  const read = async (page: number) => {
    const listed = JSON.parse(
      await run('gh', [
        'api',
        `repos/${REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${page}`,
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
 * Every open pull request via GitHub REST (zero GraphQL cost, issue 1650).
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
): Promise<Truth> {
  const since = new Date(now - RECENT).toISOString();
  const json = <T>(text: string) => JSON.parse(text) as T;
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
    getJson(PRODUCT.health.production),
    getJson(PRODUCT.health.staging),
    run('gh', [
      'run',
      'list',
      '--workflow',
      PRODUCT.workflows.productionSmoke,
      '--status',
      'completed',
      '--limit',
      '1',
      '--json',
      'conclusion,createdAt',
    ]),
    run('gh', [
      'run',
      'list',
      '--workflow',
      PRODUCT.workflows.staging,
      '--limit',
      '40',
      '--json',
      'databaseId,headSha,event,conclusion,status,createdAt',
    ]),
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
  let gate: (typeof dispatches)[number] | undefined;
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
    gate = item;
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
    stagingGate: gate
      ? {
          conclusion:
            gate.status === 'completed' ? gate.conclusion : gate.status,
          at: gate.createdAt,
        }
      : null,
    smoke: smoke ? { conclusion: smoke.conclusion, at: smoke.createdAt } : null,
  };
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
}

/**
 * Compare the dashboard model against live truth. When any mismatch appears on
 * the first read, run `collectFresh` once, reload the state, re-gather live
 * truth, and compare again so short collector lag (e.g. a PR's draft or queue
 * badge changing between 2-minute collect ticks) does not turn the check red.
 * A real mismatch that survives the fresh collect still fails, and a failed
 * collect never masks the initial findings.
 */
export async function checkWithRecheck(deps: {
  readState: () => StateSnapshot | null;
  gather: () => Promise<Truth>;
  collectFresh: () => Promise<void>;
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
  try {
    await deps.collectFresh();
  } catch (error) {
    deps.onCollectError?.(error);
    return {
      truth: firstTruth,
      findings: firstFindings,
      stateAt: first.generatedAt,
      rechecked: true,
    };
  }
  const second = deps.readState();
  if (!second)
    return {
      truth: firstTruth,
      findings: firstFindings,
      stateAt: first.generatedAt,
      rechecked: true,
    };
  const secondTruth = await deps.gather();
  return {
    truth: secondTruth,
    findings: compare(second.model, secondTruth),
    stateAt: second.generatedAt,
    rechecked: true,
  };
}
