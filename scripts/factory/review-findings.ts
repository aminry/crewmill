// Findings a verdict raises, tagged by the reviewer: `[new]`, `[repeat]` (raised
// before and still open) or `[miss]` (on unchanged code that an earlier pass
// should have raised). The counts travel in a marker on the verdict comment, so
// the share of findings that cost an extra round can be measured.
import { REVIEW_COMMENT } from './project.ts';
import type { ReviewComment } from './review-facts.ts';
import type { ReviewTarget } from './review-request.ts';

export interface FindingCounts {
  new: number;
  repeat: number;
  miss: number;
}

export interface Findings extends FindingCounts {
  /** This reviewer's verdict number on the pull request, from 1. */
  round: number;
}

export const FINDING_FORMAT =
  'a numbered or bulleted line that starts with [new], [repeat] or [miss], e.g. "1. [new] src/a.ts:12 drops the error"';

const TAG =
  /^[ \t]*(?:[-*]|\d{1,3}[.)])[ \t]+(?:\*\*)?\[(new|repeat|miss)\]/gim;

export function countFindings(text: string): FindingCounts {
  const counts = { new: 0, repeat: 0, miss: 0 };
  for (const match of text.matchAll(TAG))
    counts[match[1]!.toLowerCase() as keyof FindingCounts] += 1;
  return counts;
}

export const findingsMarker = ({ round, new: added, repeat, miss }: Findings) =>
  `<!-- factory-findings: round=${round} new=${added} repeat=${repeat} miss=${miss} -->`;

const MARKER =
  /^<!-- factory-findings: round=(\d{1,4}) new=(\d{1,4}) repeat=(\d{1,4}) miss=(\d{1,4}) -->\r?$/gm;

/**
 * The last marker, which is the factory's: it appends its own after the
 * reviewer's text, and leaves the reviewer's out (`withoutFindingsMarkers`).
 */
export function parseFindings(body: string): Findings | undefined {
  const match = [...body.matchAll(MARKER)].at(-1);
  if (!match) return undefined;
  const [round, added, repeat, miss] = match.slice(1).map(Number);
  return { round: round!, new: added!, repeat: repeat!, miss: miss! };
}

/**
 * The reviewer's text without any line `parseFindings` would read as counts.
 * Only the factory writes that marker: when it appends none (a withdrawn
 * verdict, a standing reviewer, a session with no round), a copy in the
 * reviewer's text would otherwise become the counts.
 */
export const withoutFindingsMarkers = (text: string) =>
  text.replace(MARKER, '');

export interface EarlierVerdict {
  head: string;
  word: 'APPROVE' | 'CHANGES';
  body: string;
  id?: number;
  createdAt?: string;
}

const PROOF_HEADER = /^\s*### G5 proof-plan review of #(\d+) at ([0-9a-f]{40})/;

/** This reviewer's earlier verdicts in the same phase, oldest first. */
export function earlierVerdicts(
  comments: readonly ReviewComment[],
  target: Pick<ReviewTarget, 'number' | 'reviewer' | 'proofPlan'>,
  login: string,
): EarlierVerdict[] {
  return gateVerdicts(comments, target, login).filter(
    (verdict): verdict is EarlierVerdict => verdict.word !== 'WITHDRAWN',
  );
}

/** A verdict of any word, a withdrawal included. */
export interface GateVerdict extends Omit<EarlierVerdict, 'word'> {
  word: EarlierVerdict['word'] | 'WITHDRAWN';
}

/** This reviewer's verdicts in the same phase, withdrawals included, oldest first. */
export function gateVerdicts(
  comments: readonly ReviewComment[],
  target: Pick<ReviewTarget, 'number' | 'reviewer' | 'proofPlan'>,
  login: string,
): GateVerdict[] {
  return comments.flatMap((comment): GateVerdict[] => {
    if (comment.author !== login) return [];
    const { body, id, createdAt } = comment;
    let head: string | undefined;
    let word: string | undefined;
    if (target.proofPlan) {
      const match = PROOF_HEADER.exec(body);
      if (match && Number(match[1]) === target.number) {
        head = match[2];
        word = /\*\*PROOF PLAN (APPROVED|CHANGES)\*\*/.exec(body)?.[1];
        if (word === 'APPROVED') word = 'APPROVE';
      }
    } else if (target.reviewer === 'g5') {
      const match = REVIEW_COMMENT.g5.exec(body);
      if (match && Number(match.groups?.number) === target.number) {
        head = match.groups?.sha;
        word = REVIEW_COMMENT.g5Verdict.exec(
          body.slice(match.index + match[0].length),
        )?.[1];
      }
    } else {
      const groups = REVIEW_COMMENT.g6.exec(body)?.groups;
      if (groups) {
        head = groups.sha;
        word = groups.negative?.toUpperCase() ?? 'APPROVE';
      }
    }
    if (
      !head ||
      (word !== 'APPROVE' && word !== 'CHANGES' && word !== 'WITHDRAWN')
    )
      return [];
    return [
      {
        head,
        word,
        body,
        ...(id !== undefined ? { id } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      },
    ];
  });
}
