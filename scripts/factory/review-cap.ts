// One-review mode (owner, 2026-12-17): the proof plan
// sits at the top of the pull request body and needs no review of its own, the
// builder asks G5 once on the head it considers final, and a CHANGES verdict
// gets one re-review of the fix. When that re-review asks for changes again, a
// further G5 round is the lead's decision. A patch that changes after an
// approval (a G6 or queue fix) is reviewed as before: it is no fix round.
import type { EarlierVerdict } from './review-findings.ts';
import type { Reviewer, ReviewRequest } from './review-request.ts';
import { callerSessionId } from './runtime/runtime.ts';

export const ONE_REVIEW_MODE = 'one-review mode (owner, 2026-12-17)';

export const PROOF_PLAN_REFUSAL = `crewmill review: in ${ONE_REVIEW_MODE}, G5 reviews no proof plan on its own. Put the proof plan at the top of the pull request body and ask once, on the head you consider final, with crewmill review '<owner/repo>#<pr>' --head <sha>: G5 checks that head against the plan and the completion criteria.`;

/**
 * The latest CHANGES verdict that reached the round limit, if a new round
 * would be one too many: the latest `maxRounds` verdicts or more are CHANGES
 * in a row (default 2, or null for no limit). An approval ends the run.
 * `--extra-round` lets one request past this, and allows nothing after it: its
 * CHANGES makes the run longer still, and its approval ends it. `earlier` is
 * oldest first, final reviews only.
 */
export function spentRereview<T extends Pick<EarlierVerdict, 'word'>>(
  earlier: readonly T[],
  maxRounds: number | null = 2,
): T | undefined {
  if (maxRounds === null) return undefined;
  let run = 0;
  for (const { word } of earlier) run = word === 'CHANGES' ? run + 1 : 0;
  return run >= maxRounds ? earlier.at(-1) : undefined;
}

/**
 * The verdicts the factory's review sessions posted on the pull request for a
 * gate (default G5), in the order asked: the same history from its own
 * records, for a pass that reads no GitHub, and for a verdict GitHub's list
 * does not attribute.
 */
export const sessionVerdicts = (
  rows: readonly (Pick<
    ReviewRequest,
    'repo' | 'number' | 'reviewer' | 'proofPlan' | 'head'
  > &
    Partial<Pick<ReviewRequest, 'verdict'>>)[],
  repo: string,
  number: number,
  reviewer: Reviewer = 'g5',
): Pick<EarlierVerdict, 'word' | 'head' | 'id'>[] =>
  rows.flatMap((row) =>
    row.repo === repo &&
    row.number === number &&
    row.reviewer === reviewer &&
    !row.proofPlan &&
    (row.verdict?.word === 'APPROVE' || row.verdict?.word === 'CHANGES')
      ? [
          {
            word: row.verdict.word,
            head: row.head,
            ...(row.verdict.id !== undefined ? { id: row.verdict.id } : {}),
          },
        ]
      : [],
  );

export const rereviewRefusal = (
  target: string,
  spent: Pick<EarlierVerdict, 'head' | 'id'>,
  repo: string,
  number: number,
  reviewer: Reviewer = 'g5',
  maxRounds?: number,
) => {
  const location = `${spent.head}${spent.id !== undefined ? `, https://github.com/${repo}/pull/${number}#issuecomment-${spent.id}` : ''}`;
  if (reviewer === 'g5' && maxRounds === undefined)
    return `crewmill review: G5 asked for changes again when it re-reviewed the fix on ${target} (at ${location}), and ${ONE_REVIEW_MODE} gives a CHANGES verdict one re-review, so G5 is not asked again. Send the lead a DECISION: with the findings still open, your options and your recommendation; if the lead allows another round, the lead grants it for this head (crewmill-task grant-round) and you ask again with the same command, or the lead asks for it with --extra-round.`;
  const gate = reviewer.toUpperCase();
  const rounds = maxRounds ?? 2;
  return `crewmill review: ${gate} asked for changes on ${target} (at ${location}), reaching the review policy limit of ${rounds} ${rounds === 1 ? 'round' : 'rounds'}, so ${gate} is not asked again. Send the lead a DECISION: with the findings still open, your options and your recommendation; if the lead allows another round, the lead grants it for this head (crewmill-task grant-round) and you ask again with the same command, or the lead asks for it with --extra-round.`;
};

/**
 * Whether `--extra-round` may be used, or a round granted
 * (`crewmill-task grant-round`): from the owner's shell (no session identity
 * at all, on either runtime) or from the roster's lead session, as
 * `crewmill seat` checks. Every session runs as the same GitHub account, so
 * this keeps a builder's request to the lead's decision; it is no security
 * boundary.
 */
export const leadOrOwner = (
  env: NodeJS.ProcessEnv,
  lead: () => string | undefined,
) => {
  const session = callerSessionId(env);
  return session
    ? env.FACTORY_AGENT_ROLE === 'lead' && session === lead()
    : !env.FACTORY_AGENT_ROLE;
};
