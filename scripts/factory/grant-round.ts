// `crewmill-task grant-round` (issue 264): the lead's grant of one extra
// review round for one gate at one exact head, which the pull request's owner
// session spends with its own `crewmill review --head <sha>` (review-grants.ts).
// Only the roster's lead session may grant, as only it may pass
// `--extra-round`; every session posts as the same GitHub account, so this
// keeps the round the lead's decision and is no security boundary.
import {
  requireVerifiedRepository,
  UnverifiedRepository,
} from './repository-boundary.ts';
import { randomUUID } from 'node:crypto';
import { repositoryAfterRename } from './legacy-installation.ts';
import type { LockOptions } from './lock.ts';
import { LockBusyError } from './lock.ts';
import type { Paths } from './log.ts';
import {
  FACTORY,
  matchOwnerMarker,
  ownerOf,
  PRODUCT_REPO,
  REVIEW_POLICY,
} from './project.ts';
import {
  openGrant,
  readRoundGrants,
  validGrantReason,
  writeRoundGrants,
} from './review-grants.ts';
import {
  MERGE_CONFLICT,
  MERGE_UNCONFIRMED,
  reviewCandidate,
  otherProjectPull,
  OTHER_PROJECT_PULL,
  reviewsEnabled,
  sameHeadRepo,
  SHA,
  withReviews,
  type Reviewer,
} from './review-request.ts';
import type { Runner } from './runner.ts';

export const GRANT_ROUND_USAGE =
  'grant-round takes <owner/repo>#<pr> --head <full sha> --gate g5|g6 --reason "<why, one line>"';

export interface GrantRoundInput {
  target?: string;
  head?: string;
  gate?: string;
  reason?: string;
}

export interface GrantRoundDeps {
  paths: Paths;
  run: Runner;
  now: () => Date;
  /** The lead's crewmill-task writer, `lead:<8 hex>`. */
  by: string;
  /** Whether the caller is the roster's lead session. */
  lead: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
  lockOptions?: LockOptions;
}

const PREFIX = 'crewmill-task grant-round';

export function grantRound(
  input: GrantRoundInput,
  deps: GrantRoundDeps,
): number {
  const [name, pr] = input.target?.split('#') ?? [];
  const repo = [PRODUCT_REPO, FACTORY.repo].find(
    (one) =>
      one.toLowerCase() ===
      repositoryAfterRename(FACTORY.repo, name?.toLowerCase() ?? ''),
  );
  const number = Number(pr);
  const { head, gate } = input;
  const reason = input.reason?.trim();
  if (
    !repo ||
    input.target !== `${name}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    head === undefined ||
    !SHA.test(head) ||
    (gate !== 'g5' && gate !== 'g6') ||
    !validGrantReason(reason)
  ) {
    deps.err(`crewmill-task: ${GRANT_ROUND_USAGE}`);
    return 2;
  }
  const reviewer: Reviewer = gate;
  const GATE = reviewer.toUpperCase();
  if (!deps.lead) {
    deps.err(
      `${PREFIX}: a further review round is the lead's decision: send the lead a DECISION: asking for another ${GATE} round`,
    );
    return 2;
  }
  if (REVIEW_POLICY.maxRoundsFor(reviewer) === null) {
    deps.err(
      `${PREFIX}: the review policy sets no round limit for ${GATE}, so a request needs no grant`,
    );
    return 1;
  }
  try {
    if (repo === PRODUCT_REPO) requireVerifiedRepository(deps.paths);
    if (!reviewsEnabled(deps.paths)) {
      deps.err(
        `${PREFIX}: a grant is spent through the review session queue, which is off here; ask with crewmill review --as ${reviewer} --head ${head} --extra-round instead`,
      );
      return 1;
    }
    const pull = reviewCandidate(deps.run, repo, number);
    if (pull.state !== 'open') {
      deps.err(`${PREFIX}: ${repo}#${number} is not open`);
      return 1;
    }
    if (pull.head?.sha !== head) {
      deps.err(
        `${PREFIX}: the head of ${repo}#${number} is ${pull.head?.sha ?? 'unreadable'}, not ${head}; a grant names the exact head`,
      );
      return 1;
    }
    if (otherProjectPull(repo, pull)) {
      deps.err(
        `${PREFIX}: ${repo}#${number} is not reviewed here: ${OTHER_PROJECT_PULL}`,
      );
      return 1;
    }
    if (pull.mergeable === false) {
      deps.err(`${PREFIX}: ${MERGE_CONFLICT}`);
      return 1;
    }
    // Only an owner marker on a branch of the repository itself names the
    // session that may spend it: anyone can write a fork's body.
    const owner = sameHeadRepo(repo, pull) ? ownerOf(pull.body) : null;
    if (!owner) {
      deps.err(
        `${PREFIX}: ${repo}#${number} names no owner session that could spend a grant; ask with crewmill review '${repo}#${number}' --as ${reviewer} --head ${head} --extra-round instead`,
      );
      return 1;
    }
    const role = matchOwnerMarker('role', pull.body ?? '')?.[1];
    const whom = `its owner session ${owner.slice(0, 8)}${role ? ` (${role})` : ''}`;
    const target = { repo, number, reviewer, head };
    return withReviews(
      deps.paths,
      () => {
        const now = deps.now();
        if (repo === PRODUCT_REPO) requireVerifiedRepository(deps.paths);
        const grants = readRoundGrants(deps.paths);
        if (openGrant(grants, target, now)) {
          deps.out(
            `${GATE} ${repo}#${number} at ${head} already has an open grant for ${whom}`,
          );
          return 0;
        }
        grants.push({
          id: randomUUID(),
          ...target,
          reason,
          by: deps.by,
          grantedAt: now.toISOString(),
        });
        writeRoundGrants(deps.paths, grants, now);
        if (pull.mergeable !== true)
          deps.out(`${PREFIX}: ${MERGE_UNCONFIRMED}`);
        deps.out(
          `granted: one extra ${GATE} round on ${repo}#${number} at ${head} for ${whom}; tell it to ask again with crewmill review '${repo}#${number}' --head ${head}, which spends the grant`,
        );
        return 0;
      },
      deps.lockOptions,
    );
  } catch (error) {
    if (error instanceof UnverifiedRepository) {
      deps.err(error.message);
      return 1;
    }
    deps.err(
      error instanceof LockBusyError
        ? `${PREFIX}: the review queue is busy; run the same command again`
        : `${PREFIX}: could not read the pull request or record the grant`,
    );
    return 1;
  }
}
