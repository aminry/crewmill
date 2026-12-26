import { isLandingBase, PRODUCT } from './project.ts';
import { productQueueEngine } from './merge-queue/index.ts';
// One reader of Mergify's draft text for Factory CI and the installation.
import { namedByTitle } from '../ci/queue-draft.ts';

export { namedByTitle };

const queueEngine = productQueueEngine();

/** GitHub lists at most this many commits of a pull request. */
const commitLimit = 250;

export interface QueuePull {
  number: number;
  state: string;
  created_at: string;
  merged_at: string | null;
  head: { sha: string; ref: string };
  base: { ref: string };
}

export interface QueueCommit {
  sha: string;
  parents: { sha: string }[];
}

/** A rule the pull requests failed, told in the factory's words: safe to log. */
export class QueueRuleError extends Error {}

function complete(number: number, kind: string, commits: QueueCommit[]) {
  if (commits.length >= commitLimit)
    throw new QueueRuleError(
      `${kind}#${number} lists ${commits.length} commits, GitHub's limit, so some may be missing.`,
    );
  return commits;
}

interface Draft {
  draft: QueuePull;
  draftCommits: QueueCommit[];
  /** The open pull requests against main. */
  open: QueuePull[];
  /** Those that have since landed on it. */
  merged: QueuePull[];
  /** When the main commit the draft was built on was committed. */
  builtAt?: string;
}

/**
 * The checked members of a closed queue draft, for routing its failure: those
 * its title names that are open with their head among its commits, so it tested
 * them as they are. Unlike accountedMembers, a pull request ahead of them that
 * moved since does not matter. Only Mergify's own draft is evidence.
 */
export function testedMembers(
  draft: QueuePull & { user?: { login?: string } | null },
  draftCommits: QueueCommit[],
  named: QueuePull[],
): number[] {
  if (
    draft.state !== 'closed' ||
    !queueEngine.isDraft({
      branch: draft.head.ref,
      author: draft.user?.login,
    }) ||
    !isLandingBase(draft.base.ref)
  )
    throw new QueueRuleError(
      `#${draft.number} is not a closed queue draft of ${queueEngine.bot ?? (PRODUCT.mergeQueue.bot || 'the merge queue')}.`,
    );
  complete(draft.number, 'The queue draft ', draftCommits);
  const contained = new Set(draftCommits.map((commit) => commit.sha));
  const tested = named.filter(
    (pull) =>
      pull.state === 'open' &&
      pull.base.ref === draft.base.ref &&
      !queueEngine.isDraft({ branch: pull.head.ref }) &&
      contained.has(pull.head.sha),
  );
  if (!tested.length)
    throw new QueueRuleError(
      `The queue draft #${draft.number} tested no open pull request its title names at its present head.`,
    );
  return tested.map((pull) => pull.number);
}

/** The pull requests whose own commits the draft's commits are judged by. */
export function queueCandidates({
  draft,
  draftCommits,
  open,
  merged,
  builtAt,
}: Draft) {
  const name = `queue draft #${draft.number}`;
  if (!queueEngine.isDraft({ branch: draft.head.ref }))
    throw new Error(
      `#${draft.number} is not a queue draft: its branch is ${draft.head.ref}.`,
    );
  // A release branch has its own queue (Mergify's release rule): a draft
  // tests only members on its own base.
  if (!isLandingBase(draft.base.ref))
    throw new Error(
      `The ${name} is based on ${draft.base.ref}, not ${PRODUCT.base} or a release branch.`,
    );
  complete(draft.number, 'The queue draft ', draftCommits);

  const contained = new Set(draftCommits.map((commit) => commit.sha));
  const inDraft = (pull: QueuePull) =>
    pull.base.ref === draft.base.ref &&
    !queueEngine.isDraft({ branch: pull.head.ref }) &&
    contained.has(pull.head.sha);
  const members = open
    .filter(inDraft)
    .sort((first, second) => first.number - second.number);
  if (!members.length)
    throw new Error(
      `No open pull request has its head among the commits of ${name}.`,
    );
  // A member ahead of this one can land once the draft is built. Its commits
  // stay in the draft; its own queue draft judged it.
  const since = Math.min(
    Date.parse(draft.created_at),
    builtAt ? Date.parse(builtAt) : Number.POSITIVE_INFINITY,
  );
  const landed = merged.filter(
    (pull) =>
      inDraft(pull) &&
      pull.merged_at !== null &&
      Date.parse(pull.merged_at) >= since,
  );
  return { members, landed };
}

/** The members, once every commit of the draft is accounted for. */
export function accountedMembers(
  { draft, draftCommits }: Pick<Draft, 'draft' | 'draftCommits'>,
  { members, landed }: ReturnType<typeof queueCandidates>,
  commitsOf: (number: number) => QueueCommit[],
): QueuePull[] {
  const heads = new Set<string>();
  const accounted = new Set<string>();
  for (const pull of [...members, ...landed]) {
    heads.add(pull.head.sha);
    for (const commit of complete(pull.number, '', commitsOf(pull.number)))
      accounted.add(commit.sha);
  }
  const strays = draftCommits.filter(
    (commit) =>
      !accounted.has(commit.sha) &&
      !(
        commit.parents.length > 1 &&
        commit.parents.some((parent) => heads.has(parent.sha))
      ),
  );
  if (strays.length)
    throw new Error(
      `The queue draft #${draft.number} holds commits of no member: ${strays.map((commit) => commit.sha.slice(0, 9)).join(', ')}. A pull request was pushed after the draft was built, or the queue branch is not built from the members' own commits.`,
    );
  return members;
}
