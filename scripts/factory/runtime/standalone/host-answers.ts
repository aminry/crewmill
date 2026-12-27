// When each remote host last answered the supervisor, and since when it has
// not (docs/plans/remote-runtime.md, "Setup and the doctor"): the supervisor
// writes `<home>/hosts/answers.json` as it calls each listed host's runner,
// and the watch reads it to tell the lead about a host with running turns
// that has stopped answering (watch-hosts.ts).
//
// A host is asked only while it has a turn running, starting or waiting for a
// stop, so a host with none keeps the reading it had. A tick in which any
// call to a host was answered (a refusal included: the runner answered)
// counts as answered; a tick in which every call failed starts or continues
// its time without an answer. Only the supervisor writes the file, under its
// lock, and every time in it is the installation's own clock.
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isHostName, writeWhole } from './store.ts';

/** The file's path in the installation home. */
export const hostAnswersPath = (home: string) =>
  join(home, 'hosts', 'answers.json');

export interface HostAnswer {
  /** The last tick that called the host. */
  checkedAt: string;
  /** The last tick that one of its calls was answered. */
  answeredAt?: string;
  /** The first tick since the last answer whose every call failed; absent while it answers. */
  unansweredSince?: string;
}

export type HostAnswers = Record<string, HostAnswer>;

const time = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/**
 * The readings by host, `{}` when there is no file yet. A file that cannot be
 * read or parsed throws, so a reader can tell it from one with no readings;
 * an entry that is not a reading is left out.
 */
export function readHostAnswers(home: string): HostAnswers {
  let text: string;
  try {
    text = readFileSync(hostAnswersPath(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const body = JSON.parse(text) as unknown;
  const hosts =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).hosts
      : undefined;
  if (typeof hosts !== 'object' || hosts === null || Array.isArray(hosts))
    throw Error(`${hostAnswersPath(home)} holds no host readings`);
  const answers: HostAnswers = {};
  for (const [name, value] of Object.entries(hosts)) {
    if (!isHostName(name) || typeof value !== 'object' || value === null)
      continue;
    const { checkedAt, answeredAt, unansweredSince } = value as Record<
      string,
      unknown
    >;
    if (!time(checkedAt)) continue;
    answers[name] = {
      checkedAt,
      ...(time(answeredAt) ? { answeredAt } : {}),
      ...(time(unansweredSince) ? { unansweredSince } : {}),
    };
  }
  return answers;
}

export function writeHostAnswers(home: string, answers: HostAnswers) {
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeWhole(
    hostAnswersPath(home),
    `${JSON.stringify({ version: 1, hosts: answers }, null, 2)}\n`,
  );
}

/** How often an unchanged reading is written again, so a reader can tell it is current. */
export const HOST_ANSWERS_REFRESH_MS = 60_000;

/**
 * The next readings from the last ones and this tick's calls: `true` for a
 * host one of whose calls was answered, `false` for one whose every call
 * failed; a host not called keeps its reading. Only `listed` hosts stay.
 */
export function nextHostAnswers(
  prior: HostAnswers,
  called: ReadonlyMap<string, boolean>,
  listed: readonly string[],
  now: Date,
): HostAnswers {
  const at = now.toISOString();
  const next: HostAnswers = {};
  for (const name of listed) {
    const before = prior[name];
    const answered = called.get(name);
    if (answered === undefined) {
      if (before) next[name] = before;
    } else if (answered) next[name] = { checkedAt: at, answeredAt: at };
    else
      next[name] = {
        checkedAt: at,
        ...(before?.answeredAt ? { answeredAt: before.answeredAt } : {}),
        unansweredSince: before?.unansweredSince ?? at,
      };
  }
  return next;
}

/**
 * Whether `next` must be written over what was written last: a host's
 * answering changed, a host came or went, or a reading is older than the
 * refresh interval.
 */
export function hostAnswersChanged(
  written: HostAnswers | undefined,
  next: HostAnswers,
  now: Date,
): boolean {
  if (!written) return Object.keys(next).length > 0;
  const names = Object.keys(next);
  if (names.length !== Object.keys(written).length) return true;
  return names.some((name) => {
    const was = written[name];
    const is = next[name]!;
    return (
      !was ||
      was.unansweredSince !== is.unansweredSince ||
      (is.checkedAt !== was.checkedAt &&
        now.getTime() - Date.parse(was.checkedAt) >= HOST_ANSWERS_REFRESH_MS)
    );
  });
}
