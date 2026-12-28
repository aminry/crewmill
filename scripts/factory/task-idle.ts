import { stamp } from './schema.ts';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLE_LABEL, MAX_BUNDLE_MEMBERS } from './bundles.ts';
import { BUILDER_SEATS, isBuilderRole } from './builders.ts';
import {
  CLAIM_TTL_MS,
  claimUntil,
  adoptableState,
  builderBranch,
  heldByLabel,
  namedBy,
} from './claims.ts';
import { issueCommentsRest, MAX_OPEN_PAGES } from './github-reads.ts';
import { blockFacts, refsOf } from './pr-description.ts';
import { taskStore } from './task-store/index.ts';
import { verdicts } from './factory-merge.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { issueDecisions } from './issue-decisions.ts';
import { LockBusyError } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import {
  readOwnerMarkers,
  readOwnerPull,
  withoutOwnerMarkers,
  withProjectMarker,
  writeOwnerBody,
} from './pr-owner-markers.ts';
import {
  FACTORY,
  G6_APPROVAL,
  namesTeam,
  PRODUCT,
  PROJECT,
  TASK_PROJECT,
  ownerOf,
  ownerProjectOf,
  pullOfProject,
  sharedRepository,
} from './project.ts';
import type { Roster } from './product.ts';
import { g5Approved, g6Missing, reviewsOnHead } from './review-facts.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';
import { HANDOVER_DIR, writePrivate } from './seat-state.ts';
import { ownerRoleOf, sendToRole } from './send.ts';
import { current, record, recordBatch, type Draft } from './state.ts';
import { factoryPullIssues, openPullNames } from './task-adopt.ts';
import {
  handoffRefs,
  IDLE_WAKE_MS,
  isIssueNumber,
  writer,
} from './task-runner.ts';
import { fixedIssueLines, issuesClosedBy } from '../train/fixed-issues.ts';
import { recoveryMatches, type PullRecovery } from './pr-recovery-state.ts';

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

export function saveIdle(
  deps: TaskEffects,
  slot: string,
  entry: IdleRecord,
  renew = false,
) {
  try {
    const result = recordBatch(
      deps.paths,
      (state) => {
        const drafts: Draft[] = [
          {
            by: 'collector:recycle',
            op: 'set',
            subject: `agent:${slot}`,
            fields: { task_idle: entry },
          },
        ];
        const subject = `issue:${entry.issue}`;
        const issue = state.subjects[subject];
        const holder = writer(slot, entry.session);
        const until = deps.now().getTime() + CLAIM_TTL_MS;
        if (
          renew &&
          issue?.state === 'open' &&
          issue.fields.claimed_by === holder &&
          issue.fields.claimed_at === entry.claimedAt &&
          claimUntil(issue) < until
        )
          drafts.push({
            by: 'collector:recycle',
            op: 'set',
            subject,
            fields: { claimed_by: holder, claim_until: stamp(new Date(until)) },
          });
        return { drafts };
      },
      { now: deps.now },
    );
    if (!result.written)
      deps.out(`${slot}: idle write refused: ${result.reason}`);
    return result.written;
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    deps.out(`${slot}: idle write lock busy`);
    return false;
  }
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
export function recentMessages(
  run: Runner,
  session: string,
  runtime?: AgentRuntime,
): Message[] | null {
  try {
    return runtimeFor(run, { runtime }).logs(session, 20, {
      filter: 'text',
    }).messages;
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
  const store = taskStore(run);
  return keys.every((key) => {
    const subject = state.subjects[key];
    if (
      subject?.state === 'closed' ||
      (key.startsWith('pr:') && subject?.state === 'landed')
    )
      return true;
    const [kind, issue] = key.split(':');
    if (!issue || !isIssueNumber(issue)) return false;
    if (kind === 'issue') return store.get(issue)?.state === 'closed';
    const item = readObject(run, `repos/${PRODUCT.repo}/pulls/${issue}`);
    return item?.number === Number(issue) && item.state === 'closed';
  });
}

export interface OpenPull {
  repo: string;
  number: number;
  head: string | null;
  draft: boolean;
  updated: number;
  owner: string | null;
  role: string | null;
  branch: string;
  /** The branch it merges into. */
  base: string;
  /** A `hold` or `queued` label. */
  held: boolean;
  refs: string[];
  /** For a factory pull request, the product issues it names, as `claim` reads them (`factoryPullIssues`). */
  issues: string[];
  /** The same less its branch's issue, which only ties a pull request that is `ours` to a slot. */
  bodyIssues: string[];
  /** Its `factory-owner-project` line names another project: nothing here is tied to it. */
  foreign: boolean;
  /** Its body, which names the issues it holds (`openPullNames`). */
  body: string;
  /**
   * Whether its role line and branch may tie it to this project's slot
   * (pullOfProject): in the factory repository, which every project's seats
   * open pull requests in, only when its project line names this project
   * (issue 342).
   */
  ours: boolean;
}

/** Whether labels hold or queue a pull request, including the factory repository's configured hold label. */
export function isHeldPull(repo: string, labels: unknown): boolean {
  if (heldByLabel(labels)) return true;
  if (repo !== FACTORY.repo || !FACTORY.holdLabel || !Array.isArray(labels))
    return false;
  return labels.some((label) => {
    const name =
      typeof label === 'string'
        ? label
        : (label as { name?: unknown } | null)?.name;
    return name === FACTORY.holdLabel;
  });
}

/**
 * One bounded read per repository per recycle pass, shared by sleeping claim
 * decisions: the pull requests of a session, its slot or its issue. Its
 * `naming` lists the open pull requests that hold an issue, by the rule
 * `claim` reads them (`openPullNames`).
 */
export function openTaskPulls(run: Runner) {
  const cache = new Map<string, OpenPull[] | null>();
  // A fork's pull requests own nothing, but one that names an issue holds it,
  // as `claim` reads it: kept apart from the list every other reader takes.
  const forks = new Map<string, OpenPull[]>();
  const readRepo = (repo: string): OpenPull[] | null => {
    if (!cache.has(repo)) {
      try {
        // Page as `claim` does (`openPullsRest`): a repository with 100 or
        // more open pull requests is read in full, never left unreadable,
        // up to the same bound (issue 47).
        // GitHub's rows, checked one by one below.
        const rows: ReturnType<typeof JSON.parse>[] = [];
        const seen = new Set<unknown>();
        for (let page = 1; ; page += 1) {
          if (page > MAX_OPEN_PAGES) return null;
          const read = run('gh', [
            'api',
            `repos/${repo}/pulls?state=open&per_page=100${page > 1 ? `&page=${page}` : ''}`,
          ]);
          const listed = read.code === 0 ? JSON.parse(read.stdout) : null;
          if (!Array.isArray(listed)) return null;
          // A pull request opened while the pages are read moves the rest
          // down one: the one read twice is kept once.
          for (const row of listed) {
            const number = row?.number;
            if (Number.isSafeInteger(number) && seen.has(number)) continue;
            seen.add(number);
            rows.push(row);
          }
          if (listed.length < 100) break;
        }
        const pulls: OpenPull[] = [];
        const forked: OpenPull[] = [];
        for (const row of rows) {
          // Forks cannot establish ownership through a PR body or branch.
          // A fork's row only ever adds a hold (`naming`), so one of an odd
          // shape is read as far as it goes and never fails the list the
          // other readers take, which skipped forks before (issue 47).
          if (row?.head?.repo?.full_name !== repo) {
            if (Number.isSafeInteger(row?.number) && row.number > 0)
              forked.push({
                repo,
                number: row.number,
                head: null,
                draft: row.draft === true,
                updated: Date.parse(row.updated_at),
                owner: null,
                role: null,
                branch: '',
                base: typeof row.base?.ref === 'string' ? row.base.ref : '',
                held: true,
                refs: [],
                issues: [],
                bodyIssues: [],
                foreign: false,
                ours: false,
                body: typeof row.body === 'string' ? row.body : '',
              });
            continue;
          }
          if (
            !Number.isSafeInteger(row?.number) ||
            row.number <= 0 ||
            typeof row.draft !== 'boolean' ||
            typeof row.head?.ref !== 'string' ||
            !Number.isFinite(Date.parse(row.updated_at)) ||
            (row.body != null && typeof row.body !== 'string')
          )
            return null;
          if (row.base != null && typeof row.base?.ref !== 'string')
            return null;
          const body = row.body ?? '';
          const project = ownerProjectOf(body);
          const ours = pullOfProject(
            body,
            PROJECT.team,
            repo === FACTORY.repo || sharedRepository(),
          );
          const refs = new Set<string>([
            ...handoffRefs(
              body,
              repo === PRODUCT.repo ? undefined : PRODUCT.repo,
            ),
            ...(repo === PRODUCT.repo ? issuesClosedBy(body, repo) : []).map(
              String,
            ),
            ...(repo === FACTORY.repo && FACTORY.landing
              ? fixedIssueLines(body, FACTORY.landing.fixLine).map(String)
              : []),
          ]);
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
            base: row.base?.ref ?? '',
            held: isHeldPull(repo, row.labels),
            refs: [...refs],
            issues:
              repo === FACTORY.repo
                ? factoryPullIssues(body, row.head.ref)
                : [],
            bodyIssues: repo === FACTORY.repo ? factoryPullIssues(body) : [],
            foreign: project !== null && !namesTeam(project, PROJECT.team),
            ours,
            body,
          });
        }
        cache.set(repo, pulls);
        forks.set(repo, forked);
      } catch {
        return null;
      } finally {
        if (!cache.has(repo)) cache.set(repo, null);
      }
    }
    return cache.get(repo) ?? null;
  };
  const repos = () => [...new Set([PRODUCT.repo, FACTORY.repo])];
  const read = (
    session: string,
    slot: string,
    issue: string,
  ): OpenPull[] | null => {
    const result: OpenPull[] = [];
    for (const repo of repos()) {
      const pulls = readRepo(repo);
      if (!pulls) return null;
      result.push(
        ...pulls.filter(
          (pr) =>
            pr.owner === session ||
            (!pr.foreign &&
              (pr.refs.includes(issue) ||
                (pr.ours ? pr.issues : pr.bodyIssues).includes(issue))) ||
            (pr.ours && (pr.role === slot || pr.branch.startsWith(`${slot}/`))),
        ),
      );
    }
    return result;
  };
  return Object.assign(read, {
    /**
     * The open pull requests that hold the issue, a fork's as `held`, by the
     * rule `claim` reads them (`openPullNames`, issue 47); null when one of
     * the repositories could not be read.
     */
    naming: (issue: Pick<SubjectState, 'id' | 'fields'>): OpenPull[] | null => {
      const result: OpenPull[] = [];
      for (const repo of repos()) {
        const pulls = readRepo(repo);
        if (!pulls) return null;
        for (const [list, foreignHead] of [
          [pulls, false],
          [forks.get(repo) ?? [], true],
        ] as const)
          result.push(
            ...list.filter((pr) =>
              openPullNames(
                {
                  repo,
                  body: pr.body,
                  branch: pr.branch,
                  base: pr.base,
                  foreignHead,
                },
                issue,
              ),
            ),
          );
      }
      return result;
    },
    // A successful listing excludes fork heads and closed pulls. Preserve
    // the distinction between absence and an unreadable page for recovery.
    sameRepoBranch: (repo: string, number: number) => {
      const pulls = readRepo(repo);
      if (!pulls) return null;
      return pulls.find((pull) => pull.number === number)?.branch;
    },
    ownedBy: (session: string): OpenPull[] | null => {
      const result: OpenPull[] = [];
      for (const repo of repos()) {
        const pulls = readRepo(repo);
        if (!pulls) return null;
        result.push(...pulls.filter((pr) => pr.owner === session));
      }
      return result;
    },
    clearOwner: (repo: string, number: number): void => {
      const pull = cache
        .get(repo)
        ?.find((one) => one.repo === repo && one.number === number);
      if (!pull) return;
      pull.owner = null;
      pull.role = null;
      // The clear stamps this project's line (clearArchivedOwnerPulls).
      pull.foreign = false;
      pull.ours = true;
    },
  });
}

/**
 * Whether the task runner may start a fresh session on an issue, given the
 * open pull requests that name it (`naming`), and the one the session adopts.
 * The same rule as `claim`: a fork's, one on hold, in the queue, on a branch
 * no builder slot names, another project's, or one whose owner marker names a
 * session Paseo still lists (`listed`, closed ones included) holds the issue;
 * one with no marker or a marker of a session Paseo no longer lists is
 * adopted. Null when GitHub could not be read.
 */
export function openPullStart(
  pulls: readonly OpenPull[] | null,
  listed: ReadonlySet<string>,
  recovery?: PullRecovery,
  live: ReadonlySet<string> = listed,
): { held: string } | { adopt?: string } | null {
  if (!pulls) return null;
  const sorted = [...pulls].sort((a, b) => a.number - b.number);
  // The recovery of this exact head and owner; a hand-off (issue 505) may
  // take a live owner's pull request on a branch no builder slot names.
  const recovered = (pr: OpenPull) =>
    !!recovery &&
    recoveryMatches(recovery, pr.repo, pr.number, pr.head, pr.owner);
  const handedOff = (pr: OpenPull) => recovered(pr) && recovery!.handoff;
  const holder = sorted.find(
    (pr) =>
      pr.held ||
      pr.foreign ||
      (!builderBranch(pr.branch) && !handedOff(pr)) ||
      (pr.owner !== null &&
        listed.has(pr.owner) &&
        !(recovered(pr) && (!live.has(pr.owner) || handedOff(pr)))),
  );
  const ref = (pr: OpenPull) =>
    `${pr.repo === PRODUCT.repo ? 'pr' : 'factory-pr'}:${pr.number}`;
  if (holder) return { held: ref(holder) };
  return sorted.length ? { adopt: ref(sorted[0]!) } : {};
}

/**
 * A pull request the state shows G5 has approved and G6 still owes (labels, or
 * the paths it changes): said by name so a builder does not read "G5 approved"
 * as ready to queue. The state is a collector tick old, so the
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
  const store = taskStore(run);
  const cache = new Map<string, boolean>();
  return (issue: string, after: number, now: Date): boolean => {
    if (!isIssueNumber(issue) || !(after < now.getTime())) return false;
    const since = new Date(after).toISOString();
    const key = `${issue}:${since}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    let fresh: boolean;
    try {
      const rows = store.comments(issue, { since, perPage: 100 });
      fresh = rows.some((row) => {
        const created =
          typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN;
        return created > after && created <= now.getTime();
      });
    } catch {
      fresh = false;
    }
    cache.set(key, fresh);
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
 * (task-runner.ts leftBehind) only once that wake was sent.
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

/** Establish the hold on the task store before giving up the claim. */
export function postTaskHandoff(
  deps: TaskEffects,
  slot: string,
  entry: IdleRecord,
  reason: string,
  comment: string,
  reopenBundle = false,
) {
  if (!isIssueNumber(entry.issue)) return false;
  const store = taskStore(deps.run);
  const issue = store.get(entry.issue);
  if (!issue) return false;
  const reopen =
    issue.state === 'closed' &&
    reopenBundle &&
    issue.stateReason === 'completed' &&
    issue.labels.includes(BUNDLE_LABEL);
  if (reopenBundle && (reopen || issue.state === 'open')) {
    if (!issue.labels.includes(BUNDLE_LABEL)) return false;
    const members = store.subTasks(issue, MAX_BUNDLE_MEMBERS);
    if (!members) return false;
    if (members.every(({ state }) => state === 'closed')) return true;
  } else if (issue.state === 'closed') return true;
  if (!entry.posted) {
    try {
      store.comment(entry.issue, comment);
    } catch {
      return false;
    }
    entry.posted = true;
    if (!saveIdle(deps, slot, entry)) return false;
  }
  try {
    store.update(entry.issue, { addLabels: [PRODUCT.labels.blocked] });
  } catch {
    return false;
  }
  if (reopen) {
    try {
      store.update(entry.issue, { state: 'open' });
    } catch {
      return false;
    }
  }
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

/** Release any claim held by an archived session on `issue`, even when `claimed_at` is absent or lapsed. */
export function releaseArchivedClaim(
  deps: TaskEffects,
  slot: string,
  session: string,
  issue: string,
) {
  const subject = `issue:${issue}`;
  const holder = writer(slot, session);
  return record(
    deps.paths,
    (state) => {
      const fields = state.subjects[subject]?.fields;
      if (fields?.claimed_by !== holder)
        return { skip: 'the archived session no longer holds this claim' };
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

const mergedSubjects = (
  live: FactoryState,
  state: FactoryState,
): FactoryState => ({
  ...live,
  subjects: { ...state.subjects, ...live.subjects },
});

export function pullLinkedIssues(
  repo: string,
  body: string,
  branch: string,
  state: FactoryState,
): Set<string> {
  const issues = new Set<string>();
  const add = (id: string | undefined) => {
    if (id && isIssueNumber(id)) issues.add(id);
  };
  add(/(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(branch)?.[1]);
  if (repo === PRODUCT.repo) {
    const refs = namedBy({
      fields: {
        ...blockFacts(body),
        refs: refsOf(body, branch),
      },
    });
    for (const ref of refs) {
      if (ref.startsWith('issue:')) add(ref.slice('issue:'.length));
      else if (ref.startsWith('task:')) {
        const plan = ref.slice('task:'.length);
        for (const subject of Object.values(state.subjects))
          if (subject.kind === 'issue' && subject.fields.plan_id === plan)
            add(subject.id);
      }
    }
    for (const id of issuesClosedBy(body, PRODUCT.repo)) add(String(id));
    for (const id of handoffRefs(body)) add(id);
  }
  if (repo === FACTORY.repo) {
    for (const id of factoryPullIssues(body, branch)) add(id);
    for (const id of handoffRefs(body, PRODUCT.repo)) add(id);
    if (FACTORY.landing)
      for (const id of fixedIssueLines(body, FACTORY.landing.fixLine))
        add(String(id));
  }
  return issues;
}

export function pullHeldByDecision(
  repo: string,
  number: number,
  checkIssues: ReadonlySet<string>,
  state: FactoryState,
): string | null {
  const decisions = issueDecisions(state);
  const prLinks = new Set<string>([`pr:${repo}#${number}`]);
  if (repo === PRODUCT.repo) prLinks.add(`pr:${number}`);
  for (const id of checkIssues) {
    if (decisions.has(id)) return `recorded decision on issue #${id}`;
    const subject = state.subjects[`issue:${id}`];
    if (subject?.fields.desk_handoff)
      return `recorded lead handoff on issue #${id}`;
    if (subject?.fields.desk_label_owned) return `desk hold on issue #${id}`;
  }
  for (const subject of Object.values(state.subjects)) {
    if (subject.kind !== 'ask' || subject.state !== 'open') continue;
    if (subject.links.some((link) => prLinks.has(link)))
      return `open decision ${subject.id} on pull request`;
    for (const id of checkIssues)
      if (subject.links.includes(`issue:${id}`))
        return `open decision ${subject.id} on issue #${id}`;
  }
  return null;
}

/** Preview which open PRs owned by a builder would have their owner markers cleared in dry mode. */
export function dryClearablePulls(
  open: readonly OpenPull[] | null | undefined,
  state: FactoryState,
  archivedId: string,
  issue: string | null,
  skipIssues?: ReadonlySet<string>,
): string[] {
  const refs: string[] = [];
  for (const pr of open ?? []) {
    if (pr.owner !== archivedId || pr.held || !builderBranch(pr.branch))
      continue;
    if (
      pr.repo === PRODUCT.repo &&
      productQueueEngine().isDraft({ branch: pr.branch })
    )
      continue;
    if (
      pr.repo === FACTORY.repo &&
      pr.repo !== PRODUCT.repo &&
      pr.base !== FACTORY.base
    )
      continue;
    if (pr.repo === PRODUCT.repo) {
      const collected = state.subjects[`pr:${pr.number}`];
      if (collected && !adoptableState(collected)) continue;
    }
    const linked = new Set<string>(
      [...pr.refs, ...pr.issues].filter(isIssueNumber),
    );
    const branchIssue = /(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(
      pr.branch,
    )?.[1];
    if (branchIssue) linked.add(branchIssue);
    if (!linked.size && issue !== null && isIssueNumber(issue))
      linked.add(issue);
    if (skipIssues && [...linked].some((id) => skipIssues.has(id))) continue;
    if (pullHeldByDecision(pr.repo, pr.number, linked, state)) continue;
    refs.push(`${pr.repo === PRODUCT.repo ? 'pr' : 'factory-pr'}:${pr.number}`);
  }
  return refs;
}

export const PENDING_OWNER_CLEARS = 'pending-owner-clears.json';
const MAX_PENDING_OWNER_CLEARS = 100;
const PULL_REF = /^(?:pr|factory-pr):([1-9]\d{0,6})$/;

export interface PendingOwnerClear {
  /** Archived builder session UUID whose owner markers should be cleared. */
  archivedId: string;
  /** Builder slot the archived session belonged to. */
  slot: string;
  /** Issue number associated with the archived session, if known. */
  issue: string | null;
  /**
   * Pull request refs (`pr:N` or `factory-pr:N`) whose clear failed
   * transiently, or `'all'` when open pull requests could not be listed.
   */
  scope: 'all' | 'pulls';
  /** Present and non-empty when `scope === 'pulls'`. */
  refs?: string[];
  /** Issues that must keep their markers (e.g. a left-behind task with no new commit). */
  skipIssues?: string[];
  /** ISO timestamp when the pending record was first recorded. */
  at: string;
}

const pendingOwnerClearsPath = (paths: Paths) =>
  join(paths.root, PENDING_OWNER_CLEARS);

const mergePendingClear = (
  existing: PendingOwnerClear,
  incoming: PendingOwnerClear,
): PendingOwnerClear => {
  const scope: 'all' | 'pulls' =
    existing.scope === 'all' || incoming.scope === 'all' ? 'all' : 'pulls';
  const refs =
    scope === 'pulls'
      ? [
          ...new Set([...(existing.refs ?? []), ...(incoming.refs ?? [])]),
        ].sort()
      : undefined;
  const skipIssues = [
    ...new Set([
      ...(existing.skipIssues ?? []),
      ...(incoming.skipIssues ?? []),
    ]),
  ].sort();
  const at =
    Date.parse(existing.at) <= Date.parse(incoming.at)
      ? existing.at
      : incoming.at;
  return {
    archivedId: incoming.archivedId,
    slot: incoming.slot,
    issue: existing.issue ?? incoming.issue,
    scope,
    ...(refs ? { refs } : {}),
    ...(skipIssues.length ? { skipIssues } : {}),
    at,
  };
};

/**
 * Pending archived-owner marker clears persisted across recycle ticks; an
 * unreadable or malformed file reads as none, and malformed entries are skipped.
 */
export function readPendingOwnerClears(paths: Paths): PendingOwnerClear[] {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(pendingOwnerClearsPath(paths), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(body)) return [];
  const bySession = new Map<string, PendingOwnerClear>();
  for (const raw of body) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const one = raw as Partial<PendingOwnerClear>;
    if (
      typeof one.archivedId !== 'string' ||
      !UUID.test(one.archivedId) ||
      typeof one.slot !== 'string' ||
      !isBuilderRole(one.slot) ||
      !(
        one.issue === null ||
        (typeof one.issue === 'string' && isIssueNumber(one.issue))
      ) ||
      typeof one.at !== 'string' ||
      !Number.isFinite(Date.parse(one.at))
    )
      continue;
    if (
      one.skipIssues !== undefined &&
      (!Array.isArray(one.skipIssues) ||
        !one.skipIssues.every(
          (id) => typeof id === 'string' && isIssueNumber(id),
        ))
    )
      continue;
    let normalized: PendingOwnerClear;
    const skipIssues = one.skipIssues?.length
      ? [...new Set(one.skipIssues)].sort()
      : undefined;
    if (one.scope === 'all' && one.refs === undefined) {
      normalized = {
        archivedId: one.archivedId,
        slot: one.slot,
        issue: one.issue,
        scope: 'all',
        ...(skipIssues ? { skipIssues } : {}),
        at: one.at,
      };
    } else if (
      one.scope === 'pulls' &&
      Array.isArray(one.refs) &&
      one.refs.length > 0 &&
      one.refs.every((ref) => typeof ref === 'string' && PULL_REF.test(ref))
    ) {
      normalized = {
        archivedId: one.archivedId,
        slot: one.slot,
        issue: one.issue,
        scope: 'pulls',
        refs: [...new Set(one.refs)].sort(),
        ...(skipIssues ? { skipIssues } : {}),
        at: one.at,
      };
    } else {
      continue;
    }
    const existing = bySession.get(normalized.archivedId);
    bySession.set(
      normalized.archivedId,
      existing ? mergePendingClear(existing, normalized) : normalized,
    );
  }
  return [...bySession.values()];
}

function writePendingOwnerClears(paths: Paths, entries: PendingOwnerClear[]) {
  ensureRoot(paths);
  const capped =
    entries.length > MAX_PENDING_OWNER_CLEARS
      ? entries.slice(-MAX_PENDING_OWNER_CLEARS)
      : entries;
  writePrivate(pendingOwnerClearsPath(paths), JSON.stringify(capped) + '\n');
}

function queuePendingOwnerClear(paths: Paths, entry: PendingOwnerClear) {
  const existing = readPendingOwnerClears(paths);
  const index = existing.findIndex(
    (one) => one.archivedId === entry.archivedId,
  );
  const next =
    index === -1
      ? [...existing, entry]
      : existing.map((one, i) =>
          i === index ? mergePendingClear(one, entry) : one,
        );
  writePendingOwnerClears(paths, next);
}

export interface ArchivedPullCleanup {
  /** Open PRs the archived session owned before clearing. */
  candidates: OpenPull[];
  /** Pull request refs (`pr:N` or `factory-pr:N`) whose owner markers were confirmed cleared. */
  cleared: Set<string>;
  /** Pull request refs left untouched because of a hold label, queue state, or recorded decision. */
  held: Set<string>;
  /** Pull request refs whose clear failed transiently and should be retried. */
  failed: Set<string>;
  /** True when open pull requests could not be listed from GitHub. */
  unreadableList: boolean;
  /** True when releasing an archived claim hit `LockBusyError` and should be retried. */
  claimLockBusy: boolean;
}

export interface ClearArchivedOptions {
  /** Only retry these PR refs (from a persisted `scope: 'pulls'` record). */
  onlyRefs?: ReadonlySet<string>;
  /** Sessions Paseo currently lists: refuse to clear markers for a listed session. */
  listedIds?: ReadonlySet<string>;
  /** Persist transient failures to `pending-owner-clears.json` (default `true`). */
  persist?: boolean;
  /** True when invoked from the pending-clear retry sweep. */
  retrying?: boolean;
}

/**
 * After archiving a builder session, clear its owner markers on any open PR it
 * still owns (both product and factory repositories) so the next session can
 * adopt it, and release any claim the archived session held on its issue(s).
 * Runs each fresh GitHub GET, hold check, PATCH and fold write under the state
 * lock (`recordBatch`) so concurrent `adoptPull` operations serialize cleanly.
 * Leaves held PRs (`hold` / `queued` / factory hold label, non-adoptable state,
 * or recorded lead/owner decision on the issue) and PRs owned by any other
 * session untouched (issue 314). Persists transient GitHub failures (unreadable
 * open PR list, failed fresh GET, or unconfirmed PATCH) for retry on later
 * recycle ticks.
 */
export function clearArchivedOwnerPulls(
  deps: TaskEffects,
  state: FactoryState,
  slot: string,
  archivedId: string,
  issue: string | null,
  readPulls: ReturnType<typeof openTaskPulls>,
  skipIssues?: ReadonlySet<string>,
  options: ClearArchivedOptions = {},
): ArchivedPullCleanup {
  const short = archivedId.slice(0, 8);
  const cleared = new Set<string>();
  const held = new Set<string>();
  const failed = new Set<string>();
  if (options.listedIds?.has(archivedId)) {
    deps.out(
      `skipped owner-marker clear for ${slot} (${short}): session is still listed`,
    );
    return {
      candidates: [],
      cleared,
      held,
      failed,
      unreadableList: false,
      claimLockBusy: false,
    };
  }
  const normalizedIssue = issue !== null && isIssueNumber(issue) ? issue : null;
  const normalizedSkip = skipIssues
    ? [...new Set([...skipIssues].filter(isIssueNumber))].sort()
    : [];
  const owned = readPulls.ownedBy(archivedId);
  if (!owned) {
    deps.out(
      options.retrying
        ? `could not read open pull requests while retrying pending owner-marker clear for ${slot} (${short}): will retry on the next tick`
        : `could not read open pull requests after archiving ${slot} (${short}): any open pull request keeps its owner marker`,
    );
    if (
      options.persist !== false &&
      UUID.test(archivedId) &&
      isBuilderRole(slot)
    ) {
      queuePendingOwnerClear(deps.paths, {
        archivedId,
        slot,
        issue: normalizedIssue,
        scope: 'all',
        ...(normalizedSkip.length ? { skipIssues: normalizedSkip } : {}),
        at: deps.now().toISOString(),
      });
      deps.out(
        `queued pending owner-marker clear for ${slot} (${short}) (all open pull requests); will retry on the next tick`,
      );
    }
    return {
      candidates: [],
      cleared,
      held,
      failed,
      unreadableList: true,
      claimLockBusy: false,
    };
  }
  const refOf = (pr: OpenPull) =>
    `${pr.repo === PRODUCT.repo ? 'pr' : 'factory-pr'}:${pr.number}`;
  const knownState = mergedSubjects(current(deps.paths), state);
  const candidates: OpenPull[] = [];
  const clearedIssues = new Set<string>();
  const heldIssues = new Set<string>();
  const failedIssues = new Set<string>();
  const addIssues = (target: Set<string>, issues: Iterable<string>) => {
    for (const id of issues) if (isIssueNumber(id)) target.add(id);
  };
  const pullIssuesOf = (
    pr: OpenPull,
    subjectState: FactoryState = knownState,
  ) => {
    const linked = pullLinkedIssues(pr.repo, pr.body, pr.branch, subjectState);
    addIssues(linked, [...pr.refs, ...pr.issues]);
    if (!linked.size && normalizedIssue !== null) linked.add(normalizedIssue);
    return linked;
  };
  const addPullIssues = (
    target: Set<string>,
    pr: OpenPull,
    subjectState: FactoryState = knownState,
  ) => addIssues(target, pullIssuesOf(pr, subjectState));
  const addHeld = (issues: Iterable<string>) => addIssues(heldIssues, issues);
  for (const pr of owned) {
    if (options.onlyRefs && !options.onlyRefs.has(refOf(pr))) {
      // Another open PR still owned by the archived session was intentionally
      // kept earlier: preserve any claim held for its linked issues.
      addPullIssues(heldIssues, pr);
      continue;
    }
    candidates.push({ ...pr });
  }
  for (const pr of candidates) {
    const ref = refOf(pr);
    if (pr.held) {
      held.add(ref);
      addPullIssues(heldIssues, pr);
      deps.out(`kept owner markers on ${ref}: pull request is held`);
      continue;
    }
    if (
      !builderBranch(pr.branch) ||
      (pr.repo === FACTORY.repo &&
        pr.repo !== PRODUCT.repo &&
        pr.base !== FACTORY.base) ||
      (pr.repo === PRODUCT.repo &&
        productQueueEngine().isDraft({ branch: pr.branch }))
    )
      continue;
    if (skipIssues?.size) {
      const preLinked = pullIssuesOf(pr);
      const preSkipped = [...preLinked].find((id) => skipIssues.has(id));
      if (preSkipped) {
        held.add(ref);
        addHeld(preLinked);
        deps.out(
          `kept owner markers on ${ref}: issue #${preSkipped} cannot resume automatically and waits for the lead`,
        );
        continue;
      }
    }

    const path = `repos/${pr.repo}/pulls/${pr.number}`;
    let foundIssues = new Set<string>();
    let retryable = false;
    let outcome: ReturnType<typeof recordBatch>;
    try {
      outcome = recordBatch(
        deps.paths,
        (fold) => {
          const latest = mergedSubjects(fold, state);
          if (pr.repo === PRODUCT.repo) {
            const collected = latest.subjects[`pr:${pr.number}`];
            if (collected && !adoptableState(collected)) {
              held.add(ref);
              addPullIssues(heldIssues, pr, latest);
              return {
                skip: `pull request is not adoptable (${collected.state ?? 'held'})`,
              };
            }
          }
          const freshPull = readOwnerPull(deps.run, path);
          if (!freshPull || typeof freshPull !== 'object') {
            retryable = true;
            return { refuse: `could not read ${ref} from GitHub` };
          }
          if (
            freshPull.number !== pr.number ||
            freshPull.state !== 'open' ||
            freshPull.head?.repo?.full_name !== pr.repo ||
            typeof freshPull.head?.ref !== 'string' ||
            !builderBranch(freshPull.head.ref) ||
            (pr.repo === FACTORY.repo &&
              pr.repo !== PRODUCT.repo &&
              freshPull.base?.ref !== FACTORY.base) ||
            (pr.repo === PRODUCT.repo &&
              productQueueEngine().isDraft({ branch: freshPull.head.ref })) ||
            !Array.isArray(freshPull.labels) ||
            typeof freshPull.body !== 'string'
          )
            return { skip: 'pull request changed or could not be verified' };
          if (isHeldPull(pr.repo, freshPull.labels)) {
            held.add(ref);
            const freshHeld = pullLinkedIssues(
              pr.repo,
              freshPull.body,
              freshPull.head.ref,
              latest,
            );
            if (!freshHeld.size && normalizedIssue !== null)
              freshHeld.add(normalizedIssue);
            addHeld(freshHeld);
            return { skip: 'pull request is held' };
          }
          const markers = readOwnerMarkers(freshPull.body);
          if (markers.malformed) return { skip: 'owner markers are malformed' };
          if (markers.owner !== archivedId) return { skip: 'owner changed' };
          if (
            markers.project !== undefined &&
            !namesTeam(markers.project, PROJECT.team)
          )
            return { skip: 'another project' };
          if (
            markers.role !== undefined &&
            !BUILDER_SEATS.some((seat) => seat.role === markers.role)
          )
            return { skip: 'non-builder role marker' };

          const prIssues = pullLinkedIssues(
            pr.repo,
            freshPull.body,
            freshPull.head.ref,
            latest,
          );
          const checkIssues = new Set(prIssues);
          if (!checkIssues.size && normalizedIssue !== null)
            checkIssues.add(normalizedIssue);
          const skippedIssue = skipIssues
            ? [...checkIssues].find((id) => skipIssues.has(id))
            : undefined;
          if (skippedIssue) {
            held.add(ref);
            addHeld(checkIssues);
            return {
              skip: `issue #${skippedIssue} cannot resume automatically and waits for the lead`,
            };
          }
          const decisionHold = pullHeldByDecision(
            pr.repo,
            pr.number,
            checkIssues,
            latest,
          );
          if (decisionHold) {
            held.add(ref);
            addHeld(checkIssues);
            return { skip: decisionHold };
          }

          // The archived session was this project's, so a body from before the
          // project line gets it, for the session that adopts it (issue 342).
          const clearedBody = withProjectMarker(
            withoutOwnerMarkers(freshPull.body),
            PROJECT.team,
          );
          const verify = readOwnerMarkers(clearedBody);
          if (
            verify.malformed ||
            verify.owner !== undefined ||
            verify.role !== undefined ||
            !namesTeam(verify.project, PROJECT.team)
          )
            return { refuse: `could not clear owner markers on ${ref}` };

          foundIssues = prIssues;
          const drafts: Draft[] =
            pr.repo === PRODUCT.repo &&
            fold.subjects[`pr:${pr.number}`]?.fields.owner === archivedId
              ? [
                  {
                    by: 'collector:recycle',
                    op: 'set',
                    subject: `pr:${pr.number}`,
                    fields: { owner: null, owner_role: null },
                    note: `cleared owner markers after archiving ${slot} (${short})`,
                  },
                ]
              : [];
          return {
            drafts,
            beforeWrite: () => {
              const updated = writeOwnerBody(deps.run, path, clearedBody);
              if (
                updated?.number !== pr.number ||
                updated.state !== 'open' ||
                (updated.body ?? '') !== clearedBody
              ) {
                retryable = true;
                return `GitHub did not confirm clearing owner markers on ${ref}`;
              }
            },
          };
        },
        { now: deps.now },
      );
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      failed.add(ref);
      addPullIssues(failedIssues, pr);
      deps.out(
        `FAILED: ${slot}: could not take the state lock to clear owner markers on ${ref}: will retry`,
      );
      continue;
    }

    if (outcome.written) {
      cleared.add(ref);
      readPulls.clearOwner(pr.repo, pr.number);
      for (const id of foundIssues) clearedIssues.add(id);
      if (pr.repo === PRODUCT.repo) {
        const localPr = state.subjects[`pr:${pr.number}`];
        if (localPr?.fields.owner === archivedId) {
          const nextFields = { ...localPr.fields };
          delete nextFields.owner;
          delete nextFields.owner_role;
          localPr.fields = nextFields;
        }
      }
      deps.out(
        `cleared owner markers on ${ref} (was ${short}) so a fresh session can adopt it`,
      );
    } else if (retryable) {
      failed.add(ref);
      addPullIssues(failedIssues, pr);
      deps.out(`FAILED: ${slot}: ${outcome.reason}`);
    } else if (outcome.refused) {
      deps.out(`FAILED: ${slot}: ${outcome.reason}`);
    } else if (
      outcome.reason !== 'owner changed' &&
      outcome.reason !== 'non-builder role marker'
    ) {
      deps.out(`kept owner markers on ${ref}: ${outcome.reason}`);
    }
  }

  const holder = writer(slot, archivedId);
  const keepIssue = (id: string) => heldIssues.has(id) || failedIssues.has(id);
  const issuesToRelease = new Set<string>(
    [...clearedIssues].filter((id) => !keepIssue(id)),
  );
  if (issue !== null && isIssueNumber(issue) && !keepIssue(issue))
    issuesToRelease.add(issue);
  for (const subject of Object.values(current(deps.paths).subjects))
    if (
      subject.kind === 'issue' &&
      subject.fields.claimed_by === holder &&
      !keepIssue(subject.id)
    )
      issuesToRelease.add(subject.id);

  let claimLockBusy = false;
  for (const id of issuesToRelease) {
    let release: ReturnType<typeof releaseArchivedClaim>;
    try {
      release = releaseArchivedClaim(deps, slot, archivedId, id);
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      claimLockBusy = true;
      deps.out(
        `FAILED: ${slot}: could not take the state lock to release the archived session's claim on issue ${id}: will retry`,
      );
      continue;
    }
    if (release.written) {
      deps.out(`released ${slot} (${short}) claim on issue ${id}`);
      const localIssue = state.subjects[`issue:${id}`];
      if (localIssue?.fields.claimed_by === holder) {
        const nextFields: Record<string, unknown> = {
          ...localIssue.fields,
          released_claim: holder,
        };
        delete nextFields.claimed_by;
        delete nextFields.claimed_at;
        delete nextFields.claim_until;
        delete nextFields.quiet_retry;
        localIssue.fields = nextFields;
      }
    } else if (release.refused) {
      deps.out(
        `FAILED: ${slot}: could not release the archived session's claim on issue ${id}`,
      );
    }
  }

  if (
    options.persist !== false &&
    (failed.size > 0 || claimLockBusy) &&
    UUID.test(archivedId) &&
    isBuilderRole(slot)
  ) {
    if (failed.size > 0) {
      const refs = [...failed].sort();
      queuePendingOwnerClear(deps.paths, {
        archivedId,
        slot,
        issue: normalizedIssue,
        scope: 'pulls',
        refs,
        ...(normalizedSkip.length ? { skipIssues: normalizedSkip } : {}),
        at: deps.now().toISOString(),
      });
      deps.out(
        `queued pending owner-marker clear for ${slot} (${short}): ${refs.join(', ')}; will retry on the next tick`,
      );
    } else {
      queuePendingOwnerClear(deps.paths, {
        archivedId,
        slot,
        issue: normalizedIssue,
        scope: 'all',
        ...(normalizedSkip.length ? { skipIssues: normalizedSkip } : {}),
        at: deps.now().toISOString(),
      });
      deps.out(
        `queued pending owner-marker clear for ${slot} (${short}) (deferred claim release); will retry on the next tick`,
      );
    }
  }

  return {
    candidates,
    cleared,
    held,
    failed,
    unreadableList: false,
    claimLockBusy,
  };
}

/**
 * Retry persisted archived-owner marker clears on later recycle ticks under
 * the same `recordBatch` lock, hold, and live-owner guards, until each pull
 * request is cleared, closed, held, or adopted by another session.
 * Returns cleared pull request refs keyed by archived session ID.
 */
export function sweepPendingOwnerClears(
  deps: TaskEffects,
  state: FactoryState,
  listedIds: ReadonlySet<string>,
  unread: ReadonlySet<string>,
  readPulls: ReturnType<typeof openTaskPulls>,
): Map<string, Set<string>> {
  const entries = readPendingOwnerClears(deps.paths);
  const clearedBySession = new Map<string, Set<string>>();
  if (!entries.length) return clearedBySession;
  const remaining: PendingOwnerClear[] = [];
  for (const entry of entries) {
    const short = entry.archivedId.slice(0, 8);
    if (unread.has(entry.slot)) {
      remaining.push(entry);
      continue;
    }
    if (listedIds.has(entry.archivedId)) {
      deps.out(
        `dropped pending owner-marker clear for ${entry.slot} (${short}): session is still listed`,
      );
      continue;
    }
    const cleanup = clearArchivedOwnerPulls(
      deps,
      state,
      entry.slot,
      entry.archivedId,
      entry.issue,
      readPulls,
      entry.skipIssues?.length ? new Set(entry.skipIssues) : undefined,
      {
        onlyRefs: entry.scope === 'pulls' ? new Set(entry.refs) : undefined,
        listedIds,
        persist: false,
        retrying: true,
      },
    );
    if (cleanup.cleared.size)
      clearedBySession.set(entry.archivedId, cleanup.cleared);
    if (cleanup.unreadableList) {
      remaining.push(entry);
    } else if (cleanup.failed.size) {
      remaining.push({
        archivedId: entry.archivedId,
        slot: entry.slot,
        issue: entry.issue,
        scope: 'pulls',
        refs: [...cleanup.failed].sort(),
        ...(entry.skipIssues?.length ? { skipIssues: entry.skipIssues } : {}),
        at: entry.at,
      });
    } else if (cleanup.claimLockBusy) {
      remaining.push(entry);
    } else if (cleanup.cleared.size === 0 && cleanup.held.size === 0) {
      deps.out(
        `dropped pending owner-marker clear for ${entry.slot} (${short}): no eligible open pull requests remain owned by it`,
      );
    }
  }
  if (JSON.stringify(remaining) !== JSON.stringify(entries))
    writePendingOwnerClears(deps.paths, remaining);
  return clearedBySession;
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
