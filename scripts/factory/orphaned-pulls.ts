// An open product pull request nobody will move: its linked issue closed
// under it, or it has sat red with no live owner while no seat took its open
// issue. One full "Part of" pull request sat 11 h as a red draft after its
// interface pull request's landing closed the issue, and another task waited
// on it (issue 505).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveClaim } from './claims.ts';
import { closesPartial } from './closing-keywords.ts';
import { escalate, type Escalation } from './escalate.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { sessionGone } from './pr-recovery-state.ts';
import { limitFor } from './priority-labels.ts';
import { PRODUCT } from './project.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

/** How long an ownerless red pull request with an open issue waits for a seat (a priority one, PRIORITY_CEILING_MIN). */
export const ORPHANED_QUIET_MS = 60 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
const FILE = 'orphaned-pulls.json';
const DONE = new Set(['landed', 'closed']);
const SHA = /^[0-9a-f]{40}$/;
const NUMBER = /^[1-9]\d{0,6}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** `<pr>@<head>:<issue>`: one reopen of one issue for one pull request head. */
const REOPEN_KEY = /^([1-9]\d{0,6})@([0-9a-f]{40}):([1-9]\d{0,6})$/;

interface Record_ {
  /** `<pr>@<head>:<issue>` reopened, and when. */
  handled: Record<string, string>;
  /** `<pr>@<head>:<issue>` reopened whose comment is still owed, and since when. */
  comments: Record<string, string>;
  /** `<pr>@<head>` first seen red, ownerless and untaken. */
  quiet: Record<string, string>;
}

export interface OrphanDeps {
  paths: Paths;
  state: FactoryState;
  run: Runner;
  now: Date;
  /** Paseo's listed sessions. */
  sessions: readonly { id: string; status: string }[];
  out: (line: string) => void;
  /** Dry mode prints what it would do and writes nothing. */
  dry?: boolean;
}

function readRecord(paths: Paths): Record_ {
  try {
    const value = JSON.parse(
      readFileSync(join(paths.root, FILE), 'utf8'),
    ) as Partial<Record_>;
    const clean = (rows: unknown, key: RegExp) =>
      Object.fromEntries(
        Object.entries(
          rows && typeof rows === 'object' && !Array.isArray(rows) ? rows : {},
        ).filter(
          ([name, at]) =>
            key.test(name) && typeof at === 'string' && TIME.test(at),
        ),
      ) as Record<string, string>;
    return {
      handled: clean(value.handled, REOPEN_KEY),
      comments: clean(value.comments, REOPEN_KEY),
      quiet: clean(value.quiet, /^[1-9]\d{0,6}@[0-9a-f]{40}$/),
    };
  } catch {
    return { handled: {}, comments: {}, quiet: {} };
  }
}

const url = (number: string) =>
  `https://github.com/${PRODUCT.repo}/pull/${number}`;

const issueNumbers = (list: unknown) =>
  Array.isArray(list)
    ? list.flatMap((one) => {
        const id = String(one).replace(/^issue:/, '');
        return NUMBER.test(id) ? [id] : [];
      })
    : [];

const issueRefs = (pr: SubjectState) =>
  Array.isArray(pr.fields.refs)
    ? pr.fields.refs.filter(
        (ref): ref is string =>
          typeof ref === 'string' && ref.startsWith('issue:'),
      )
    : [];

/** The issues a pull request declares only as `Part of` or `Refs` (not fixed or closed by it). */
function partialOf(pr: SubjectState): Set<string> {
  const fixed = new Set([
    ...issueNumbers(pr.fields.fixedIssues),
    ...issueNumbers(pr.fields.closes),
  ]);
  return new Set(issueNumbers(issueRefs(pr)).filter((id) => !fixed.has(id)));
}

function linkedOf(pr: SubjectState): string[] {
  return [
    ...new Set([
      ...issueNumbers(issueRefs(pr)),
      ...issueNumbers(pr.fields.fixedIssues),
      ...issueNumbers(pr.fields.closes),
    ]),
  ].sort();
}

interface IssueRead {
  data?: {
    repository?: {
      issue?: {
        number?: number;
        state?: string;
        stateReason?: string | null;
        timelineItems?: {
          nodes?: ({
            closer?: {
              __typename?: string;
              number?: number;
              body?: string | null;
            } | null;
          } | null)[];
        } | null;
      } | null;
    } | null;
  };
  errors?: unknown[];
}

/** The issue's state and what closed it last, from one GraphQL read, or null. */
function readIssue(run: Runner, issue: string) {
  const [owner, name] = PRODUCT.repo.split('/');
  const read = json<IssueRead>(run, 'gh', [
    'api',
    'graphql',
    '-f',
    'query=query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issue(number: $n) { number state stateReason timelineItems(itemTypes: [CLOSED_EVENT], last: 1) { nodes { ... on ClosedEvent { closer { __typename ... on PullRequest { number body } } } } } } } }',
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `n=${issue}`,
  ]);
  const found = read.data?.repository?.issue;
  if (read.errors?.length || found?.number !== Number(issue)) return null;
  const closer = found.timelineItems?.nodes?.at(-1)?.closer ?? null;
  return {
    state: found.state,
    reason: found.stateReason ?? null,
    closer:
      closer?.__typename === 'PullRequest' &&
      Number.isSafeInteger(closer.number)
        ? { number: closer.number!, body: closer.body ?? '' }
        : null,
  };
}

const commentFor = (pr: string, head: string) =>
  `Reopened by the factory: ${url(pr)} declares this issue \`Part of\` and is still open at ${head}, and the pull request whose landing closed it declared it only as partial, so that landing did not finish it. A free seat of its area can claim it and adopt that pull request.`;

/**
 * One pass over the collected pull requests. An open one whose linked issue
 * closed, with no live owner: a `Part of` issue closed by a landing that
 * itself declared it only as partial is reopened for a seat to claim and
 * adopt the pull request; any other case is raised for the lead
 * (`escalate.ts`), keyed by pull request and issue. An ownerless red one
 * whose open issue no seat took within an hour is raised too, keyed by pull
 * request. A raised cause stays raised while it holds, and the watch tells
 * the lead once.
 */
export function orphanedPulls(deps: OrphanDeps): boolean {
  const { paths, state, run, now, sessions, out } = deps;
  const record = readRecord(paths);
  const before = JSON.stringify(record);
  const at = now.toISOString();
  const nowMs = now.getTime();
  let ok = true;
  const seen = new Set<string>();
  const raise = (key: string, cause: Escalation) => {
    if (deps.dry) {
      out(
        `DRY: would escalate ${key}: ${cause.what}, ${cause.evidence}, tried: ${cause.tried}, decide: ${cause.decide}`,
      );
      return;
    }
    if (!escalate(paths, key, cause, now)) ok = false;
  };
  const postComment = (key: string) => {
    const [, pr, head, issue] = REOPEN_KEY.exec(key)!;
    try {
      json(run, 'gh', [
        'api',
        '--method',
        'POST',
        `repos/${PRODUCT.repo}/issues/${issue}/comments`,
        '-f',
        `body=${commentFor(pr!, head!)}`,
      ]);
      delete record.comments[key];
      return true;
    } catch {
      out(
        `orphaned: reopened issue #${issue} for ${url(pr!)}, but its comment could not be posted; will retry`,
      );
      ok = false;
      return false;
    }
  };

  // A reopen whose comment failed: the comment alone is retried.
  if (!deps.dry)
    for (const key of Object.keys(record.comments)) postComment(key);

  for (const pr of Object.values(state.subjects)) {
    if (
      pr.kind !== 'pr' ||
      DONE.has(pr.state ?? '') ||
      !pr.sha ||
      !SHA.test(pr.sha) ||
      !NUMBER.test(pr.id) ||
      pr.fields.foreign_head === true ||
      (typeof pr.fields.branch === 'string' &&
        productQueueEngine().isDraft({ branch: pr.fields.branch }))
    )
      continue;
    const labels = Array.isArray(pr.fields.labels) ? pr.fields.labels : [];
    const queueStatus = productQueueEngine().status({
      repo: PRODUCT.repo,
      number: Number(pr.id),
      labels: labels.map(String),
    });
    if (
      labels.includes('hold') ||
      labels.includes(PRODUCT.labels.blocked) ||
      queueStatus.kind === 'queued' ||
      queueStatus.kind === 'checking'
    )
      continue;
    const linked = linkedOf(pr);
    if (!linked.length) continue;
    const owner = typeof pr.fields.owner === 'string' ? pr.fields.owner : null;
    // A live owner is already on it, whatever its issue's state.
    if (
      owner !== null &&
      sessions.some(({ id, status }) => id === owner && !sessionGone(status))
    )
      continue;
    const closed = linked.filter(
      (id) => state.subjects[`issue:${id}`]?.state === 'closed',
    );

    for (const issue of closed) {
      const key = `${pr.id}@${pr.sha}:${issue}`;
      if (record.handled[key]) continue;
      let why: string;
      if (!partialOf(pr).has(issue))
        why = `it declares #${issue} as fixed, not Part of`;
      else {
        let read: ReturnType<typeof readIssue>;
        try {
          read = readIssue(run, issue);
        } catch {
          read = null;
        }
        if (!read) {
          out(
            `orphaned: #${pr.id}: could not read issue #${issue}; will retry`,
          );
          ok = false;
          continue;
        }
        // The collector has not seen a reopen yet.
        if (read.state === 'OPEN') continue;
        const partialLanding =
          read.state === 'CLOSED' &&
          read.reason === 'COMPLETED' &&
          read.closer !== null &&
          String(read.closer.number) !== pr.id &&
          closesPartial(read.closer.body, [Number(issue)]).length > 0;
        if (partialLanding) {
          if (deps.dry) {
            out(`DRY: would reopen issue #${issue} for ${url(pr.id)}`);
            continue;
          }
          try {
            json(run, 'gh', [
              'api',
              '--method',
              'PATCH',
              `repos/${PRODUCT.repo}/issues/${issue}`,
              '-f',
              'state=open',
            ]);
          } catch {
            out(
              `orphaned: #${pr.id}: could not reopen issue #${issue}; will retry`,
            );
            ok = false;
            continue;
          }
          record.handled[key] = at;
          record.comments[key] = at;
          if (postComment(key))
            out(
              `orphaned: reopened issue #${issue} for ${url(pr.id)} at ${pr.sha}`,
            );
          continue;
        }
        why =
          read.reason === 'NOT_PLANNED'
            ? `#${issue} was closed as not planned`
            : read.closer
              ? `#${issue} was closed by the landing of #${read.closer.number}, which declares it fixed`
              : `#${issue} was closed by a person or a commit`;
      }
      raise(`orphaned-closed:${pr.id}:${issue}`, {
        what: `${url(pr.id)} is open while its linked issue #${issue} is closed`,
        evidence: `${why}; the pull request has no live owner (head ${pr.sha})`,
        tried: `the factory did not reopen #${issue}`,
        decide: `reopen #${issue}, close the pull request, or link it to another issue`,
      });
    }
    if (closed.length) continue;

    // Every linked issue is open: an ownerless red one nobody takes.
    if (pr.fields.ci !== 'failure') continue;
    if (
      linked.some((id) => liveClaim(state.subjects[`issue:${id}`], now, state))
    )
      continue;
    const key = `${pr.id}@${pr.sha}`;
    seen.add(key);
    record.quiet[key] ??= at;
    const quietMs = nowMs - Date.parse(record.quiet[key]);
    if (quietMs < limitFor(labels, ORPHANED_QUIET_MS / 60_000) * 60_000)
      continue;
    const failed = pr.fields.failed as { jobs?: unknown } | undefined;
    const jobs = Array.isArray(failed?.jobs)
      ? failed.jobs
          .filter((job): job is string => typeof job === 'string')
          .slice(0, 5)
          .map((job) => job.replaceAll('_', ' '))
          .join(', ')
      : '';
    raise(`orphaned-red:${pr.id}`, {
      what: `${url(pr.id)} has no live owner and red checks${jobs ? ` (${jobs})` : ''}`,
      evidence: `no seat took issue #${linked.join(', #')} for ${Math.round(quietMs / 60_000)} min at head ${pr.sha}`,
      tried: 'the issue stayed claimable for any free seat',
      decide: 'free a seat, hand it with crewmill-task adopt --to, or close it',
    });
  }

  for (const key of Object.keys(record.quiet))
    if (!seen.has(key)) delete record.quiet[key];
  for (const [key, when] of Object.entries(record.handled))
    if (nowMs - Date.parse(when) > KEEP_MS) delete record.handled[key];
  if (!deps.dry && JSON.stringify(record) !== before)
    writePrivate(join(paths.root, FILE), JSON.stringify(record));
  return ok;
}
