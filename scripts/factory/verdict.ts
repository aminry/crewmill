import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { repositoryAfterRename } from './legacy-installation.ts';
import { LockBusyError, withLock, type LockOptions } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import {
  FACTORY,
  G6_APPROVAL,
  ownerOf,
  PRODUCT_REPO,
  REVIEW_ROLES,
} from './project.ts';
import type { Roster } from './product.ts';
import {
  linesNamingProject,
  refusedByGuard,
  rewordAdvice,
  type PublicTextGuard,
} from './public-text.ts';
import { callerSessionId, type AgentRuntime } from './runtime/index.ts';
import { json, type Runner } from './runner.ts';
import { ownerReadable } from './pr-owner-markers.ts';
import { BUILDER_ROLES, sendToRole } from './send.ts';
import { ONE_REVIEW_MODE } from './review-cap.ts';
import {
  failedAsksAgain,
  OTHER_PROJECT_PULL,
  readReviewArchive,
  reviewRequestMarkers,
  reviewTarget,
  reviewableHead,
  sameReview,
  SHA,
  UUID,
  withReviews,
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
  'usage: crewmill verdict <owner/repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>]';
const REPOS = [PRODUCT_REPO, FACTORY.repo];

interface ReviewSessionStore {
  paths: Paths;
  now: () => Date;
  lockOptions?: LockOptions;
}

interface Deps {
  run: Runner;
  roster: Roster | null;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Review session queue store; locked only for brief reads and saves, never across GitHub or Paseo calls. */
  reviewSessions?: ReviewSessionStore;
  standingDisabled?: boolean;
  recover?: import('./pr-recovery.ts').RecoverPull;
  /** The public-text guard (public-text.ts): a verdict on the factory's own repository names no project. */
  publicText?: PublicTextGuard;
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
  const number = Number(pr);
  if (parsed.values['proof-plan'])
    return fail(
      `a proof plan gets no verdict of its own in ${ONE_REVIEW_MODE}: review the head against the plan in the final verdict`,
      2,
    );
  if (
    parsed.positionals.length !== 2 ||
    !repo ||
    target !== `${repoName}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (reviewer !== 'g5' && reviewer !== 'g6') ||
    (word !== 'APPROVE' && word !== 'CHANGES' && word !== 'WITHDRAWN') ||
    !file ||
    (expected !== undefined && !SHA.test(expected))
  )
    return fail(USAGE, 2);

  const { role } = REVIEW_ROLES[reviewer];
  // The review session posting: a Paseo agent, or a standalone session.
  const actor = callerSessionId(deps.env);
  const sessions = deps.reviewSessions;
  const assignedTo = (row: ReviewRequest | undefined) =>
    !!row &&
    !!actor &&
    row.agent === actor &&
    row.status === 'active' &&
    !!expected &&
    sameReview(row, {
      repo,
      number,
      reviewer,
      head: expected,
      proofPlan: false,
    });
  const queueError = (error: unknown, posted: boolean) =>
    error instanceof LockBusyError
      ? fail(
          posted
            ? 'comment posted, but the review queue is busy'
            : 'the review queue is busy; run the same command again',
        )
      : fail(
          posted
            ? 'comment posted, but could not update review session state'
            : 'could not access review session state',
        );

  let initial: ReviewRequest | undefined;
  if (sessions) {
    try {
      initial = withReviews(
        sessions.paths,
        (rows) =>
          actor
            ? rows.find((row) => row.agent && row.agent === actor)
            : undefined,
        sessions.lockOptions,
      );
    } catch (error) {
      return queueError(error, false);
    }
  }
  if (initial) {
    if (!assignedTo(initial))
      return fail(
        'this review session can only post a verdict on its assigned pull request, role, phase and head',
      );
  } else if (deps.standingDisabled || !actor || actor !== deps.roster?.[role]) {
    return fail(`run --as ${reviewer} from its assigned review session`);
  }

  let details: string;
  try {
    details = withoutFindingsMarkers(readFileSync(file, 'utf8'));
  } catch {
    return fail('could not read the verdict body file', 2);
  }

  // The factory's repository is public: a verdict there that names a project
  // would be refused at the runner (public-text.ts), so say where before
  // anything is recorded, and let the session reword it (review-runner.ts).
  const noteRefusal = () => {
    if (!sessions || !initial) return;
    try {
      withReviews(
        sessions.paths,
        (rows, save) => {
          const current = rows.find((one) => one.id === initial!.id);
          if (!assignedTo(current)) return;
          current!.publicTextRefusedAt = sessions.now().toISOString();
          save();
        },
        sessions.lockOptions,
      );
    } catch {
      // The refusal itself is still reported to the session.
    }
  };
  const runVerdict = (requestId: string | undefined): number => {
    let request: ReviewRequest | undefined;
    if (requestId && sessions) {
      try {
        request = withReviews(
          sessions.paths,
          (rows) => rows.find((one) => one.id === requestId),
          sessions.lockOptions,
        );
      } catch (error) {
        return queueError(error, false);
      }
      if (!assignedTo(request))
        return fail(
          'this review session can only post a verdict on its assigned pull request, role, phase and head',
        );
    }

    const finishStale = (commentId?: number) => {
      if (!requestId || !sessions) return;
      try {
        withReviews(
          sessions.paths,
          (rows, save) => {
            const current = rows.find((one) => one.id === requestId);
            if (!assignedTo(current)) return;
            if (
              commentId !== undefined &&
              current!.verdict?.id !== undefined &&
              current!.verdict.id !== commentId
            )
              return;
            current!.status = 'stale';
            current!.finishedAt = sessions.now().toISOString();
            save();
          },
          sessions.lockOptions,
        );
      } catch {
        // The caller already reports the stale pull request failure.
      }
    };

    const pullPath = `repos/${repo}/pulls/${number}`;
    const issuePath = `repos/${repo}/issues/${number}`;
    let pull: Pull;
    try {
      pull = json<Pull>(deps.run, 'gh', ['api', pullPath]);
    } catch {
      return fail('could not read the pull request');
    }
    const head = pull?.head?.sha;
    if (!reviewableHead(repo, pull)) {
      finishStale();
      return fail('the head must belong to the pull request repository');
    }
    if (pull?.state === 'closed') finishStale();
    if (pull?.state !== 'open' || typeof head !== 'string' || !SHA.test(head))
      return fail('the pull request must be open with a readable head');
    if (expected !== undefined && expected !== head) {
      finishStale();
      return fail(`the head moved from ${expected} to ${head}`);
    }

    // After the head checks, so a moved head is said first.
    const guard = deps.publicText;
    if (guard?.factoryRepo && guard.factoryRepo === repo.toLowerCase()) {
      const lines = linesNamingProject(details, guard.terms);
      if (lines.length) {
        noteRefusal();
        return fail(rewordAdvice('verdict body', lines), 2);
      }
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

    const header = REVIEW_ROLES[reviewer].header(number, head, word);
    const verdict = word;
    const [marker, previousMarker] = request
      ? reviewRequestMarkers(request.id)
      : ['', ''];
    const tail = [findings ? findingsMarker(findings) : '', marker]
      .filter(Boolean)
      .join('\n');
    const body = `${header}\n\n**${verdict}**${details.trim() ? `\n\n${details}` : ''}${tail ? `\n\n${tail}` : ''}`;
    const prior = request?.verdict;
    if (prior && prior.word !== word)
      return fail(`this review already attempted to post ${prior.word}`);

    if (requestId && sessions) {
      let refusal: string | undefined;
      try {
        refusal = withReviews(
          sessions.paths,
          (rows, save) => {
            const current = rows.find((one) => one.id === requestId);
            if (!assignedTo(current))
              return 'this review session is no longer active';
            const stored = current!.verdict;
            if (stored && stored.word !== word)
              return `this review already attempted to post ${stored.word}`;
            if (stored?.word !== prior?.word || stored?.id !== prior?.id)
              return 'another verdict was already recorded for this review';
            if (!prior) {
              current!.verdict = {
                word,
                ...(findings ? { findings } : {}),
              };
              save();
            }
            return undefined;
          },
          sessions.lockOptions,
        );
      } catch (error) {
        return queueError(error, false);
      }
      if (refusal) return fail(refusal);
    }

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
        comment = json<Comment>(deps.run, 'gh', [
          'api',
          '--method',
          'POST',
          `${issuePath}/comments`,
          '-f',
          `body=${body}`,
        ]);
      }
    } catch (error) {
      if (error instanceof Error && refusedByGuard(error.message)) {
        noteRefusal();
        return fail(rewordAdvice('verdict'), 2);
      }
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
      return fail(
        'comment posted by a login the review gates do not recognize',
      );

    if (requestId && sessions) {
      // A retry's counts belong to whichever attempt's comment landed.
      const counted = comment?.body
        ? parseFindings(comment.body)
        : (prior?.findings ?? findings);
      let refusal: string | undefined;
      try {
        refusal = withReviews(
          sessions.paths,
          (rows, save) => {
            const current = rows.find((one) => one.id === requestId);
            if (!current || current.agent !== actor)
              return 'comment posted, but the review session state changed';
            if (current.verdict?.word !== word)
              return 'comment posted, but another verdict was already recorded for this review';
            if (current.verdict.id !== undefined) {
              if (current.verdict.id !== id)
                return 'comment posted, but another verdict was already recorded for this review';
            } else {
              current.verdict = {
                word,
                id,
                ...(counted ? { findings: counted } : {}),
              };
              save();
            }
            if (!assignedTo(current))
              return 'comment posted, but this review session is no longer active';
            return undefined;
          },
          sessions.lockOptions,
        );
      } catch (error) {
        return queueError(error, true);
      }
      if (refusal) return fail(refusal);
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
    if (!reviewableHead(repo, latest)) {
      finishStale(id);
      return fail(
        'comment posted, but the head no longer belongs to the pull request repository',
      );
    }
    if (typeof latestHead !== 'string' || !SHA.test(latestHead))
      return fail(
        `comment posted for ${head}, but the current head could not be read`,
      );
    if (latest.state !== 'open') {
      finishStale(id);
      return fail(
        `comment posted, but the pull request is no longer open (verdict head ${head}, current head ${latestHead})`,
      );
    }
    if (latestHead !== head) {
      finishStale(id);
      return fail(
        `comment posted, but the head moved from ${head} to ${latestHead}`,
      );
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

    let other = '';
    if (requestId && sessions) {
      let finished: {
        refusal?: string;
        liveOther?: ReviewRequest;
        row?: ReviewRequest;
      };
      try {
        finished = withReviews(
          sessions.paths,
          (rows, save) => {
            const current = rows.find((one) => one.id === requestId);
            if (!assignedTo(current))
              return {
                refusal:
                  'comment posted, but this review session is no longer active',
              };
            if (current!.verdict?.word !== word || current!.verdict?.id !== id)
              return {
                refusal:
                  'comment posted, but another verdict was already recorded for this review',
              };
            current!.status = 'finished';
            current!.finishedAt = sessions.now().toISOString();
            save();
            const liveOther = otherGateRow(current!, rows);
            return {
              row: { ...current! },
              ...(liveOther ? { liveOther: { ...liveOther } } : {}),
            };
          },
          sessions.lockOptions,
        );
      } catch (error) {
        return queueError(error, true);
      }
      if (finished.refusal) return fail(finished.refusal);
      let archivedOther: ReviewRequest | undefined;
      if (finished.row) {
        try {
          archivedOther = otherGateRow(
            finished.row,
            readReviewArchive(sessions.paths, {
              pulls: {
                repo: finished.row.repo,
                from: finished.row.number,
              },
            }),
          );
        } catch {
          // Keep the verdict notice going if the archive cannot be read.
        }
      }
      const chosen =
        finished.liveOther && archivedOther
          ? Date.parse(archivedOther.requestedAt) >
            Date.parse(finished.liveOther.requestedAt)
            ? archivedOther
            : finished.liveOther
          : (finished.liveOther ?? archivedOther);
      other = chosen ? otherGateText(chosen, approval) : '';
    }

    if (word === 'CHANGES' && deps.recover) {
      const recovered = deps.recover({
        repo,
        number,
        head,
        notice: {
          kind: 'changes',
          reviewer: reviewer === 'g5' ? 'G5' : 'G6',
          comment: id,
        },
      });
      if (recovered !== null)
        return recovered
          ? 0
          : fail('comment posted, but recording ownerless work failed');
    }
    // A pull request no builder owns (the lead's own, or one with no owner a
    // roster names) goes to the lead: its CHANGES verdicts sat about two hours
    // each with nobody told (issue 505, item 2).
    // A fork names no owner: its notices go to the lead (ownerReadable).
    const ownerBody = ownerReadable(latest, repo).body;
    const ownerRole = builderRoleOf(ownerBody, deps.roster) ?? 'lead';
    const leads =
      ownerRole === 'lead' && word === 'CHANGES'
        ? ownerOf(ownerBody) === deps.roster?.lead && deps.roster?.lead
          ? ' This is your pull request: fix it, or hand it to a builder seat.'
          : ' No builder owns this pull request: fix it, or hand it to a builder seat.'
        : '';
    const result = sendToRole(
      { ...deps, joinTurn: true },
      ownerRole,
      `${reviewer.toUpperCase()} ${verdict} for ${reviewTarget({ repo, number })} at ${head}: ${url}${other}${leads}`,
    );
    if (result.code !== 0) return fail('comment posted, but the notice failed');
    return 0;
  };

  if (sessions && initial) {
    ensureRoot(sessions.paths);
    if (!UUID.test(initial.id))
      return fail('could not access review session state');
    try {
      return withLock(
        join(sessions.paths.root, `review-verdict-${initial.id}.lock`),
        () => runVerdict(initial.id),
        { ...sessions.lockOptions, timeoutMs: 0 },
      );
    } catch (error) {
      if (error instanceof LockBusyError)
        return fail('another verdict is already posting for this review');
      return fail('could not access review session state');
    }
  }
  return runVerdict(undefined);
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
  `\`crewmill review '${reviewTarget(review)}' --as ${review.reviewer} --head ${review.head}\``;

const otherGateRow = (request: ReviewRequest, rows: readonly ReviewRequest[]) =>
  rows
    .filter(
      (row) =>
        row.repo === request.repo &&
        row.number === request.number &&
        row.head === request.head &&
        row.reviewer !== request.reviewer &&
        !row.proofPlan,
    )
    .sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt))
    .at(-1);

/**
 * Where the other gate stands on this head, so the builder answers both
 * verdicts with one push.
 */
function otherGateText(other: ReviewRequest, approval: boolean): string {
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
  deps: Pick<Deps, 'run' | 'roster' | 'env' | 'out'> & {
    runtime?: AgentRuntime;
  },
  review: ReviewRequest,
): void {
  // A proof plan gets no review of its own any more, so there is nothing to
  // ask again (review-cap.ts).
  if (review.proofPlan) return;
  const gate = review.reviewer.toUpperCase();
  const where = `for ${reviewTarget(review)} at ${review.head}`;
  const tell = (role: string, message: string) => {
    const result = sendToRole({ ...deps, joinTurn: true }, role, message);
    if (result.code !== 0)
      deps.out(
        `REVIEW ACTION: could not tell the builder about ${review.reviewer} ${reviewTarget(review)} at ${review.head}`,
      );
  };
  // Another project's pull request: its builders are not in this roster,
  // which shares their role names, so only this project's lead is told.
  if (review.unstarted === 'other-project') {
    tell(
      'lead',
      `REVIEW ACTION: ${gate} was not started ${where}: ${OTHER_PROJECT_PULL}.`,
    );
    return;
  }
  let pull: Pull | undefined;
  try {
    pull = json<Pull>(deps.run, 'gh', [
      'api',
      `repos/${review.repo}/pulls/${review.number}`,
    ]);
  } catch (error) {
    // A start that kept failing may have failed on this very read: whoever
    // asked cannot be found, so the lead is told rather than nobody.
    if (review.unstarted !== 'start-failed') throw error;
  }
  // No builder owner: the lead, as for a verdict notice (issue 505, item 2).
  const role =
    (pull &&
      builderRoleOf(ownerReadable(pull, review.repo).body, deps.roster)) ??
    'lead';
  if (pull && (pull.state !== 'open' || pull.head?.sha !== review.head)) return;
  if (review.unstarted === 'start-failed') {
    const minutes = Math.round(
      (Date.parse(review.finishedAt ?? '') -
        Date.parse(review.failingSince ?? '')) /
        60_000,
    );
    const why = review.startFailures
      ? `its start failed ${review.startFailures} times${Number.isFinite(minutes) ? ` over ${minutes} min` : ''}`
      : `no session appeared for any of its ${review.attempts} launches`;
    tell(
      role,
      `REVIEW ACTION: ${gate} could not start ${where}: ${why}, so the review was given up (the review job's log has each attempt). Ask again with ${askAgain(review)}.`,
    );
    return;
  }
  const { verdict } = review;
  // Only a product G6 approval is followed by a label, so only its notice
  // sends the builder to the labels and asks again (`failedAsksAgain`). Any
  // other posted comment already counts for the gate.
  tell(
    role,
    verdict?.id
      ? `${gate} posted ${verdict.word} ${where}: https://github.com/${review.repo}/pull/${review.number}#issuecomment-${verdict.id}, but its session did not finish. ${
          failedAsksAgain(review)
            ? `Check the pull request's labels, or ask again with ${askAgain(review)}.`
            : 'The verdict stands, so there is nothing to ask again.'
        }`
      : review.ended === 'agent-lost'
        ? `${gate} ended without a verdict ${where}: the agent runtime no longer has its session. Ask again with ${askAgain(review)}.`
        : `${gate} ended without a verdict ${where}. Ask again with ${askAgain(review)}.`,
  );
}
