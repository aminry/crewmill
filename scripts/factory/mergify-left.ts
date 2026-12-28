// The notice for a pull request that left Mergify's queue with no red report:
// a conflict with main, a changed base, a removal by hand. The red report
// (the product hook) speaks only for a queue draft with a failed job, so without
// this the owner goes on thinking the pull request is queued.
// A pass reads the comments of each open pull request the collector saw with the
// `dequeued` label, and takes Mergify's latest status comment: it carries the
// queue entry's state, when it left and the reason, as data. It tells the owning
// roles once per drop, or the lead when there is no owner or none can be reached.
// A drop for failed checks is the red report's to tell; one it has not told after
// CHECKS_WAIT_MIN is told here. A drop more than an hour old is no news.
// Dry unless `--write`; `mergify-landed.off` stops every write.
import { runnerLossDrops } from './queue-requeue.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANNOUNCE_WITHIN_MIN,
  issueComments,
  MERGE_BOT,
  queueEntryOf,
  type IssueComment,
  type QueueEntry,
} from './mergify-landed.ts';
import {
  notifyDequeue,
  repeatedlyDequeued,
  type QueueNotify,
} from './mergify-notice.ts';
import { PRODUCT } from './project.ts';
import { rateProblem } from './github-reads.ts';
import type { Paths } from './log.ts';
import type { Runner } from './runner.ts';
import type { RecoverPull } from './pr-recovery.ts';

/** A handled pull request that still has the label is read again this often. */
const REPORTS_PER_PASS = 5;
const REREAD_MIN = 10;
const CHECKS_WAIT_MIN = 20;
const REMEMBERED = 300;

export interface LeftPull {
  number: number;
  head?: string;
  labels: string[];
  owners: string[];
}

export interface LeftDeps {
  paths: Paths;
  run: Runner;
  now: Date;
  write: boolean;
  /** The open pull requests, as the collector read them. */
  pulls: LeftPull[];
  notify: QueueNotify;
  recover?: RecoverPull;
}

/** The open pull requests of the factory state. */
export function openPulls(
  state: {
    subjects: Record<
      string,
      | {
          state?: string | null;
          sha?: string | null;
          fields: Record<string, unknown>;
        }
      | undefined
    >;
  },
  ownersOf: (subject: string) => string[],
): LeftPull[] {
  return Object.entries(state.subjects).flatMap(([subject, entry]) => {
    const number = /^pr:(\d+)$/.exec(subject)?.[1];
    if (!number || !entry) return [];
    if (entry.state === 'landed' || entry.state === 'closed') return [];
    const labels = entry.fields.labels;
    return [
      {
        number: Number(number),
        ...(entry.sha ? { head: entry.sha } : {}),
        labels: Array.isArray(labels) ? labels.map(String) : [],
        owners: ownersOf(subject),
      },
    ];
  });
}

/** Mergify's latest status comment: it writes one per queue entry. */
export function latestEntry(comments: IssueComment[]): QueueEntry | null {
  for (const comment of [...comments].reverse()) {
    if (comment.author !== MERGE_BOT) continue;
    const entry = queueEntryOf(comment.body);
    if (entry !== undefined) return entry;
  }
  return null;
}

/** A trusted auto-requeue marker for this entry, optionally bound to its exact head. */
export const areaRequeueReported = (
  comments: IssueComment[],
  since: number,
  head?: string,
) =>
  comments.some(({ author, at, body }) => {
    if (author !== PRODUCT.owner || !(Date.parse(at) >= since)) return false;
    const lines = body.split('\n').map((line) => line.trim());
    return (
      lines.some((line) => /^<!-- factory-area-requeue #\d+ -->$/.test(line)) &&
      (head === undefined ||
        lines.includes(`<!-- factory-area-requeue-head ${head} -->`))
    );
  });

/** Whether the red report or stacked-draft requeue has commented since this queue entry began. */
const redReported = (comments: IssueComment[], since: number) =>
  areaRequeueReported(comments, since) ||
  comments.some(
    (comment) =>
      Date.parse(comment.at) >= since &&
      comment.body
        .split('\n')
        .some((line) => /^<!-- mergify-red #\d+ -->$/.test(line.trim())),
  );

// The notice lands in agent sessions: only plain words go into it.
const CODE = /^[A-Z0-9_]{1,60}$/;
const LABEL = /^[A-Za-z0-9 ,.'()_-]{1,80}$/;

function reasonOf(entry: QueueEntry): { code: string; text: string } {
  const { code, label } = entry.dequeue_reason ?? {};
  const known = typeof code === 'string' && CODE.test(code) ? code : '';
  return known && typeof label === 'string' && LABEL.test(label)
    ? { code: known, text: `${label} (${known})` }
    : { code: known, text: 'reason withheld, see the pull request' };
}

/** `left` is the drop already handled; `read` when it was last looked at. */
type State = Record<
  string,
  { left: string; read: number; pending?: { at: string; receipts: string[] } }
>;

function readState(file: string): State {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as State;
    return Object.fromEntries(
      Object.entries(read).filter(
        ([, one]) => typeof one?.left === 'string' && Number.isFinite(one.read),
      ),
    );
  } catch {
    return {};
  }
}

/** One pass. Without `write` it only says what a writing pass would do. */
export function mergifyLeft(deps: LeftDeps): {
  lines: string[];
  failed: boolean;
} {
  const { paths, run, now } = deps;
  const lines: string[] = [];
  let failed = false;
  const say = (line: string) => lines.push(`dropped: ${line}`);
  const write =
    deps.write && !existsSync(join(paths.root, 'mergify-landed.off'));
  const file = join(paths.root, 'mergify-left.json');
  const state = readState(file);
  const save = () => {
    if (write)
      writeFileSync(
        file,
        JSON.stringify(
          Object.fromEntries(Object.entries(state).slice(-REMEMBERED)),
        ),
        { mode: 0o600 },
      );
  };
  const due: LeftPull[] = [];
  for (const pull of deps.pulls) {
    const record = state[pull.number];
    if (!pull.labels.includes('dequeued')) {
      // Back in the queue, or a new head: look at once at its next drop.
      if (record) record.read = 0;
    } else if (!record || now.getTime() - record.read >= REREAD_MIN * 60_000)
      due.push(pull);
  }
  save();
  if (!due.length) return { lines, failed };
  const limited = rateProblem(run);
  if (limited) {
    say(limited);
    return { lines, failed };
  }
  let told = 0;
  for (const pull of due) {
    if (told >= REPORTS_PER_PASS) break;
    const label = `#${pull.number}`;
    const comments = issueComments(run, pull.number);
    if (!comments) {
      failed = true;
      say(`${label} left: its comments could not be read`);
      continue;
    }
    const handled = (left: string) => {
      state[pull.number] = { left, read: now.getTime() };
      save();
    };
    const entry = latestEntry(comments);
    if (!entry) {
      handled(state[pull.number]?.left ?? '');
      continue;
    }
    // Queued again or merged, and the label not yet taken off.
    if (entry.state !== 'dequeued') continue;
    const left = Date.parse(String(entry.left_at));
    if (!Number.isFinite(left)) continue;
    const at = new Date(left).toISOString();
    const age = now.getTime() - left;
    const factoryDrops = runnerLossDrops(paths.root, pull.number);
    if (
      factoryDrops.has(String(entry.queued_at)) ||
      state[pull.number]?.left === at ||
      age > ANNOUNCE_WITHIN_MIN * 60_000 ||
      redReported(comments, Date.parse(String(entry.queued_at)))
    ) {
      handled(at);
      continue;
    }
    const reason = reasonOf(entry);
    if (reason.code.startsWith('CHECKS_') && age < CHECKS_WAIT_MIN * 60_000)
      continue;
    told++;
    const message = `Mergify dropped ${label} from the merge queue at ${at.slice(11, 16)}Z: ${reason.text}. It is not queued. Mergify's comment on the pull request says what to do; a new head needs approval before the queue command.`;
    const repeated = repeatedlyDequeued(comments, factoryDrops);
    if (!write) {
      const recipients = pull.owners.length ? [...pull.owners] : ['lead'];
      if (repeated && !recipients.includes('lead')) recipients.push('lead');
      say(`${label}: would tell ${recipients.join(' and ')}`);
      continue;
    }
    const pending = state[pull.number]?.pending;
    const receipts =
      pending?.at === at && Array.isArray(pending.receipts)
        ? pending.receipts
        : [];
    const recovered =
      pull.head && deps.recover
        ? deps.recover({
            repo: PRODUCT.repo,
            number: pull.number,
            head: pull.head,
            notice: {
              kind: 'dequeue',
              ...(reason.code ? { code: reason.code } : {}),
            },
          })
        : null;
    if (recovered === true) {
      handled(at);
      say(`${label}: recorded ownerless work`);
      continue;
    }
    if (recovered === false) {
      failed = true;
      say(`${label}: could not record ownerless work, will retry`);
      continue;
    }
    const missed = notifyDequeue(
      deps.notify,
      pull.owners,
      repeated,
      message,
      receipts,
    );
    if (!missed.length) {
      handled(at);
      say(`${label}: told ${receipts.join(' and ')}`);
    } else {
      state[pull.number] = {
        left: state[pull.number]?.left ?? '',
        read: 0,
        pending: { at, receipts },
      };
      save();
      failed = true;
      say(`${label}: could not tell ${missed.join(' and ')}`);
    }
  }
  return { lines, failed };
}
