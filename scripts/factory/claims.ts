// Task claims (step5-design.md section 1): which backlog issue an agent takes
// next, and whose claim is still alive. Pure functions over the folded state,
// so `crewmill-task next` decides inside the log lock and two callers never get the
// same issue.
import {
  PLAN_ID,
  PRODUCT,
  REPORT_ONLY_ROLES,
  RETIRED_ROLES,
  TASK_PROJECT,
} from './project.ts';
import { isFiledTaskId } from './goal/records.ts';
import { BUILDER_SEATS, seatOf } from './builders.ts';
import { dependencyWait, dependencyWaitLine } from './dependency-ref.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { deskHoldReasons, issueDecisions } from './issue-decisions.ts';
import { bundleProblems, holdingBundle, openBundleMembers } from './bundles.ts';
import { issueRecovery, pullRecovery } from './pr-recovery-state.ts';

/** A claim lasts this long past the claimant's last `crewmill-task` write. */
export const CLAIM_TTL_MS = 4 * 3_600_000;
/** A write renews a claim only when under this much of it is left, so a busy agent adds no event noise. */
export const RENEW_BELOW_MS = 2 * 3_600_000;

/**
 * The builder roles, each with its own issue label (builders.ts). A builder
 * takes work of any of these labels, its own first (the owner, 2026-12-09).
 */
export const TASK_LABEL: Readonly<Record<string, string>> = Object.fromEntries(
  BUILDER_SEATS.map((seat) => [seat.role, seat.label]),
);

const BUILDER_LABELS = new Set(Object.values(TASK_LABEL));

export function isBuilderLabel(label: unknown): boolean {
  return typeof label === 'string' && BUILDER_LABELS.has(label);
}

export function claimUntil(subject: SubjectState | undefined) {
  const until = subject?.fields.claim_until;
  return typeof until === 'string' ? Date.parse(until) : NaN;
}

/**
 * The claimant's own Paseo session (the collector's `agent:<role>` subject), or
 * undefined when that role's current session is not the claimant's.
 */
function claimantAgent(state: FactoryState | undefined, by: string) {
  const [role, id8] = by.split(':');
  const agent = state?.subjects[`agent:${role}`];
  return typeof agent?.fields.agent === 'string' &&
    id8 &&
    agent.fields.agent.replace(/-/g, '').startsWith(id8)
    ? agent
    : undefined;
}

/**
 * The names (`issue:N`, `task:ID`) a pull request that is not finished holds
 * for its owner: its references, the plan tasks its block proves, the issues it
 * fixes (a bundle's) and the ones its body closes (the other open pull requests'
 * closing keywords, which `refs` does not carry).
 */
function heldNames(pr: SubjectState) {
  const names = namedBy(pr);
  for (const key of ['fixedIssues', 'closes'])
    if (Array.isArray(pr.fields[key]))
      for (const issue of pr.fields[key] as unknown[])
        names.add(`issue:${String(issue)}`);
  return names;
}

/**
 * Whether the claimant owns a pull request: a same-repository one (never a fork's)
 * whose owner marker is the claimant's session, or, with no session marker, whose
 * owner role is the claimant's role. Another session's or role's pull request
 * that merely names the issue holds nothing for it (G5 and G6).
 */
function ownsPull(pr: SubjectState, role: string, id8: string) {
  if (pr.fields.foreign_head === true) return false;
  const { owner, owner_role: ownerRole } = pr.fields;
  if (typeof owner === 'string')
    return (
      owner.replace(/-/g, '').startsWith(id8) &&
      (typeof ownerRole !== 'string' || ownerRole === role)
    );
  return ownerRole === role;
}

/** Whether a pull request that is not finished, owned by the claimant, names the issue or its plan task. */
function claimantHasPull(
  state: FactoryState,
  by: string,
  subject: SubjectState,
) {
  const [role, id8] = by.split(':');
  const plan = subject.fields.plan_id;
  return Object.values(state.subjects).some((pr) => {
    if (pr.kind !== 'pr' || pr.state === 'landed' || pr.state === 'closed')
      return false;
    const names = heldNames(pr);
    return (
      (names.has(`issue:${subject.id}`) ||
        (typeof plan === 'string' && names.has(`task:${plan}`))) &&
      ownsPull(pr, role!, id8!)
    );
  });
}

/**
 * Whether the claimant's session still holds the claim without a `crewmill-task`
 * write, so a builder that waits (a long remote run, a queued review, the merge
 * queue) keeps "In progress" and its issue (2026-12-13: two
 * claims lapsed at four hours while their sessions and pull requests were live).
 * It holds it while its session is
 * - working now (deep in a long stretch of coding: G5, step 5), or
 * - not gone and owns a pull request that is not finished naming the issue, or
 * - not gone and active within the TTL (`active_at`, the collector's hour mark).
 * A session Paseo lists as closed has only been unloaded, and a message resumes
 * it: it still holds the claim through its own unfinished pull request, though
 * no longer by its last activity. Codex ends its turn while it waits for checks
 * or a verdict and Paseo then unloads it, so its claim lapsed at four hours with
 * its pull request open, recycle archived it as left behind, and a fresh
 * session restarted the task (product model trial, 2026-12-21: most of the
 * Codex sessions that stopped early). The task hard stop still bounds it.
 * A missing or failed session keeps nothing: a dead claim frees the issue at
 * its TTL, open pull request or not (recycle replaces the session).
 */
function claimantHolds(
  state: FactoryState | undefined,
  by: string,
  subject: SubjectState,
  now: Date,
) {
  const agent = claimantAgent(state, by);
  if (!agent || !state) return false;
  const unloaded = agent.state === 'gone' && agent.fields.status === 'closed';
  if (agent.state === 'gone' && !unloaded) return false;
  if (agent.state === 'working') return true;
  if (claimantHasPull(state, by, subject)) return true;
  if (unloaded) return false;
  const activeAt =
    typeof agent.fields.active_at === 'string'
      ? Date.parse(agent.fields.active_at)
      : NaN;
  return activeAt + CLAIM_TTL_MS > now.getTime();
}

/**
 * The `issue:N` and `task:ID` a pull request names: the references in its
 * body, plus the plan tasks its pr:check block lists as criteria (`2b-E3-02.AC1`
 * names `task:2b-E3-02`). The block is the stricter source: the body's wording
 * varies ("Refs:", "Related task"), and the block is what the bot checks, so a
 * pull request that proves a task's criterion holds that task whatever its
 * prose says (one pull request held a task unseen, 2026-12-02).
 */
export function namedBy(subject: Pick<SubjectState, 'fields'>) {
  const named = new Set<string>();
  const { refs, blockCriteria } = subject.fields;
  if (Array.isArray(refs))
    for (const ref of refs) if (typeof ref === 'string') named.add(ref);
  if (Array.isArray(blockCriteria))
    for (const criterion of blockCriteria) {
      const task = PLAN_ID.criterion.exec(String(criterion))?.[1];
      if (task) named.add(`task:${task}`);
    }
  return named;
}

/** Whether the PR body says it closes this issue. */
export function fixesIssue(pr: SubjectState, issue: string) {
  const { fixedIssues } = pr.fields;
  return Array.isArray(fixedIssues) && fixedIssues.includes(Number(issue));
}

/** The pull request that landed a name last, and when (Infinity when its landing time is unknown). */
interface Landing {
  pr: string;
  at: number;
}

/** A landing that names a plan task, with the task's criteria it lists (empty when it lists none). */
interface TaskLanding extends Landing {
  criteria: string[];
}

interface LandedNames {
  /** The issues a landed pull request closes, each with its latest landing. */
  issues: Map<string, Landing>;
  /** Every landing that names each plan task (`task:ID`). */
  tasks: Map<string, TaskLanding[]>;
}

const landedCache = new WeakMap<FactoryState, LandedNames>();

/** When a landed pull request landed; Infinity when neither field is a time, which reads as "after anything" so an unknown landing still completes the issue. */
function landingTime(subject: SubjectState) {
  for (const value of [subject.fields.landed_at, subject.since]) {
    const at = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(at)) return at;
  }
  return Infinity;
}

/** Whether a pull request carries the project's `noTask` label (its criterion check does not run). */
const isNoTask = (subject: SubjectState) =>
  Array.isArray(subject.fields.labels) &&
  subject.fields.labels.includes(PRODUCT.labels.noTask);

/** The criteria a pull request lists (its links and its pr:check block), as strings. */
function listedCriteria(subject: SubjectState): string[] {
  return [subject.fields.linkCriteria, subject.fields.blockCriteria].flatMap(
    (list) => (Array.isArray(list) ? list.map(String) : []),
  );
}

/** The issues and plan tasks landed pull requests name, read once per state. */
function landedNames(state: FactoryState): LandedNames {
  let names = landedCache.get(state);
  if (!names) {
    const issues = new Map<string, Landing>();
    const tasks = new Map<string, TaskLanding[]>();
    for (const subject of Object.values(state.subjects)) {
      if (subject.kind !== 'pr' || subject.state !== 'landed') continue;
      const landing = { pr: subject.id, at: landingTime(subject) };
      const { fixedIssues } = subject.fields;
      if (Array.isArray(fixedIssues))
        for (const issue of fixedIssues) {
          const before = issues.get(`issue:${issue}`);
          if (!before || landing.at > before.at)
            issues.set(`issue:${issue}`, landing);
        }
      // A `no-task` landing is not checked against plan criteria, so its task
      // references keep ownership reads working while open and carry no plan
      // completion once landed.
      if (isNoTask(subject)) continue;
      const criteria = listedCriteria(subject);
      for (const name of namedBy(subject)) {
        if (!name.startsWith('task:')) continue;
        const task = name.slice('task:'.length);
        const list = tasks.get(name) ?? [];
        list.push({
          ...landing,
          criteria: criteria.filter(
            (criterion) => PLAN_ID.criterion.exec(criterion)?.[1] === task,
          ),
        });
        tasks.set(name, list);
      }
    }
    names = { issues, tasks };
    landedCache.set(state, names);
  }
  return names;
}

/**
 * The landed pull request that completes the plan task, given the landings
 * that count (those after the issue last became open), or undefined. A landing
 * that lists some of the task's criteria completes it only once the landings
 * together list every criterion the plan gives the task: a split's first part
 * (`Part of #N`, its interface criteria only) leaves the task, and the issue
 * with its open remainder, to be worked on (once, an issue sat
 * unclaimable after its session's second hard stop because its landed
 * interface part counted as the whole task). One that lists none of them, or
 * a task whose criteria the plan does not list, completes it as before.
 */
function taskLandedBy(
  state: FactoryState,
  name: string,
  landings: TaskLanding[],
): Landing | undefined {
  if (!landings.length) return undefined;
  const latest = landings.reduce((a, b) => (b.at > a.at ? b : a));
  const planned = state.subjects[name]?.fields.criteria;
  if (
    !Array.isArray(planned) ||
    !planned.length ||
    landings.some(({ criteria }) => !criteria.length)
  )
    return latest;
  const listed = new Set(landings.flatMap(({ criteria }) => criteria));
  return planned.every((criterion) => listed.has(String(criterion)))
    ? latest
    : undefined;
}

/**
 * The landed pull request that completes the issue or its plan task, or
 * undefined. An open issue is completed only by a pull request that landed
 * after it last became open: one that landed before a reopening fixed what
 * was filed then, not what the reopening says is still wrong (an old
 * landing once hid a reopened issue for two days).
 */
export function landedBy(
  subject: SubjectState,
  state: FactoryState | undefined,
) {
  return completingLanding(subject, state)?.pr;
}

/** `landedBy` with when that pull request landed (Infinity when unknown). */
function completingLanding(
  subject: SubjectState,
  state: FactoryState | undefined,
): Landing | undefined {
  if (!state) return undefined;
  const names = landedNames(state);
  const issue = names.issues.get(`issue:${subject.id}`);
  const open = subject.state === 'open' ? Date.parse(subject.since ?? '') : NaN;
  if (issue && !(issue.at < open)) return issue;
  const plan = subject.fields.plan_id;
  if (typeof plan !== 'string') return undefined;
  const name = `task:${plan}`;
  return taskLandedBy(
    state,
    name,
    (names.tasks.get(name) ?? []).filter(({ at }) => !(at < open)),
  );
}

/** Whether a landed pull request completes the issue or its plan task. */
const landed = (subject: SubjectState, state: FactoryState | undefined) =>
  landedBy(subject, state) !== undefined;

/**
 * The claimant while a claim is within its TTL (`claim_until`) or its
 * claimant's session holds it (`claimantHolds`: working, owning an unfinished
 * pull request that names the issue, or active within the TTL), or null: the
 * one TTL rule every reader of a claim applies. liveClaim adds that a landing ends it.
 */
export function claimAlive(
  subject: SubjectState | undefined,
  now: Date,
  state?: FactoryState,
) {
  const by = subject?.fields.claimed_by;
  if (typeof by !== 'string') return null;
  return claimUntil(subject) > now.getTime() ||
    (subject && claimantHolds(state, by, subject, now))
    ? by
    : null;
}

/** The claim on an issue while it is alive, or null. */
export function liveClaim(
  subject: SubjectState | undefined,
  now: Date,
  state?: FactoryState,
) {
  if (subject && landed(subject, state)) return null;
  const direct = claimAlive(subject, now, state);
  if (direct || !subject || !state) return direct;
  return claimAlive(holdingBundle(state, subject), now, state);
}

/** The states in which an open pull request is still worked on: not queued, in a train or checked by the scheduler. */
const WORKED_ON = new Set(['draft', 'review', 'changes', 'approved', 'ready']);

/**
 * Whether a pull request is a builder's open work that no session owns: no
 * owner marker names a session, so its notices have nobody to go to and the
 * seat its branch names gets no say in it (once, the session that
 * owned it hit its hard stop, the branch's seat was busy with another task, and
 * the issue sat unclaimed for 85 minutes). Never a fork's, a train's, one in
 * the queue or on `hold`, and never one whose branch names no builder seat (the
 * lead's own pull requests and the merge queue's drafts).
 */
export function unownedPull(pr: SubjectState): boolean {
  return (
    (adoptableShape(pr) &&
      (typeof pr.fields.owner !== 'string' || !!pullRecovery(pr))) ||
    // The factory handed it to a seat, on whatever branch (issue 505).
    (adoptableState(pr) && pullRecovery(pr)?.handoff === true)
  );
}

/** A dispatch-only snapshot. GitHub and Paseo recheck ownership before launch and claim. */
export function dispatchState(
  state: FactoryState,
  present: ReadonlySet<string>,
): FactoryState {
  const subjects = { ...state.subjects };
  const urgent = Object.values(subjects).filter(
    (item) =>
      item.kind === 'issue' &&
      item.state === 'open' &&
      priorityIssue(item.fields),
  );
  for (const [key, pull] of Object.entries(subjects)) {
    const owner = pull.fields.owner;
    if (
      typeof owner === 'string' &&
      !present.has(owner) &&
      adoptableShape(pull) &&
      urgent.some((issue) => namesIssue(pull, issue.id, issue.fields.plan_id))
    ) {
      subjects[key] = { ...pull, fields: { ...pull.fields, owner: null } };
    }
  }
  return { ...state, subjects };
}

/** Whether a branch (or head ref) names a builder seat: `backend-b/issue-4321-x`. */
export const builderBranch = (branch: unknown): boolean =>
  typeof branch === 'string' &&
  BUILDER_SEATS.some(({ role }) => branch.startsWith(`${role}/`));

/** Whether labels, as the collector keeps them (names) or GitHub lists them (`{ name }`), hold or queue the pull request. */
export const heldByLabel = (labels: unknown): boolean =>
  Array.isArray(labels) &&
  labels.some((label) => {
    const name =
      typeof label === 'string'
        ? label
        : (label as { name?: unknown } | null)?.name;
    return name === 'hold' || name === 'queued';
  });

/**
 * Everything that makes a pull request one a builder may take over, except
 * who owns it: a builder's open work (not a fork's, a train's, one in the
 * queue or on `hold`, and not on a branch that names no builder seat). The
 * live `claim` and `adopt` checks, which read GitHub for the owner, still
 * require this of the collected pull request.
 */
export function adoptableShape(pr: SubjectState): boolean {
  return adoptableState(pr) && builderBranch(pr.fields.branch);
}

/** `adoptableShape` without the branch, for a caller that reads the branch from GitHub. */
export function adoptableState(pr: SubjectState): boolean {
  const { foreign_head: foreign, train, labels } = pr.fields;
  return (
    pr.kind === 'pr' &&
    WORKED_ON.has(pr.state ?? '') &&
    foreign !== true &&
    train == null &&
    !heldByLabel(labels)
  );
}

/**
 * Whether every open pull request the collector shows for the issue has the
 * shape of one a builder may take over (`adoptableShape`), whoever its marker
 * names: the collector's owner may be stale, but a train, a queue state, a
 * fork or a hold is not.
 */
export function onlyAdoptablePulls(
  state: FactoryState,
  issue: string,
): boolean {
  const plan = state.subjects[`issue:${issue}`]?.fields.plan_id;
  return Object.values(state.subjects).every(
    (pr) =>
      pr.kind !== 'pr' ||
      pr.state === 'landed' ||
      pr.state === 'closed' ||
      !namesIssue(pr, issue, plan) ||
      adoptableShape(pr),
  );
}

/** Whether no member of an open bundle is claimed or held by an open pull request, as `claimableIssues` requires (true for a plain issue). */
export function bundleMembersFree(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
): boolean {
  const busy = namedByOpenPulls(state);
  return (
    issue.fields.bundle !== true ||
    openBundleMembers(state, issue.id).every(
      (member) => !memberBlockers(state, member, busy, now).length,
    )
  );
}

/**
 * The issues every pull request that is not finished names. Any state counts:
 * a draft, one in review, a READY one, a train member. Only landed (the claim
 * is over) and closed (the work is free again) release the task. A builder's
 * pull request that no session owns (`unownedPull`) holds nothing: its issue
 * is free for whichever seat takes it next, which then adopts the pull request.
 */
function namedByOpenPulls(state: FactoryState) {
  const named = new Set<string>();
  for (const subject of Object.values(state.subjects)) {
    if (
      subject.kind !== 'pr' ||
      subject.state === 'landed' ||
      subject.state === 'closed' ||
      unownedPull(subject)
    )
      continue;
    for (const name of namedBy(subject)) named.add(name);
    if (Array.isArray(subject.fields.fixedIssues))
      for (const issue of subject.fields.fixedIssues)
        named.add(`issue:${issue}`);
  }
  return named;
}

/**
 * Whether a pull request names the issue: the same names `adoptPull` accepts,
 * the body's refs, the issues it closes (the collector's `closes`, and
 * `fixedIssues` of a bundle) and the plan task.
 */
export function namesIssue(pr: SubjectState, issue: string, plan: unknown) {
  const listed = (list: unknown) =>
    Array.isArray(list) && list.map(String).includes(issue);
  const named = namedBy(pr);
  return (
    named.has(`issue:${issue}`) ||
    (typeof plan === 'string' && named.has(`task:${plan}`)) ||
    listed(pr.fields.fixedIssues) ||
    listed(pr.fields.closes)
  );
}

/**
 * The newest open product pull request that names the issue and a session of
 * another builder role owns, or undefined. A session handed the issue adopts
 * it instead of opening a second one (issue 505: a moved seat opened a second
 * pull request beside another role's for the same issue).
 */
export function otherRolePullOf(
  state: FactoryState,
  issue: string,
  slot: string,
): SubjectState | undefined {
  const plan = state.subjects[`issue:${issue}`]?.fields.plan_id;
  return Object.entries(state.subjects)
    .filter(
      ([key, pr]) =>
        /^pr:[1-9]\d{0,6}$/.test(key) &&
        pr.kind === 'pr' &&
        pr.state !== 'landed' &&
        pr.state !== 'closed' &&
        pr.fields.foreign_head !== true &&
        typeof pr.fields.owner === 'string' &&
        typeof pr.fields.owner_role === 'string' &&
        pr.fields.owner_role !== slot &&
        BUILDER_SEATS.some((seat) => seat.role === pr.fields.owner_role) &&
        namesIssue(pr, issue, plan),
    )
    .map(([, pr]) => pr)
    .sort((a, b) => Number(b.id) - Number(a.id))[0];
}

/**
 * The names (`issue:N`, `task:ID`) that a pull request no session owns
 * (`unownedPull`) holds, read once per state: an issue that one names is work
 * already under way, which a seat adopts instead of starting afresh.
 */
const unownedNamesCache = new WeakMap<FactoryState, Set<string>>();
function unownedNames(state: FactoryState): Set<string> {
  let names = unownedNamesCache.get(state);
  if (!names) {
    names = new Set<string>();
    for (const pr of Object.values(state.subjects)) {
      if (!unownedPull(pr)) continue;
      for (const name of namedBy(pr)) names.add(name);
      for (const list of [pr.fields.fixedIssues, pr.fields.closes])
        if (Array.isArray(list))
          for (const issue of list) names.add(`issue:${issue}`);
    }
    unownedNamesCache.set(state, names);
  }
  return names;
}

/** Whether an open pull request that no session owns names the issue (`unownedPullsOf` is not empty), without listing them. */
export function hasUnownedPull(
  state: FactoryState,
  issue: SubjectState,
): boolean {
  const names = unownedNames(state);
  const plan = issue.fields.plan_id;
  return (
    names.has(`issue:${issue.id}`) ||
    (typeof plan === 'string' && names.has(`task:${plan}`))
  );
}

/** How long the lead's request that a free slot adopt a pull request stands. */
export const ADOPT_REQUEST_MS = 2 * 3_600_000;

/** The lead's request that a free builder slot start on the issue and adopt the pull request no session owns (`crewmill-task adopt pr:N --to <slot>`). */
export interface AdoptRequest {
  pr: number;
  slot: string;
}

/**
 * The lead's standing request on the issue, or undefined: one the lead wrote
 * under two hours ago, for a builder slot, whose pull request still names the
 * issue and still has no owner. Once a session owns it, the request is spent.
 */
export function adoptRequest(
  state: FactoryState,
  issue: SubjectState | undefined,
  now: Date,
): AdoptRequest | undefined {
  const value = issue?.fields.adopt_request as
    { pr?: unknown; slot?: unknown; at?: unknown } | null | undefined;
  if (!issue || issue.state !== 'open' || !value || typeof value !== 'object')
    return;
  const { pr, slot, at } = value;
  const since = typeof at === 'string' ? Date.parse(at) : NaN;
  if (
    typeof pr !== 'number' ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    typeof slot !== 'string' ||
    !BUILDER_SEATS.some(({ role }) => role === slot) ||
    !Number.isFinite(since) ||
    now.getTime() - since >= ADOPT_REQUEST_MS ||
    since - now.getTime() > 60_000
  )
    return;
  const pull = state.subjects[`pr:${pr}`];
  if (
    !pull ||
    !unownedPull(pull) ||
    !namesIssue(pull, issue.id, issue.fields.plan_id)
  )
    return;
  return { pr, slot };
}

/** The open pull requests that no session owns and that name the issue, newest first. */
export function unownedPullsOf(
  state: FactoryState,
  issue: string,
): SubjectState[] {
  const plan = state.subjects[`issue:${issue}`]?.fields.plan_id;
  return Object.values(state.subjects)
    .filter((pr) => unownedPull(pr) && namesIssue(pr, issue, plan))
    .sort((a, b) => Number(b.id) - Number(a.id));
}

/**
 * The open pull request of the slot that names the issue, or undefined: one
 * not landed or closed, on a branch of the base repository named for the slot
 * (`backend-a/...`). A session stopped at its hard stop is resumed only for
 * such a pull request, never for another slot's or a fork's.
 */
export function openPullOf(
  state: FactoryState,
  issue: string,
  slot: string,
): SubjectState | undefined {
  const plan = state.subjects[`issue:${issue}`]?.fields.plan_id;
  return Object.values(state.subjects)
    .filter((pr) => {
      if (
        pr.kind !== 'pr' ||
        pr.state === 'landed' ||
        pr.state === 'closed' ||
        pr.fields.foreign_head === true ||
        typeof pr.fields.branch !== 'string' ||
        !pr.fields.branch.startsWith(`${slot}/`) ||
        // One adopted by another slot is no longer this slot's to resume.
        (typeof pr.fields.owner_role === 'string' &&
          pr.fields.owner_role !== slot)
      )
        return false;
      return namesIssue(pr, issue, plan);
    })
    .sort((a, b) => Number(b.id) - Number(a.id))[0];
}

/**
 * Whether a session may take up the issue again to continue its task: it is
 * open and on the backlog (no hold, block or landed pull request) and no live
 * claim names it. An open pull request that names it does not count against
 * it, which is what `claimableIssues` refuses.
 */
export function resumableIssue(
  state: FactoryState,
  issue: string,
  now: Date,
): boolean {
  const subject = state.subjects[`issue:${issue}`];
  return (
    subject?.kind === 'issue' &&
    openBacklogIssue(state, subject, issueDecisions(state), false) &&
    !liveClaim(subject, now, state)
  );
}

const SIZE = ['S', 'M', 'L'];
const WAVE = (wave: unknown) => {
  const match = /^(\d+)([a-z]?)$/.exec(String(wave ?? ''));
  return match
    ? Number(match[1]) * 100 + (match[2] ? match[2].charCodeAt(0) - 96 : 0)
    : 9999;
};

/**
 * Whether every plan task the issue depends on is done. A task the state does
 * not know is not done: building on it would be building on nothing.
 */
function dependenciesDone(subject: SubjectState, state: FactoryState) {
  const needs = subject.fields.depends_on;
  return (
    !Array.isArray(needs) ||
    needs.every(
      (id) =>
        typeof id === 'string' &&
        state.subjects[`task:${id}`]?.state === 'done',
    )
  );
}

/** Release-critical, then train-priority, then ordinary backlog. */
export const issueUrgency = (subject: SubjectState) =>
  Number(Boolean(subject.fields.release_critical)) * 2 +
  Number(Boolean(subject.fields.train_priority));

/** The prerequisites are taken from the collector, which verifies their closure reason. */
function waitingForIssues(subject: SubjectState): string[] {
  const waiting = subject.fields.waiting_for_issues;
  return Array.isArray(waiting)
    ? waiting.filter(
        (id): id is string =>
          typeof id === 'string' &&
          // An issue of this repository, or of another one GitHub names as a blocker.
          /^([1-9]\d*|[\w.-]+\/[\w.-]+#[1-9]\d*)$/.test(id),
      )
    : [];
}

/** An open backlog issue and the `Depends on:` lines on it dispatch does not read. */
export interface UnreadDependsOn {
  issue: SubjectState;
  lines: string[];
}

/**
 * The open backlog issues with a `Depends on:` line that names nothing
 * dispatch reads (the collector's `depends_on_unread`, issue 362), by issue
 * number: dispatch starts such an issue without waiting for what the line
 * says, so the lead hears of each one.
 */
export function unreadDependsOn(state: FactoryState): UnreadDependsOn[] {
  return Object.values(state.subjects)
    .flatMap((issue) => {
      const unread = issue.fields.depends_on_unread;
      if (
        issue.kind !== 'issue' ||
        issue.state !== 'open' ||
        issue.fields.backlog === false ||
        !/^[1-9]\d*$/.test(issue.id) ||
        !Array.isArray(unread)
      )
        return [];
      const lines = unread.filter(
        (line): line is string => typeof line === 'string' && line !== '',
      );
      return lines.length ? [{ issue, lines }] : [];
    })
    .sort((a, b) => Number(a.issue.id) - Number(b.issue.id));
}

export function filedGoalTasks(issue: SubjectState): string[] | undefined {
  const tasks = issue.fields.goal_tasks;
  return issue.state === 'open' &&
    issue.fields.goal === true &&
    Array.isArray(tasks) &&
    tasks.length > 0 &&
    tasks.every(isFiledTaskId)
    ? tasks
    : undefined;
}

function openBacklogIssue(
  state: FactoryState,
  issue: SubjectState,
  decisions: ReturnType<typeof issueDecisions>,
  bundleChecked = true,
) {
  const plan = issue.fields.plan_id;
  return (
    issue.state === 'open' &&
    // Left the backlog (now an epic, say) though a role label remains.
    issue.fields.backlog !== false &&
    !filedGoalTasks(issue) &&
    !issue.fields.blocked_label &&
    !issue.fields.desk_label_owned &&
    !deskHoldReasons(issue, decisions.get(issue.id)).length &&
    !issue.fields.deferred_label &&
    !holdingBundle(state, issue) &&
    !landed(issue, state) &&
    !(
      typeof plan === 'string' &&
      state.subjects[`task:${plan}`]?.state === 'done'
    ) &&
    (!bundleChecked || !bundleProblems(state, issue, decisions).length)
  );
}

/** How long an open issue a landing completes reads as closing rather than stuck: the merge job closes a fixed issue and the collector sees it within this. */
export const DONE_OPEN_GRACE_MS = 30 * 60_000;

/** Whether something that happened at `at` (Infinity or NaN when unknown) is older than the grace. */
const settled = (at: number, now: Date) =>
  !Number.isFinite(at) || now.getTime() - at >= DONE_OPEN_GRACE_MS;

/** One reason no builder can take an open bundle member now, and whether it lasts until someone acts. */
interface MemberBlocker {
  why: string;
  lasting: boolean;
}

/**
 * Why no builder can take an open bundle member now: it is claimed, a landed
 * pull request completes it, or an open pull request names it. Empty when it
 * is free. One reason per cause, so `claimableIssues` and the status report
 * cannot disagree. Only a landed member left open lasts: a claim or an open
 * pull request ends with its work.
 */
function memberBlockers(
  state: FactoryState,
  member: SubjectState,
  busy: ReadonlySet<string>,
  now: Date,
): MemberBlocker[] {
  const reasons: MemberBlocker[] = [];
  const claimant = claimAlive(member, now, state);
  if (claimant)
    reasons.push({
      why: `member #${member.id} is claimed by ${claimant}`,
      lasting: false,
    });
  const landing = completingLanding(member, state);
  if (landing)
    reasons.push({
      why: `member #${member.id} counts as done by landed PR #${landing.pr} but is still open`,
      lasting: settled(landing.at, now),
    });
  const plan = member.fields.plan_id;
  if (
    busy.has(`issue:${member.id}`) ||
    (typeof plan === 'string' && busy.has(`task:${plan}`))
  )
    reasons.push({
      why: `an open PR names member #${member.id}`,
      lasting: false,
    });
  return reasons;
}

/** Why no builder can take an open, unclaimed bundle although it is on the backlog (see `memberBlockers`). */
export function bundleBlockers(
  state: FactoryState,
  parent: SubjectState,
  now: Date,
  decisions = issueDecisions(state),
): string[] {
  const busy = namedByOpenPulls(state);
  const plan = parent.fields.plan_id;
  if (
    parent.fields.bundle !== true ||
    parent.state !== 'open' ||
    // The same parent conditions claimableIssues applies: a held, finished,
    // claimed or in-review bundle is a known state, not a stuck one.
    !openBacklogIssue(state, parent, decisions, false) ||
    liveClaim(parent, now, state) ||
    busy.has(`issue:${parent.id}`) ||
    (typeof plan === 'string' && busy.has(`task:${plan}`))
  )
    return [];
  return openBundleMembers(state, parent.id).flatMap((member) =>
    memberBlockers(state, member, busy, now).map(({ why }) => why),
  );
}

/** Why fresh dispatch skips an issue, as a cause code and in words. */
export interface StartProblem {
  cause: string;
  why: string;
  /**
   * Whether it stays until someone acts (a label to add, an issue to close, a
   * dependency that can no longer end), rather than a wait that ends by
   * itself or a hold the lead or the project chose.
   */
  lasting: boolean;
}

/** What `claimProblem` reads once per state, so a pass over every issue does not read it again for each. */
export interface ClaimReads {
  /** The names every open pull request some session owns holds (`namedByOpenPulls`). */
  busy: ReadonlySet<string>;
  decisions: ReturnType<typeof issueDecisions>;
}

export const claimReads = (state: FactoryState): ClaimReads => ({
  busy: namedByOpenPulls(state),
  decisions: issueDecisions(state),
});

/**
 * Why `claimableIssues` leaves an issue out: `known` when it is not an open
 * issue, or it is in a state a builder, the lead or the desk set (claimed,
 * named by an open pull request, held, blocked, deferred, a dependency wait
 * of a role `waits` does not let through), a cause otherwise,
 * and null when a builder can claim it. This is the one place those
 * conditions are written: dispatch filters on its null, and the status report
 * and the watch read its cause (issue 131).
 */
function claimStage(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
  reads: ClaimReads,
  waits: { role: string } | 'all' | undefined,
): StartProblem | 'known' | null {
  const { fields } = issue;
  const plan = fields.plan_id;
  const wait = waits === 'all' ? undefined : dependencyWait(issue);
  if (
    issue.kind !== 'issue' ||
    issue.state !== 'open' ||
    fields.blocked_label ||
    fields.desk_label_owned ||
    fields.deferred_label ||
    deskHoldReasons(issue, reads.decisions.get(issue.id)).length ||
    liveClaim(issue, now, state) ||
    reads.busy.has(`issue:${issue.id}`) ||
    (typeof plan === 'string' && reads.busy.has(`task:${plan}`)) ||
    // A wait holds its issue until its dependencies end, also after its
    // builder released it or its claim expired.
    (wait && wait.role !== (waits as { role: string } | undefined)?.role)
  )
    return 'known';
  const parent = holdingBundle(state, issue);
  if (parent)
    return parent.state === 'closed'
      ? // A bundle closed as completed still holds its open member, which
        // no builder is offered again and no bundle reports.
        {
          cause: 'bundle',
          why: `its bundle #${parent.id} closed as completed while it is still open`,
          lasting: settled(
            Date.parse(String(parent.fields.issue_closed_at ?? '')),
            now,
          ),
        }
      : // Dispatch starts the bundle as one; its own problems are the bundle's.
        {
          cause: 'bundle',
          why: `it is a member of bundle #${parent.id}, which starts as one`,
          lasting: false,
        };
  if (filedGoalTasks(issue)) return 'known';
  if (fields.backlog === false)
    // Left the backlog (now an epic, say) though a label remains: not a task.
    return {
      cause: 'backlog',
      why: 'it is off the backlog (an epic, or no task label left)',
      lasting: false,
    };
  // A landing that left it open comes first: closing it is the decision,
  // whatever its labels say.
  const landing = completingLanding(issue, state);
  if (landing)
    return {
      cause: 'done',
      why: `landed PR #${landing.pr} completes it, but it is still open`,
      lasting: settled(landing.at, now),
    };
  const task = typeof plan === 'string' ? state.subjects[`task:${plan}`] : null;
  if (task?.state === 'done')
    return {
      cause: 'done',
      why: `its plan task ${plan} counts as done, but it is still open`,
      lasting: settled(Date.parse(task.since ?? ''), now),
    };
  const role = fields.task_role;
  if (!isBuilderLabel(role) && fields.flaky !== true && fields.bug !== true) {
    // A goal without a builder label is the lead's to plan.
    if (fields.goal === true) return 'known';
    return typeof role === 'string'
      ? {
          cause: 'role',
          why: `its role label role:${role} names no builder seat`,
          // The lead's own and the other report-only roles are not for builders.
          lasting: !REPORT_ONLY_ROLES.has(role),
        }
      : {
          cause: 'no-role',
          why: 'it has no builder role label',
          lasting: true,
        };
  }
  const problems = bundleProblems(state, issue, reads.decisions);
  if (problems.length)
    return { cause: 'bundle', why: problems.join('; '), lasting: true };
  if (fields.bundle === true) {
    const blockers = openBundleMembers(state, issue.id).flatMap((member) =>
      memberBlockers(state, member, reads.busy, now),
    );
    if (blockers.length)
      return {
        cause: 'bundle',
        why: blockers.map(({ why }) => why).join('; '),
        lasting: blockers.some(({ lasting }) => lasting),
      };
  }
  return null;
}

/**
 * `waits`: whose dependency waits still let an issue through. By default none:
 * a wait holds its issue until its dependencies end, also after its builder
 * released it. `{ role }` lets the waiting role's explicit claim take its own
 * wait back (a same-role claim keeps the wait, so `wait clear` then works);
 * `'all'` lists every waiting issue, to say what holds it.
 */
function claimableIssues(
  state: FactoryState,
  now: Date,
  waits: { role: string } | 'all' | undefined = undefined,
): SubjectState[] {
  const reads = claimReads(state);
  return Object.values(state.subjects).filter(
    (subject) =>
      subject.kind === 'issue' &&
      claimStage(state, subject, now, reads, waits) === null,
  );
}

/** Whether the prerequisites `candidates` asks of a claimable issue are met: its plan dependencies are done and it waits for no issue. */
const prerequisitesMet = (subject: SubjectState, state: FactoryState) =>
  dependenciesDone(subject, state) && !waitingForIssues(subject).length;

/**
 * Why the prerequisites `candidates` asks are not met, or null when they are.
 * It lasts when one of them can no longer end by itself: a plan task the
 * state does not know, a plan task whose issues are all closed while the task
 * is not done (closed without a landing that names it), or an issue it waits
 * for that is closed but not completed.
 */
function prerequisiteProblem(
  state: FactoryState,
  issue: SubjectState,
): StartProblem | null {
  if (prerequisitesMet(issue, state)) return null;
  if (!dependenciesDone(issue, state)) {
    const needs = issue.fields.depends_on as unknown[];
    const ended = needs.flatMap((id) => {
      if (typeof id !== 'string') return [];
      const task = state.subjects[`task:${id}`];
      if (!task) return [`${id} is not in the plan`];
      if (task.state === 'done') return [];
      const issues = Object.values(state.subjects).filter(
        (one) => one.kind === 'issue' && one.fields.plan_id === id,
      );
      return issues.length && issues.every((one) => one.state === 'closed')
        ? [
            `${id} is not done and its issue ${issues.map((one) => `#${one.id}`).join(', ')} is closed`,
          ]
        : [];
    });
    return {
      cause: 'depends',
      why: ended.length
        ? `its plan dependencies cannot finish: ${ended.join('; ')}`
        : 'its plan dependencies are not done',
      lasting: ended.length > 0,
    };
  }
  // The collector drops an issue once it is closed as completed, so one it
  // still lists that the state has closed was closed some other way.
  const closed = waitingForIssues(issue).filter(
    (id) => state.subjects[`issue:${id}`]?.state === 'closed',
  );
  return {
    cause: 'waits',
    why: closed.length
      ? `${issueWait(issue)}, and ${closed.map((id) => `#${id}`).join(', ')} closed without completing`
      : issueWait(issue)!,
    lasting: closed.length > 0,
  };
}

/**
 * A main-red or train-priority issue: fresh dispatch starts it whatever its
 * wave (issue 505). A release-critical one still keeps to its wave, as a held
 * wave can be held for the release itself.
 */
export const priorityIssue = (fields: SubjectState['fields']) =>
  fields.main_red === true || fields.train_priority === true;

/**
 * Why no builder can claim an open issue that nobody works on (the same
 * conditions as `claimableIssues` and `candidates`, read from the one
 * `claimStage`): `known` when it is claimed, named by an open pull request,
 * held, blocked or deferred (a state a builder or the lead set), a cause
 * otherwise, and null when a builder can claim it.
 */
export function claimProblem(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
  reads: ClaimReads = claimReads(state),
): StartProblem | 'known' | null {
  return (
    claimStage(state, issue, now, reads, undefined) ??
    prerequisiteProblem(state, issue)
  );
}

/** `claimProblem` for a main-red or train-priority issue; `known` for any other. */
export function priorityClaimProblem(
  state: FactoryState,
  issue: SubjectState,
  now: Date,
): StartProblem | 'known' | null {
  return priorityIssue(issue.fields)
    ? claimProblem(state, issue, now)
    : 'known';
}

/**
 * The issues a builder can take now only because the pull request that names
 * them has no owner (`unownedPull`), each with those pull requests: taking one
 * means adopting the pull request, not opening another.
 */
export function unownedClaimable(
  state: FactoryState,
  now: Date,
): { issue: SubjectState; pulls: SubjectState[] }[] {
  return claimableIssues(state, now).flatMap((issue) => {
    // As `candidates` offers it: its prerequisites are done.
    if (!prerequisitesMet(issue, state)) return [];
    const pulls = unownedPullsOf(state, issue.id);
    return pulls.length ? [{ issue, pulls }] : [];
  });
}

/** Why no seat can ever start an issue: its role label (or a capability it needs) is served by no builder. */
export interface SeatProblem {
  issue: SubjectState;
  /** `retired`: the role is in the project's retired list; `no-seat`: no builder seat serves the role; `capability`: no builder slot has a capability the issue needs. */
  kind: 'retired' | 'no-seat' | 'capability';
  /** The role label or the capability name. */
  value: string;
}

/** What a seat problem says, in words for the status report. */
export const seatProblemText = ({ kind, value }: SeatProblem) =>
  kind === 'retired'
    ? `role:${value} is retired`
    : kind === 'no-seat'
      ? `no builder seat serves role:${value}`
      : `no builder slot has the ${value} capability`;

/** Whether some builder seat's slot has the capability. */
const capabilityServed = (name: string) =>
  TASK_PROJECT.capabilities.some(
    (capability) =>
      capability.name === name &&
      capability.slots.some((slot) =>
        BUILDER_SEATS.some((seat) => seat.role === slot),
      ),
  );

/**
 * The open backlog issues that no builder seat can start, whatever else is
 * going on: the role label names a retired role, or one no builder seat
 * serves (the lead's own and the other report-only roles excepted), or the
 * issue needs a capability no builder slot has. An issue anyone may take
 * (a bug or a flake), one that is held, blocked, claimed or finished is not
 * here: those are known states. A bundle member is its bundle's to report.
 */
export function seatProblems(state: FactoryState, now: Date): SeatProblem[] {
  const decisions = issueDecisions(state);
  const busy = namedByOpenPulls(state);
  return Object.values(state.subjects).flatMap<SeatProblem>((issue) => {
    if (
      issue.kind !== 'issue' ||
      !openBacklogIssue(state, issue, decisions, false) ||
      liveClaim(issue, now, state) ||
      busy.has(`issue:${issue.id}`) ||
      (typeof issue.fields.plan_id === 'string' &&
        busy.has(`task:${issue.fields.plan_id}`))
    )
      return [];
    const role = issue.fields.task_role;
    if (
      typeof role === 'string' &&
      !isBuilderLabel(role) &&
      !REPORT_ONLY_ROLES.has(role) &&
      issue.fields.flaky !== true &&
      issue.fields.bug !== true
    )
      return [
        {
          issue,
          kind: (RETIRED_ROLES as readonly string[]).includes(role)
            ? 'retired'
            : 'no-seat',
          value: role,
        },
      ];
    // A bundle needs what its open members need too (slotCanTake).
    const missing = [
      issue,
      ...(issue.fields.bundle === true
        ? openBundleMembers(state, issue.id)
        : []),
    ]
      .flatMap(({ fields }) =>
        Array.isArray(fields.required_capabilities)
          ? fields.required_capabilities
          : [],
      )
      .find(
        (name): name is string =>
          typeof name === 'string' && !capabilityServed(name),
      );
    return missing === undefined
      ? []
      : [{ issue, kind: 'capability', value: missing }];
  });
}

export function issueWait(subject: SubjectState): string | null {
  const waiting = waitingForIssues(subject);
  return subject.state === 'open' && waiting.length
    ? `issue ${subject.id} waits for ${waiting.map((id) => (id.includes('#') ? id : `#${id}`)).join(', ')}`
    : null;
}

export function issueWaits(state: FactoryState, now: Date): string[] {
  return claimableIssues(state, now, 'all').flatMap(
    (subject) => issueWait(subject) ?? dependencyWaitLine(subject) ?? [],
  );
}

/** A slot needs every capability required by the issue and its open bundle members. */
export function slotCanTake(
  state: FactoryState,
  issue: SubjectState,
  slot: string,
) {
  const unavailable = TASK_PROJECT.capabilities.filter(
    ({ slots }) => !slots.includes(seatOf(slot)),
  );
  if (!unavailable.length) return true;
  const canTake = ({ fields }: SubjectState) => {
    const required = fields.required_capabilities;
    return (
      !Array.isArray(required) ||
      unavailable.every(({ name }) => !required.includes(name))
    );
  };
  return (
    canTake(issue) &&
    (issue.fields.bundle !== true ||
      openBundleMembers(state, issue.id).every(canTake))
  );
}

/** A continuation may bypass the open-PR exclusion, but still needs eligible work. */
export function mayRenewIssue(
  state: FactoryState,
  issue: SubjectState,
  slot: string,
) {
  return (
    slotCanTake(state, issue, slot) &&
    openBacklogIssue(state, issue, issueDecisions(state)) &&
    dependenciesDone(issue, state) &&
    !issueWait(issue)
  );
}

/** Every issue this builder may take now, best first. The task runner uses this same order. */
export function candidates(
  state: FactoryState,
  role: string,
  now: Date,
  waveOrder: readonly string[] = TASK_PROJECT.waveOrder ?? [],
  /** An explicit `claim N`: the role may take back its own dependency wait. */
  explicit = false,
): SubjectState[] {
  const label = TASK_LABEL[role];
  if (!label) return [];
  const own = (subject: SubjectState) =>
    !issueUrgency(subject) && subject.fields.task_role === label;
  const waveRank = (wave: unknown) => {
    const index = typeof wave === 'string' ? waveOrder.indexOf(wave) : -1;
    return index < 0 ? waveOrder.length : index;
  };
  const rank = (subject: SubjectState) =>
    typeof subject.fields.rank === 'number' ? subject.fields.rank : 10;
  // A main-red or train-priority issue starts whatever its wave (issue 505),
  // so its wave does not order it behind one in a listed wave either.
  const ordered = (subject: SubjectState) =>
    priorityIssue(subject.fields) ? -1 : waveRank(subject.fields.wave);
  // Work under way that this slot should finish first: an urgent issue's, or
  // one of its own role; another role's ordinary one keeps its wave's place.
  const adopts = (subject: SubjectState) =>
    (priorityIssue(subject.fields) || subject.fields.task_role === label) &&
    hasUnownedPull(state, subject);
  const legacyWave = (subject: SubjectState) =>
    priorityIssue(subject.fields) ? 0 : WAVE(subject.fields.wave);
  return claimableIssues(state, now, explicit ? { role } : undefined)
    .filter(
      (subject) =>
        slotCanTake(state, subject, role) && prerequisitesMet(subject, state),
    )
    .sort(
      // The legacy tie-breaks still apply within each listed wave and across unlisted waves.
      (a, b) =>
        issueUrgency(b) - issueUrgency(a) ||
        rank(a) - rank(b) ||
        Number(Boolean(issueRecovery(state, b))) -
          Number(Boolean(issueRecovery(state, a))) ||
        // Work already under way: adopting the open pull request no session
        // owns comes before starting another issue afresh.
        Number(adopts(b)) - Number(adopts(a)) ||
        ordered(a) - ordered(b) ||
        Number(own(b)) - Number(own(a)) ||
        Number(Boolean(b.fields.flaky)) - Number(Boolean(a.fields.flaky)) ||
        Number(Boolean(b.fields.bug)) - Number(Boolean(a.fields.bug)) ||
        legacyWave(a) - legacyWave(b) ||
        SIZE.indexOf(String(a.fields.size)) -
          SIZE.indexOf(String(b.fields.size)) ||
        Number(a.id) - Number(b.id),
    );
}

/** The first issue a claimant already holds, or undefined. */
export function heldBy(state: FactoryState, by: string, now: Date) {
  return heldIssues(state, by, now)[0];
}

export function heldIssues(state: FactoryState, by: string, now: Date) {
  return Object.values(state.subjects).filter(
    (subject) =>
      subject.kind === 'issue' &&
      subject.state === 'open' &&
      subject.fields.claimed_by === by &&
      liveClaim(subject, now, state) === by,
  );
}

/** The same-repository heads a builder can push outside its workspace
 * branch. A lost builder resumes from that same head after PR adoption. */
export function claimedHeads(
  state: FactoryState,
  role: string,
  session: string,
  now: Date,
  issueId?: string,
) {
  const writer =
    role + ':' + session.replaceAll('-', '').slice(0, 8).toLowerCase();
  const issues = heldIssues(state, writer, now).filter(
    (issue) => !issueId || issue.id === issueId,
  );
  return new Set(
    Object.values(state.subjects).flatMap((pr) =>
      pr.kind === 'pr' &&
      pr.state !== 'closed' &&
      pr.state !== 'landed' &&
      (!pr.fields.owner || pr.fields.owner === session) &&
      (!pr.fields.owner_role || pr.fields.owner_role === role) &&
      pr.fields.foreign_head === false &&
      typeof pr.fields.branch === 'string' &&
      issues.some((issue) => namesIssue(pr, issue.id, issue.fields.plan_id))
        ? [pr.fields.branch]
        : [],
    ),
  );
}
