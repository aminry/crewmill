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
import { isEvent } from './log.ts';
import type { FactoryEvent, FactoryState } from './types.ts';
import { excludedPull, issueNumbers, taskLink } from './tasks.ts';
import type {
  IssueCard,
  IssueHistory,
  TaskTimeline,
  TimelineEntry,
} from '../ui/data.ts';
import { stateWord } from '../ui/words.ts';

/** The pull request a subject names, or null for anything else. */
export function prNumber(subject: string): number | null {
  const match = /^pr:([1-9]\d{0,8})$/.exec(subject);
  return match ? Number(match[1]) : null;
}

const str = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;
const nums = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

interface Review {
  id?: number | string;
  head?: string;
  reviewer?: string;
  word?: string;
  at?: string;
  findings?: { round?: number; new?: number; repeat?: number; miss?: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

/** A recorded review as the timeline reads it: only values of their type. */
function reviewOf(raw: Record<string, unknown>): Review {
  const findings = isRecord(raw.findings) ? raw.findings : undefined;
  const id = count(raw.id) ?? str(raw.id);
  return {
    ...(id !== undefined ? { id } : {}),
    ...(str(raw.head) ? { head: str(raw.head) } : {}),
    ...(str(raw.reviewer) ? { reviewer: str(raw.reviewer) } : {}),
    ...(str(raw.word) ? { word: str(raw.word) } : {}),
    ...(str(raw.at) ? { at: str(raw.at) } : {}),
    ...(findings
      ? {
          findings: {
            round: count(findings.round),
            new: count(findings.new),
            repeat: count(findings.repeat),
            miss: count(findings.miss),
          },
        }
      : {}),
  };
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

/** A workflow run's id: a positive whole number, as a number or digits. */
function runId(run: unknown): number | undefined {
  const id =
    typeof run === 'number'
      ? run
      : typeof run === 'string' && /^[1-9]\d{0,15}$/.test(run)
        ? Number(run)
        : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** A run's page on GitHub, when the repository is known. */
function runUrl(repository: string | undefined, run: unknown) {
  const id = runId(run);
  return repository && id
    ? { url: `https://github.com/${repository}/actions/runs/${id}`, id }
    : undefined;
}

/** An owner/name repository, with no `.` or `..` segment. */
export function validRepository(repository: string | undefined) {
  return repository &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
    !repository.split('/').some((part) => part === '.' || part === '..')
    ? repository
    : undefined;
}

const OPTIONAL_TEXT = ['by', 'state', 'role', 'sha', 'title', 'note'] as const;

/**
 * A log line's event as the timeline reads it: an event (`isEvent`) whose
 * optional text is text and whose fields are an object, or null. The log is
 * written by many jobs, so a line of another shape is skipped, not trusted.
 */
function taskEvent(value: unknown): FactoryEvent | null {
  if (!isEvent(value)) return null;
  const event: FactoryEvent = {
    ts: value.ts,
    op: value.op,
    subject: value.subject,
  };
  for (const key of OPTIONAL_TEXT) {
    const text = str(value[key]);
    if (text) event[key] = text;
  }
  const fields = value.fields;
  if (typeof fields === 'object' && fields !== null && !Array.isArray(fields))
    event.fields = fields;
  return event;
}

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
  const stream = createReadStream(logPath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!own.test(line) && !anyTrain.test(line)) continue;
      let event: FactoryEvent | null;
      try {
        event = taskEvent(JSON.parse(line));
      } catch {
        continue;
      }
      if (!event) continue;
      if (event.subject === `pr:${n}`) {
        pr.push(event);
        const rode = event.fields?.train;
        if (typeof rode === 'string' || typeof rode === 'number')
          carried.add(String(rode));
      } else if (event.subject.startsWith('train:')) {
        const id = event.subject.slice('train:'.length);
        if (nums(event.fields?.members).includes(n)) carried.add(id);
        if (carried.has(id)) trains.push(event);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
  return { pr, trains };
}

/** The timeline of pull request `n` from its events and the current state. */
export function buildTimeline(
  n: number,
  events: { pr: FactoryEvent[]; trains: FactoryEvent[] },
  state: FactoryState | null,
  repository?: string,
  identities = false,
): TaskTimeline | null {
  const subject = state?.subjects?.[`pr:${n}`];
  if (!events.pr.length && !subject) return null;
  const repo = validRepository(repository);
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
        title: `Note from ${str(event.by)?.split(':')[0] || 'a session'}`,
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
    const list: Review[] = Array.isArray(f.headReviews)
      ? f.headReviews.filter(isRecord).map(reviewOf)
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
        ...(identities
          ? { gate: review.reviewer, round: findings?.round, head: review.head }
          : {}),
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
      const failed = isRecord(f.failed) ? f.failed : {};
      const jobs = Array.isArray(failed.jobs)
        ? failed.jobs.map((job) => String(job).replace(/_/g, ' '))
        : [];
      const run = runUrl(repo, failed.run);
      entries.push({
        at: event.ts,
        kind: 'ci',
        ...(identities ? { run: run?.id, head: event.sha } : {}),
        mark: markOf(ciNow),
        title: `CI ${ciNow}`,
        ...(jobs.length ? { detail: `Failed: ${jobs.join(', ')}` } : {}),
        ...(run ? { url: run.url, urlLabel: `Run ${run.id}` } : {}),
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
        ...(identities ? { train: trainNow } : {}),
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
    const run = runUrl(repo, f.run);
    entries.push({
      at: event.ts,
      kind: 'train',
      mark: markOf(event.state),
      ...(identities ? { train: id, run: run?.id } : {}),
      title: `${trainName(id)} ${stateWord(event.state)}`,
      ...(str(f.failed_jobs)
        ? { detail: `Failed: ${String(f.failed_jobs).replace(/_/g, ' ')}` }
        : {}),
      ...(run ? { url: run.url, urlLabel: `Run ${run.id}` } : {}),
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

// Discover former attempts as well as current links. A train can precede the
// first closing reference, so collect the references before reading the linked timelines.
export async function readIssueHistory(
  logPath: string,
  row: IssueCard,
  state: FactoryState | null,
): Promise<IssueHistory> {
  const { project, repository, subject, n } = row;
  const history: IssueHistory = {
    project,
    repository,
    subject,
    n,
    pulls: [...row.pulls],
    entries: [],
    gap: false,
  };
  const linked = new Set(row.pulls.map((p) => p.n));
  // Log records are deltas. Once excluded, even later unmarked notes and
  // links on this number must stay out of the response.
  const excluded = new Set<number>();
  const events = new Map<number, FactoryEvent[]>();
  const trains: FactoryEvent[] = [];
  let seen = false;
  // The first scan finds historical references. Only materialize the
  // matching pulls in the second, even if a reference came at landing.
  async function scan(discover: boolean) {
    const stream = createReadStream(logPath, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });

    try {
      for await (const line of lines) {
        const key = /"subject"\s*:\s*"(issue:\d+|pr:\d+|train:[^"]+)"/.exec(
          line,
        )?.[1];
        if (!key) {
          if (line.includes(subject)) history.gap = true;
          continue;
        }
        const number = prNumber(key);
        if (discover) {
          if (
            key !== subject &&
            (!number ||
              (!line.includes('foreign_head') &&
                !line.includes('not_a_pr') &&
                (linked.has(number) || !line.includes(String(n)))))
          )
            continue;
        } else if (
          !key.startsWith('train:') &&
          (!number || !linked.has(number))
        )
          continue;
        let event: FactoryEvent | null;
        try {
          event = taskEvent(JSON.parse(line));
        } catch {
          history.gap = true;
          continue;
        }
        if (!event) {
          history.gap = true;
          continue;
        }
        const pr = prNumber(event.subject);
        if (pr) {
          if (
            excludedPull(event.fields) ||
            excludedPull(state?.subjects?.['pr:' + pr]?.fields)
          )
            excluded.add(pr);
          if (excluded.has(pr)) continue;
          if (discover) {
            if (issueNumbers(event.fields ?? {}).includes(n)) linked.add(pr);
          } else if (linked.has(pr)) {
            if (!events.has(pr)) events.set(pr, []);
            events.get(pr)!.push(event);
          }
        } else if (!discover && event.subject.startsWith('train:'))
          trains.push(event);
        else if (discover && event.subject === subject) {
          const claim = str(event.fields?.claimed_by);
          const title = claim
            ? 'Claimed by ' + claim.split(':')[0]
            : event.fields?.claimed_by === null
              ? 'Claim released'
              : event.state
                ? stateWord(event.state)
                : event.note;
          if (title)
            history.entries.push({
              link: taskLink(project, repository, 'issue', n),
              at: event.ts,
              kind: seen ? 'state' : 'opened',
              mark: event.state === 'closed' ? 'done' : 'next',
              title,
              detail: event.note !== title ? event.note : undefined,
            });
          if (title) seen = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    } finally {
      lines.close();
      stream.destroy();
    }
  }
  await scan(true);
  if (linked.size) await scan(false);
  history.gap ||= !seen;
  if (!seen) {
    const issue = state?.subjects?.[subject];
    if (issue?.since)
      history.entries.push({
        link: taskLink(project, repository, 'issue', n),
        at: issue.since,
        kind: 'state',
        mark: 'next',
        title: stateWord(issue.state ?? 'open'),
      });
  }
  history.pulls = history.pulls.filter(
    (p) =>
      !excluded.has(p.n) && !excludedPull(state?.subjects?.[p.subject]?.fields),
  );
  for (const id of linked) {
    if (excluded.has(id) || excludedPull(state?.subjects?.['pr:' + id]?.fields))
      continue;
    const link = taskLink(project, repository, 'pr', id);
    if (!row.pulls.some((p) => p.n === id)) history.pulls.push(link);
    const pr = events.get(id) ?? [];
    if (!pr.length) history.gap = true;
    const carried = new Set(
      pr.flatMap((event) => {
        const id = event.fields?.train;
        return typeof id === 'string' || typeof id === 'number'
          ? [String(id)]
          : [];
      }),
    );
    const timeline = buildTimeline(
      id,
      {
        pr,
        trains: trains.filter((event) => {
          const train = event.subject.slice(6);
          if (nums(event.fields?.members).includes(id)) carried.add(train);
          return carried.has(train);
        }),
      },
      state,
      repository,
      true,
    );
    for (const entry of timeline?.entries ?? [])
      history.entries.push({ ...entry, link });
  }
  history.entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return history;
}
