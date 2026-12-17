import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLE_LABEL } from './bundles.ts';
import { readBundleMembers, readIssue } from './collectors/backlog.ts';
import { issueCommentsRest } from './collectors/github.ts';
import { verdicts } from './factory-merge.ts';
import type { FactoryState } from './fold.ts';
import type { Paths } from './log.ts';
import {
  FACTORY,
  G6_APPROVAL,
  PRODUCT,
  TASK_PROJECT,
  ownerOf,
} from './project.ts';
import type { Roster } from './product.ts';
import { g5Approved, g6Missing, reviewsOnHead } from './review-facts.ts';
import type { Runner } from './runner.ts';
import { HANDOVER_DIR } from './seat-state.ts';
import { ownerRoleOf, sendToRole } from './send.ts';
import { record } from './state.ts';
import {
  handoffRefs,
  IDLE_WAKE_MS,
  isIssueNumber,
  writer,
} from './task-runner.ts';
import { fixedIssueLines, issuesClosedBy } from '../train/fixed-issues.ts';

export const CLOSED_NO_PROGRESS = 'the replacement closed without progress';
export const NO_PROGRESS = 'no progress after a wake: see the handover';

interface ClaimAttempt {
  session: string;
  issue: string;
  claimedAt: string;
}

export interface IdleRecord extends ClaimAttempt {
  wake?: {
    at: number;
    idleSince: number;
    replies: string[];
    handover: string;
    messageHash?: string;
  };
  dependencies?: string;
  told?: boolean;
  posted?: boolean;
  deskPending?: { minutes: number; handover: string; closed?: boolean };
}

export function idleRecord(
  state: FactoryState,
  slot: string,
  claim: ClaimAttempt,
): IdleRecord {
  const found = state.subjects[`agent:${slot}`]?.fields.task_idle as
    IdleRecord | undefined;
  return found?.session === claim.session &&
    found.issue === claim.issue &&
    found.claimedAt === claim.claimedAt
    ? { ...found }
    : claim;
}

interface TaskEffects {
  paths: Paths;
  program: string;
  now: () => Date;
  run: Runner;
  out: (line: string) => void;
}

export function saveIdle(deps: TaskEffects, slot: string, value: IdleRecord) {
  return record(
    deps.paths,
    () => ({
      by: 'collector:recycle',
      op: 'set',
      subject: `agent:${slot}`,
      fields: { task_idle: value },
    }),
    { now: deps.now },
  ).written;
}

export function currentHandover(
  program: string,
  slot: string,
  created: number,
): string {
  const path = join(program, HANDOVER_DIR, `${slot}.md`);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024 || stat.mtimeMs < created)
      return '';
    return readFileSync(path, 'utf8')
      .split(/^## History\s*$/m, 1)[0]!
      .trim();
  } catch {
    return '';
  }
}

type Message = {
  id: string;
  text: string;
  type: 'assistant_message' | 'user_message';
};

/** Paseo reports messages in chronological order. Its own wake is identifiable by its full text. */
export function recentMessages(run: Runner, session: string): Message[] | null {
  const answer = run('paseo', [
    'logs',
    session,
    '--tail',
    '20',
    '--filter',
    'text',
    '--json',
  ]);
  if (answer.code !== 0) return null;
  try {
    const read = JSON.parse(answer.stdout);
    if (read?.agentId !== session || !Array.isArray(read.items)) return null;
    return read.items.flatMap(
      (item: { messageId?: unknown; text?: unknown; type?: unknown }) =>
        (item?.type === 'user_message' || item?.type === 'assistant_message') &&
        typeof item.messageId === 'string' &&
        typeof item.text === 'string'
          ? [{ id: item.messageId, type: item.type, text: item.text }]
          : [],
    );
  } catch {
    return null;
  }
}

export function idleWakeMatcher(wake: string, messageHash?: string) {
  return (item: Message) =>
    item.type === 'user_message' &&
    (messageHash ? textHash(item.text) === messageHash : item.text === wake);
}

export function replyMarker(
  messages: Message[],
  isWake: (item: Message) => boolean,
): string[] {
  return [
    messages.filter((item) => item.type === 'assistant_message').at(-1)?.id ??
      '',
    messages
      .filter((item) => item.type === 'user_message' && !isWake(item))
      .at(-1)?.id ?? '',
  ];
}

export const textHash = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

/** Only a dependency list in the documented syntax can trigger a GitHub read. */
export function taskDependencies(
  handover: string,
  messages: Message[],
): string[] {
  const last =
    messages.filter((item) => item.type === 'assistant_message').at(-1)?.text ??
    '';
  const declaration =
    /^\s*(?:[-*][ \t]+)?Depends on:[ \t]*(.+)$/im.exec(handover)?.[1] ??
    /^\s*(?:[-*][ \t]+)?Depends on:[ \t]*(.+)$/im.exec(last)?.[1];
  const entries = declaration?.split(',') ?? [];
  if (entries.length > 8) return [];
  const dependencies = entries.map((entry) =>
    /^(?:(PR|issue)[ \t]+)?#([1-9]\d{0,6})$/i.exec(entry.trim()),
  );
  if (dependencies.some((entry) => entry === null)) return [];
  return [
    ...new Set(
      dependencies.map(
        (entry) =>
          `${entry?.[1]?.toLowerCase() === 'pr' ? 'pr' : 'issue'}:${entry?.[2]}`,
      ),
    ),
  ].sort();
}

export function dependenciesClosed(
  run: Runner,
  state: FactoryState,
  keys: string[],
): boolean {
  return keys.every((key) => {
    const subject = state.subjects[key];
    if (
      subject?.state === 'closed' ||
      (key.startsWith('pr:') && subject?.state === 'landed')
    )
      return true;
    const [kind, issue] = key.split(':');
    if (!issue || !isIssueNumber(issue)) return false;
    if (kind === 'issue') return readIssue(run, issue)?.state === 'closed';
    const item = readObject(run, `repos/${PRODUCT.repo}/pulls/${issue}`);
    return item?.number === Number(issue) && item.state === 'closed';
  });
}

interface OpenPull {
  repo: string;
  number: number;
  head: string | null;
  draft: boolean;
  updated: number;
  owner: string | null;
  role: string | null;
  branch: string;
  refs: string[];
}

/** One bounded read per repository per recycle pass, shared by sleeping claim decisions. */
export function openTaskPulls(run: Runner) {
  const cache = new Map<string, OpenPull[] | null>();
  return (session: string, slot: string, issue: string): OpenPull[] | null => {
    const result: OpenPull[] = [];
    for (const repo of new Set([PRODUCT.repo, FACTORY.repo])) {
      if (!cache.has(repo)) {
        const read = run('gh', [
          'api',
          `repos/${repo}/pulls?state=open&per_page=100`,
        ]);
        try {
          const rows = read.code === 0 ? JSON.parse(read.stdout) : null;
          if (!Array.isArray(rows) || rows.length >= 100) return null;
          const pulls: OpenPull[] = [];
          for (const row of rows) {
            // Forks cannot establish ownership through a PR body or branch.
            if (row?.head?.repo?.full_name !== repo) continue;
            if (
              !Number.isSafeInteger(row?.number) ||
              row.number <= 0 ||
              typeof row.draft !== 'boolean' ||
              typeof row.head?.ref !== 'string' ||
              !Number.isFinite(Date.parse(row.updated_at)) ||
              (row.body != null && typeof row.body !== 'string')
            )
              return null;
            const body = row.body ?? '';
            pulls.push({
              repo,
              number: row.number,
              head:
                typeof row.head.sha === 'string' &&
                /^[0-9a-f]{40}$/.test(row.head.sha)
                  ? row.head.sha
                  : null,
              draft: row.draft,
              updated: Date.parse(row.updated_at),
              owner: ownerOf(body),
              role: ownerRoleOf(body),
              branch: row.head.ref,
              refs: [
                ...handoffRefs(
                  body,
                  repo === PRODUCT.repo ? undefined : PRODUCT.repo,
                ),
                ...(repo === PRODUCT.repo
                  ? issuesClosedBy(body, repo)
                  : FACTORY.landing
                    ? fixedIssueLines(body, FACTORY.landing.fixLine)
                    : []
                ).map(String),
              ],
            });
          }
          cache.set(repo, pulls);
        } catch {
          return null;
        } finally {
          if (!cache.has(repo)) cache.set(repo, null);
        }
      }
      const pulls = cache.get(repo);
      if (!pulls) return null;
      result.push(
        ...pulls.filter(
          (pr) =>
            pr.owner === session ||
            pr.role === slot ||
            pr.branch.startsWith(`${slot}/`) ||
            pr.refs.includes(issue),
        ),
      );
    }
    return result;
  };
}

/**
 * A pull request the state shows G5 has approved and G6 still owes (labels, or
 * the paths it changes): said by name so a builder does not read "G5 approved"
 * as ready to queue (issue 4152). The state is a collector tick old, so the
 * caller checks it against the live verdicts and labels first.
 */
function missingG6Candidate(
  state: FactoryState | undefined,
  { repo, number, head }: Pick<OpenPull, 'repo' | 'number' | 'head'>,
): boolean {
  const subject = state?.subjects[`pr:${number}`];
  return Boolean(
    repo === PRODUCT.repo &&
    head &&
    subject &&
    subject.sha === head &&
    g5Approved(subject) &&
    g6Missing(subject),
  );
}

/** Only interpolate verified identifiers and verdict metadata into agent prompts. */
export function taskReviewNotice(
  run: Runner,
  pulls: OpenPull[] | null,
  state?: FactoryState,
): string {
  const lines = (pulls ?? []).flatMap((pull) => {
    const { repo, number, head } = pull;
    if (!head) return [];
    const candidate = missingG6Candidate(state, pull);
    try {
      const author =
        repo === PRODUCT.repo ? PRODUCT.owner : FACTORY.reviewerLogin;
      const reviews = reviewsOnHead(
        number,
        head,
        author,
        issueCommentsRest(run, number, repo),
      );
      if (!reviews.length && !candidate) return [];
      const fresh = readObject(run, `repos/${repo}/pulls/${number}`);
      const liveHead = fresh?.head as { sha?: string } | undefined;
      if (
        fresh?.number !== number ||
        fresh.state !== 'open' ||
        liveHead?.sha !== head
      )
        return [];
      const labels = Array.isArray(fresh.labels)
        ? fresh.labels.map((label) => (label as { name?: unknown })?.name)
        : [];
      const live = (reviewer: string) =>
        reviews.find((review) => review.reviewer === reviewer);
      // The live verdicts win over the collector's older picture: say G6 is
      // missing only when no verdict or label since has settled it.
      const g6 = live('G6');
      const settled =
        g6?.word === 'CHANGES' ||
        (g6?.word === 'APPROVE' && labels.includes(G6_APPROVAL));
      const g5 = live('G5');
      const g5Standing = !g5 || g5.word === 'APPROVE';
      const missing =
        candidate && !settled && g5Standing
          ? [
              `PR ${repo}#${number} at ${head}: G6 has not approved this head and is required for it (its labels or the paths it changes). The factory requests G6 itself once G5 has approved; do not queue before it approves.`,
            ]
          : [];
      return [
        ...reviews.map(
          ({ reviewer, word, at, id }) =>
            `PR ${repo}#${number} at ${head}: ${reviewer} ${word} ${at} (https://github.com/${repo}/pull/${number}#issuecomment-${id})`,
        ),
        ...missing,
      ];
    } catch {
      // A failed GitHub read must not prevent the original check-in or wake.
      return [];
    }
  });
  return lines.length
    ? `\n\nCurrent review verdicts:\n${lines.join('\n')}`
    : '';
}

interface DraftWakeRecord {
  session: string;
  drafts: string;
  at: number;
  quiet: boolean;
}

export function draftWakeRecord(
  state: FactoryState,
  slot: string,
  session: string,
) {
  const found = state.subjects[`agent:${slot}`]?.fields.draft_wake as
    DraftWakeRecord | undefined;
  return found?.session === session ? found : undefined;
}

/** One bounded read per linked issue and cutoff in a recycle pass.
 * GitHub's since filter includes edits. Only a new comment is a wake.
 */
export function issueCommentReader(run: Runner) {
  const cache = new Map<string, boolean>();
  return (issue: string, after: number, now: Date): boolean => {
    if (!isIssueNumber(issue) || !(after < now.getTime())) return false;
    const since = encodeURIComponent(new Date(after).toISOString());
    const endpoint = `repos/${PRODUCT.repo}/issues/${issue}/comments?since=${since}&per_page=100`;
    const cached = cache.get(endpoint);
    if (cached !== undefined) return cached;
    const rows = readJson(run, endpoint);
    const fresh =
      Array.isArray(rows) &&
      rows.some((row) => {
        const created =
          typeof row?.created_at === 'string'
            ? Date.parse(row.created_at)
            : NaN;
        return created > after && created <= now.getTime();
      });
    cache.set(endpoint, fresh);
    return fresh;
  };
}

const draftsKey = (pulls: OpenPull[]) =>
  pulls
    .map((pr) => `${pr.repo}#${pr.number}`)
    .sort()
    .join(',');

/**
 * Whether open drafts still owe their session the one wake for quiet drafts
 * (`draftWake`): recycle archives a session left behind with drafts open
 * (task-runner.ts leftBehind, issue 4967) only once that wake was sent.
 */
export function draftWakeOwed(
  pulls: OpenPull[],
  last: DraftWakeRecord | undefined,
): boolean {
  return (
    pulls.length > 0 &&
    pulls.every((pr) => pr.draft) &&
    !(last?.drafts === draftsKey(pulls) && last.quiet)
  );
}

export function draftWake(
  pulls: OpenPull[],
  last: DraftWakeRecord | undefined,
  session: string,
  claimed: boolean,
  updated: number,
  activity: number,
  now: Date,
  newComment: ReturnType<typeof issueCommentReader>,
) {
  if (!pulls.length || pulls.some((pr) => !pr.draft)) return;
  const drafts = draftsKey(pulls);
  const after = Math.max(updated, last?.at ?? 0);
  const quiet = last?.drafts === drafts && last.quiet;
  const issues = [...new Set(pulls.flatMap((pr) => pr.refs))].slice(0, 8);
  const commented = issues.find((issue) => newComment(issue, after, now));
  const idleSince = Math.max(after, activity, ...pulls.map((pr) => pr.updated));
  if (
    !commented &&
    (claimed || quiet || !(now.getTime() - idleSince >= IDLE_WAKE_MS))
  )
    return;
  const pr = commented
    ? pulls.find((pr) => pr.refs.includes(commented))!
    : pulls[0]!;
  const issue = commented ?? pr.refs.find(isIssueNumber);
  const pullUrl = `https://github.com/${pr.repo}/pull/${pr.number}`;
  const issueUrl =
    issue && `https://github.com/${PRODUCT.repo}/issues/${issue}`;
  const why = commented
    ? `The issue linked to your draft ${pullUrl} has a new comment. Read the latest comments on ${issueUrl} and continue the task.`
    : `Your draft ${pullUrl} has been quiet for at least 30 minutes. Read its current checks${issueUrl ? ` and the latest comments on ${issueUrl}` : ''}. Continue the task, post the blocking question and mark the issue blocked, or release any task you took over.`;
  return {
    why,
    value: { session, drafts, at: now.getTime(), quiet: quiet || !commented },
  };
}

export function saveDraftWake(
  deps: TaskEffects,
  slot: string,
  value: DraftWakeRecord,
) {
  return record(
    deps.paths,
    () => ({
      by: 'collector:recycle',
      op: 'set',
      subject: `agent:${slot}`,
      fields: { draft_wake: value },
    }),
    { now: deps.now },
  ).written;
}

/**
 * Factory pulls do not go through the product PR collector. Read only a sleeping
 * builder's matching PRs, and accept the same verdicts and check apps as landing.
 */
export function factoryActivityReader(run: Runner) {
  const checksByHead = new Map<string, number>();
  const time = (value: unknown, now: Date) => {
    const at = typeof value === 'string' ? Date.parse(value) : NaN;
    return at <= now.getTime() ? at : 0;
  };
  return (pr: OpenPull, after: number, now: Date) => {
    const { number, head } = pr;
    // Unknown activity must not start the timeout or authorize a handoff.
    if (head === null) return { review: NaN, checks: NaN };
    let checks = checksByHead.get(head);
    if (checks === undefined) {
      // Completion can leave the PR's updated_at unchanged.
      const result = readObject(
        run,
        `repos/${FACTORY.repo}/commits/${head}/check-runs?filter=latest&per_page=100`,
      );
      const runs = result?.check_runs;
      checks =
        Array.isArray(runs) && runs.length < 100
          ? Math.max(
              0,
              ...runs.flatMap((check) => {
                if (
                  check?.head_sha !== head ||
                  check.status !== 'completed' ||
                  !FACTORY.requiredChecks.some(
                    ({ name, app }) =>
                      name === check.name &&
                      app.id === check.app?.id &&
                      app.slug === check.app?.slug,
                  )
                )
                  return [];
                return [time(check.completed_at, now)];
              }),
            )
          : NaN;
      checksByHead.set(head, checks);
    }
    if (pr.updated <= after) return { review: 0, checks };
    const comments = readJson(
      run,
      `repos/${FACTORY.repo}/issues/${number}/comments?per_page=100`,
    );
    const review =
      Array.isArray(comments) && comments.length < 100
        ? Math.max(
            0,
            ...comments.flatMap((comment) => {
              const at = time(comment?.updated_at ?? comment?.created_at, now);
              if (
                at <= after ||
                typeof comment.body !== 'string' ||
                comment.user?.login !== FACTORY.reviewerLogin
              )
                return [];
              const reviews = verdicts(FACTORY, number, [
                { login: comment.user.login, body: comment.body },
              ]);
              return [...reviews.values()].some(
                (verdict) =>
                  verdict.head === head && verdict.word !== 'UNKNOWN',
              )
                ? [at]
                : [];
            }),
          )
        : NaN;
    return { review, checks };
  };
}

function readJson(run: Runner, endpoint: string): unknown {
  const read = run('gh', ['api', endpoint]);
  if (read.code !== 0) return null;
  try {
    return JSON.parse(read.stdout);
  } catch {
    return null;
  }
}

function readObject(
  run: Runner,
  endpoint: string,
): Record<string, unknown> | null {
  const value = readJson(run, endpoint);
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Establish the hold on GitHub before giving up the claim. */
export function postTaskHandoff(
  deps: TaskEffects,
  slot: string,
  entry: IdleRecord,
  reason: string,
  comment: string,
  reopenBundle = false,
) {
  if (!isIssueNumber(entry.issue)) return false;
  const endpoint = `repos/${PRODUCT.repo}/issues/${entry.issue}`;
  const issue = readIssue(deps.run, entry.issue);
  if (!issue) return false;
  const reopen =
    issue.state === 'closed' &&
    reopenBundle &&
    issue.state_reason === 'completed' &&
    issue.labels.some(({ name }) => name === BUNDLE_LABEL);
  if (reopenBundle && (reopen || issue.state === 'open')) {
    if (!issue.labels.some(({ name }) => name === BUNDLE_LABEL)) return false;
    const members = readBundleMembers(deps.run, issue);
    if (!members) return false;
    if (members.every(({ state }) => state === 'closed')) return true;
  } else if (issue.state === 'closed') return true;
  const post = (suffix: string, field: string) =>
    deps.run('gh', ['api', '--method', 'POST', endpoint + suffix, '-f', field])
      .code === 0;
  if (!entry.posted) {
    if (!post('/comments', `body=${comment}`)) return false;
    entry.posted = true;
    if (!saveIdle(deps, slot, entry)) return false;
  }
  if (!post('/labels', `labels[]=${PRODUCT.labels.blocked}`)) return false;
  if (
    reopen &&
    deps.run('gh', ['api', '--method', 'PATCH', endpoint, '-f', 'state=open'])
      .code !== 0
  )
    return false;
  return record(
    deps.paths,
    () => ({
      by: 'collector:recycle',
      op: 'set',
      subject: `issue:${entry.issue}`,
      ...(reopen ? { state: 'open' } : {}),
      fields: {
        blocked_label: true,
        ...(reopen ? { issue_closed_as: null, issue_closed_at: null } : {}),
      },
      note: reason,
    }),
    { now: deps.now },
  ).written;
}

/** The fold compares the named holder too, so a successor's claim cannot be erased. */
export function releaseTaskClaim(
  deps: TaskEffects,
  slot: string,
  entry: ClaimAttempt,
) {
  const subject = `issue:${entry.issue}`;
  const holder = writer(slot, entry.session);
  return record(
    deps.paths,
    (state) => {
      const fields = state.subjects[subject]?.fields;
      if (
        fields?.claimed_by !== holder ||
        fields.claimed_at !== entry.claimedAt
      )
        return { skip: 'the session no longer holds this claim' };
      return {
        by: 'collector:recycle',
        op: 'set',
        subject,
        fields: {
          released_claim: holder,
          claimed_by: null,
          claimed_at: null,
          claim_until: null,
          quiet_retry: null,
        },
      };
    },
    { now: deps.now },
  );
}

export function tellTaskDesk(
  deps: TaskEffects,
  roster: Roster,
  slot: string,
  entry: IdleRecord,
  handover: string,
  minutes: number,
  reason: string,
) {
  const status = reason === CLOSED_NO_PROGRESS ? 'closed' : 'idle';
  const notice = `BLOCKED: ${slot} issue #${entry.issue} was ${status} for ${minutes} minutes. ${reason}.`;
  const sent = sendToRole(
    {
      run: deps.run,
      roster,
      env: process.env,
      out: deps.out,
      deskContext: () =>
        '\nCurrent handover (JSON data): ' +
        JSON.stringify(handover.slice(0, 12_000) || '(empty)'),
    },
    TASK_PROJECT.desk,
    notice,
  );
  if (sent.code !== 0) return false;
  entry.told = true;
  delete entry.deskPending;
  return saveIdle(deps, slot, entry);
}

/** A desk outage does not keep the slot occupied. Retry without quoting a newer task's handover. */
export function retryTaskDesk(
  deps: TaskEffects,
  state: FactoryState,
  roster: Roster,
  slot: string,
) {
  const entry = state.subjects[`agent:${slot}`]?.fields.task_idle as
    IdleRecord | undefined;
  const pending = entry?.deskPending;
  if (
    !pending ||
    entry.told ||
    !isIssueNumber(entry.issue) ||
    !Number.isSafeInteger(pending.minutes)
  )
    return;
  const handover = currentHandover(deps.program, slot, 0);
  tellTaskDesk(
    deps,
    roster,
    slot,
    { ...entry },
    textHash(handover) === pending.handover
      ? handover
      : '(handover has since changed)',
    pending.minutes,
    pending.closed ? CLOSED_NO_PROGRESS : NO_PROGRESS,
  );
}
