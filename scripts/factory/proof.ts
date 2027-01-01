// What landed pull requests prove of a plan task: the criteria each names, less
// the landings main has since reverted. The plan collector marks a task `done`
// from it, and close-tasks closes the task's issue from it.
import { PRODUCT } from './project.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FactoryState } from './fold.ts';
import { landingsOf } from './landings.ts';
import type { Runner } from './runner.ts';

export interface MainLog {
  /** The commit that put each pull request on main. */
  landings: Map<number, { sha: string; at: string }>;
  /** Pull requests main has reverted and not restored since, and the reverts. */
  reverted: Set<number>;
  /** Pull requests whose own landing on main was reverted and not restored since. */
  undone: Set<number>;
}

export interface LandedPull {
  pr: number;
  criteria: string[];
  /** When it landed. */
  at: string;
  reverted: boolean;
}

export interface Proof {
  /** Every landed pull request naming a criterion of the task. */
  prs: number[];
  /** The landing that first left no criterion unnamed. */
  completing: LandedPull;
}

const TRAIN_REVERT = /^((?:Revert ")+)(?:Hand )?Train (\d+)\b/;
const SQUASH_SUFFIX = / \(#(\d+)\)$/;
const REVERT_OF = 'Revert "';

/** Where an operator says what a revert this reader cannot match took back. */
export const REVERTS_FILE = 'reverts.txt';

/**
 * A revert that names no landing, or more than one. Nothing is judged while it
 * stands: a task could otherwise be closed on work main no longer holds.
 */
export class UnmatchedRevert extends Error {}

/** One revert main holds, of a pull request or of another revert. */
interface Revert {
  /** `#M`, or the commit when it reached main with no pull request. */
  key: string;
  sha: string;
  at: string;
  title: string;
  number?: number;
}

/** `#N <#pr ...|none>` lines; `#` starts a comment only when a space follows. */
function resolutions(directory: string) {
  const answers = new Map<string, number[]>();
  const path = join(directory, REVERTS_FILE);
  if (!existsSync(path)) return answers;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const answer = /^(#\d+|[0-9a-f]{40})((?:\s+#\d+)+|\s+none)\s*$/.exec(line);
    if (answer)
      answers.set(
        answer[1]!,
        [...answer[2]!.matchAll(/#(\d+)/g)].map((match) => Number(match[1])),
      );
  }
  return answers;
}

/**
 * git titles a revert of `Revert "X"` as `Reapply "X"`: read it as the two
 * reverts it is, so one rule judges both.
 */
function unfolded(title: string) {
  const wrappers = /^(?:Revert "|Reapply ")*/.exec(title)![0];
  const reapplies = wrappers.split('Reapply "').length - 1;
  if (!reapplies) return title;
  return (
    wrappers.replaceAll('Reapply "', 'Revert "Revert "') +
    title.slice(wrappers.length) +
    '"'.repeat(reapplies)
  );
}

/** How many times a title says `Revert "..."`. */
function depthOf(title: string) {
  let depth = 0;
  while (title.startsWith(REVERT_OF, depth * REVERT_OF.length)) depth += 1;
  return depth;
}

/** Pull requests whose subject is `landed` and names at least one criterion. */
function namingPulls(state: FactoryState) {
  return Object.values(state.subjects).flatMap((subject) => {
    if (
      subject.kind !== 'pr' ||
      subject.state !== 'landed' ||
      (Array.isArray(subject.fields.labels) &&
        subject.fields.labels.includes(PRODUCT.labels.noTask))
    )
      return [];
    // `blockCriteria` is from the pr:check block older pull requests carry.
    const criteria = [
      ...new Set(
        [subject.fields.blockCriteria, subject.fields.linkCriteria].flatMap(
          (list) => (Array.isArray(list) ? (list as string[]) : []),
        ),
      ),
    ];
    return criteria.length ? [{ subject, criteria }] : [];
  });
}

/**
 * Main's whole first-parent history: where each pull request landed, and the
 * reverts. Throws as `landedPulls` does; the backlog reads it for a landed
 * prerequisite whether or not that landing names criteria.
 */
export function readMain(
  state: FactoryState,
  run: Runner,
  directory: string,
): MainLog {
  const log = run('git', [
    'log',
    '--first-parent',
    '--format=%H%x09%ct%x09%s',
    '--end-of-options',
    `origin/${PRODUCT.base}`,
  ]);
  if (log.code !== 0)
    throw new Error(`git log of origin/${PRODUCT.base} failed`);
  const all = landingsOf(log.stdout);
  const isTrain = (id: string) => !id.startsWith('pr-');
  const members = new Map(
    all
      .filter((landing) => isTrain(landing.train))
      .map((landing) => [landing.train, landing.members]),
  );
  const landings: MainLog['landings'] = new Map();
  // A pull request's own landing wins over a train row that names it.
  for (const landing of all.filter((entry) => isTrain(entry.train)))
    for (const member of landing.members)
      landings.set(member, { sha: landing.sha, at: landing.at });
  for (const landing of all.filter((entry) => !isTrain(entry.train)))
    landings.set(landing.members[0]!, { sha: landing.sha, at: landing.at });

  const pulls = Object.values(state.subjects).filter(
    (subject) => subject.kind === 'pr' && subject.state === 'landed',
  );
  // Each landed pull request's title: the squash subject's, or, for a train's
  // member, which has no subject of its own on main, GitHub's.
  const titles = new Map<number, string>();
  for (const subject of pulls)
    if (subject.title && landings.has(Number(subject.id)))
      titles.set(Number(subject.id), unfolded(subject.title));
  for (const landing of all)
    if (!isTrain(landing.train))
      titles.set(
        landing.members[0]!,
        unfolded(landing.title.replace(SQUASH_SUFFIX, '')),
      );

  const answers = resolutions(directory);
  const named = (number: number): string[] => {
    const lines = state.subjects[`pr:${number}`]?.fields.reverts;
    return Array.isArray(lines) ? (lines as string[]) : [];
  };
  const trainReverts: { at: string; train: string; reverted: boolean }[] = [];
  const reverts: Revert[] = [];
  /** `Revert "Train N: ...` undoes train N; a revert of that puts it back. */
  const read = (entry: Revert) => {
    const revert = { ...entry, title: unfolded(entry.title) };
    const train = TRAIN_REVERT.exec(revert.title);
    if (train) {
      const depth = train[1]!.length / REVERT_OF.length;
      trainReverts.push({
        at: revert.at,
        train: train[2]!,
        reverted: depth % 2 === 1,
      });
    } else if (
      depthOf(revert.title) ||
      (revert.number && named(revert.number).length)
    )
      // A `Reverts` line makes a revert of a title that was edited, too.
      reverts.push(revert);
  };
  // Oldest first: the sorts below are stable, so commits of one second keep
  // their order on main.
  for (const line of log.stdout.split('\n').reverse()) {
    const [sha, seconds, subject] = line.split('\t');
    if (!sha || !subject) continue;
    const at = new Date(Number(seconds) * 1000)
      .toISOString()
      .replace(/\.\d+Z$/, 'Z');
    const number = SQUASH_SUFFIX.exec(subject)?.[1];
    read({
      key: number ? `#${number}` : sha,
      sha,
      at,
      title: number ? subject.replace(SQUASH_SUFFIX, '') : subject,
      ...(number ? { number: Number(number) } : {}),
    });
  }
  // A revert that rode a train shows only as its pull request's title.
  for (const subject of pulls) {
    const number = Number(subject.id);
    const landing = landings.get(number);
    if (
      !subject.title ||
      reverts.some((revert) => revert.number === number) ||
      // Merged into another branch: it reverted nothing on main.
      (!landing && !TRAIN_REVERT.test(unfolded(subject.title)))
    )
      continue;
    read({
      key: `#${number}`,
      sha: landing?.sha ?? '',
      at: landing?.at ?? subject.since ?? '',
      title: subject.title,
      number,
    });
  }

  const latest = new Map<string, boolean>();
  for (const { train, reverted } of trainReverts.sort((a, b) =>
    a.at.localeCompare(b.at),
  ))
    latest.set(train, reverted);
  const reverted = new Set<number>();
  for (const [train, gone] of latest)
    if (gone)
      for (const member of members.get(train) ?? []) reverted.add(member);

  /** The pull requests a revert took back, through any reverts between. */
  const targets = (
    revert: Revert,
    seen = new Set<number>(),
    intermediate: number[] = [],
  ): number[] => {
    const answer = answers.get(revert.key);
    if (answer) return answer;
    const unmatched = (reason: string) =>
      new UnmatchedRevert(
        `revert ${revert.key} (${revert.sha.slice(0, 8)}) ${reason}, so nothing is judged. Add "${revert.key} #<pr>" or "${revert.key} none" to ${REVERTS_FILE} in the factory home. Title: ${revert.title.slice(0, 80)}`,
      );
    // The title with one `Revert "..."` taken off: the title it reverted.
    const quoted = revert.title.endsWith('"')
      ? revert.title.slice(REVERT_OF.length, -1)
      : '';
    const suffix = Number(SQUASH_SUFFIX.exec(quoted)?.[1]);
    const byTitle = suffix
      ? titles.has(suffix)
        ? [suffix]
        : []
      : [...titles]
          .filter(
            ([number, title]) =>
              title === quoted &&
              number !== revert.number &&
              // A later landing under the same title is not what it reverted.
              landings.get(number)!.at <= revert.at,
          )
          .map(([number]) => number)
          .sort((a, b) => a - b);
    const byLine = (revert.number ? named(revert.number) : []).map(Number);
    const list = (numbers: number[]) =>
      numbers.map((number) => `#${number}`).join(' and ');
    if (byTitle.length > 1) throw unmatched(`matches ${list(byTitle)}`);
    if (byLine.length > 1) throw unmatched(`has Reverts lines ${list(byLine)}`);
    if (byTitle.length && byLine.length && byTitle[0] !== byLine[0])
      throw unmatched(
        `is ambiguous: its title names ${list(byTitle)} and its Reverts line ${list(byLine)}`,
      );
    const target = byTitle[0] ?? byLine[0];
    if (target === undefined && depthOf(revert.title) > 1) {
      // A revert of a commit that is no pull request: the innermost quoted
      // title still names the number it all began with.
      const inner = Number(
        SQUASH_SUFFIX.exec(revert.title.replace(/"+$/, ''))?.[1],
      );
      if (titles.has(inner)) return [inner];
    }
    if (target === undefined || !titles.has(target) || seen.has(target))
      throw unmatched('matches no landing');
    const title = titles.get(target)!;
    // A revert of a revert reaches through to what the first one took back.
    if (!depthOf(title)) return [target];
    seen.add(target);
    intermediate.push(target);
    return targets(
      {
        key: `#${target}`,
        sha: landings.get(target)?.sha ?? revert.sha,
        at: landings.get(target)?.at ?? revert.at,
        title,
        number: target,
      },
      seen,
      intermediate,
    );
  };
  const undone = new Set(reverted);
  // Oldest first, so the latest revert of a pull request has the last word.
  for (const revert of reverts.sort((a, b) => a.at.localeCompare(b.at))) {
    const intermediate: number[] = [];
    const depth = depthOf(revert.title);
    for (const number of targets(revert, new Set(), intermediate)) {
      if (depth % 2 || !depth) {
        reverted.add(number);
        undone.add(number);
      } else {
        reverted.delete(number);
        undone.delete(number);
      }
    }
    for (let index = 0; index < intermediate.length; index += 1) {
      const target = intermediate[index]!;
      if (index % 2 === 0) undone.add(target);
      else undone.delete(target);
    }
  }
  // A revert's own landing proves nothing.
  for (const [number, title] of titles)
    if (depthOf(title) || named(number).length) reverted.add(number);
  return { landings, reverted, undone };
}

/**
 * The landed pull requests that name criteria, with main read only when there
 * are any. Throws when main cannot be read, or holds a revert that matches no
 * landing: nothing is judged without the reverts.
 */
export function landedPulls(
  state: FactoryState,
  run: Runner,
  /** The factory home, where an operator's answers to unmatched reverts are. */
  directory: string,
): { pulls: LandedPull[]; main: MainLog } {
  const naming = namingPulls(state);
  if (!naming.length)
    return {
      pulls: [],
      main: { landings: new Map(), reverted: new Set(), undone: new Set() },
    };
  const main = readMain(state, run, directory);
  const pulls = naming.map(({ subject, criteria }) => {
    const pr = Number(subject.id);
    return {
      pr,
      criteria,
      at: main.landings.get(pr)?.at ?? subject.since ?? '',
      reverted: main.reverted.has(pr),
    };
  });
  return { pulls, main };
}

/** The proof of a task, or nothing while a criterion of it is unnamed. */
export function proofOf(
  criteria: string[],
  pulls: LandedPull[],
): Proof | undefined {
  if (!criteria.length) return undefined;
  const wanted = new Set(criteria);
  const naming = pulls
    .filter((pull) => pull.criteria.some((id) => wanted.has(id)))
    .sort((a, b) => a.at.localeCompare(b.at) || a.pr - b.pr);
  const unnamed = new Set(criteria);
  let completing: LandedPull | undefined;
  for (const pull of naming) {
    for (const id of pull.criteria) unnamed.delete(id);
    if (!unnamed.size) {
      completing = pull;
      break;
    }
  }
  if (!completing) return undefined;
  return {
    prs: naming.map((pull) => pull.pr).sort((a, b) => a - b),
    completing,
  };
}
