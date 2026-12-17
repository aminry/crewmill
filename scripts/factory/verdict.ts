import { repositoryAfterRename } from './legacy-installation.ts';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  FACTORY,
  G6_APPROVAL,
  ownerOf,
  PRODUCT_REPO,
  REVIEW_ROLES,
  TASK_PROJECT,
} from './project.ts';
import type { Roster } from './product.ts';
import { json, type Runner } from './runner.ts';
import { BUILDER_ROLES, sendToRole } from './send.ts';
import {
  currentProofPlan,
  failedAsksAgain,
  reviewTarget,
  sameHeadRepo,
  sameReview,
  SHA,
  type ReviewPull,
  type ReviewRequest,
} from './review-request.ts';
import {
  countFindings,
  FINDING_FORMAT,
  findingsMarker,
  parseFindings,
  withoutFindingsMarkers,
  type Findings,
} from './review-findings.ts';

const USAGE =
  'usage: crewmill verdict <owner/repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>] [--proof-plan]';
const REPOS = [PRODUCT_REPO, FACTORY.repo];

interface Deps {
  run: Runner;
  roster: Roster | null;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  session?: {
    request: ReviewRequest;
    /** Every request, to see where the other gate stands on this head. */
    rows: readonly ReviewRequest[];
    save: () => void;
    now: () => Date;
  };
  standingDisabled?: boolean;
}

interface Pull extends ReviewPull {
  labels?: { name?: string }[];
}

interface Comment {
  id?: number;
  html_url?: string;
  user?: { login?: string };
  body?: string;
}

export function postVerdict(args: string[], deps: Deps): number {
  const fail = (message: string, code = 1) => {
    deps.err(`crewmill verdict: ${message}`);
    return code;
  };
  if (args.length === 1 && args[0] === '--help') {
    deps.out(USAGE);
    return 0;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        as: { type: 'string' },
        'body-file': { type: 'string' },
        head: { type: 'string' },
        'proof-plan': { type: 'boolean' },
      },
    });
  } catch {
    return fail(USAGE, 2);
  }
  const [target, word] = parsed.positionals;
  const [repoName, pr] = target?.split('#') ?? [];
  const repo = REPOS.find(
    (one) =>
      one.toLowerCase() ===
      repositoryAfterRename(FACTORY.repo, repoName?.toLowerCase() ?? ''),
  );
  const reviewer = parsed.values.as;
  const file = parsed.values['body-file'];
  const expected = parsed.values.head;
  const proofPlan = parsed.values['proof-plan'] ?? false;
  const number = Number(pr);
  if (
    parsed.positionals.length !== 2 ||
    !repo ||
    target !== `${repoName}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (reviewer !== 'g5' && reviewer !== 'g6') ||
    (word !== 'APPROVE' && word !== 'CHANGES' && word !== 'WITHDRAWN') ||
    (proofPlan && (reviewer !== 'g5' || word === 'WITHDRAWN')) ||
    !file ||
    (expected !== undefined && !SHA.test(expected))
  )
    return fail(USAGE, 2);

  const { role } = REVIEW_ROLES[reviewer];
  const session = deps.session;
  const request = session?.request;
  if (request) {
    if (
      request.agent !== deps.env.PASEO_AGENT_ID ||
      request.status !== 'active' ||
      !expected ||
      !sameReview(request, {
        repo,
        number,
        reviewer,
        head: expected,
        proofPlan,
      })
    )
      return fail(
        'this review session can only post a verdict on its assigned pull request, role, phase and head',
      );
  } else if (
    deps.standingDisabled ||
    !deps.env.PASEO_AGENT_ID ||
    deps.env.PASEO_AGENT_ID !== deps.roster?.[role]
  ) {
    return fail(`run --as ${reviewer} from its assigned review session`);
  }

  const finish = (status: 'finished' | 'stale') => {
    if (!session) return;
    session.request.status = status;
    session.request.finishedAt = session.now().toISOString();
    session.save();
  };

  let details: string;
  try {
    details = withoutFindingsMarkers(readFileSync(file, 'utf8'));
  } catch {
    return fail('could not read the verdict body file', 2);
  }

  const pullPath = `repos/${repo}/pulls/${number}`;
  const issuePath = `repos/${repo}/issues/${number}`;
  let pull: Pull;
  try {
    pull = json<Pull>(deps.run, 'gh', ['api', pullPath]);
  } catch {
    return fail('could not read the pull request');
  }
  const head = pull?.head?.sha;
  if (!sameHeadRepo(repo, pull)) {
    finish('stale');
    return fail('the head must belong to the pull request repository');
  }
  if (pull?.state === 'closed') finish('stale');
  if (pull?.state !== 'open' || typeof head !== 'string' || !SHA.test(head))
    return fail('the pull request must be open with a readable head');
  if (expected !== undefined && expected !== head) {
    finish('stale');
    return fail(`the head moved from ${expected} to ${head}`);
  }

  if (request && !currentProofPlan(request, pull)) {
    finish('stale');
    return fail('the proof plan changed after this review was requested');
  }

  // A session prompted with the tag rule carries its round.
  let findings: Findings | undefined;
  if (request?.round !== undefined && word !== 'WITHDRAWN') {
    const counts = countFindings(details);
    if (word === 'CHANGES' && !(counts.new + counts.repeat + counts.miss))
      return fail(
        `nothing was posted: write each finding as ${FINDING_FORMAT}, then run the command again`,
        2,
      );
    if (request.round === 1 && counts.repeat + counts.miss)
      return fail(
        'nothing was posted: this is your first review of this pull request, so every finding is [new]',
        2,
      );
    findings = { round: request.round, ...counts };
  }

  const approval = word === 'APPROVE';
  const productG6 = repo === PRODUCT_REPO && reviewer === 'g6';
  const labelsPath = `${issuePath}/labels`;

  const header = proofPlan
    ? `### G5 proof-plan review of #${number} at ${head}`
    : REVIEW_ROLES[reviewer].header(number, head, word);
  const verdict = proofPlan
    ? `PROOF PLAN ${approval ? 'APPROVED' : 'CHANGES'}`
    : word;
  const marker = request
    ? `<!-- factory-review-request: ${request.id} -->`
    : '';
  const tail = [findings ? findingsMarker(findings) : '', marker]
    .filter(Boolean)
    .join('\n');
  const body = `${header}\n\n**${verdict}**${details.trim() ? `\n\n${details}` : ''}${tail ? `\n\n${tail}` : ''}`;
  const previousMarker = request
    ? `<!-- ${TASK_PROJECT.prefix}-review-request: ${request.id} -->`
    : '';
  const prior = request?.verdict;
  if (prior && prior.word !== word)
    return fail(`this review already attempted to post ${prior.word}`);
  let comment: Comment | undefined;
  try {
    if (prior?.id) {
      comment = {
        id: prior.id,
        html_url: `https://github.com/${repo}/pull/${number}#issuecomment-${prior.id}`,
        user: { login: FACTORY.reviewerLogin },
      };
    } else if (prior && marker) {
      const pages = json<Comment[][]>(deps.run, 'gh', [
        'api',
        '--paginate',
        '--slurp',
        `${issuePath}/comments?per_page=100`,
      ]);
      comment = pages
        .flat()
        .find(
          (one) =>
            one.user?.login === FACTORY.reviewerLogin &&
            one.body?.startsWith(`${header}\n\n**${verdict}**`) &&
            [marker, previousMarker].some((suffix) =>
              one.body?.trimEnd().endsWith(suffix),
            ),
        );
    }
    if (!comment) {
      if (session && !prior) {
        session.request.verdict = { word, ...(findings ? { findings } : {}) };
        session.save();
      }
      comment = json<Comment>(deps.run, 'gh', [
        'api',
        '--method',
        'POST',
        `${issuePath}/comments`,
        '-f',
        `body=${body}`,
      ]);
    }
  } catch {
    return fail(
      'could not confirm the comment post; check the PR before retrying',
    );
  }
  const url = comment?.html_url;
  const id = comment?.id;
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof url !== 'string' ||
    url.toLowerCase() !==
      `https://github.com/${repo.toLowerCase()}/pull/${number}#issuecomment-${id}`
  )
    return fail(
      'GitHub did not return the comment URL and ID; check the PR before retrying',
    );
  deps.out(`${url} (comment ID ${id})`);
  if (comment.user?.login !== FACTORY.reviewerLogin)
    return fail('comment posted by a login the review gates do not recognize');

  if (session) {
    // A retry's counts belong to whichever attempt's comment landed.
    const counted = comment?.body
      ? parseFindings(comment.body)
      : (prior?.findings ?? findings);
    session.request.verdict = {
      word,
      id,
      ...(counted ? { findings: counted } : {}),
    };
    session.save();
  }

  let latest: Pull;
  try {
    latest = json<Pull>(deps.run, 'gh', ['api', pullPath]);
  } catch {
    return fail(
      `comment posted for ${head}, but the pull request could not be re-read`,
    );
  }
  const latestHead = latest?.head?.sha;
  if (!sameHeadRepo(repo, latest)) {
    finish('stale');
    return fail(
      'comment posted, but the head no longer belongs to the pull request repository',
    );
  }
  if (typeof latestHead !== 'string' || !SHA.test(latestHead))
    return fail(
      `comment posted for ${head}, but the current head could not be read`,
    );
  if (latest.state !== 'open') {
    finish('stale');
    return fail(
      `comment posted, but the pull request is no longer open (verdict head ${head}, current head ${latestHead})`,
    );
  }
  if (latestHead !== head) {
    finish('stale');
    return fail(
      `comment posted, but the head moved from ${head} to ${latestHead}`,
    );
  }

  if (request && !currentProofPlan(request, latest)) {
    finish('stale');
    return fail('comment posted, but the proof plan has changed');
  }

  if (productG6 && approval) {
    const added = deps.run('gh', [
      'api',
      '--method',
      'POST',
      labelsPath,
      '-f',
      `labels[]=${G6_APPROVAL}`,
    ]);
    if (added.code !== 0)
      return fail('comment posted, but adding the G6 approval label failed');
  }
  if (productG6 && !approval) {
    if (!Array.isArray(latest.labels))
      return fail('comment posted, but PR labels could not be read');
    if (latest.labels.some((label) => label?.name === G6_APPROVAL)) {
      const removed = deps.run('gh', [
        'api',
        '--method',
        'DELETE',
        `${labelsPath}/${G6_APPROVAL}`,
      ]);
      if (removed.code !== 0)
        return fail(
          'comment posted, but removing the G6 approval label failed',
        );
    }
  }

  finish('finished');

  const ownerRole = builderRoleOf(latest.body, deps.roster);
  if (!ownerRole)
    return fail(
      'comment posted, but the PR has no builder owner session in the roster',
    );
  const other =
    request && !proofPlan
      ? otherGate(request, session!.rows, word === 'APPROVE')
      : '';
  const result = sendToRole(
    { ...deps, joinTurn: true },
    ownerRole,
    `${reviewer.toUpperCase()} ${verdict} for ${reviewTarget({ repo, number })} at ${head}: ${url}${other}`,
  );
  if (result.code !== 0) return fail('comment posted, but the notice failed');
  return 0;
}

const builderRoleOf = (
  body: string | null | undefined,
  roster: Roster | null,
) => {
  const owner = ownerOf(body);
  return owner
    ? [...BUILDER_ROLES].find((key) => roster?.[key] === owner)
    : undefined;
};

const askAgain = (review: ReviewRequest) =>
  `\`crewmill review '${reviewTarget(review)}' --as ${review.reviewer} --head ${review.head}${review.proofPlan ? ' --proof-plan' : ''}\``;

/**
 * Where the other gate stands on this head, so the builder answers both
 * verdicts with one push.
 */
function otherGate(
  request: ReviewRequest,
  rows: readonly ReviewRequest[],
  approval: boolean,
): string {
  const other = rows
    .filter(
      (row) =>
        row.repo === request.repo &&
        row.number === request.number &&
        row.head === request.head &&
        row.reviewer !== request.reviewer &&
        !row.proofPlan,
    )
    .at(-1);
  if (!other) return '';
  const gate = other.reviewer.toUpperCase();
  // A comment with an ID is posted, whether or not its session has finished.
  const answer = other.verdict?.id ? other.verdict : undefined;
  if (answer) {
    if (answer.word === 'WITHDRAWN') return '';
    const url = `https://github.com/${other.repo}/pull/${other.number}#issuecomment-${answer.id}`;
    return approval && answer.word === 'APPROVE'
      ? ` ${gate} approved this head too: ${url}`
      : ` Both gates have answered this head (${gate} ${answer.word}: ${url}). Fix every finding from both in one push.`;
  }
  if (
    other.status === 'queued' ||
    other.status === 'starting' ||
    other.status === 'active'
  )
    return ` ${gate} has not answered this head yet. Do not push: wait for its verdict, then fix every finding from both gates in one push.`;
  if (other.status === 'failed')
    return ` ${gate} ended without a verdict; ask it again with ${askAgain(other)} and wait for it before you push.`;
  return '';
}

/**
 * Tell the builder about a session that was given up on: its verdict is not
 * coming, or it posted one and a later step failed, so no notice was sent.
 */
export function lostReviewNotice(
  deps: Pick<Deps, 'run' | 'roster' | 'env' | 'out'>,
  review: ReviewRequest,
): void {
  const pull = json<Pull>(deps.run, 'gh', [
    'api',
    `repos/${review.repo}/pulls/${review.number}`,
  ]);
  const role = builderRoleOf(pull.body, deps.roster);
  if (pull.state !== 'open' || pull.head?.sha !== review.head || !role) return;
  const gate = review.reviewer.toUpperCase();
  const phase = review.proofPlan ? ' (proof plan)' : '';
  const where = `for ${reviewTarget(review)} at ${review.head}`;
  const { verdict } = review;
  // Only a product G6 approval is followed by a label, so only its notice
  // sends the builder to the labels and asks again (`failedAsksAgain`). Any
  // other posted comment already counts for the gate.
  const result = sendToRole(
    { ...deps, joinTurn: true },
    role,
    verdict?.id
      ? `${gate} posted ${verdict.word} ${where}${phase}: https://github.com/${review.repo}/pull/${review.number}#issuecomment-${verdict.id}, but its session did not finish. ${
          failedAsksAgain(review)
            ? `Check the pull request's labels, or ask again with ${askAgain(review)}.`
            : 'The verdict stands, so there is nothing to ask again.'
        }`
      : `${gate} ended without a verdict ${where}${phase}. Ask again with ${askAgain(review)}.`,
  );
  if (result.code !== 0)
    deps.out(
      `REVIEW ACTION: could not tell the builder about ${review.reviewer} ${reviewTarget(review)} at ${review.head}`,
    );
}
