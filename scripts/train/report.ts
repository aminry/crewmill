import { PRODUCT } from '../factory/project.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import console from 'node:console';
import process from 'node:process';
import { factoryPaths } from '../factory/log.ts';
import {
  departures,
  firstEvent,
  measure,
  readyTimes,
  summarize,
  trainRuns,
  type TrainPull,
} from './cycle.ts';

// 2a-OPS-06, item 1: the cycle-time table (AC1). It reads every merged or
// closed `train/<n>` pull request, built by the bot or by hand, and when each
// member was made ready (its `ready` label events and the `crewmill-task ready`
// events of the factory log), and prints ready to main per pull request with
// its p50 and p90, how long the wait for a train and the train itself took,
// how far apart trains left, and the idle stretches with a ready pull request
// waiting.
//
//   node --experimental-strip-types scripts/train/report.ts
//        [--since <ISO time>] [--until <ISO time>] [--factory-log <events.jsonl>]
//   The window is the 24 hours before --until (default: now).

const repository = process.env.GITHUB_REPOSITORY ?? PRODUCT.repo;
const option = (name: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const time = (name: string, fallback: number) => {
  const value = option(name);
  if (value === undefined) return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed))
    throw new Error(`${name}: not a time: ${value}`);
  return parsed;
};
const to = time('--until', Date.now());
const from = time('--since', to - 24 * 60 * 60_000);

const gh = (...args: string[]) =>
  execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const paged = (path: string): Json[] =>
  (
    JSON.parse(
      gh('api', '--paginate', '--slurp', `repos/${repository}${path}`),
    ) as Json[][]
  ).flat();

const LIMIT = 3000;
const pulls = JSON.parse(
  gh(
    'pr',
    'list',
    '--repo',
    repository,
    '--state',
    'all',
    '--limit',
    String(LIMIT),
    '--json',
    'number,title,headRefName,createdAt,mergedAt,closedAt,mergedBy,baseRefName',
  ),
) as TrainPull[];
if (pulls.length >= LIMIT)
  throw new Error(
    `gh listed ${LIMIT} pull requests, the most it is asked for: the oldest trains may be missing.`,
  );
const initialRuns = trainRuns(pulls);

const factoryLogPath = option('--factory-log') ?? factoryPaths().log;
const factoryLog = existsSync(factoryLogPath)
  ? readFileSync(factoryLogPath, 'utf8')
  : '';
if (!factoryLog)
  console.error(
    `No factory log at ${factoryLogPath}: only \`ready\` and \`queued\` label events count as ready.`,
  );

const labels = new Map<number, number[]>();
const queuedByPull = new Map<number, number>();
const wanted = new Set(
  initialRuns
    .filter(
      (run) =>
        run.landedAt !== null && run.landedAt >= from && run.landedAt < to,
    )
    .flatMap((run) => run.members),
);
const mergedAtByPull = new Map(
  initialRuns
    .filter((run) => run.mergify && run.landedAt !== null)
    .map((run) => [run.pull, run.landedAt!]),
);
for (const pull of wanted) {
  const timeline = paged(`/issues/${pull}/timeline?per_page=100`);
  const times = timeline
    .filter(
      (event) =>
        event.event === 'labeled' &&
        (event.label?.name === 'ready' || event.label?.name === 'queued'),
    )
    .map((event) => Date.parse(event.created_at));
  labels.set(pull, times);
  const landedAt = mergedAtByPull.get(pull);
  if (landedAt !== undefined) {
    const queuedTimes = timeline
      .filter(
        (event) => event.event === 'labeled' && event.label?.name === 'queued',
      )
      .map((event) => Date.parse(event.created_at))
      .filter((t) => Number.isFinite(t) && t <= landedAt);
    if (queuedTimes.length) queuedByPull.set(pull, Math.max(...queuedTimes));
  }
}
const runs = trainRuns(
  pulls.map((pull) =>
    queuedByPull.has(pull.number)
      ? { ...pull, queuedAt: queuedByPull.get(pull.number)! }
      : pull,
  ),
);
const ready = readyTimes(labels, factoryLog);

const result = measure(runs, ready, from, to);
console.log(
  '| PR | Train | By | Ready | Landed | Ready to main | Wait for train | Train |',
);
console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const member of result.members)
  console.log(
    `| #${member.pull} | ${member.train} | ${member.by ?? (member.hand ? 'hand' : 'bot')} | ${new Date(member.readyAt).toISOString()} | ${new Date(member.landedAt).toISOString()} | ${member.minutes} | ${member.waitMinutes} | ${member.trainMinutes} |`,
  );
console.log(
  `\n${summarize(runs, result, departures(runs, ready, from, to), { from, to, readyFrom: firstEvent(factoryLog) })}`,
);
