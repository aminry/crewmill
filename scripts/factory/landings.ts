// What landed on main, read from a first-parent squash subject. Two shapes:
// - a train ("Train 106: #986, #997 (#1002)", "Hand Train 241: #1412",
//   "Train 165 with PRs #1048 and #1124"): its members are the numbers before
//   the bot's own squash suffix;
// - one pull request ("Fix the parser (#2001)"): a merge queue landing
//   (`{title} (#{number})`) or one made by hand. Its id is `pr-2001`, so it can
//   never be read as train 2001.
// Every reader of main's history uses this one, so they cannot disagree about
// what landed.
import { stamp } from './schema.ts';

export interface Landing {
  /** A train's number, or `pr-<N>` for one pull request's landing. */
  train: string;
  sha: string;
  at: string;
  title: string;
  members: number[];
}

const TRAIN = /^(?:Hand )?Train (\d+)(?::| with PRs?)\s+(.*)$/;
/** A subject that calls itself a train and does not parse as one is nothing. */
const TRAIN_LIKE = /^(?:Hand )?Train \d+/;
const PULL = /\(#([1-9]\d*)\)$/;

export function landingOf(
  subject: string,
): Pick<Landing, 'train' | 'members'> | undefined {
  const train = TRAIN.exec(subject);
  if (train) {
    const members = train[2]!.replace(/\s*\(#\d+\)\s*$/, '');
    return {
      train: train[1]!,
      members: [...members.matchAll(/#(\d+)/g)].map((member) =>
        Number(member[1]),
      ),
    };
  }
  if (TRAIN_LIKE.test(subject)) return undefined;
  const number = PULL.exec(subject)?.[1];
  return number
    ? { train: `pr-${number}`, members: [Number(number)] }
    : undefined;
}

/** Main's landings from `git log --format=%H%x09%ct%x09%s`, oldest first. */
export function landingsOf(log: string): Landing[] {
  const landings: Landing[] = [];
  for (const line of log.split('\n')) {
    const [sha, seconds, title] = line.split('\t');
    const landing = landingOf(title ?? '');
    if (
      !landing ||
      !/^[0-9a-f]{40}$/.test(sha ?? '') ||
      !/^\d+$/.test(seconds ?? '')
    )
      continue;
    landings.push({
      ...landing,
      sha: sha!,
      at: stamp(new Date(Number(seconds) * 1000)),
      title: title!,
    });
  }
  return landings.reverse();
}

/** How a train subject's id reads to a person: `pr-N` and `qN` are no train. */
export function trainName(id: string): string {
  if (id.startsWith('pr-')) return `#${id.slice(3)}`;
  // A merge queue draft that is open, by its own pull request number.
  if (/^q\d+$/.test(id)) return `Queue #${id.slice(1)}`;
  return `Train ${id}`;
}

/** Newer is higher; every queue draft is newer than every numbered train. */
export function trainOrder(id: string): number {
  const number = Number(id.replace(/^(?:pr-|q)/, ''));
  return id.startsWith('q') ? 1e9 + number : number;
}
