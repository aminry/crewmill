// `crewmill land-as-is` (issue 505): the lead's release of a head whose
// approval lists fold-in items, so auto-queue and the factory merge job may
// queue that exact head with the items deferred (fold-in-hold.ts). Only the
// lead's session or the owner's shell may run it, as with `--extra-round`.
import { parseArgs } from 'node:util';
import { issueCommentsRest } from './collectors/github.ts';
import { pendingFoldIns, releaseComment } from './fold-in-hold.ts';
import { repositoryAfterRename } from './legacy-installation.ts';
import { FACTORY, PRODUCT_REPO } from './project.ts';
import { reviewsOnHead } from './review-facts.ts';
import { reviewerLogin } from './review-gates-owed.ts';
import { json, type Runner } from './runner.ts';

const SHA = /^[0-9a-f]{40}$/;

export const LAND_AS_IS_USAGE =
  "usage: crewmill land-as-is <owner/repo>#<pr> --head <sha> [--reason <text>]  (the lead only: queue this exact head with its approval's fold-in items deferred)";

export interface LandAsIsDeps {
  run: Runner;
  /** Whether the caller is the lead's session or the owner's shell (review-cap.ts). */
  lead: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

export function landAsIs(args: string[], deps: LandAsIsDeps): number {
  const { run, out, err } = deps;
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { head: { type: 'string' }, reason: { type: 'string' } },
    });
  } catch {
    err(LAND_AS_IS_USAGE);
    return 2;
  }
  const [target] = parsed.positionals;
  const [name, pr] = target?.split('#') ?? [];
  const repo = [PRODUCT_REPO, FACTORY.repo].find(
    (one) =>
      one.toLowerCase() ===
      repositoryAfterRename(FACTORY.repo, name?.toLowerCase() ?? ''),
  );
  const number = Number(pr);
  const head = parsed.values.head;
  const reason = parsed.values.reason?.trim();
  if (
    parsed.positionals.length !== 1 ||
    !repo ||
    target !== `${name}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    head === undefined ||
    !SHA.test(head) ||
    (reason !== undefined && (!reason || /[\r\n]/.test(reason)))
  ) {
    err(LAND_AS_IS_USAGE);
    return 2;
  }
  if (!deps.lead) {
    err(
      "crewmill land-as-is: deferring fold-in items is the lead's decision: push them, or send the lead a DECISION: with the items, your options and your recommendation",
    );
    return 2;
  }
  try {
    const pull = json<{ state?: string; head?: { sha?: string } }>(run, 'gh', [
      'api',
      `repos/${repo}/pulls/${number}`,
    ]);
    if (pull.state !== 'open') {
      err(`crewmill land-as-is: ${repo}#${number} is not open`);
      return 1;
    }
    if (pull.head?.sha !== head) {
      err(
        `crewmill land-as-is: the head of ${repo}#${number} is ${pull.head?.sha ?? 'unreadable'}, not ${head}; a release names the exact head`,
      );
      return 1;
    }
    const login = reviewerLogin(repo);
    const comments = issueCommentsRest(run, number, repo);
    const reviews = reviewsOnHead(number, head, login, comments);
    if (!pendingFoldIns(reviews, head).length) {
      if (reviews.some((review) => review.foldInsDeferred)) {
        out(`${repo}#${number} at ${head} is already released`);
        return 0;
      }
      err(
        `crewmill land-as-is: no approval of ${head} on ${repo}#${number} lists fold-in items, so there is nothing to release`,
      );
      return 1;
    }
    const posted = json<{ html_url?: string }>(run, 'gh', [
      'api',
      '--method',
      'POST',
      `repos/${repo}/issues/${number}/comments`,
      '-f',
      `body=${releaseComment(head, reason)}`,
    ]);
    out(
      `Released ${repo}#${number} at ${head} with its fold-in items deferred${posted.html_url ? `: ${posted.html_url}` : ''}`,
    );
    return 0;
  } catch (error) {
    err(`crewmill land-as-is: ${(error as Error).message}`);
    return 1;
  }
}
