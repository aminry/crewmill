/**
 * A pull request's timeline, which a Control room card opens: everything the
 * event log recorded about it, oldest first. Its issues, each change of state,
 * every review round with its findings, each CI result with its failed jobs
 * and run, the merge queue's blockers, the trains that carried it, its
 * landing, and the notes sessions left on it.
 *
 * It is read from the whole log when the owner opens it (`/api/task`), not
 * kept in memory: a card is opened now and then, and the log is the record.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { trainName } from '../../train-name.ts';
import type { FactoryEvent, FactoryState } from './types.ts';
import type { TaskTimeline, TimelineEntry } from '../ui/data.ts';
import { stateWord } from '../ui/words.ts';

/** The pull request a subject names, or null for anything else. */
export function prNumber(subject: string): number | null {
  const match = /^pr:(\d{1,9})$/.exec(subject);
  return match ? Number(match[1]) : null;
}

const str = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;
const nums = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

interface Review {
  id?: number;
  head?: string;
  reviewer?: string;
  word?: string;
  at?: string;
  findings?: { round?: number; new?: number; repeat?: number; miss?: number };
}

const DONE = new Set(['landed', 'merged', 'green', 'passed', 'success']);
const WRONG = new Set(['red', 'failed', 'failure', 'closed', 'blocked']);

function markOf(word: string): TimelineEntry['mark'] {
  if (DONE.has(word)) return 'done';
  if (WRONG.has(word)) return word === 'blocked' ? 'blocked' : 'wrong';
  if (['ci', 'pending', 'in-train', 'checking'].includes(word))
    return 'running';
  return 'next';
}

/** A run's page on GitHub, when the repository is known. */
const runUrl = (repository: string | undefined, run: unknown) =>
  repository && (typeof run === 'number' || /^\d+$/.test(String(run ?? '')))
    ? `https://github.com/${repository}/actions/runs/${run}`
    : undefined;

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Every event of the pull request and of the trains that carried it, in log
 * order. A train carried it once one of its events lists it as a member or the
 * pull request names the train; the train's later events (how it ended) list
 * no members, so they count by the train's id from then on.
 */
export async function readTaskEvents(
  logPath: string,
  n: number,
): Promise<{ pr: FactoryEvent[]; trains: FactoryEvent[] }> {
  const pr: FactoryEvent[] = [];
  const trains: FactoryEvent[] = [];
  const carried = new Set<string>();
  // A quick look at the raw line first; JSON may space its colons.
  const own = new RegExp(`"subject"\\s*:\\s*"pr:${n}"`);
  const anyTrain = /"subject"\s*:\s*"train:/;
  let lines;
  try {
    lines = createInterface({
      input: createReadStream(logPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      const mine = own.test(line);
      const train = !mine && anyTrain.test(line);
      if (!mine && !train) continue;
      let event: FactoryEvent;
      try {
        event = JSON.parse(line) as FactoryEvent;
      } catch {
        continue;
      }
      if (mine && event.subject === `pr:${n}`) {
        pr.push(event);
        const rode = event.fields?.train;
        if (typeof rode === 'string' || typeof rode === 'number')
          carried.add(String(rode));
      } else if (train && event.subject.startsWith('train:')) {
        const id = event.subject.slice('train:'.length);
        if (nums(event.fields?.members).includes(n)) carried.add(id);
        if (carried.has(id)) trains.push(event);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    lines?.close();
  }
  return { pr, trains };
}

/** The timeline of pull request `n` from its events and the current state. */
export function buildTimeline(
  n: number,
  events: { pr: FactoryEvent[]; trains: FactoryEvent[] },
  state: FactoryState | null,
  repository?: string,
): TaskTimeline | null {
  const subject = state?.subjects?.[`pr:${n}`];
  if (!events.pr.length && !subject) return null;
  const repo =
    repository && REPOSITORY.test(repository) ? repository : undefined;
  const entries: TimelineEntry[] = [];
  const reviews = new Map<string, TimelineEntry>();
  let fields: Record<string, unknown> = {};
  let stateNow: string | undefined;
  let ci: string | undefined;
  let blockers = '';
  let train: string | undefined;
  let landed = false;
  let title = subject?.title;
  let role = subject?.role;
  const issues = new Set<number>();

  for (const event of events.pr) {
    const f = event.fields ?? {};
    title = event.title ?? title;
    role = str(f.owner_role) ?? event.role ?? role;
    for (const key of ['refs', 'closes', 'fixedIssues'] as const) {
      const list = f[key];
      if (Array.isArray(list))
        for (const item of list) {
          const m = /^(?:issue:)?(\d+)$/.exec(String(item));
          if (m) issues.add(Number(m[1]));
        }
    }
    if (event.op === 'note' && event.note) {
      entries.push({
        at: event.ts,
        kind: 'note',
        mark: 'next',
        title: `Note from ${(event.by ?? '').split(':')[0] || 'a session'}`,
        detail: event.note,
      });
      continue;
    }
    if (!entries.some((entry) => entry.kind === 'opened'))
      entries.push({
        at: event.ts,
        kind: 'opened',
        mark: 'next',
        title: 'First seen',
        ...(str(f.branch) ? { detail: `Branch ${f.branch}` } : {}),
      });
    if (event.state && event.state !== stateNow) {
      stateNow = event.state;
      if (event.state === 'landed') {
        landed = true;
        const at = str(f.landed_at) ?? event.ts;
        entries.push({
          at,
          kind: 'landed',
          mark: 'done',
          title: 'Landed',
          ...(str(f.train) ? { detail: trainName(String(f.train)) } : {}),
        });
      } else
        entries.push({
          at: event.ts,
          kind: 'state',
          mark: markOf(event.state),
          title: stateWord(event.state),
          ...(event.note ? { detail: event.note } : {}),
        });
    }
    const list = Array.isArray(f.headReviews)
      ? (f.headReviews as Review[])
      : [];
    for (const review of list) {
      const key = String(
        review.id ?? `${review.reviewer}:${review.head}:${review.at}`,
      );
      if (reviews.has(key)) continue;
      const word = String(review.word ?? '').toUpperCase();
      const findings = review.findings;
      const entry: TimelineEntry = {
        at: review.at ?? event.ts,
        kind: 'review',
        mark:
          word === 'APPROVE' ? 'done' : word === 'CHANGES' ? 'wrong' : 'next',
        title: `${review.reviewer ?? 'Review'} ${word || 'verdict'}${findings?.round ? ` · round ${findings.round}` : ''}`,
        ...(review.head ? { detail: `On ${review.head.slice(0, 8)}` } : {}),
        ...(findings
          ? {
              findings: {
                new: findings.new ?? 0,
                repeat: findings.repeat ?? 0,
                missed: findings.miss ?? 0,
              },
            }
          : {}),
      };
      reviews.set(key, entry);
      entries.push(entry);
    }
    // The latest G5 verdict's text, when it says more than its word.
    const g5Text = str(f.g5Text);
    if (
      g5Text &&
      g5Text !== fields.g5Text &&
      g5Text.trim().toUpperCase() !== str(f.g5Verdict)?.toUpperCase()
    ) {
      const last = [...reviews.values()]
        .reverse()
        .find((entry) => entry.title.startsWith('G5'));
      if (last && !last.text) last.text = g5Text;
    }
    const ciNow = str(f.ci);
    if (ciNow && ciNow !== ci) {
      ci = ciNow;
      const failed = f.failed as { jobs?: unknown; run?: unknown } | undefined;
      const jobs = Array.isArray(failed?.jobs)
        ? failed.jobs.map((job) => String(job).replace(/_/g, ' '))
        : [];
      const url = runUrl(repo, failed?.run);
      entries.push({
        at: event.ts,
        kind: 'ci',
        mark: markOf(ciNow),
        title: `CI ${ciNow}`,
        ...(jobs.length ? { detail: `Failed: ${jobs.join(', ')}` } : {}),
        ...(url ? { url, urlLabel: `Run ${failed!.run}` } : {}),
      });
    }
    if (Array.isArray(f.queueBlockers)) {
      const now = f.queueBlockers.map(String).join(', ');
      if (now !== blockers) {
        entries.push({
          at: event.ts,
          kind: 'queue',
          mark: now ? 'blocked' : 'next',
          title: now ? 'Held from the queue' : 'Queue blockers cleared',
          ...(now ? { detail: now } : {}),
        });
        blockers = now;
      }
    }
    const trainNow =
      f.train === undefined || f.train === null ? undefined : String(f.train);
    if (trainNow && trainNow !== train && !landed) {
      train = trainNow;
      entries.push({
        at: event.ts,
        kind: 'train',
        mark: 'running',
        title: `In ${trainName(trainNow)}`,
      });
    }
    fields = { ...fields, ...f };
  }

  // What the trains that carried it went through: CI, red, landing.
  let trainState = new Map<string, string>();
  for (const event of events.trains) {
    const id = event.subject.slice('train:'.length);
    if (!event.state || trainState.get(id) === event.state) continue;
    trainState = new Map(trainState).set(id, event.state);
    const f = event.fields ?? {};
    const url = runUrl(repo, f.run);
    entries.push({
      at: event.ts,
      kind: 'train',
      mark: markOf(event.state),
      title: `${trainName(id)} ${stateWord(event.state)}`,
      ...(str(f.failed_jobs)
        ? { detail: `Failed: ${String(f.failed_jobs).replace(/_/g, ' ')}` }
        : {}),
      ...(url ? { url, urlLabel: `Run ${f.run}` } : {}),
    });
  }

  entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    subject: `pr:${n}`,
    n,
    title: title ?? `Pull request #${n}`,
    ...(role ? { role } : {}),
    ...((subject?.state ?? stateNow)
      ? { state: stateWord(subject?.state ?? stateNow!) }
      : {}),
    ...(repo ? { url: `https://github.com/${repo}/pull/${n}` } : {}),
    issues: [...issues]
      .sort((a, b) => a - b)
      .map((issue) => ({
        n: issue,
        ...(repo ? { url: `https://github.com/${repo}/issues/${issue}` } : {}),
      })),
    entries,
  };
}
