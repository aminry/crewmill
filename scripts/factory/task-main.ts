// crewmill-task (entry: task.ts, which first chooses the project): how an agent records workflow state instead of sending a status
// message (step1-design.md section 3). Every verb validates its subject and
// state, skips an event that would change nothing, and writes under the lock.
//
//   crewmill-task ready 1378 [--sha <full sha>] [--note "..."]
//   crewmill-task blocked 1357 "breakpoint short at 1181px"
//   crewmill-task unblock 1357
//   crewmill-task set <subject> <state>            changes, approved, checking; task states
//   crewmill-task decision <slug> --question "..." --summary "..." --option "1: ..." --option "2: ..."
//                    [--recommend 1] [--why "..."] [--for rm|lead|owner] [--context file:...|url:https://github.com/...#issuecomment-...] [--due <utc>]
//                    [--approval production|secret|billing|data|standing-exception]
//   crewmill-task resolve <slug> --answer "<id|other|text>" [--text "<other answer text>"] [--note "..."]
//   crewmill-task withdraw <slug> --reason "..."   lead only: an ask overtaken by events
//   crewmill-task done 2b-E7-02 [--pr 1378]
//   crewmill-task incident <slug> --severity prod|staging|ci --summary "..." [--state ...] [--fix 1410]
//                    [--detected <utc>] [--resolved <utc>]   (a past incident's own times)
//   crewmill-task eta <subject> <utc time>|clear
//   crewmill-task note <subject> "..."
//   crewmill-task show <subject>
//   crewmill-task list [--kind pr] [--state ready] [--role platform]
//   crewmill-task pr-open <branch> --title <title> [--body-file <file>] [--repo factory] [--base <branch>]
//   crewmill-task pr-edit <pr:N|factory-pr:N> [--body-file <file>]
//   crewmill-task adopt <pr:N|factory-pr:N> [--to <role> | --for <session>]  take over an orphaned PR
//   crewmill-task request-checks <pr:N>  ask once per review round for the heavy checks on the pushed head (checks.request)
//   crewmill-task grant-round <owner/repo>#<pr> --head <sha> --gate g5|g6 --reason "..."
//                    lead only: one extra review round past the gate's limit, which the PR's owner session's
//                    crewmill review --head <sha> spends (review-grants.ts)
//   crewmill-task claim <issue>         claim a specific issue that next could hand out
//   crewmill-task next                  claim the next unblocked backlog issue for your role (4 h, renewed by your writes)
//   crewmill-task unbundle <bundle> <member>    detach a member from a held bundle
//   crewmill-task wait <issue:N|pr:N|factory-pr:N|clear> [--resume-pr <pr:N|factory-pr:N>]
//   crewmill-task release <issue> [--force]   end a claim (--force: the lead or the RM, for another's)
//
// Common options: --title "...", --link <typed link> (repeatable), --role <owner role>.
// A bare number is a pull request; a plan task ID is a task.
// The writer is FACTORY_AGENT_ROLE plus the first 8 digits of the session's ID
// (PASEO_AGENT_ID, or CREWMILL_SESSION_ID on the standalone runtime).
import { ownerDashboardUrl } from './dashboard/src/config.ts';
import {
  type FactoryState,
  type SubjectState,
  applyEvent,
  emptyState,
  mayResolve,
  mayWithdraw,
} from './fold.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import {
  CLAIM_TTL_MS,
  RENEW_BELOW_MS,
  candidates,
  claimAlive,
  builderBranch,
  bundleMembersFree,
  claimUntil,
  heldBy,
  heldIssues,
  isBuilderLabel,
  issueWait,
  issueWaits,
  liveClaim,
  mayRenewIssue,
  onlyAdoptablePulls,
  unownedPullsOf,
  filedGoalTasks,
} from './claims.ts';
import {
  decisionIssue,
  deskHoldReasons,
  issueDecisions,
} from './issue-decisions.ts';
import { isBuilderRole } from './builders.ts';
import {
  clearWait,
  dependencyRef,
  dependencyWait,
  dependencyWaitLine,
  storedWait,
  waitKeys,
} from './dependency-ref.ts';
import { factoryPaths, sharedRoot, type Paths } from './log.ts';
import {
  FACTORY,
  ownerOf,
  PLAN_ID,
  PRODUCT,
  ROLE_NAMES,
  sharedRepository,
  TASK_PROJECT,
} from './project.ts';
import {
  callerSessionId,
  RuntimeError,
  runtimeFor,
  type AgentRuntime,
} from './runtime/index.ts';
import { realRunner, type Runner } from './runner.ts';
import { projectScope } from './session-listing.ts';
import { labelledTask, type SlotSession } from './task-runner.ts';
import {
  ANSWER_KINDS,
  ASK_FOR,
  type AskOption,
  isQueueOutageIncident,
  mayWriteQueueOutageIncident,
  parseSubject,
  parseWriter,
  ROLES,
  stamp,
  type Writer,
  requiresVerifiedAnswer,
} from './schema.ts';
import {
  current,
  type Draft,
  record,
  recordBatch,
  writeSnapshot,
} from './state.ts';
import { readRoster } from './product.ts';
import { notifyDecision } from './decision-notice.ts';
import { decisionsSinceTurn } from './decision-context.ts';
import { rosterPath } from './seat-state.ts';
import {
  BUNDLE_LABEL,
  bundleProblems,
  holdingBundle,
  openBundleMembers,
} from './bundles.ts';
import {
  endedWhileOpen,
  issueFacts,
  issueFactsWithBlockers,
} from './collectors/backlog.ts';
import { taskStore } from './task-store/index.ts';
import { withLock } from './lock.ts';
import { join } from 'node:path';
import { defaultScratchRoot } from './scratch.ts';
import {
  adoptPull,
  anotherProjects,
  claimReadsOpenPulls,
  factoryNamesIssues,
  listedSessions,
  openPullNames,
} from './task-adopt.ts';
import { isHeldPull } from './task-idle.ts';
import { builderPull } from './task-pr.ts';
import { requestChecks } from './check-request.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { openPullsRest, type ListedPull } from './github-reads.ts';
import { ownerRoleOf } from './send.ts';
import { hasParent } from './session-caps.ts';
import { grantRound, GRANT_ROUND_USAGE } from './grant-round.ts';
import { decideFault } from './shared-checks.ts';
import { isCurrentLeadSession, leadOrOwner } from './lead-check.ts';

export interface Io {
  ownerShell?: boolean;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  paths?: Paths;
  now?: () => Date;
  runner?: Runner;
  runtime?: AgentRuntime;
  /** Tests: the wait between check reads, and the project's check request. */
  sleep?: (ms: number) => void;
  checkRequest?: CheckRequestSettings | null;
}

const sleepSync = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

class Usage extends Error {}

interface Parsed {
  positional: string[];
  options: Map<string, string[]>;
}

const VALUED = new Set([
  'sha',
  'note',
  'title',
  'link',
  'role',
  'question',
  'option',
  'recommend',
  'why',
  'for',
  'context',
  'due',
  'kind',
  'answer',
  'text',
  'reason',
  'approval',
  'pr',
  'severity',
  'summary',
  'state',
  'fix',
  'detected',
  'resolved',
  'to',
  'resume-pr',
  'body-file',
  'repo',
  'base',
  'head',
  'gate',
  'worktree-head',
]);

const FLAGS = new Set(['force', 'relayed']);

function parse(args: string[]): Parsed {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (FLAGS.has(name)) {
      options.set(name, ['true']);
      continue;
    }
    if (!VALUED.has(name)) throw new Usage(`unknown option --${name}`);
    const value = args[index + 1];
    if (value === undefined) throw new Usage(`--${name} needs a value`);
    index += 1;
    options.set(name, [...(options.get(name) ?? []), value]);
  }
  return { positional, options };
}

function one(parsed: Parsed, name: string): string | undefined {
  const values = parsed.options.get(name);
  if (values && values.length > 1) throw new Usage(`--${name} is given twice`);
  return values?.[0];
}

/** `1378` is a pull request, `2b-E7-02` a task; anything else is kind:id. */
export function target(text: string | undefined): string {
  if (!text) throw new Usage('name a subject');
  if (/^\d+$/.test(text)) return `pr:${text}`;
  if (PLAN_ID.exact.test(text)) return `task:${text}`;
  const parsed = parseSubject(text);
  if (typeof parsed === 'string') throw new Usage(parsed);
  return text;
}

function writerOf(env: NodeJS.ProcessEnv): string {
  const role = env.FACTORY_AGENT_ROLE;
  const agent = callerSessionId(env)
    ?.replace(/-/g, '')
    .slice(0, 8)
    .toLowerCase();
  if (!role)
    throw new Usage(
      'FACTORY_AGENT_ROLE is missing; set it to your roster role',
    );
  if (!agent)
    throw new Usage(
      'PASEO_AGENT_ID is missing (CREWMILL_SESSION_ID on the standalone runtime); run crewmill-task inside the agent session',
    );
  const by = `${role}:${agent}`;
  const writer = parseWriter(by);
  if (typeof writer === 'string') throw new Usage(writer);
  if (writer.type !== 'agent')
    throw new Usage(
      'crewmill-task accepts agent identities only; owner answers go through the dashboard passkey flow',
    );
  return by;
}

function currentSeat(paths: Paths, env: NodeJS.ProcessEnv, by: string) {
  const writer = parseWriter(by);
  if (typeof writer === 'string' || writer.type !== 'agent') return false;
  const roster = readRoster(rosterPath(paths.root));
  if (writer.role === 'lead') return isCurrentLeadSession(env, roster?.lead);
  const caller = callerSessionId(env);
  return Boolean(caller && caller === roster?.[ROLE_NAMES[writer.role]]);
}

function queueOutageWriteProblem(
  paths: Paths,
  env: NodeJS.ProcessEnv,
  by: string,
  subject: string,
): string | undefined {
  const parsed = parseSubject(subject);
  if (typeof parsed === 'string' || !isQueueOutageIncident(parsed))
    return undefined;
  const writer = parseWriter(by);
  if (
    typeof writer === 'string' ||
    !mayWriteQueueOutageIncident(writer, parsed.id)
  )
    return `${by.split(':')[0]} may not change queue-gate outage incident ${subject}; only ${TASK_PROJECT.desk} may record or resolve it`;
  if (!currentSeat(paths, env, by))
    return `only the current ${TASK_PROJECT.desk} session on the roster may change queue-gate outage incident ${subject}`;
  return undefined;
}

const runtimeForIo = (io: Io, paths: Paths | undefined = io.paths) =>
  runtimeFor(io.runner ?? realRunner, {
    runtime: io.runtime,
    root: paths ? sharedRoot(paths, io.env) : undefined,
    env: io.env,
  });

/** Only a current, top-level task session of the runtime can take builder work. */
function requireClaimSession(io: Io, role: string): void {
  const runtime = runtimeForIo(io);
  // Paseo's own words for Paseo, so its messages read as they always have.
  const paseo = runtime.kind === 'paseo';
  const lister = paseo ? 'Paseo' : 'the standalone runtime';
  const kind = paseo ? 'Paseo' : 'standalone';
  // A session Paseo created late counts as listed too (session-listing.ts).
  const invalidListing = paseo
    ? 'paseo ls --json --background did not return a session list'
    : 'the standalone runtime did not return a session list';
  let sessions: SlotSession[];
  try {
    sessions = runtime.list({
      lateStarts: projectScope(),
    }) as SlotSession[];
  } catch (error) {
    if (error instanceof RuntimeError) {
      if (error.reason === 'command-failed') {
        if (
          error.stdout.includes('Cannot connect to daemon') ||
          error.stderr.includes('Cannot connect to daemon')
        )
          throw new Usage(
            'cannot reach the Paseo daemon from this shell: run crewmill-task outside the sandbox',
          );
        throw new Usage(
          paseo
            ? 'paseo ls --json --background failed; check the Paseo session listing'
            : `the standalone runtime's session list failed: ${error.message}`,
        );
      }
      if (error.reason === 'invalid-json' || error.reason === 'invalid-shape')
        throw new Usage(invalidListing);
    }
    throw error;
  }
  const caller = callerSessionId(io.env);
  const session = sessions.find((one) => one?.id === caller);
  if (!session) throw new Usage(`this session is not listed by ${lister}`);
  if (session.labels?.team !== TASK_PROJECT.team)
    throw new Usage(`this ${kind} session needs the expected team label`);
  if (session.labels.role !== role)
    throw new Usage(`this ${kind} session needs the expected role label`);
  if (hasParent(session.labels))
    throw new Usage(
      `only top-level ${kind} sessions can claim work; this session has a parent agent`,
    );
  if (labelledTask(session) === null)
    throw new Usage(`this ${kind} session needs a valid task label`);
}

/**
 * What one claim decision has read from GitHub and Paseo. `next` checks each
 * candidate against GitHub, and reads each list once for all of
 * them, so a slow GitHub holds the claim lock for one time budget, not one per
 * candidate.
 */
interface ClaimReads {
  pulls: Map<string, ListedPull[]>;
  sessions?: ReturnType<typeof listedSessions>;
}

/**
 * Check current PR bodies on recovery. A collected PR may have closed or
 * changed owner. `unowned`: every linked pull request is a builder's with no
 * session marker, so the claim takes the issue and its builder
 * adopts them; `pulls` lists those as `pr:N` or `factory-pr:N`.
 */
function pullClaim(
  io: Io,
  role: string,
  issue: SubjectState,
  reads: ClaimReads = { pulls: new Map() },
): {
  ownership: 'owned' | 'other' | 'unowned' | 'none' | 'unreadable';
  pulls: string[];
  /** Of `pulls`, the ones whose owner marker names a session Paseo no longer lists. */
  ownerGone?: string[];
} {
  const run = io.runner ?? realRunner;
  const deadline = Date.now() + 5_000;
  const read: Runner = (command, args) => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new Error('timed out reading open pull requests');
    return run(command, args, { timeoutMs });
  };
  const openPulls = (repo: string) => {
    let pulls = reads.pulls.get(repo);
    if (!pulls) {
      pulls = openPullsRest(read, repo);
      reads.pulls.set(repo, pulls);
    }
    return pulls;
  };
  const owns = (body: string) =>
    ownerOf(body) === callerSessionId(io.env) && ownerRoleOf(body) === role;
  try {
    // The rule the task runner's fresh start reads GitHub by too (issue 47).
    const names =
      (repo: string, side: 'product' | 'factory') =>
      (pull: ReturnType<typeof openPullsRest>[number]) =>
        openPullNames(
          {
            repo,
            body: pull.body,
            branch: pull.headRefName,
            base: pull.baseRefName ?? '',
            foreignHead: pull.foreignHead,
          },
          issue,
          side,
        );
    const named = openPulls(PRODUCT.repo).filter(
      names(PRODUCT.repo, 'product'),
    );
    const isQueueOrFork = (pull: (typeof named)[number]) =>
      pull.foreignHead ||
      productQueueEngine().isDraft({ branch: pull.headRefName });
    const product = named.filter((pull) => !isQueueOrFork(pull));
    // A fork's or a merge queue draft's pull request that names the issue
    // holds it as well, whoever else's pull request has no owner.
    const heldElsewhere = named.some(isQueueOrFork);
    const factory =
      FACTORY.landing && factoryNamesIssues()
        ? openPulls(FACTORY.repo).filter(names(FACTORY.repo, 'factory'))
        : [];
    const linked = [...product, ...factory];
    if (linked.some((pull) => owns(pull.body)))
      return { ownership: 'owned', pulls: [] };
    if (!linked.length)
      return { ownership: heldElsewhere ? 'other' : 'none', pulls: [] };
    // Another project's pull request is never this project's to adopt
    // (adoptPull), so it holds the issue as the fresh start reads it. The
    // labels that hold one are its repository's, the factory's hold label
    // included (`isHeldPull`), as the fresh start reads them too.
    const fromFactory = new Set(factory);
    const shaped = (pull: (typeof linked)[number]) =>
      !isHeldPull(
        fromFactory.has(pull) ? FACTORY.repo : PRODUCT.repo,
        pull.labels,
      ) &&
      builderBranch(pull.headRefName) &&
      !anotherProjects(pull.body);
    // A marker that names a session Paseo no longer lists (archived, as
    // recycle does when a session left its pull request open) answers for
    // nothing: the pull request is free to adopt (once the lead
    // restamped four factory pull requests by hand so their issues could be
    // claimed). A closed session is still listed and may be revived for its
    // pull request's activity, so it keeps it. Paseo is read only when that
    // can decide the claim, with its own time budget.
    let listed: ReadonlySet<string> = new Set();
    if (
      !heldElsewhere &&
      linked.every(shaped) &&
      linked.some((pull) => ownerOf(pull.body) !== null)
    ) {
      if (reads.sessions === undefined)
        reads.sessions = listedSessions(run, undefined, runtimeForIo(io));
      const sessions = reads.sessions;
      if (!sessions) return { ownership: 'unreadable', pulls: [] };
      listed = new Set(sessions.map(({ id }) => id));
    }
    const ownerGone = (pull: (typeof linked)[number]) => {
      const owner = ownerOf(pull.body);
      return owner !== null && !listed.has(owner);
    };
    const orphan = (pull: (typeof linked)[number]) =>
      shaped(pull) && (ownerOf(pull.body) === null || ownerGone(pull));
    const ref =
      (kind: 'pr' | 'factory-pr') => (pull: (typeof linked)[number]) =>
        `${kind}:${pull.number}`;
    const orphans = [
      ...product.filter(orphan).map(ref('pr')),
      ...factory.filter(orphan).map(ref('factory-pr')),
    ];
    return orphans.length === linked.length && !heldElsewhere
      ? {
          ownership: 'unowned',
          pulls: orphans,
          ownerGone: [
            ...product.filter(ownerGone).map(ref('pr')),
            ...factory.filter(ownerGone).map(ref('factory-pr')),
          ],
        }
      : { ownership: 'other', pulls: [] };
  } catch {
    return { ownership: 'unreadable', pulls: [] };
  }
}

/** The common parts of a draft: title, links, owner role, a note. */
function common(parsed: Parsed): Partial<Draft> {
  const draft: Partial<Draft> = {};
  const title = one(parsed, 'title');
  if (title !== undefined) draft.title = title;
  const links = parsed.options.get('link');
  if (links) draft.links = links;
  const role = one(parsed, 'role');
  if (role !== undefined) {
    if (!(ROLES as readonly string[]).includes(role))
      throw new Usage(`--role ${role} is not on the roster`);
    draft.role = role;
  }
  const note = one(parsed, 'note');
  if (note !== undefined) draft.note = note;
  return draft;
}

/** Whether an event would change anything in the subject it names. */
function changes(state: FactoryState, draft: Draft): boolean {
  if (draft.note !== undefined) return true;
  const before = state.subjects[draft.subject];
  const trial: FactoryState = {
    ...emptyState(),
    subjects: before ? { [draft.subject]: structuredClone(before) } : {},
  };
  const ignored = applyEvent(trial, {
    v: 1,
    ts: '1970-01-01T00:00:00Z',
    ...draft,
  });
  if (ignored.length) return true;
  const strip = (subject: object | undefined) =>
    subject && JSON.stringify({ ...subject, updated: null });
  return strip(before) !== strip(trial.subjects[draft.subject]);
}

function setDraft(
  by: string,
  subject: string,
  extra: Partial<Draft>,
): (state: FactoryState) => Draft | { skip: string } {
  return (state) => {
    const draft: Draft = { by, op: 'set', subject, ...extra };
    if (!draft.role && state.subjects[subject]?.role == null)
      draft.role = by.split(':')[0];
    return changes(state, draft)
      ? draft
      : { skip: `${subject} already says that; nothing written` };
  };
}

function askDraft(
  by: string,
  slug: string,
  parsed: Parsed,
  base: Partial<Draft>,
) {
  const question = one(parsed, 'question');
  if (!question) throw new Usage('a decision needs --question');
  const forWhom = one(parsed, 'for') ?? 'rm';
  if (!(ASK_FOR as readonly string[]).includes(forWhom))
    throw new Usage(`--for is one of ${ASK_FOR.join(', ')}`);
  const summaryRaw = one(parsed, 'summary');
  const summary = summaryRaw?.trim();
  if (forWhom === 'owner' && !summary)
    throw new Usage(
      'a decision for the owner needs --summary "<2 or 3 plain-language sentences: what is being decided and why it matters>"',
    );
  if (summaryRaw !== undefined && !summary)
    throw new Usage('--summary cannot be empty');
  const options: AskOption[] = (parsed.options.get('option') ?? []).map(
    (text) => {
      const match = /^([\w-]{1,16}):\s*(.+)$/.exec(text);
      if (!match) throw new Usage(`--option "${text}" is not "<id>: <label>"`);
      return { id: match[1], label: match[2] };
    },
  );
  const answerKind =
    one(parsed, 'kind') ?? (options.length ? 'choice' : 'text');
  if (!(ANSWER_KINDS as readonly string[]).includes(answerKind))
    throw new Usage(`--kind is one of ${ANSWER_KINDS.join(', ')}`);
  const fields: Record<string, unknown> = {
    for: forWhom,
    question,
    answer_kind: answerKind,
  };
  if (summary) fields.summary = summary;
  if (options.length) fields.options = options;
  const recommend = one(parsed, 'recommend');
  if (recommend !== undefined) fields.recommend = recommend;
  const whyRaw = one(parsed, 'why');
  const why = whyRaw?.trim();
  if (whyRaw !== undefined) {
    if (recommend === undefined)
      throw new Usage('--why needs --recommend <id>');
    if (!why) throw new Usage('--why cannot be empty');
    fields.recommend_why = why;
  }
  const context = one(parsed, 'context');
  if (context !== undefined) fields.context = context;
  const due = one(parsed, 'due');
  if (due !== undefined) fields.due = due;
  const approval = one(parsed, 'approval');
  if (approval !== undefined) fields.approval = approval;
  return (state: FactoryState) => {
    const subject = `ask:${slug}`;
    if (state.subjects[subject])
      return {
        refuse: `${subject} already exists (${state.subjects[subject].state}); a new question needs a new slug`,
      };
    return {
      by,
      op: 'ask' as const,
      subject,
      role: by.split(':')[0],
      ...base,
      fields,
    };
  };
}

/** `crewmill-task done <plan ID>`: the claimant's claim on that task (or the one it holds) is over. */
function endClaims(
  paths: Paths,
  by: string,
  planId: string | undefined,
  now: () => Date,
) {
  record(
    paths,
    (state) => {
      const held = Object.values(state.subjects).find(
        (subject) =>
          subject.kind === 'issue' &&
          subject.fields.claimed_by === by &&
          (subject.fields.plan_id === planId ||
            heldBy(state, by, now())?.id === subject.id),
      );
      if (!held) return { skip: 'no claim to end' };
      return {
        by,
        op: 'set',
        subject: `issue:${held.id}`,
        fields: { claimed_by: null, claimed_at: null, claim_until: null },
      };
    },
    { now },
  );
}

/** A write keeps each of the claimant's issues alive when under two hours remain. */
function renewClaim(paths: Paths, by: string, now: () => Date) {
  recordBatch(
    paths,
    (state) => {
      const at = now();
      const due = heldIssues(state, by, at).filter(
        (issue) => claimUntil(issue) - at.getTime() < RENEW_BELOW_MS,
      );
      return {
        drafts: due.map((issue) => ({
          by,
          op: 'set',
          subject: `issue:${issue.id}`,
          fields: {
            claim_until: stamp(new Date(at.getTime() + CLAIM_TTL_MS)),
          },
        })),
      };
    },
    { now },
  );
}

function canHoldPull(paths: Paths, env: NodeJS.ProcessEnv, by: string) {
  const role = env.FACTORY_AGENT_ROLE;
  if (role !== 'lead' && role !== TASK_PROJECT.desk) return false;
  return currentSeat(paths, env, by);
}

// Three bounded calls (read, write, optional confirmation) must fit inside
// the writer lock's ten-second wait budget.
const HOLD_TIMEOUT_MS = 3000;

function readPullHold(run: Runner, number: string, label: string) {
  const read = run('gh', ['api', `repos/${PRODUCT.repo}/pulls/${number}`], {
    timeoutMs: HOLD_TIMEOUT_MS,
  });
  if (read.code !== 0) return undefined;
  let pull: { labels?: { name: string }[]; draft?: boolean; state?: string };
  try {
    pull = JSON.parse(read.stdout);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(pull?.labels) ||
    !pull.labels.every((item) => typeof item?.name === 'string')
  )
    return undefined;
  return {
    present: pull.labels.some(
      ({ name }) => name.toLowerCase() === label.toLowerCase(),
    ),
    open: pull.state === 'open',
    draft: pull.draft,
  };
}

// Read GitHub under the same writer lock as the ownership decision. The
// collector's last labels can predate a manual hold or a previous command.
function pullHold(
  run: Runner,
  draft: Draft,
  previous: SubjectState | undefined,
  authorized: () => boolean,
) {
  const number = draft.subject.slice(3);
  const adding = draft.state === 'blocked';
  // The ledger records ownership, never the target of a GitHub mutation.
  const label = sharedRepository() ? FACTORY.holdLabel : 'hold';
  if (!label.trim()) return { refuse: 'the project needs a hold label' };
  const owned = previous?.fields.task_hold_label === label;
  if (!adding && !owned) return { drafts: [draft] };
  const pull = readPullHold(run, number, label);
  const refuse = `could not read the ${label} label on ${draft.subject}; retry the command`;
  if (!pull) return { refuse };
  if (adding && !pull.open) return { refuse: `${draft.subject} is not open` };
  const { present } = pull;
  const drafts: Draft[] = [];
  // A first block can precede the GitHub collector. Give unblock the same
  // initial state the collector would have reported.
  if (adding && !previous?.state) {
    if (typeof pull.draft !== 'boolean') return { refuse };
    drafts.push({
      by: 'collector:github',
      op: 'set',
      subject: draft.subject,
      state: pull.draft ? 'draft' : 'review',
    });
  }
  if (owned || !present)
    draft.fields = { ...draft.fields, task_hold_label: adding ? label : null };
  drafts.push(draft);
  return {
    drafts,
    beforeWrite: () => {
      if (!authorized())
        return 'the lead or desk session changed during the label read; retry from the current session';
      if (present === adding) return undefined;
      // GitHub uses the same endpoint for pull and issue labels. Keep the
      // store's label validation and bound its write by the lock budget.
      const store = taskStore((command, args, options) =>
        run(command, args, { ...options, timeoutMs: HOLD_TIMEOUT_MS }),
      );
      try {
        store.update(
          number,
          adding ? { addLabels: [label] } : { removeLabels: [label] },
        );
      } catch {
        // A timeout can lose the response after GitHub applied the label.
        // Confirm it now so a retry cannot mistake our hold for a manual one.
        if (readPullHold(run, number, label)?.present !== adding)
          return `could not ${adding ? 'add' : 'remove'} the ${label} label on ${draft.subject}; retry the command`;
      }
      return undefined;
    },
  };
}

function format(state: FactoryState, subject: string) {
  const found = state.subjects[subject];
  return found ? JSON.stringify({ subject, ...found }, null, 2) : undefined;
}

function unbundle(
  paths: Paths,
  io: Io,
  by: string,
  parent: string,
  member: string,
  now: () => Date,
) {
  const role = by.split(':')[0];
  if (role !== TASK_PROJECT.desk) {
    if (!isBuilderRole(role)) {
      io.err(
        'refused: only the claiming builder or the desk can split a bundle',
      );
      return 1;
    }
    requireClaimSession(io, role);
  }
  try {
    const problem = withLock(join(paths.root, 'collect.lock'), () => {
      const state = current(paths);
      const bundle = state.subjects[`issue:${parent}`];
      if (role !== TASK_PROJECT.desk && claimAlive(bundle, now(), state) !== by)
        return `you do not hold bundle #${parent}`;
      const run = io.runner ?? realRunner;
      const store = taskStore(run);
      const githubBundle = store.get(parent);
      if (
        githubBundle?.state !== 'open' ||
        !githubBundle.labels.includes(BUNDLE_LABEL)
      )
        return `#${parent} is not an open bundle`;
      let child = store.get(member);
      if (!child || child.state !== 'open')
        return `member #${member} is not open or could not be read`;
      const prior = state.subjects[`issue:${member}`]?.fields.issue_parent;
      if (child.parentId === parent) {
        let detached: boolean;
        try {
          detached = store.detachSubTask(parent, member);
        } catch (error) {
          return (error as Error).message;
        }
        if (!detached) {
          const checked = store.get(member);
          if (!checked || checked.parentId || checked.hasForeignParent)
            return `GitHub did not confirm removal of #${member} from bundle #${parent}`;
          child = checked;
        }
      } else if (child.parentId || child.hasForeignParent || prior !== parent) {
        return `#${member} is not a member of bundle #${parent}`;
      }
      let facts;
      try {
        facts = issueFactsWithBlockers(run, child, store);
      } catch {
        return `could not read the blockers of #${member}`;
      }
      const childState = child.state;
      const outcome = record(
        paths,
        (current) => {
          const held = current.subjects[`issue:${member}`]?.fields;
          if (held?.issue_parent !== parent)
            return { skip: 'no collected membership to clear' };
          // What the last collect found done stays done; a blocker GitHub
          // reports open, or one this issue did not have then, waits until the
          // next collect pass reads it.
          const known = new Set(
            Array.isArray(held.issue_dependencies)
              ? held.issue_dependencies
              : [],
          );
          const waited = new Set(
            Array.isArray(held.waiting_for_issues)
              ? held.waiting_for_issues
              : [],
          );
          const ended = endedWhileOpen(held);
          const waiting = facts.fields.issue_dependencies.filter((id) => {
            if (ended.has(id)) return false;
            const done = facts.blockers.completed.get(id);
            return done === undefined
              ? !known.has(id) || waited.has(id)
              : !done;
          });
          return {
            by: 'collector:backlog',
            op: 'set',
            subject: `issue:${member}`,
            state: childState,
            fields: {
              ...facts.fields,
              issue_parent: null,
              waiting_for_issues: waiting,
            },
          };
        },
        { now },
      );
      if (!outcome.written && outcome.refused) return outcome.reason;
      // Continue even if this refresh fails. The next backlog pass reads
      // the actual summary, while the detached member is already available.
      const refreshed = store.get(parent);
      if (refreshed?.state === 'open') {
        const { bundle, bundle_total, bundle_closed } =
          issueFacts(refreshed).fields;
        if (bundle && bundle_total !== null && bundle_closed !== null)
          record(
            paths,
            (live) =>
              live.subjects[`issue:${parent}`]?.fields.bundle === true
                ? {
                    by: 'collector:backlog',
                    op: 'set',
                    subject: `issue:${parent}`,
                    fields: { bundle_total, bundle_closed },
                  }
                : { skip: 'bundle is no longer collected' },
            { now },
          );
      }
      return null;
    });
    if (problem) {
      io.err(`refused: ${problem}`);
      return 1;
    }
  } catch {
    io.err(
      'refused: could not reconcile the split with the backlog collector; check GitHub and retry',
    );
    return 1;
  }
  renewClaim(paths, by, now);
  io.out(`Detached #${member} from bundle #${parent}`);
  return 0;
}

export function run(argv: string[], io: Io): number {
  const paths = io.paths ?? factoryPaths(io.env);
  const [verb, ...rest] = argv;
  try {
    const parsed = parse(rest);
    const [first, second] = parsed.positional;
    if (verb !== 'resolve' && parsed.options.has('relayed'))
      throw new Usage('--relayed is for resolve');
    if (verb !== 'wait' && parsed.options.has('resume-pr'))
      throw new Usage('--resume-pr is for wait');
    if (verb !== 'adopt' && parsed.options.has('to'))
      throw new Usage('--to is for adopt');
    if (verb !== 'decision' && parsed.options.has('why'))
      throw new Usage('--why is for decision');
    if (verb !== 'resolve' && parsed.options.has('text'))
      throw new Usage('--text is for resolve');
    if (
      verb !== 'grant-round' &&
      (parsed.options.has('head') || parsed.options.has('gate'))
    )
      throw new Usage('--head and --gate are for grant-round');
    if (verb === 'show') {
      const text = format(current(paths), target(first));
      if (!text) {
        io.err(`${target(first)} has no events`);
        return 1;
      }
      io.out(text);
      return 0;
    }
    if (verb === 'list') {
      const kind = one(parsed, 'kind');
      const stateName = one(parsed, 'state');
      const role = one(parsed, 'role');
      const rows = Object.entries(current(paths).subjects)
        .filter(
          ([, subject]) =>
            (!kind || subject.kind === kind) &&
            (!stateName || subject.state === stateName) &&
            (!role || subject.role === role),
        )
        .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
      for (const [key, subject] of rows)
        io.out(
          [
            key,
            subject.state ?? '-',
            subject.since ?? '-',
            subject.role ?? '-',
            subject.title ?? '',
          ].join('\t'),
        );
      return 0;
    }

    if (
      io.ownerShell &&
      (verb !== 'resolve' ||
        callerSessionId(io.env) ||
        io.env.FACTORY_AGENT_ROLE)
    )
      throw new Usage('inbox answers require the owner shell');
    // A terminal answer has the same standing as a lead relay, never a passkey.
    const by = io.ownerShell ? 'lead:00000000' : writerOf(io.env);
    const base = common(parsed);
    const now = io.now ?? (() => new Date());
    if (verb === 'pr-open' || verb === 'pr-edit') {
      const open = verb === 'pr-open';
      const allowed = open
        ? ['body-file', 'repo', 'base', 'title']
        : ['body-file'];
      const session = callerSessionId(io.env)!;
      const bodyFile =
        one(parsed, 'body-file') ??
        join(
          io.env.FACTORY_SCRATCH || defaultScratchRoot(),
          `pr-body-${session}.md`,
        );
      if (
        !first ||
        second ||
        !bodyFile ||
        [...parsed.options.keys()].some((key) => !allowed.includes(key))
      )
        throw new Usage(
          open
            ? 'pr-open takes <branch> --title <title> [--body-file <file>] [--repo factory] [--base <branch>]'
            : 'pr-edit takes <pr:N|factory-pr:N> [--body-file <file>]',
        );
      const options = {
        run: io.runner ?? realRunner,
        paths,
        role: io.env.FACTORY_AGENT_ROLE!,
        session,
        bodyFile,
        out: io.out,
        err: io.err,
      };
      if (open) {
        const destination = one(parsed, 'repo');
        if (
          destination &&
          destination !== 'factory' &&
          destination !== 'product'
        )
          throw new Usage('--repo must be product or factory');
        const repository = destination === 'factory' ? FACTORY : PRODUCT;
        const title = one(parsed, 'title');
        const baseBranch = one(parsed, 'base') ?? repository.base;
        if (
          !title?.trim() ||
          /[:\s]/.test(first) ||
          !baseBranch ||
          /[:\s]/.test(baseBranch)
        )
          throw new Usage(
            'pr-open takes a title and local head and base branch names',
          );
        return builderPull(
          { ...options, repo: repository.repo },
          {
            kind: 'open',
            head: first,
            base: baseBranch,
            title,
          },
        );
      }
      const [, kind, number] =
        /^(pr|factory-pr):([1-9]\d{0,6})$/.exec(first) ?? [];
      if (!number) throw new Usage('pr-edit takes <pr:N|factory-pr:N>');
      const repository = kind === 'factory-pr' ? FACTORY : PRODUCT;
      return builderPull(
        { ...options, repo: repository.repo },
        { kind: 'edit', number },
      );
    }
    if (['body-file', 'repo', 'base'].some((key) => parsed.options.has(key)))
      throw new Usage('--body-file, --repo and --base are for PR descriptions');
    if (verb === 'shared-check') {
      const match = /^pr:([1-9]\d{0,6})$/.exec(second ?? '');
      if (
        !first ||
        !/^[a-f0-9]{16}$/.test(first) ||
        (!match && second !== 'dismiss') ||
        parsed.positional.length !== 2 ||
        parsed.options.size
      )
        throw new Usage('shared-check takes <id> <pr:N|dismiss>');
      if (!leadOrOwner(io.env, () => readRoster(rosterPath(paths.root))?.lead))
        throw new Usage(
          'Only the current lead can mark or dismiss a shared failure',
        );
      if (
        !decideFault(
          paths.root,
          first,
          match ? Number(match[1]) : null,
          now().getTime(),
        )
      )
        throw new Usage('No active shared failure with that id');
      io.out(
        'Updated shared failure ' +
          first +
          '. The check notice pass will resume eligible requests.',
      );
      return 0;
    }
    if (verb === 'request-checks') {
      const [, pr] = /^pr:([1-9]\d{0,6})$/.exec(first ?? '') ?? [];
      const worktreeHead = one(parsed, 'worktree-head');
      if (
        !pr ||
        second ||
        [...parsed.options.keys()].some((key) => key !== 'worktree-head')
      )
        throw new Usage(
          'request-checks takes <pr:N> [--worktree-head <sha>] (the relay client sends the head of a worktree on a remote host)',
        );
      // The pull request's owner asks, whatever its role: the command checks
      // the live owner marker against this session.
      return requestChecks({
        run: io.runner ?? realRunner,
        paths,
        by,
        session: callerSessionId(io.env)!,
        pr: Number(pr),
        ...(worktreeHead === undefined ? {} : { worktreeHead }),
        now,
        sleep: io.sleep ?? sleepSync,
        out: io.out,
        err: io.err,
        settings: io.checkRequest,
      });
    }
    if (verb === 'grant-round') {
      if (
        !first ||
        second ||
        [...parsed.options.keys()].some(
          (key) => !['head', 'gate', 'reason'].includes(key),
        )
      )
        throw new Usage(GRANT_ROUND_USAGE);
      return grantRound(
        {
          target: first,
          head: one(parsed, 'head'),
          gate: one(parsed, 'gate'),
          reason: one(parsed, 'reason'),
        },
        {
          paths,
          run: io.runner ?? realRunner,
          now,
          by,
          lead:
            by.split(':')[0] === 'lead' &&
            leadOrOwner(io.env, () => readRoster(rosterPath(paths.root))?.lead),
          out: io.out,
          err: io.err,
        },
      );
    }
    if (verb === 'adopt') {
      const [, kind, pr] =
        /^(pr|factory-pr):([1-9]\d{0,6})$/.exec(first ?? '') ?? [];
      if (
        !pr ||
        second ||
        [...parsed.options.keys()].some((key) => key !== 'to' && key !== 'for')
      )
        throw new Usage(
          'adopt takes <pr:N|factory-pr:N> [--to <role> | --for <session>]',
        );
      return adoptPull({
        paths,
        now,
        run: io.runner ?? realRunner,
        by,
        actor: callerSessionId(io.env)!,
        pr,
        factory: kind === 'factory-pr',
        to: one(parsed, 'to'),
        session: one(parsed, 'for'),
        out: io.out,
        err: io.err,
      });
    }
    if (verb === 'unbundle') {
      if (
        rest.length !== 2 ||
        !first ||
        !second ||
        !/^[1-9]\d{0,6}$/.test(first) ||
        !/^[1-9]\d{0,6}$/.test(second) ||
        first === second
      )
        throw new Usage('unbundle takes a bundle issue and a member issue');
      return unbundle(paths, io, by, first, second, now);
    }
    let decide: Parameters<typeof record>[1];
    let resolved: SubjectState | undefined;
    const holdCommand = verb === 'blocked' || verb === 'unblock';
    const pullCommand =
      holdCommand && !!first && target(first).startsWith('pr:');
    const authorized = () => canHoldPull(paths, io.env, by);
    let syncHold = false;
    // The pull requests GitHub showed with no owner for the issue a claim took.
    let liveOrphans: string[] = [];
    // Of those, the ones whose marker names an archived session.
    let goneOwners: string[] = [];
    switch (verb) {
      case 'ready': {
        const subject = target(first);
        if (!subject.startsWith('pr:'))
          throw new Usage('ready takes a pull request');
        const sha = one(parsed, 'sha');
        decide = setDraft(by, subject, {
          ...base,
          state: 'ready',
          ...(sha ? { sha } : {}),
        });
        break;
      }
      case 'blocked': {
        if (!second)
          throw new Usage(
            'blocked needs a reason: crewmill-task blocked <subject> "<reason>"',
          );
        const subject = target(first);
        if (parsed.options.has('for') && !subject.startsWith('issue:'))
          throw new Usage('--for on blocked needs an issue');
        if (subject.startsWith('issue:')) {
          if (by.split(':')[0] !== TASK_PROJECT.desk)
            throw new Usage(
              'only the desk may hold an issue for a lead handoff',
            );
          const recipient = one(parsed, 'for') ?? 'lead';
          if (!['lead', 'owner'].includes(recipient))
            throw new Usage('--for must be lead or owner');
          decide = (state) =>
            state.subjects[subject]?.state === 'open'
              ? {
                  by,
                  op: 'set',
                  subject,
                  fields: { desk_handoff: second, handoff_for: recipient },
                }
              : { refuse: `${subject} is not open` };
          break;
        }
        decide = setDraft(by, subject, {
          ...base,
          state: 'blocked',
          note: second,
          // The dashboard shows why (section 11); unblock clears it.
          fields: { reason: second },
        });
        break;
      }
      case 'unblock': {
        const subject = target(first);
        if (subject.startsWith('issue:')) {
          if (by.split(':')[0] !== TASK_PROJECT.desk)
            throw new Usage('only the desk may release a lead handoff');
          decide = (state) =>
            state.subjects[subject]?.fields.desk_handoff
              ? { by, op: 'set', subject, fields: { desk_handoff: null } }
              : { refuse: `${subject} has no lead handoff` };
          break;
        }
        decide = (state) => {
          const found = state.subjects[subject];
          if (
            syncHold &&
            found?.fields.task_hold_label &&
            found.state !== 'blocked'
          )
            return {
              by,
              op: 'set',
              subject,
              fields: { task_hold_label: null },
            };
          if (found?.state !== 'blocked')
            return { refuse: `${subject} is not blocked` };
          const before = found.fields.blocked_from;
          if (typeof before !== 'string')
            return {
              refuse: `${subject} had no state before it was blocked; set one with crewmill-task set`,
            };
          return {
            by,
            op: 'set',
            subject,
            ...base,
            state: before,
            fields: { reason: null },
          };
        };
        break;
      }
      case 'set': {
        if (!second)
          throw new Usage(
            'set needs a state: crewmill-task set <subject> <state>',
          );
        const sha = one(parsed, 'sha');
        decide = setDraft(by, target(first), {
          ...base,
          state: second,
          ...(sha ? { sha } : {}),
        });
        break;
      }
      case 'done': {
        const subject = target(first);
        if (!subject.startsWith('task:'))
          throw new Usage('done takes a plan task ID');
        const pr = one(parsed, 'pr');
        if (pr !== undefined && !/^\d+$/.test(pr))
          throw new Usage('--pr is a pull request number');
        decide = setDraft(by, subject, {
          ...base,
          state: 'done',
          ...(pr
            ? {
                fields: { pr: Number(pr) },
                links: [...(base.links ?? []), `pr:${pr}`],
              }
            : {}),
        });
        break;
      }
      case 'note': {
        if (!second)
          throw new Usage(
            'note needs text: crewmill-task note <subject> "<text>"',
          );
        decide = () => ({
          by,
          op: 'note',
          subject: target(first),
          ...base,
          note: second,
        });
        break;
      }
      case 'eta': {
        if (!second) throw new Usage('eta needs a UTC time or "clear"');
        decide = setDraft(by, target(first), {
          ...base,
          eta: second === 'clear' ? null : second,
        });
        break;
      }
      case 'decision': {
        if (!first)
          throw new Usage(
            'decision needs a slug: crewmill-task decision <slug> --question ...',
          );
        decide = askDraft(by, first, parsed, base);
        break;
      }
      case 'resolve': {
        const answer = one(parsed, 'answer');
        if (!first || !answer)
          throw new Usage('resolve needs a slug and --answer');
        const answerTextRaw = one(parsed, 'text');
        if (answerTextRaw !== undefined && !answerTextRaw.trim())
          throw new Usage('--text cannot be empty');
        const answerText = answerTextRaw?.trim();
        const subject = `ask:${first}`;
        decide = (state) => {
          const found = state.subjects[subject];
          if (!found) return { refuse: `${subject} was never asked` };
          // Idempotent: a second answer is refused, not appended (a phone
          // double tap, or two agents answering at once).
          if (found.state !== 'open')
            return {
              refuse: `${subject} is already resolved (${String(found.fields.answer)})`,
            };
          const relayed = parsed.options.has('relayed');
          if (
            relayed &&
            (io.ownerShell ||
              by.split(':')[0] !== 'lead' ||
              found.fields.for !== 'owner')
          )
            return { refuse: 'Only the lead can relay an owner answer' };
          if (
            (io.ownerShell || relayed) &&
            requiresVerifiedAnswer(found.id, found.fields.approval)
          )
            return {
              refuse: 'This approval requires verified owner authorization',
            };
          if (io.ownerShell && found.fields.for !== 'owner')
            return { refuse: 'Only owner questions appear in the inbox' };
          if (!mayResolve(parseWriter(by) as Writer, found.fields.for))
            return {
              refuse: `${by.split(':')[0]} may not answer an ask for ${String(found.fields.for)}`,
            };
          const kindOf = found.fields.answer_kind;
          const normalized = kindOf === 'text' ? answer : answer.trim();
          const optionsList = (found.fields.options ?? []) as AskOption[];
          const matchedOption = optionsList.find((o) => o.id === normalized);
          const isOther =
            kindOf === 'choice' && !matchedOption && normalized === 'other';
          if (kindOf === 'choice' && !matchedOption && !isOther)
            return {
              refuse: `"${normalized}" is not one of ${subject}'s options or "other"`,
            };
          if (isOther && !answerText)
            return {
              refuse:
                'answering "other" on a choice ask needs --text "<answer>"',
            };
          if (!isOther && answerTextRaw !== undefined)
            return {
              refuse: '--text is only for --answer other on a choice ask',
            };
          resolved = found;
          const issue =
            found.fields.for === 'owner' ? decisionIssue(found) : null;
          return {
            by,
            op: 'resolve',
            subject,
            ...base,
            fields: {
              answer: normalized,
              ...(relayed ? { relayed: true } : {}),
              ...(answerText ? { answer_text: answerText } : {}),
              ...(issue ? { issue } : {}),
            },
          };
        };
        break;
      }
      case 'withdraw': {
        const reason = one(parsed, 'reason');
        if (!first || !reason)
          throw new Usage('withdraw needs a slug and --reason');
        const subject = `ask:${first}`;
        decide = (state) => {
          const found = state.subjects[subject];
          if (!found) return { refuse: `${subject} was never asked` };
          if (found.state !== 'open')
            return {
              refuse: `${subject} is not open (${String(found.state)}), so it cannot be withdrawn`,
            };
          if (!mayWithdraw(parseWriter(by) as Writer))
            return { refuse: `${by.split(':')[0]} may not withdraw an ask` };
          return { by, op: 'withdraw', subject, ...base, fields: { reason } };
        };
        break;
      }
      case 'incident': {
        if (!first) throw new Usage('incident needs a slug');
        const subject = `incident:${first}`;
        const severity = one(parsed, 'severity');
        const summary = one(parsed, 'summary');
        const stateName = one(parsed, 'state');
        const detected = one(parsed, 'detected');
        const resolved = one(parsed, 'resolved');
        for (const [name, value] of [
          ['--detected', detected],
          ['--resolved', resolved],
        ])
          if (
            value !== undefined &&
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)
          )
            throw new Usage(
              `${name} is a UTC time to the second, like 2026-12-01T04:49:36Z`,
            );
        const fixes = (parsed.options.get('fix') ?? []).map((fix) => {
          if (!/^\d+$/.test(fix))
            throw new Usage('--fix is a pull request number');
          return `pr:${fix}`;
        });
        if (severity && !['prod', 'staging', 'ci'].includes(severity))
          throw new Usage('--severity is one of prod, staging, ci');
        decide = (state) => {
          const problem = queueOutageWriteProblem(paths, io.env, by, subject);
          if (problem) return { refuse: problem };
          const found = state.subjects[subject];
          if (!found && (!severity || !summary))
            return { refuse: 'a new incident needs --severity and --summary' };
          const fields: Record<string, unknown> = {};
          if (severity) fields.severity = severity;
          if (summary) fields.summary = summary;
          if (fixes.length)
            fields.fix = [
              ...new Set([
                ...((found?.fields.fix as string[]) ?? []),
                ...fixes,
              ]),
            ];
          const next = stateName ?? (found ? undefined : 'open');
          // A past incident names its own times (seeding from the ledger).
          if (detected) fields.detected = detected;
          else if (!found) fields.detected = stamp(now());
          if (resolved) fields.resolved_at = resolved;
          else if (next === 'resolved') fields.resolved_at = stamp(now());
          const draft: Draft = {
            by,
            op: 'set',
            subject,
            ...base,
            ...(next ? { state: next } : {}),
            fields,
          };
          if (!found && !draft.title) draft.title = summary;
          return changes(state, draft)
            ? draft
            : { skip: `${subject} already says that; nothing written` };
        };
        break;
      }
      case 'claim':
      case 'next': {
        const requested = verb === 'claim' ? (first ?? '') : undefined;
        if (
          requested !== undefined &&
          (rest.length !== 1 || !/^[1-9]\d*$/.test(requested))
        )
          throw new Usage('claim takes one issue number');
        const role = by.split(':')[0];
        if (isBuilderRole(role)) requireClaimSession(io, role);
        decide = (state) => {
          liveOrphans = [];
          goneOwners = [];
          const at = now();
          const issue =
            requested === undefined
              ? undefined
              : state.subjects[`issue:${requested}`];
          const claimant =
            issue?.state === 'open' ? liveClaim(issue, at, state) : null;
          const held = heldBy(state, by, at);
          if (held && claimant !== by) {
            const reason = `you already hold issue ${held.id} (${held.title ?? ''}); finish it, or \`crewmill-task release ${held.id}\``;
            return requested === undefined
              ? { skip: reason }
              : { refuse: reason };
          }
          if (issue && filedGoalTasks(issue))
            return {
              refuse: `issue:${issue.id} is a goal waiting for its filed tasks`,
            };
          const bundle = issue && holdingBundle(state, issue);
          if (bundle)
            return {
              refuse: `issue:${requested} is held by bundle #${bundle.id}`,
            };
          if (claimant && claimant !== by)
            return {
              refuse: `issue:${requested} is already claimed by ${claimant}`,
            };
          const available = candidates(state, role, at);
          // `next` takes the first candidate; one that rests on a collected
          // pull request with no owner is checked against GitHub first, as
          // `claim` does (G6): it is skipped when the marker or a
          // hold has appeared since, and when GitHub cannot be read. While the
          // factory's pull requests name the product's issues, which the
          // collected state never shows, every candidate is.
          const firstFree = () => {
            const reads: ClaimReads = { pulls: new Map() };
            // What could not be read for one candidate cannot be read for the
            // next either: those that need GitHub are skipped from then on.
            let unreadable = false;
            for (const candidate of available) {
              if (
                !isBuilderRole(role) ||
                !claimReadsOpenPulls(state, candidate)
              )
                return candidate;
              if (unreadable) continue;
              const { ownership, pulls, ownerGone } = pullClaim(
                io,
                role,
                candidate,
                reads,
              );
              if (ownership === 'unreadable') unreadable = true;
              if (
                ownership === 'unowned' ||
                ownership === 'none' ||
                ownership === 'owned'
              ) {
                liveOrphans = pulls;
                goneOwners = ownerGone ?? [];
                return candidate;
              }
            }
            return undefined;
          };
          let pick =
            requested === undefined
              ? firstFree()
              : candidates(state, role, at, undefined, true).find(
                  ({ id }) => id === requested,
                );
          if (
            issue &&
            isBuilderRole(role) &&
            mayRenewIssue(state, issue, role)
          ) {
            // A current holder needs no GitHub lookup. After expiry, verify an
            // open PR before restoring the old claim or taking over a free issue.
            const { ownership, pulls, ownerGone } =
              claimant === by
                ? { ownership: 'owned' as const, pulls: [] }
                : // A claim that rests on a pull request with no owner
                  // checks GitHub: the marker or a hold may have come since.
                  // The collected state holds no factory pull request, so
                  // nothing in it shows one that names the issue (issue
                  // 4987: a released issue's open factory pull request). The
                  // task runner's fresh start reads it by the same gate.
                  !pick || claimReadsOpenPulls(state, issue)
                  ? pullClaim(io, role, issue)
                  : { ownership: 'none' as const, pulls: [] };
            liveOrphans = pulls;
            goneOwners = ownerGone ?? [];
            if (ownership === 'unreadable')
              return {
                refuse: `issue:${issue.id} could not verify its open pull requests`,
              };
            if (ownership === 'other' && pick)
              return {
                refuse: `issue:${issue.id} has an open pull request owned by another session`,
              };
            if (ownership === 'owned') pick = issue;
            // The collector may not have seen the markers go: GitHub says
            // nobody owns the pull request, so the issue is free.
            // Whatever else holds the issue still does: a train or queue
            // state of the collected pull request, a bundle member in use.
            if (
              ownership === 'unowned' &&
              !pick &&
              (isBuilderLabel(issue.fields.task_role) ||
                issue.fields.flaky === true ||
                issue.fields.bug === true) &&
              onlyAdoptablePulls(state, issue.id) &&
              bundleMembersFree(state, issue, at)
            )
              pick = issue;
          }
          if (!pick) {
            if (requested === undefined)
              return {
                skip: [
                  `no unblocked task for ${role}`,
                  ...issueWaits(state, at),
                ].join('\n'),
              };
            const issue = state.subjects[`issue:${requested}`];
            const holds =
              issue &&
              deskHoldReasons(issue, issueDecisions(state).get(requested));
            const problems = issue ? bundleProblems(state, issue) : [];
            return {
              refuse:
                (problems.length
                  ? `bundle #${requested}: ${problems.join('; ')}`
                  : null) ??
                (holds?.length
                  ? `issue:${requested} is held: ${holds.join('; ')}`
                  : null) ??
                (issue && issueWait(issue)) ??
                (issue && dependencyWaitLine(issue)) ??
                `issue:${requested} is not available to claim for ${role}`,
            };
          }
          const claimed = now();
          return {
            by,
            op: 'set',
            subject: `issue:${pick.id}`,
            fields: {
              claimed_by: by,
              claimed_at:
                pick.fields.claimed_by === by &&
                typeof pick.fields.claimed_at === 'string'
                  ? pick.fields.claimed_at
                  : stamp(claimed),
              claim_until: stamp(new Date(claimed.getTime() + CLAIM_TTL_MS)),
            },
          };
        };
        break;
      }
      case 'wait': {
        const resumeKey = one(parsed, 'resume-pr');
        const resume = dependencyRef(resumeKey);
        // `wait clear <ref>` drops one ref of the wait; `wait clear` all.
        const dropped = first === 'clear' ? parsed.positional[1] : undefined;
        if (
          !first ||
          parsed.positional.length !== (dropped === undefined ? 1 : 2) ||
          [...parsed.options.keys()].some((key) => key !== 'resume-pr') ||
          (first !== 'clear' && !dependencyRef(first)) ||
          (dropped !== undefined && !dependencyRef(dropped)) ||
          (resumeKey !== undefined &&
            (!resume ||
              resume.kind === 'issue' ||
              first === 'clear' ||
              first === resumeKey))
        )
          throw new Usage(
            'usage: crewmill-task wait <issue:N|pr:N|factory-pr:N|clear [ref]> [--resume-pr <pr:N|factory-pr:N>]',
          );
        const role = by.split(':')[0]!;
        if (!isBuilderRole(role))
          throw new Usage('only builders can register a dependency wait');
        requireClaimSession(io, role);
        decide = (state) => {
          const issue = heldBy(state, by, now());
          if (!issue)
            return { refuse: 'claim your task before registering a wait' };
          const subject = `issue:${issue.id}`;
          if (first === subject)
            return { refuse: 'a task cannot wait on itself' };
          // A wait is a set: each `wait` adds a ref to the issue's wait, and
          // the issue waits until every ref has ended (dependency-notices).
          const held =
            dependencyWait(issue)?.role === role
              ? (waitKeys(issue.fields.waiting_on, issue.id) ?? [])
              : [];
          let fields: Record<string, unknown>;
          if (first !== 'clear')
            fields = {
              waiting_on: storedWait(
                held.includes(first) ? held : [...held, first],
              ),
              waiting_role: role,
              waiting_resume_pr:
                resumeKey ?? issue.fields.waiting_resume_pr ?? null,
            };
          else if (dropped === undefined) fields = clearWait;
          else if (!held.includes(dropped))
            return { refuse: `${subject} does not wait on ${dropped}` };
          else {
            const rest = held.filter((key) => key !== dropped);
            fields = rest.length ? { waiting_on: storedWait(rest) } : clearWait;
          }
          const draft: Draft = { by, op: 'set', subject, fields };
          return changes(state, draft)
            ? draft
            : { skip: `${subject}: wait unchanged` };
        };
        break;
      }
      case 'release': {
        if (!first || !/^\d+$/.test(first))
          throw new Usage('release takes an issue number');
        const subject = `issue:${first}`;
        const force = parsed.options.has('force');
        decide = (state) => {
          const found = state.subjects[subject];
          const holder = found?.fields.claimed_by;
          if (typeof holder !== 'string')
            return { skip: `${subject} has no claim` };
          // A recycled builder (same role, new ID) ends its predecessor's claim.
          if (holder !== by && holder.split(':')[0] !== by.split(':')[0]) {
            if (!force)
              return { refuse: `${subject} is claimed by ${holder}, not you` };
            const role = by.split(':')[0];
            if (role !== 'lead' && role !== 'rm')
              return { refuse: '--force is for the lead and the RM' };
          }
          return {
            by,
            op: 'set',
            subject,
            fields: { claimed_by: null, claimed_at: null, claim_until: null },
          };
        };
        break;
      }
      default:
        throw new Usage(`unknown verb "${verb ?? ''}"`);
    }
    const claiming = verb === 'next' || verb === 'claim';
    const outcome = recordBatch(
      paths,
      (state) => {
        syncHold = pullCommand && authorized();
        const draft = decide(state);
        if ('skip' in draft || 'refuse' in draft) return draft;
        const problem = queueOutageWriteProblem(
          paths,
          io.env,
          by,
          draft.subject,
        );
        if (problem) return { refuse: problem };
        return syncHold
          ? pullHold(
              io.runner ?? realRunner,
              draft,
              state.subjects[draft.subject],
              authorized,
            )
          : { drafts: [draft] };
      },
      { now },
    );
    if (outcome.written && verb === 'done') endClaims(paths, by, first, now);
    else if (outcome.written && !claiming && verb !== 'release')
      renewClaim(paths, by, now);
    if (!outcome.written) {
      if (outcome.refused) {
        io.err(`refused: ${outcome.reason}`);
        return 1;
      }
      io.out(outcome.reason);
      return 0;
    }
    const event = outcome.events.at(-1)!;
    if (holdCommand && event.subject.startsWith('issue:'))
      io.out('The next desk pass syncs the blocked label.');
    if (pullCommand && !syncHold)
      io.out(
        verb === 'blocked'
          ? 'No hold label added; deadlines continue.'
          : 'No pull request labels changed.',
      );
    if (verb === 'wait') {
      io.out(
        `${event.subject}: ${first === 'clear' ? 'wait cleared' : `waiting on ${first}`}`,
      );
      return 0;
    }
    if (
      event.op === 'ask' ||
      event.op === 'resolve' ||
      event.op === 'withdraw'
    ) {
      try {
        writeSnapshot(paths, now());
      } catch {
        io.err(
          `decision recorded; dashboard snapshot refresh failed for ${event.subject}`,
        );
      }
    }
    if (resolved?.fields.for === 'owner') {
      const run = io.runner ?? realRunner;
      const runtime = runtimeForIo(io, paths);
      try {
        notifyDecision(
          {
            roster: readRoster(rosterPath(paths.root)),
            run,
            runtime,
            env: io.env,
            out: io.err,
            deskContext: (id) =>
              decisionsSinceTurn(run, id, () => current(paths), runtime),
          },
          resolved,
          event,
        );
      } catch {
        io.err(`answer recorded; decision notice failed for ${event.subject}`);
      }
    }
    if (claiming) {
      const state = current(paths);
      const picked = state.subjects[event.subject];
      const orphans = [
        ...new Set([
          ...unownedPullsOf(state, picked.id).map(({ id }) => `pr:${id}`),
          ...liveOrphans,
        ]),
      ];
      const members =
        picked.fields.bundle === true
          ? openBundleMembers(state, picked.id)
          : [];
      io.out(
        [
          `${event.subject}: claimed until ${String(picked.fields.claim_until)}`,
          picked.title ?? '',
          `labels: role ${String(picked.fields.task_role)}, size ${String(picked.fields.size)}, wave ${String(picked.fields.wave)}${picked.fields.plan_id ? `, plan task ${String(picked.fields.plan_id)}` : ''}`,
          ...(members.length
            ? [
                `bundle members: ${members.map(({ id }) => `#${id}`).join(', ')}`,
              ]
            : []),
          ...orphans.map(
            (pull) =>
              `${pull} ${goneOwners.includes(pull) ? 'names an archived session as its owner' : 'has no owner'}: run \`crewmill-task adopt ${pull}\` now, then continue it on its branch instead of opening another pull request`,
          ),
          `link: issue:${picked.id}`,
        ].join('\n'),
      );
      return 0;
    }
    io.out(
      `${event.subject}: ${event.op}${event.state ? ` ${event.state}` : ''} at ${event.ts}`,
    );
    if (event.op === 'ask' && event.fields?.for === 'owner') {
      const link = ownerDashboardUrl(
        io.env,
        io.env.HOME,
        undefined,
        event.subject.slice(4),
      );
      if (link) io.out('Dashboard: ' + link);
    }
    return 0;
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`crewmill-task: ${error.message}`);
      io.err('usage: see the top of scripts/factory/task-main.ts');
      return 2;
    }
    throw error;
  }
}
