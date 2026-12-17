import { rateProblem } from './collectors/github.ts';
import { clearWait, dependencyWait } from './dependency-ref.ts';
import type { Paths } from './log.ts';
import { FACTORY, PRODUCT_REPO, ROLE_LABEL, PROJECT } from './project.ts';
import type { Roster } from './product.ts';
import { json, type Runner } from './runner.ts';
import {
  commandRole,
  recipientProblem,
  reloadProblem,
  sendBehavior,
} from './send.ts';
import { current, recordBatch } from './state.ts';
import { isIssueNumber, taskOf, type SlotSession } from './task-runner.ts';

const SHA = /^[0-9a-f]{40}$/;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Wait = NonNullable<ReturnType<typeof dependencyWait>>;
type Ref = Wait['dependency'];

interface Completion {
  outcome?: 'missing' | 'closed-unmerged' | 'not-planned' | 'duplicate';
  sha?: string;
  pull?: Ref;
}

const issueQuery = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      closed
      stateReason
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        nodes {
          ... on ClosedEvent {
            closer {
              ... on Commit { oid repository { nameWithOwner } }
              ... on PullRequest {
                merged
                number
                repository { nameWithOwner }
                mergeCommit { oid }
              }
            }
          }
        }
      }
    }
  }
}`;

function completion(run: Runner, ref: Ref): Completion | undefined {
  if (ref.kind !== 'issue') {
    const result = run('gh', ['api', `repos/${ref.repo}/pulls/${ref.number}`]);
    if (result.code !== 0) {
      if (/\bHTTP 404\b/.test(result.stderr)) return { outcome: 'missing' };
      throw new Error('pull request state unavailable');
    }
    const pull = JSON.parse(result.stdout) as {
      state?: string;
      merged?: boolean;
      merge_commit_sha?: unknown;
    };
    if (pull.merged === false && pull.state === 'closed')
      return { outcome: 'closed-unmerged' };
    if (pull.merged !== true) return;
    if (
      typeof pull.merge_commit_sha !== 'string' ||
      !SHA.test(pull.merge_commit_sha)
    )
      throw new Error('merged pull request has no valid merge commit');
    return { sha: pull.merge_commit_sha };
  }
  const [owner, repo] = ref.repo.split('/');
  const result = run('gh', [
    'api',
    'graphql',
    '-f',
    `query=${issueQuery}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${ref.number}`,
  ]);
  const response = JSON.parse(result.stdout) as {
    errors?: Array<{ type?: string; path?: unknown[] }>;
    data?: {
      repository?: {
        issue?: {
          closed: boolean;
          stateReason?: string | null;
          timelineItems?: {
            nodes?: Array<{
              closer?: {
                oid?: unknown;
                merged?: boolean;
                mergeCommit?: { oid?: unknown };
                number?: number;
                repository?: { nameWithOwner?: unknown };
              } | null;
            }>;
          };
        } | null;
      };
    };
  };
  const issue = response.data?.repository?.issue;
  const errors = response.errors ?? [];
  if (
    issue === null &&
    errors.length > 0 &&
    errors.every(
      ({ type, path }) =>
        type === 'NOT_FOUND' && path?.join('.') === 'repository.issue',
    )
  )
    return { outcome: 'missing' };
  if (
    result.code !== 0 ||
    errors.length > 0 ||
    typeof issue?.closed !== 'boolean'
  )
    throw new Error('issue state missing');
  if (!issue.closed) return;
  if (issue.stateReason === 'NOT_PLANNED') return { outcome: 'not-planned' };
  if (issue.stateReason === 'DUPLICATE') return { outcome: 'duplicate' };
  const closer = issue.timelineItems?.nodes?.[0]?.closer;
  const sha = closer?.merged === true ? closer.mergeCommit?.oid : closer?.oid;
  if (typeof sha !== 'string' || !SHA.test(sha)) return {};
  const repoName = closer?.repository?.nameWithOwner;
  const closingRepo = [FACTORY.repo, PRODUCT_REPO].find(
    (known) =>
      typeof repoName === 'string' &&
      known.toLowerCase() === repoName.toLowerCase(),
  );
  if (!closingRepo) return {};
  if (closer?.merged !== true) return { sha };
  const number = String(closer.number);
  if (!isIssueNumber(number)) return {};
  return { sha, pull: { kind: 'pr', repo: closingRepo, number } };
}

interface Deps {
  paths: Paths;
  run: Runner;
  roster: () => Roster | null;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  now?: () => Date;
}

const url = (ref: Ref) =>
  `https://github.com/${ref.repo}/${ref.kind === 'issue' ? 'issues' : 'pull'}/${ref.number}`;

function notice(wait: Wait, issue: string, { outcome, sha, pull }: Completion) {
  const { dependency, resume } = wait;
  if (outcome) {
    const result = {
      missing: 'could not be found on GitHub',
      'closed-unmerged': 'closed without merging',
      'not-planned': 'closed as not planned',
      duplicate: 'closed as a duplicate',
    }[outcome];
    return `Dependency ${url(dependency)} ${result}. Check the dependency and update your plan for ${url({ kind: 'issue', repo: PRODUCT_REPO, number: issue })}.`;
  }
  const result =
    dependency.kind === 'issue'
      ? pull
        ? `closed when ${url(pull)} landed as ${sha}`
        : `closed${sha ? ` by commit ${sha}` : ''}`
      : `landed as ${sha}`;
  const action =
    resume && sha
      ? `Merge the current base into your pull request ${url(resume)} and verify the updated head.`
      : `Read the outcome and resume ${url({ kind: 'issue', repo: PRODUCT_REPO, number: issue })}.`;
  return `Dependency ${url(dependency)} ${result}. ${action}`;
}

type ListedSession = SlotSession & { status?: string };

function recipient(
  deps: Deps,
  run: Runner,
  state: ReturnType<typeof current>,
  issue: string,
  wait: Wait,
  now: Date,
) {
  const role = commandRole(wait.role);
  const id = role && deps.roster()?.[role];
  if (!id || !SESSION.test(id)) return;
  const listed = json<ListedSession[]>(run, 'paseo', [
    'ls',
    '--json',
    '--background',
  ]);
  if (!Array.isArray(listed)) return;
  const session = listed.find((agent) => agent?.id === id);
  if (
    !session ||
    !session.labels ||
    'paseo.parent-agent-id' in session.labels ||
    taskOf(state, wait.role, session, now).issue !== issue ||
    listed.some(
      (agent) =>
        agent?.id !== id &&
        agent?.status !== 'closed' &&
        agent?.labels?.team === PROJECT.team &&
        agent.labels.role === ROLE_LABEL[role] &&
        !('paseo.parent-agent-id' in agent.labels),
    ) ||
    recipientProblem(listed, id, role, (unloaded) =>
      reloadProblem(run, unloaded),
    )
  )
    return;
  return id;
}

/** Read GitHub at most once per distinct dependency in a tick. */
export function dependencyNotices(deps: Deps): boolean {
  const pending = Object.values(current(deps.paths).subjects).flatMap(
    (issue) => {
      const wait = dependencyWait(issue);
      return wait && isIssueNumber(issue.id) ? [{ issue: issue.id, wait }] : [];
    },
  );
  if (pending.length === 0) return true;

  const read: Runner = (command, args) =>
    deps.run(command, args, {
      // The locked delivery can run ls, inspect and send. Keep their combined
      // timeouts below the ledger's ten-second writer lock wait.
      timeoutMs: command === 'paseo' ? 2500 : 5000,
    });
  let limited: string | undefined;
  try {
    limited = rateProblem(read);
  } catch {
    deps.out('dependency-notices: could not verify GitHub quota; will retry');
    return false;
  }
  if (limited) {
    deps.out(`dependency-notices: ${limited}`);
    return true;
  }

  const now = deps.now ?? (() => new Date());
  const checked = new Map<string, ReturnType<typeof completion>>();
  let ok = true;
  for (const { issue, wait } of pending) {
    try {
      if (!checked.has(wait.key)) {
        checked.set(wait.key, undefined);
        checked.set(wait.key, completion(read, wait.dependency));
      }
      const landed = checked.get(wait.key);
      if (!landed) continue;
      const subject = `issue:${issue}`;
      const delivered = recordBatch(
        deps.paths,
        (state) => {
          const latest = dependencyWait(state.subjects[subject]);
          if (latest?.key !== wait.key || latest.role !== wait.role)
            return { skip: 'the dependency changed before delivery' };
          const id = recipient(deps, read, state, issue, latest, now());
          if (!id) return { skip: 'no current session for the waiting task' };
          return {
            drafts: [
              {
                by: 'collector:dependency-notices',
                op: 'set',
                subject,
                fields: clearWait,
              },
            ],
            beforeWrite: () =>
              read('paseo', [
                'send',
                id,
                notice(latest, issue, landed),
                '--behavior',
                sendBehavior(deps.env),
                '--no-wait',
              ]).code === 0
                ? undefined
                : 'Paseo rejected the send',
          };
        },
        { now },
      );
      if (delivered.written)
        deps.out(
          `dependency-notices: told ${wait.role} waiting on ${wait.key}`,
        );
      else if (delivered.refused) throw new Error('delivery was refused');
    } catch {
      ok = false;
      deps.out(
        `dependency-notices: could not verify or deliver ${wait.key}; will retry`,
      );
    }
  }
  return ok;
}
