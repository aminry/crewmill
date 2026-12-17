import { perClosedIssueLines } from './task-metrics.ts';
// `crewmill status`: how things are going, for the owner's desk and the owner
// (product #3501). A short plain-text report from live local state: the
// folded event log (what the collectors read from GitHub and Paseo every two
// minutes), the watch's state lines, the merge job's last pass over the pull
// requests of the repository it merges (project.ts), the capacity file and
// Paseo's limit records, and the cost snapshots. It reads no network and sends nothing, so asking costs no
// shared quota and wakes nobody.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundleProblems, holdingBundle } from './bundles.ts';
import { BUILDER_SEATS, SEATS } from './builders.ts';
import {
  bundleBlockers,
  claimAlive,
  isBuilderLabel,
  issueUrgency,
  liveClaim,
  seatProblems,
  unownedClaimable,
  seatProblemText,
} from './claims.ts';
import { overdueOwnerSummary } from './decision-context.ts';
import { deskHoldReasons, issueDecisions } from './issue-decisions.ts';
import { deskLimit, deskLimitStatus } from './desk-limit.ts';
import type { Report } from './cost.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { trainOrder } from './landings.ts';
import { OPERATIONS_SUBJECT } from './project-operations.ts';
import { FACTORY, PRODUCT, TASK_PROJECT } from './project.ts';
import { QUEUE_WINDOW_MS, type QueueRuns } from './queue-runs.ts';
import { queueReason } from './queue-blockers.ts';
import type { readFactoryReleaseBlock } from './watch-probes.ts';
import {
  carriedFrom,
  currentHeadReviews,
  g5Approved,
  g6Missing,
  refusedCarries,
} from './review-facts.ts';
import {
  CLOSED_GRACE_MS,
  closedSince,
  elapsedTime,
  issuesNamedBy,
  writer,
  waveAllowsTaskStart,
  medianOfSorted,
  TASK_COST_WEEK_MS,
  type TaskCost,
} from './task-runner.ts';

/** The report stays within this many lines: its lists shorten to fit (fitLines). */
export const MAX_LINES = 60;
/** How far back "landed" reaches. */
const DAY_MS = 24 * 3_600_000;
/** A collector older than this is stale (the dashboard's rule). */
const STALE_MS = 10 * 60_000;

export interface StatusInput {
  state: FactoryState;
  now: Date;
  /** The watch's lines the state answers (stateWatchLines). */
  watch: string[];
  /** `crewmill capacity`'s lines. */
  capacity: string[];
  /** Today's cost so far, or null when no snapshot was taken today. */
  cost: Report | null;
  /** When the last cost snapshot was taken. */
  costAt: string | null;
  taskCosts?: readonly TaskCost[];
  /** The merge job's last pass over this repository (factory-merge.json), or null. */
  factoryMerge: { last?: string; said: Record<string, string> } | null;
  /** The last bounded read of completed queue CI runs. */
  queueRuns?: QueueRuns | null;
  factoryReleaseBlock?: ReturnType<typeof readFactoryReleaseBlock>;
  mainSafety?: string;
  mainHealth?: string;
  reviewSessions?: string;
  /** The waiting reviews and the next dispatch (review-dispatch.ts). */
  reviewQueue?: readonly string[];
  /** The finished workspaces the workspace sweep left waiting, or null before its first report. */
  workspaceSweep?: {
    at: string;
    count: number;
    reasons: readonly (readonly [string, number])[];
  } | null;
}

const clip = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 3)}...` : text;
const hhmm = (iso: string | null | undefined) =>
  iso ? `${iso.slice(11, 16)}Z` : '?';
function ago(now: Date, iso: string | null | undefined): string {
  const ms = now.getTime() - Date.parse(String(iso));
  if (!Number.isFinite(ms)) return 'never';
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === 'string')
    : [];

function taskCostLines(tasks: readonly TaskCost[], now: Date): string[] {
  const to = now.getTime();
  const recent = tasks.filter((task) => {
    const at = Date.parse(task.at);
    return at >= to - TASK_COST_WEEK_MS && at <= to;
  });
  const elapsed = recent
    .flatMap((task) => (task.elapsedMs === undefined ? [] : [task.elapsedMs]))
    .sort((a, b) => a - b);
  const priced = recent
    .filter(
      (task): task is TaskCost & { cost: number } =>
        task.cost !== null && task.cost > 0,
    )
    .sort((a, b) => a.cost - b.cost);
  const dollars = (n: number) => `$${n.toFixed(2)}`;
  const cost = priced.length
    ? `${dollars(medianOfSorted(priced.map((task) => task.cost)))} (${priced.length} priced)`
    : 'unknown';
  const duration = elapsed.length
    ? `${elapsedTime(medianOfSorted(elapsed))} (${elapsed.length} timed)`
    : 'unknown';
  const line = `Tasks (last 7 days): ${recent.length} finished, median cost ${cost}, median elapsed ${duration}`;
  const worst = priced
    .slice(-3)
    .reverse()
    .map(
      (task) =>
        `${task.issue ? `#${task.issue} ` : ''}${task.slot} ${dollars(task.cost)}${task.provider === 'codex' ? (task.unpricedRequests ? ' partial est.' : ' est.') : ''}${task.elapsedMs === undefined ? '' : ` (${elapsedTime(task.elapsedMs)})`}`,
    );
  return worst.length ? [line, `  Highest cost: ${worst.join(', ')}`] : [line];
}

/** A list the report may shorten, in its own place. */
interface List {
  items: string[];
  most: number;
  /** What the line for the rest counts, where no header above the list says it. */
  what: string;
}

/** Up to `most` of `items`, and a line for the rest. */
const capped = (items: string[], most: number, what = ''): List => ({
  items,
  most,
  what,
});

function listLines({ items, what }: List, shown: number): string[] {
  if (items.length <= shown) return items.map((item) => `  ${item}`);
  const rest = items.length - shown + 1;
  return [
    ...items.slice(0, shown - 1).map((item) => `  ${item}`),
    shown > 1
      ? `  ... and ${rest} more${what}`
      : `  ... ${rest}${what} not shown`,
  ];
}

/**
 * The report within MAX_LINES. Cutting the end would drop whole sections, the
 * cost line first, so the longest lists give up lines instead, each saying in
 * its own place how many it left out. Only when every list is at one item and
 * its count do the lists fall to the count alone, and then the blank lines go.
 * A line that is not part of a list is never dropped.
 */
function fitLines(report: readonly (string | List)[]): string[] {
  const shown = new Map<List, number>();
  let over = -MAX_LINES;
  for (const entry of report) {
    if (typeof entry === 'string') over++;
    else {
      const count = Math.min(entry.items.length, entry.most);
      shown.set(entry, count);
      over += count;
    }
  }
  for (const floor of [2, 1]) {
    while (over > 0) {
      let longest: List | undefined;
      for (const [list, count] of shown)
        if (count > floor && (!longest || count > shown.get(longest)!))
          longest = list;
      if (!longest) break;
      shown.set(longest, shown.get(longest)! - 1);
      over--;
    }
  }
  return report
    .flatMap((entry) =>
      typeof entry === 'string' ? [entry] : listLines(entry, shown.get(entry)!),
    )
    .filter((line) => line !== '' || over-- <= 0);
}

/** The owning role of a pull request subject, as the collector recorded it. */
const ownerOf = (subject: SubjectState) =>
  subject.role ??
  (typeof subject.fields.owner_role === 'string'
    ? subject.fields.owner_role
    : null);

type PullKind = 'draft' | 'review' | 'changes' | 'approved' | 'queued';

/** Where an open pull request stands, by GitHub's flags and the reviewer's verdict on its head (as the collector reads it). */
export function pullKind(
  subject: SubjectState,
  draft?: SubjectState,
): PullKind {
  const { fields } = subject;
  const labels = strings(fields.labels);
  const reviews = currentHeadReviews(subject);
  if (reviews.some(({ word }) => word === 'CHANGES')) return 'changes';
  if (fields.draft === true) return 'draft';
  if (
    draft ||
    labels.includes('queued') ||
    (typeof fields.train === 'string' && !labels.includes('dequeued'))
  )
    return 'queued';
  if (
    !Array.isArray(fields.headReviews) &&
    fields.g5Verdict === 'CHANGES' &&
    (!subject.sha || fields.g5Head === subject.sha)
  )
    return 'changes';
  // G5 approved but G6 is still owed: not ready to queue, so not "approved" (issue 4152).
  if (g5Approved(subject) && !g6Missing(subject)) return 'approved';
  return 'review';
}

function queueDraftStatus(draft: SubjectState): string {
  switch (draft.state) {
    case 'ci':
      return `${draft.id} running`;
    case 'red': {
      const jobs = draft.fields.failed_jobs;
      const bisection =
        Array.isArray(draft.fields.checking) &&
        draft.fields.checking.length > 1;
      return `${draft.id} red${typeof jobs === 'string' ? ` (${clip(jobs, 60)})` : ''}${bisection ? ', waiting for bisection' : ''}`;
    }
    case 'green':
      return `${draft.id} passed`;
    default:
      return `${draft.id} waiting for CI`;
  }
}

/** Why an open pull request is held or red, or null. */
export function pullTrouble(
  subject: SubjectState,
  draft?: SubjectState,
): string | null {
  const { fields } = subject;
  const labels = strings(fields.labels);
  const why: string[] = [];
  if (subject.state === 'blocked' || labels.includes(PRODUCT.labels.blocked))
    why.push(
      `blocked${typeof fields.reason === 'string' ? ` (${clip(fields.reason, 50)})` : ''}`,
    );
  if (labels.includes('hold')) why.push('hold');
  if (labels.includes('dequeued') && !draft && !labels.includes('queued'))
    why.push('dequeued');
  if (draft?.state === 'red')
    why.push(`queue draft ${queueDraftStatus(draft)}`);
  return why.length ? why.join(', ') : null;
}

/** The report's lines. */
export function statusLines(input: StatusInput): string[] {
  const { state, now } = input;
  const subjects = Object.values(state.subjects);
  const of = (kind: string) => subjects.filter((one) => one.kind === kind);
  const lines: (string | List)[] = [];

  // Freshness: everything below is as old as the collectors' last pass.
  const stale = Object.entries(state.collectors)
    .filter(
      ([, health]) =>
        !health.ok || now.getTime() - Date.parse(health.ts) > STALE_MS,
    )
    .map(
      ([name, health]) =>
        `${name} ${health.ok ? ago(now, health.ts) : 'failing'}`,
    );
  lines.push(
    `Factory status at ${now.toISOString().slice(0, 16)}Z: main ${state.main?.sha?.slice(0, 8) ?? '?'}, log folded ${ago(now, state.generated_at)}; ${stale.length ? `stale: ${stale.join(', ')}` : 'collectors fresh'}`,
  );

  lines.push(
    `Builder sessions: at most ${TASK_PROJECT.maxBuilderSessions} across ${SEATS.length} seats (${SEATS.map(({ role }) => role).join(', ')}), ${TASK_PROJECT.startsPerTick} starts per tick; at most ${TASK_PROJECT.maxSecondSessions ?? SEATS.length} seats may run a second session while their first only waits`,
  );
  const operation = state.subjects[OPERATIONS_SUBJECT];
  if (operation && typeof operation.fields.reason === 'string') {
    const { operator, reason, changed } = operation.fields;
    const author = typeof operator === 'string' ? ` by ${operator}` : '';
    const keys =
      Array.isArray(changed) && changed.length
        ? ` (${changed.filter((key) => typeof key === 'string').join(', ')})`
        : '';
    lines.push(
      `Operating settings updated ${ago(now, operation.updated)}${author}${keys}: ${reason}`,
    );
  }

  if (input.factoryReleaseBlock) {
    const { installed, target, conclusion } = input.factoryReleaseBlock;
    lines.push(
      `Factory app stays at ${installed.slice(0, 9)}: CI of ${target.slice(0, 9)} on main is ${conclusion}`,
    );
  }

  if (TASK_PROJECT.startWaves !== undefined) {
    const counts = new Map<string, number>();
    for (const { state, fields } of of('issue')) {
      const { wave } = fields;
      if (
        state !== 'open' ||
        fields.backlog === false ||
        waveAllowsTaskStart(wave)
      )
        continue;
      const label =
        typeof wave === 'string' && wave
          ? `wave:${/^[a-z0-9][a-z0-9-]*$/.test(wave) ? wave : JSON.stringify(wave)}`
          : 'no wave label';
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const held = [...counts].sort(([a], [b]) => a.localeCompare(b));
    lines.push(
      `Task start wave hold: ${held.map(([label, count]) => `${label} (${count})`).join(', ') || 'no open issues'}`,
    );
  }

  const limit = deskLimit(state);
  const desk = limit && deskLimitStatus(limit, now);
  if (desk) lines.push(desk);
  if (input.reviewSessions)
    lines.push(`Review sessions: ${input.reviewSessions}`);
  lines.push(...(input.reviewQueue ?? []));
  if (input.taskCosts)
    lines.push(
      ...taskCostLines(input.taskCosts, now),
      ...perClosedIssueLines(
        input.taskCosts,
        state,
        now.getTime() - TASK_COST_WEEK_MS,
        now.getTime() + 1,
      ),
    );

  const unlabelledDefects = of('issue')
    .filter(
      ({ state, fields }) =>
        state === 'open' &&
        fields.backlog !== false &&
        (fields.flaky === true || fields.bug === true) &&
        !isBuilderLabel(fields.task_role),
    )
    .map(({ id }) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .sort((a, b) => a - b);
  lines.push(
    `Open bugs and flakes without a builder label: ${unlabelledDefects.map((id) => `#${id}`).join(', ') || 'none'}`,
  );
  // An issue the task runner can never start, whatever the builders' load.
  const noSeat = seatProblems(state, now).sort(
    (a, b) => Number(a.issue.id) - Number(b.issue.id),
  );
  lines.push(
    `No seat can start: ${noSeat.length || 'none'}`,
    capped(
      noSeat.map(
        (problem) =>
          `#${problem.issue.id}: ${clip(seatProblemText(problem).replace(/\s+/g, ' '), 70)} (${clip(problem.issue.title ?? '', 50)})`,
      ),
      8,
    ),
  );

  const builderPulls = of('pr')
    .filter(
      ({ state, fields }) =>
        state !== 'landed' &&
        state !== 'closed' &&
        fields.foreign_head !== true &&
        typeof fields.branch === 'string' &&
        BUILDER_SEATS.some(({ role }) =>
          (fields.branch as string).startsWith(`${role}/`),
        ),
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
  const unmarked = builderPulls.filter(
    ({ fields }) =>
      typeof fields.owner !== 'string' &&
      fields.owner_marker_problem !== 'invalid markers' &&
      fields.owner_marker_problem !== 'repair unconfirmed',
  );
  const markerLine = ({ id, fields }: SubjectState) =>
    `#${id}: ${clip(String(fields.branch), 60)} (adopt it: crewmill-task adopt pr:${id} --for <session>)`;
  lines.push(
    `Builder PRs without an owner marker: ${unmarked.length || 'none'}`,
    capped(unmarked.map(markerLine), 8),
  );
  const invalid = builderPulls.filter(
    ({ fields }) =>
      fields.owner_marker_problem === 'invalid markers' ||
      fields.owner_marker_problem === 'repair unconfirmed',
  );
  if (invalid.length)
    lines.push(
      `Builder PRs with invalid owner markers: ${invalid.length}`,
      capped(invalid.map(markerLine), 8),
    );

  // The issues those pull requests keep from nobody: any free builder seat
  // takes the issue and adopts the pull request, whatever slot its branch
  // names (issue 4400).
  const claimable = unownedClaimable(state, now).sort(
    (a, b) =>
      issueUrgency(b.issue) - issueUrgency(a.issue) ||
      Number(a.issue.id) - Number(b.issue.id),
  );
  lines.push(
    `Unowned PR, claimable: ${claimable.length || 'none'}`,
    capped(
      claimable.map(
        ({ issue, pulls }) =>
          `#${issue.id}: ${pulls.map(({ id }) => `PR #${id}`).join(', ')}${issueUrgency(issue) ? ' (train-priority or release-critical: offered first)' : ''} (${clip(issue.title ?? '', 50)})`,
      ),
      8,
    ),
  );

  const trains = of('train').filter(
    (train) =>
      /^q\d+$/.test(train.id) &&
      ['open', 'ci', 'red', 'green'].includes(train.state ?? ''),
  );
  // A stacked draft carries earlier PRs that it does not test. The newest
  // draft that actually checks the PR wins if a replacement is also open.
  const draftsByPull = new Map<string, SubjectState>();
  for (const train of trains.sort(
    (a, b) => trainOrder(a.id) - trainOrder(b.id),
  )) {
    if (!Array.isArray(train.fields.checking)) continue;
    for (const pull of train.fields.checking)
      if (Number.isSafeInteger(pull)) draftsByPull.set(String(pull), train);
  }
  const kindOf = (pull: SubjectState) =>
    pullKind(pull, draftsByPull.get(pull.id));

  // Tasks in progress: live claims and the pull requests that name them.
  const open = of('pr').filter(
    (one) => one.state !== 'landed' && one.state !== 'closed',
  );
  const claims = of('issue')
    .map((issue) => ({
      issue,
      by:
        typeof issue.fields.claimed_by === 'string'
          ? liveClaim(issue, now, state)
          : null,
    }))
    .filter(
      (one): one is { issue: SubjectState; by: string } =>
        one.by !== null && one.issue.state !== 'closed',
    );
  lines.push('', `In progress: ${claims.length} claimed`);
  lines.push(
    capped(
      claims.map(({ issue, by }) => {
        const pulls = open
          .filter(
            (pull) =>
              strings(pull.fields.refs).includes(`issue:${issue.id}`) ||
              issuesNamedBy(pull).includes(issue.id),
          )
          .map((pull) => `#${pull.id} ${kindOf(pull)}`);
        const role = by.split(':')[0]!;
        const id = state.subjects[`agent:${role}`]?.fields.agent;
        const since =
          typeof id === 'string' && writer(role, id) === by
            ? closedSince(state, role, id)
            : undefined;
        const status = since
          ? ` (closed, holding #${issue.id} since ${hhmm(new Date(since).toISOString())})`
          : '';
        return `issue ${issue.id} ${by}${status}: ${clip(issue.title ?? '', 50)}${pulls.length ? ` -> ${pulls.join(', ')}` : ' (no PR yet)'}`;
      }),
      10,
    ),
  );

  // Pull requests by where they stand.
  const byKind = new Map<PullKind, SubjectState[]>();
  for (const pull of open) {
    const kind = kindOf(pull);
    byKind.set(kind, [...(byKind.get(kind) ?? []), pull]);
  }
  const list = (kind: PullKind) =>
    (byKind.get(kind) ?? []).flatMap((pull) => {
      const draft = draftsByPull.get(pull.id);
      // Name the reviewer the gate is waiting for, and keep the other blockers.
      const waitingFor = [
        ...(kind === 'queued' &&
        !draft &&
        !g5Approved(pull) &&
        Array.isArray(pull.fields.queueBlockers) &&
        pull.fields.queueBlockers.includes('gate')
          ? ['G5']
          : []),
        ...(g6Missing(pull) &&
        (kind === 'queued' ||
          ((kind === 'review' || kind === 'draft') && g5Approved(pull)))
          ? ['G6']
          : []),
      ];
      if (kind === 'draft' && !waitingFor.length) return [];
      const others = Array.isArray(pull.fields.queueBlockers)
        ? pull.fields.queueBlockers.filter((blocker) => blocker !== 'gate')
        : pull.fields.queueBlockers;
      const gateless = (ready: string) =>
        waitingFor.length
          ? [
              `waiting for ${waitingFor.join(' and ')}`,
              ...(Array.isArray(others) && others.length
                ? [queueReason(others, ready)]
                : []),
            ].join(', ')
          : null;
      const status =
        kind === 'approved'
          ? queueReason(
              pull.fields.queueBlockers,
              'ready for a queue request',
              'waiting for queue conditions',
            )
          : kind === 'queued'
            ? draft
              ? queueDraftStatus(draft)
              : (gateless('waiting for a queue draft') ??
                queueReason(
                  pull.fields.queueBlockers,
                  'waiting for a queue draft',
                ))
            : kind === 'review' || kind === 'draft'
              ? gateless('')
              : null;
      return `#${pull.id}${ownerOf(pull) ? ` ${ownerOf(pull)}` : ''} ${ago(now, pull.since)}${status ? ` (${status})` : ''}`;
    });
  lines.push(
    '',
    `Product pull requests open: ${open.length} (${(['review', 'changes', 'approved', 'queued', 'draft'] as const).map((kind) => `${byKind.get(kind)?.length ?? 0} ${kind}`).join(', ')}); queue drafts: ${trains.length}`,
  );
  for (const [kind, label] of [
    ['review', 'waiting for review'],
    ['approved', 'approved, not queued'],
    ['queued', 'in the merge queue'],
    ['draft', 'drafts waiting for review'],
  ] as const) {
    const items = list(kind);
    if (items.length)
      lines.push(
        `  ${label}: ${kind === 'approved' ? items.join(', ') : clip(items.join(', '), 110)}`,
      );
  }
  const reviews = open.flatMap((pull) =>
    currentHeadReviews(pull).map((review) => ({ pull, ...review })),
  );
  const changes = reviews.filter(({ word }) => word === 'CHANGES');
  const others = reviews.filter(({ word }) => word !== 'CHANGES');
  const reviewLines = [...changes, ...others].map(
    ({ pull, reviewer, word, at }) => {
      const description =
        word === 'CHANGES'
          ? `changes requested by ${reviewer}`
          : `${reviewer} ${word}`;
      return `#${pull.id} ${description} ${at.slice(11, 16)} UTC`;
    },
  );
  lines.push(capped(reviewLines, 5, ' review verdicts'));
  const carries = open.flatMap((pull) => {
    const approvals = (['g5', 'g6'] as const).flatMap((reviewer) => {
      const from = carriedFrom(pull, reviewer);
      return from
        ? [`${reviewer.toUpperCase()} carried from ${from.slice(0, 8)}`]
        : [];
    });
    return approvals.length ? [`#${pull.id} ${approvals.join(', ')}`] : [];
  });
  lines.push(capped(carries, 5, ' carried approvals'));
  // Why an approval of an earlier head did not carry (issue 4869), so nobody
  // has to open the gate's workflow logs to learn it.
  const refused = open.flatMap((pull) => {
    const reasons = refusedCarries(pull);
    return reasons.length ? [`#${pull.id} ${reasons.join('; ')}`] : [];
  });
  lines.push(capped(refused, 5, ' refused carries'));
  if (trains.length)
    lines.push(
      `  queue drafts: ${clip(trains.map(queueDraftStatus).join(', '), 110)}`,
    );

  // Landed on main in the last day: the Mergify landings history reads off main.
  const landed = of('train')
    .filter((train) => train.state === 'landed' && train.id.startsWith('pr-'))
    .map((train) => ({
      train,
      at:
        typeof train.fields.landed_at === 'string'
          ? train.fields.landed_at
          : train.since,
    }))
    .filter(({ at }) => now.getTime() - Date.parse(String(at)) <= DAY_MS)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const roles = new Map<string, number>();
  for (const { train } of landed) {
    const pull = state.subjects[`pr:${train.id.slice(3)}`];
    const role = (pull && ownerOf(pull)) ?? 'unknown';
    roles.set(role, (roles.get(role) ?? 0) + 1);
  }
  lines.push(
    '',
    `Landed on main in the last 24 h: ${landed.length}${
      landed.length
        ? ` (${[...roles]
            .sort((a, b) => b[1] - a[1])
            .map(([role, n]) => `${role} ${n}`)
            .join(
              ', ',
            )}); latest #${landed[0]!.train.id.slice(3)} at ${hhmm(landed[0]!.at)}`
        : ''
    }`,
  );

  const inQueueWindow = (at: string | null) => {
    const elapsed = now.getTime() - Date.parse(at ?? '');
    return elapsed >= 0 && elapsed <= QUEUE_WINDOW_MS;
  };
  const recentLandings = landed.filter(({ at }) => inQueueWindow(at)).length;
  const recentRuns = input.queueRuns?.runs.filter(({ at }) =>
    inQueueWindow(at),
  );
  const rootFailures = recentRuns?.filter(
    ({ result }) => result === 'failed',
  ).length;
  const countPrefix = input.queueRuns?.complete ? '' : 'at least ';
  lines.push(
    `  Merge queue in the last 6 h: ${recentLandings} landed, ${
      recentRuns && input.queueRuns
        ? `${countPrefix}${rootFailures} root ${rootFailures === 1 ? 'failure' : 'failures'}, ${countPrefix}${recentRuns.filter(({ result }) => result === 'cancelled').length} cancelled, ${recentRuns.filter(({ result }) => result === 'unknown').length} unknown (CI data ${ago(now, input.queueRuns.at)})`
        : 'CI run counts unavailable'
    }`,
  );

  if (input.mainSafety) lines.push(input.mainSafety);
  if (input.mainHealth) lines.push(input.mainHealth);

  // Blocked or red.
  const trouble = [
    ...open
      .map((pull) => ({
        pull,
        why: pullTrouble(pull, draftsByPull.get(pull.id)),
      }))
      .filter((one) => one.why)
      .map(
        ({ pull, why }) =>
          `#${pull.id}${ownerOf(pull) ? ` ${ownerOf(pull)}` : ''}: ${why}`,
      ),
    ...(state.subjects['smoke:production']?.state === 'failed'
      ? ['production smoke red']
      : []),
  ];
  lines.push('', `Blocked or red: ${trouble.length || 'none'}`);
  lines.push(capped(trouble, 8));

  // This repository's pull requests, as the merge job last judged them.
  const factory = input.factoryMerge;
  const factoryLines = Object.entries(factory?.said ?? {})
    .filter(([, line]) => line)
    .map(([, line]) => clip(line, 130));
  lines.push(
    '',
    factory
      ? `${FACTORY.label} pull requests: ${factoryLines.length} open (merge job ${ago(now, factory.last)})`
      : `${FACTORY.label} pull requests: the merge job has not run`,
  );
  lines.push(capped(factoryLines, 5));

  const decisions = issueDecisions(state);
  const bundleHolds = of('issue').flatMap((issue) => {
    const parent = issue.state === 'open' && holdingBundle(state, issue);
    return parent ? [`#${issue.id} held by bundle #${parent.id}`] : [];
  });
  const bundleFlags = [
    ...of('issue').flatMap((issue) => {
      if (issue.state !== 'open') return [];
      const problems = bundleProblems(
        state,
        issue,
        decisions,
        claimAlive(issue, now, state) !== null,
      );
      const blocked = problems.length
        ? []
        : bundleBlockers(state, issue, now, decisions);
      return problems.length
        ? [`bundle #${issue.id}: ${clip(problems.join('; '), 180)}`]
        : blocked.length
          ? [
              `bundle #${issue.id}: no builder can claim it: ${clip(blocked.join('; '), 150)}`,
            ]
          : [];
    }),
    ...open.flatMap((pr) =>
      typeof pr.fields.bundle_pr_problem === 'string'
        ? [`PR #${pr.id}: ${clip(pr.fields.bundle_pr_problem, 180)}`]
        : [],
    ),
  ];
  if (bundleHolds.length || bundleFlags.length)
    lines.push(
      '',
      `Bundles: ${bundleHolds.length} held members, ${bundleFlags.length} need attention`,
      capped(bundleFlags, 5),
      capped(bundleHolds, 8),
    );
  const heldIssues = of('issue').flatMap((issue) => {
    if (issue.state !== 'open') return [];
    const reasons = deskHoldReasons(issue, decisions.get(issue.id));
    if (!reasons.length && issue.fields.desk_label_owned)
      reasons.push('removing the desk hold');
    return reasons.length
      ? [`#${issue.id}: ${clip(reasons.join('; ').replace(/\s+/g, ' '), 110)}`]
      : [];
  });
  if (heldIssues.length)
    lines.push('', `Desk holds: ${heldIssues.length}`, capped(heldIssues, 8));
  const overdue = overdueOwnerSummary(state, now);
  if (overdue.length)
    lines.push(
      '',
      `Overdue owner decisions: ${overdue.length}`,
      capped(overdue, 8),
    );

  // Incidents, the owner's asks, and the watch.
  const incidents = of('incident').filter(
    (one) => one.state === 'open' || one.state === 'mitigated',
  );
  const asks = state.asks_open
    .map((key) => state.subjects[key])
    .filter((one): one is SubjectState => one !== undefined);
  lines.push(
    '',
    `Incidents: ${incidents.length || 'none'}; open asks: ${asks.length || 'none'}; watch: ${input.watch.length ? `${input.watch.length} line(s)` : 'clear'}`,
  );
  lines.push(
    capped(
      [
        ...incidents.map(
          (one) =>
            `INCIDENT ${one.id} ${one.state} (${String(one.fields.severity ?? '?')}): ${clip(String(one.fields.summary ?? one.title ?? ''), 80)}`,
        ),
        ...asks.map(
          (one) =>
            `ask ${one.id} for ${String(one.fields.for ?? '?')} ${ago(now, one.since)}: ${clip(one.title ?? '', 70)}`,
        ),
        ...input.watch.map((line) => clip(line, 120)),
      ],
      10,
    ),
  );

  // Sessions, as the Paseo collector saw them. A role known only by its
  // closed sessions has no state of its own.
  const agents = new Map<string, string[]>();
  for (const agent of of('agent')) {
    if (!agent.state) continue;
    agents.set(agent.state, [...(agents.get(agent.state) ?? []), agent.id]);
  }
  lines.push(
    '',
    `Sessions: ${[...agents].map(([word, ids]) => `${word} ${ids.length} (${ids.join(', ')})`).join('; ') || 'none seen'}`,
  );
  // Closed sessions Paseo still lists past the grace recycle gives them
  // (issue 4967): one that holds a claim stays by design, any other is one
  // recycle has not archived.
  const lingering = of('agent').flatMap((agent) => {
    const list = agent.fields.closed_sessions;
    if (!Array.isArray(list)) return [];
    return list.flatMap((one: { id?: unknown; since?: unknown }) => {
      const since =
        typeof one?.since === 'string' ? Date.parse(one.since) : NaN;
      if (
        typeof one?.id !== 'string' ||
        !(now.getTime() - since >= CLOSED_GRACE_MS)
      )
        return [];
      const by = writer(agent.id, one.id);
      const held = of('issue').find(
        (issue) =>
          issue.state === 'open' &&
          issue.fields.claimed_by === by &&
          liveClaim(issue, now, state) === by,
      );
      return [
        {
          since,
          line: `${agent.id} ${one.id.slice(0, 8)} closed ${ago(now, new Date(since).toISOString())} (since ${new Date(since).toISOString().slice(0, 16)}Z)${held ? `, holding #${held.id}` : ', holding no claim'}`,
        },
      ];
    });
  });
  if (lingering.length) {
    lines.push(
      `Closed sessions still unarchived after ${CLOSED_GRACE_MS / 60_000} minutes: ${lingering.length}`,
    );
    lines.push(
      capped(
        lingering.sort((a, b) => a.since - b.since).map(({ line }) => line),
        10,
      ),
    );
  }

  // Finished Paseo workspaces the sweep has not archived yet, and why.
  if (input.workspaceSweep !== undefined) {
    const sweep = input.workspaceSweep;
    const top = sweep?.reasons
      .slice(0, 3)
      .map(([reason, count]) => `${clip(reason, 60)} ${count}`);
    const more = (sweep?.reasons.length ?? 0) - (top?.length ?? 0);
    lines.push(
      !sweep
        ? 'Finished workspaces waiting: no workspace sweep report yet'
        : `Finished workspaces waiting: ${sweep.count} at ${hhmm(sweep.at)}${
            top?.length
              ? ` (${top.join(', ')}${more > 0 ? `, ${more} other ${more === 1 ? 'reason' : 'reasons'}` : ''})`
              : ''
          }`,
    );
  }

  // Capacity: the accounts on one line, and which entry each role starts on.
  const section = (name: string) => {
    const start = input.capacity.indexOf(`${name}:`);
    if (start < 0) return [];
    const found: [string, string][] = [];
    for (const line of input.capacity.slice(start + 1)) {
      // An account's projection lines sit under it, indented further.
      if (line.startsWith('    ')) continue;
      const match = /^ {2}([^:]+): (.*)$/.exec(line);
      if (!match) break;
      found.push([match[1]!, match[2]!]);
    }
    return found;
  };
  lines.push(
    `Capacity: ${
      section('accounts')
        .map(([name, text]) => `${name} ${text}`)
        .join(', ') || 'unknown'
    }`,
  );
  // Each role's line says where it would start and why (router.ts).
  const entries = new Map<string, string[]>();
  const roleLines = input.capacity.includes('roles:')
    ? input.capacity.slice(input.capacity.indexOf('roles:') + 1)
    : [];
  for (const line of roleLines) {
    const match =
      /^ {2}(\S+) would start on (\S+): /.exec(line) ??
      /^ {2}(\S+) would (wait): /.exec(line) ??
      /^ {2}(\S+): (no entry)$/.exec(line);
    if (!match) break;
    const entry =
      match[2] === 'wait' ? 'waiting for an account with room' : match[2]!;
    entries.set(entry, [...(entries.get(entry) ?? []), match[1]!]);
  }
  lines.push(
    capped(
      [...entries].map(([entry, roles]) => `${entry}: ${roles.join(', ')}`),
      4,
      ' model entries',
    ),
  );

  // Today's cost so far, from the cost snapshots.
  const cost = input.cost;
  lines.push(
    cost && cost.snapshots > 0
      ? `Cost today (UTC) so far: $${(cost.total + cost.estimated).toFixed(2)}${
          cost.estimated >= 0.005
            ? ` ($${cost.total.toFixed(2)} Paseo, $${cost.estimated.toFixed(2)} list-price estimate for Codex and Antigravity)`
            : ''
        } by ${hhmm(input.costAt)} (${cost.snapshots} snapshots); top: ${cost.rows
          .map((row) => ({
            role: row.role,
            dollars: row.dollars + row.estimated,
          }))
          .filter((row) => row.dollars >= 0.005)
          .sort((a, b) => b.dollars - a.dollars)
          .slice(0, 4)
          .map((row) => `${row.role} $${row.dollars.toFixed(2)}`)
          .join(', ')}; landed ${cost.landed}`
      : 'Cost today (UTC): no snapshot yet today',
  );
  return fitLines(lines);
}

/** The merge job's state file, or null when it has not run. */
export function readFactoryMerge(root: string): StatusInput['factoryMerge'] {
  try {
    const read = JSON.parse(
      readFileSync(join(root, 'factory-merge.json'), 'utf8'),
    ) as { last?: unknown; said?: unknown };
    return {
      ...(typeof read.last === 'string' ? { last: read.last } : {}),
      said:
        read.said && typeof read.said === 'object'
          ? Object.fromEntries(
              Object.entries(read.said).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === 'string',
              ),
            )
          : {},
    };
  } catch {
    return null;
  }
}
