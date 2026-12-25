import { fixedIssueLines, issuesClosedBy } from '../train/fixed-issues.ts';
import {
  ADOPT_REQUEST_MS,
  CLAIM_TTL_MS,
  adoptableState,
  builderBranch,
  candidates,
  liveClaim,
  namedBy,
  namesIssue,
  unownedPull,
  unownedPullsOf,
} from './claims.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { blockFacts, refsOf } from './collectors/github.ts';
import type { Paths } from './log.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { readRosterWithTasks } from './product.ts';
import { readOwnerMarkers, withOwnerMarkers } from './pr-owner-markers.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  namesTeam,
  ownerProjectOf,
  PRODUCT,
  PROJECT,
} from './project.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';
import { stamp } from './schema.ts';
import { rosterPath } from './seat-state.ts';
import { recipientProblem } from './send.ts';
import { recordBatch } from './state.ts';
import { isHeldPull, pullHeldByDecision } from './task-idle.ts';
import {
  handoffRefs,
  type SlotSession,
  slotIssues,
  writer,
} from './task-runner.ts';
import {
  handoffBranch,
  readRecovery,
  sessionGone,
} from './pr-recovery-state.ts';
import { hasParent } from './session-caps.ts';
import { projectScope, type ListingScope } from './session-listing.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import { seatOf } from './builders.ts';

interface Pull {
  number?: number;
  state?: string;
  body?: string | null;
  labels?: { name?: string }[];
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string };
}

interface Session extends SlotSession {
  status: string;
}

interface Deps {
  paths: Paths;
  now: () => Date;
  run: Runner;
  by: string;
  actor: string;
  pr: string;
  /** The pull request is the factory repository's (`factory-pr:N`), not the product's. */
  factory?: boolean;
  to?: string;
  /** The lead's other way to name the target: a roster session's ID or its first eight or more characters. */
  session?: string;
  /** Recycle may transfer only the PR still marked for the predecessor it archived. */
  expectedOwner?: string;
  /** A claim recycle already handed over, which must still belong to the successor. */
  expectedClaim?: string;
  out: (message: string) => void;
  err: (message: string) => void;
}

/**
 * Whether the factory repository's pull requests name the product's issues.
 * The collector never folds them in, so only GitHub shows one that names an
 * issue: `claim`, `next` and the task runner's fresh start read them (issue
 * 4987).
 */
export function factoryNamesIssues(): boolean {
  return FACTORY.landing?.issueRepo === PRODUCT.repo;
}

/**
 * The product issues a factory pull request names: its branch
 * (`<role>/issue-N-...`), a `Refs:`, `Fixes:` or `Part of` line that gives the
 * issue as `issue N`, `<repository>#N` or `<owner>/<repository>#N`, and the
 * project's own landing line. A factory repository has no task issues of its
 * own, so a bare `issue N` is the product's.
 */
export function factoryPullIssues(
  body: string,
  branch?: string,
  qualifiedOnly = false,
): string[] {
  const landing = FACTORY.landing;
  if (!landing || !factoryNamesIssues()) return [];
  const found = new Set<string>();
  const branchIssue = /(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(
    branch ?? '',
  )?.[1];
  if (!qualifiedOnly) {
    if (branchIssue) found.add(branchIssue);
    for (const issue of fixedIssueLines(body, landing.fixLine))
      found.add(String(issue));
  }
  for (const issue of handoffRefs(body, landing.issueRepo)) found.add(issue);
  // The configured repository can contain dots, the only regexp metacharacter
  // allowed in a GitHub owner/repository name.
  const qualified = landing.issueRepo.replaceAll('.', '\\.');
  const name = qualified.split('/').at(-1);
  const line = new RegExp(
    `^ {0,3}(?:(?:Refs?|Fixes):[ \\t]*|(?:No-task:[ \\t]*)?Part of[ \\t]+)(?:(?:${qualified}|${name})(?:#|[ \\t]+issue[ \\t]+#?)${qualifiedOnly ? '' : '|issue[ \\t]+#?'})([1-9]\\d{0,6})(?=$|[ \\t.,(:])`,
    'i',
  );
  for (const issue of fixedIssueLines(body, line)) found.add(String(issue));
  return [...found].sort();
}

/**
 * Whether `claim` checks the issue against GitHub's open pull requests
 * (`openPullNames`) before it takes it, and so whether the task runner's
 * fresh start does too (issue 47): while the factory's pull requests name the
 * product's issues, which the collected state never shows; or when the
 * collected state gives a reason, an earlier claim or an open pull request no
 * session owns, whose marker may have come since.
 */
export function claimReadsOpenPulls(
  state: FactoryState,
  issue: Pick<SubjectState, 'id' | 'fields'>,
): boolean {
  return (
    factoryNamesIssues() ||
    typeof issue.fields.claimed_by === 'string' ||
    unownedPullsOf(state, issue.id).length > 0
  );
}

/** An open pull request as GitHub lists it, for `openPullNames`. */
export interface NamingPull {
  repo: string;
  body: string;
  branch: string;
  /** The branch it merges into. */
  base: string;
  /** Its head is a fork's. */
  foreignHead: boolean;
}

/** Whether a pull request body's `factory-owner-project` line names another project. */
export const anotherProjects = (body: string): boolean => {
  const project = ownerProjectOf(body);
  return project !== null && !namesTeam(project, PROJECT.team);
};

/**
 * The issues (`issue:N`) and plan tasks (`task:ID`) an open pull request of
 * the product repository names: its `Refs:`, `Fixes:` or `Part of` lines, its
 * branch (not a fork's), its proof block's criteria, and the issues it closes
 * into the product's base (`Closes #N`).
 */
export function productPullNames(pull: NamingPull): Set<string> {
  if (pull.repo !== PRODUCT.repo) return new Set();
  const names = namedBy({
    fields: {
      ...blockFacts(pull.body),
      refs: refsOf(pull.body, pull.foreignHead ? undefined : pull.branch),
    },
  });
  if (pull.base === PRODUCT.base)
    for (const id of issuesClosedBy(pull.body, PRODUCT.repo))
      names.add(`issue:${id}`);
  return names;
}

/**
 * The product issues (`issue:N`) an open pull request of the factory
 * repository names (`factoryPullIssues`), while the factory's pull requests
 * name them: one into the factory's base from its own repository, whose body
 * names no other project (another project's names that project's issues).
 */
export function factoryPullNames(pull: NamingPull): Set<string> {
  if (
    pull.repo !== FACTORY.repo ||
    pull.foreignHead ||
    pull.base !== FACTORY.base ||
    anotherProjects(pull.body)
  )
    return new Set();
  return new Set(
    factoryPullIssues(pull.body, pull.branch).map((id) => `issue:${id}`),
  );
}

/**
 * Whether an open pull request holds the issue: the one rule `claim`, `next`
 * and the task runner's fresh start read GitHub by (issue 47), so a start
 * never goes to an issue its claim would refuse. Either side may name it in a
 * repository that is both the product's and the factory's.
 */
export function openPullNames(
  pull: NamingPull,
  issue: Pick<SubjectState, 'id' | 'fields'>,
  side: 'product' | 'factory' | 'either' = 'either',
): boolean {
  const named = (names: Set<string>) =>
    names.has(`issue:${issue.id}`) ||
    (typeof issue.fields.plan_id === 'string' &&
      names.has(`task:${issue.fields.plan_id}`));
  return (
    (side !== 'factory' && named(productPullNames(pull))) ||
    (side !== 'product' && named(factoryPullNames(pull)))
  );
}

function readJson(result: ReturnType<Runner>): unknown {
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/** Every session Paseo lists (closed ones included; archived ones are not listed), or null when the list cannot be read. */
export function listedSessions(
  run: Runner,
  scope: ListingScope = projectScope(),
  runtime?: AgentRuntime,
): Session[] | null {
  // With this team's sessions in the installation's worktrees that only the
  // global listing shows (a late start; session-listing.ts).
  let listed: unknown;
  try {
    listed = runtimeFor(run, { runtime, job: 'tasks' }).list({
      lateStarts: scope,
      timeoutMs: 5_000,
    });
  } catch {
    return null;
  }
  if (
    !Array.isArray(listed) ||
    !listed.every(
      (session) =>
        typeof session?.id === 'string' &&
        UUID.test(session.id) &&
        typeof session.status === 'string' &&
        session.status.length > 0 &&
        (session.labels === undefined ||
          (session.labels !== null &&
            typeof session.labels === 'object' &&
            !Array.isArray(session.labels))),
    )
  )
    return null;
  return listed as Session[];
}

export function adoptPull(deps: Deps): number {
  const { paths, now, run, actor, by, pr, to, session } = deps;
  const repository = deps.factory ? FACTORY : PRODUCT;
  const subject = `${deps.factory ? 'factory-pr' : 'pr'}:${pr}`;
  const refuse = (reason: string) => {
    deps.err(`refused: ${reason}`);
    return 1;
  };
  const [role] = by.split(':');
  const isLead = role === 'lead';
  if (to !== undefined && session !== undefined)
    return refuse('use --to or --for, not both');
  // The seat is resolved inside the lock from the one roster read, so what
  // `--for` names is what the claims and the markers go to (G6).
  const forSession = session !== undefined;
  if (
    ((to !== undefined || forSession) && !isLead) ||
    (forSession && !/^[0-9a-f][0-9a-f-]{7,35}$/.test(session)) ||
    (!forSession &&
      !BUILDER_SEATS.some((candidate) => candidate.role === (to ?? role)))
  )
    return refuse(
      'use adopt as the builder, or as the lead with --to <builder-role> or --for <session>',
    );

  const path = `repos/${repository.repo}/pulls/${pr}`;
  const timeout = { timeoutMs: 5_000 };
  const readPull = () =>
    readJson(run('gh', ['api', path], timeout)) as Pull | null;
  const validPull = (pull: Pull | null): pull is Pull & { body: string } =>
    pull?.number === Number(pr) &&
    pull.state === 'open' &&
    typeof pull.body === 'string' &&
    pull.head?.repo?.full_name === repository.repo &&
    typeof pull.head.ref === 'string' &&
    (deps.factory
      ? pull.base?.ref === FACTORY.base
      : !productQueueEngine().isDraft({ branch: pull.head.ref }));

  let message = '';
  /**
   * The lead's `--to <slot>` for a slot with no live session: the pull
   * request must be nobody's builder work (no owner marker, or an owner
   * session that is gone, as the collector last saw it) and every open issue
   * it names unclaimed. Each gets the lead's request, which the task runner
   * honours on its next start of that slot (claims.ts `adoptRequest`), under
   * the usual session caps and routing; the started session adopts it.
   */
  const requestStart = (
    state: FactoryState,
    slot: string,
    read: { pull: Pull | null; listed: Session[] | null } | undefined,
  ) => {
    if (deps.factory)
      return {
        refuse: `${subject}: the factory repository's pull requests are adopted by a live session; start one with crewmill seat, then adopt with --to`,
      };
    const pull = read ? read.pull : readPull();
    if (!validPull(pull))
      return {
        refuse: `${subject} is not an open pull request from the product repository`,
      };
    const {
      owner,
      malformed,
      project: ownerProject,
    } = readOwnerMarkers(pull.body);
    if (malformed) return { refuse: `${subject} has a malformed owner marker` };
    if (ownerProject !== undefined && !namesTeam(ownerProject, PROJECT.team))
      return { refuse: `${subject} belongs to another project` };
    const listed = read ? read.listed : listedSessions(run);
    if (!listed)
      return {
        refuse:
          'could not verify Paseo sessions; run crewmill-task outside the sandbox',
      };
    const live = listed.filter(({ status }) => !sessionGone(status));
    if (owner && live.some(({ id }) => id === owner))
      return {
        refuse: `${subject} still has a live owner session (${owner.slice(0, 8)})`,
      };
    // A seat's second slot starts only beside its first one's session.
    if (
      seatOf(slot) !== slot &&
      !live.some(
        ({ labels }) =>
          labels?.role === seatOf(slot) && labels?.team === PROJECT.team,
      )
    )
      return {
        refuse: `${slot} starts only beside a live ${seatOf(slot)} session, which there is not; name ${seatOf(slot)} or another free slot`,
      };
    const collected = state.subjects[subject];
    if (
      !collected ||
      !unownedPull(collected) ||
      !Array.isArray(pull.labels) ||
      isHeldPull(repository.repo, pull.labels)
    )
      return {
        refuse: `${subject} is not open builder work that no session owns, as the factory last collected it`,
      };
    const issues = Object.values(state.subjects).filter(
      (issue) =>
        issue.kind === 'issue' &&
        issue.state === 'open' &&
        namesIssue(collected, issue.id, issue.fields.plan_id),
    );
    if (!issues.length)
      return { refuse: `${subject} names no open issue to start` };
    const at = now();
    const held = issues.find((issue) => liveClaim(issue, at, state));
    if (held)
      return {
        refuse: `issue:${held.id} is claimed by ${liveClaim(held, at, state)}`,
      };
    if (
      pullHeldByDecision(
        repository.repo,
        Number(pr),
        new Set(issues.map(({ id }) => id)),
        state,
      )
    )
      return { refuse: `${subject} is held by a recorded decision` };
    // The slot must be able to start each issue (its capabilities, holds,
    // waits): a request it cannot honour would only keep it from the others.
    const offered = new Set(candidates(state, slot, at).map(({ id }) => id));
    const unoffered = issues.find(({ id }) => !offered.has(id));
    if (unoffered)
      return {
        refuse: `${slot} cannot start issue:${unoffered.id} now (a hold, a wait, a plan dependency or a capability it lacks)`,
      };
    // `slotIssues` adds the start waves and a main-health pause to the
    // claim gates: the request then waits for them, and says so.
    const startable = new Set(slotIssues(state, slot, at).map(({ id }) => id));
    const waiting = issues.some(({ id }) => !startable.has(id));
    message = `${subject}: ${slot} has no live session: the task runner starts it on ${issues.map(({ id }) => `issue:${id}`).join(', ')} to adopt ${subject}, within the session caps (the request stands for ${ADOPT_REQUEST_MS / 3_600_000} h)${waiting ? '; fresh starts are held now (a start pause or the start waves), so it starts only once they allow it' : ''}`;
    return {
      drafts: issues.map(
        ({ id }) =>
          ({
            by,
            op: 'set',
            subject: `issue:${id}`,
            fields: {
              adopt_request: { pr: Number(pr), slot, at: stamp(at) },
            },
          }) as const,
      ),
    };
  };
  const result = recordBatch(
    paths,
    (state) => {
      const read = readRosterWithTasks(rosterPath(paths.root));
      const roster = read?.roster;
      const seat = forSession
        ? BUILDER_SEATS.find(({ key }) => roster?.[key]?.startsWith(session))
        : BUILDER_SEATS.find((one) => one.role === (to ?? role));
      if (!seat)
        return {
          refuse: forSession
            ? `no builder seat in the roster has the session ${session}`
            : 'adoption requires the current roster session',
        };
      if (
        forSession &&
        BUILDER_SEATS.filter(({ key }) => roster?.[key]?.startsWith(session))
          .length > 1
      )
        return {
          refuse: `the session ${session} matches more than one roster seat`,
        };
      const recipient = roster?.[seat.key];
      // The lead names a slot with no live session: the task runner starts
      // one there on the issue, which then adopts the pull request.
      const leadToFreeSlot =
        isLead && !forSession && !!roster?.lead && actor === roster.lead;
      if (leadToFreeSlot && (!recipient || !UUID.test(recipient)))
        return requestStart(state, seat.role, undefined);
      if (
        !recipient ||
        !UUID.test(recipient) ||
        actor !== (isLead ? roster?.lead : recipient)
      )
        return { refuse: 'adoption requires the current roster session' };

      const pull = readPull();
      if (!validPull(pull))
        return {
          refuse: `${subject} is not an open pull request from the ${deps.factory ? 'factory' : 'product'} repository`,
        };
      const {
        owner,
        role: ownerRole,
        project: ownerProject,
        malformed,
      } = readOwnerMarkers(pull.body);
      if (
        deps.expectedOwner !== undefined &&
        (owner !== deps.expectedOwner ||
          !builderBranch(pull.head?.ref) ||
          !Array.isArray(pull.labels) ||
          isHeldPull(repository.repo, pull.labels) ||
          (!deps.factory &&
            state.subjects[subject] &&
            !adoptableState(state.subjects[subject])))
      )
        return {
          refuse: `${subject} changed ownership or is no longer open builder work`,
        };
      // A marker that is missing is written below. One that is there but is not
      // a session ID or a builder role is somebody's edit: refuse it.
      // The lead's role marker passes here only for a recorded hand-off,
      // checked once the recoveries are read below.
      if (
        malformed ||
        (ownerRole !== undefined &&
          ownerRole !== 'lead' &&
          !BUILDER_SEATS.some(({ role }) => role === ownerRole))
      )
        return {
          refuse: `${subject} needs a valid builder owner, role and project marker`,
        };
      // Another project's pull request is never this project's to take, even
      // on a branch of a role both projects have (issue 342).
      if (ownerProject !== undefined && !namesTeam(ownerProject, PROJECT.team))
        return { refuse: `${subject} belongs to another project` };

      // A factory pull request names the product's issues; it
      // has no plan criteria, and the collector holds no subject for it.
      const refs = deps.factory
        ? new Set(
            factoryPullIssues(pull.body, pull.head?.ref).map(
              (id) => `issue:${id}`,
            ),
          )
        : productPullNames({
            repo: PRODUCT.repo,
            body: pull.body,
            branch: pull.head?.ref ?? '',
            base: pull.base?.ref ?? '',
            foreignHead: false,
          });
      const issues = Object.values(state.subjects).filter(
        (issue) =>
          issue.kind === 'issue' &&
          issue.state === 'open' &&
          (refs.has(`issue:${issue.id}`) ||
            refs.has(`task:${String(issue.fields.plan_id)}`)),
      );
      const recoveries = issues.flatMap((issue) => {
        const recovery = readRecovery(issue.fields.pr_recovery);
        return recovery?.repo === repository.repo &&
          recovery.number === Number(pr)
          ? [recovery]
          : [];
      });
      const assigned = read?.tasks[seat.key];
      const assignedRecovery = readRecovery(
        state.subjects[`issue:${assigned}`]?.fields.pr_recovery,
      );
      if (
        !isLead &&
        assignedRecovery?.repo === repository.repo &&
        assignedRecovery.number === Number(pr) &&
        !issues.some(({ id }) => id === assigned)
      )
        return {
          refuse: `${subject} no longer names the assigned recovery issue`,
        };
      const recovering =
        !isLead && owner !== recipient && recoveries.length > 0;
      // A hand-off (issue 505, item 3): every recovery recorded for this
      // pull request is the factory's hand-off of this exact head from this
      // exact owner, which for a lead marker is the roster's lead.
      const handingOff =
        recovering &&
        recoveries.every(
          (recovery) =>
            recovery.handoff === true &&
            recovery.head === pull.head?.sha &&
            recovery.owner === (owner ?? null),
        ) &&
        (ownerRole !== 'lead' || (!!owner && owner === roster?.lead));
      // The recorded owner may still be live only for the lead's own pull
      // request, or for a builder's whose deadline passed (a takeover by the
      // pull request mover): the deadline was its consent.
      const ownerMayBeLive =
        handingOff &&
        (ownerRole === 'lead' ||
          recoveries.every((recovery) => recovery.takeover === true));
      if (ownerRole === 'lead' && !handingOff)
        return {
          refuse: `${subject} needs a valid builder owner, role and project marker`,
        };
      if (
        recovering &&
        (!(
          builderBranch(pull.head?.ref) ||
          (handingOff && handoffBranch(pull.head?.ref))
        ) ||
          !Array.isArray(pull.labels) ||
          isHeldPull(repository.repo, pull.labels) ||
          recoveries.some(
            (recovery) =>
              recovery.head !== pull.head?.sha ||
              (owner !== undefined && owner !== recovery.owner),
          ) ||
          (!deps.factory &&
            (!state.subjects[subject] ||
              !adoptableState(state.subjects[subject]!))))
      )
        return {
          refuse: `${subject} changed or is held since recovery was recorded`,
        };
      if (
        (deps.expectedOwner !== undefined || recovering) &&
        pullHeldByDecision(
          repository.repo,
          Number(pr),
          new Set([
            ...[...refs]
              .filter((ref) => ref.startsWith('issue:'))
              .map((ref) => ref.slice(6)),
            ...issues.map(({ id }) => id),
          ]),
          state,
        )
      )
        return { refuse: `${subject} is held by a recorded decision` };
      // A builder may take a pull request of another slot, or one with no
      // owner marker, when the pull request is of its own slot (its branch) or
      // names the task the roster gives its session (three pull
      // requests each once needed the lead to edit the body by hand).
      // A pull request with no session marker is nobody's, whatever slot its
      // branch names: the builder that holds the live claim on an issue it
      // names may take it over.
      if (!isLead && ownerRole !== seat.role) {
        const task = read?.tasks[seat.key];
        const holder = writer(seat.role, recipient);
        // Only a builder's open work: never the lead's pull request, a
        // train's, one in the queue or on hold (G6).
        const collected = deps.factory ? undefined : state.subjects[subject];
        const builderWork =
          builderBranch(pull.head?.ref) &&
          !isHeldPull(repository.repo, pull.labels);
        const takeable =
          builderWork && (collected === undefined || adoptableState(collected));
        // The builder already holds another issue: it finishes that first.
        const otherHeld = Object.values(state.subjects).some(
          (subject) =>
            subject.kind === 'issue' &&
            subject.state === 'open' &&
            !issues.some(({ id }) => id === subject.id) &&
            liveClaim(subject, now(), state) === holder,
        );
        // Nobody's pull request for an open issue of this builder's own role:
        // adopting it claims every issue it names, so each must be one
        // `claim` would give this builder now (no hold, block, decision,
        // dependency wait, missing capability, or other session's pull
        // request), and the builder must hold nothing else. An urgent one once
        // waited hours because no builder could pick it up.
        const ownRoleOrphan = () => {
          if (
            owner !== undefined ||
            !takeable ||
            otherHeld ||
            !issues.some((issue) => issue.fields.task_role === seat.label)
          )
            return false;
          const offered = new Set(
            candidates(state, seat.role, now()).map(({ id }) => id),
          );
          return (
            issues.every(({ id }) => offered.has(id)) &&
            !pullHeldByDecision(
              repository.repo,
              Number(pr),
              new Set(issues.map(({ id }) => id)),
              state,
            )
          );
        };
        // A builder's own slot branch is its own work, held or not; the roster
        // task and the live claim name an issue, which the lead's pull request
        // or one on hold can name as well (G6).
        const entitled =
          pull.head?.ref?.startsWith(`${seat.role}/`) ||
          (builderWork &&
            task !== undefined &&
            issues.some(({ id }) => id === task)) ||
          (owner === undefined &&
            takeable &&
            issues.some(
              (issue) => liveClaim(issue, now(), state) === holder,
            )) ||
          // Nobody's pull request for an issue of this builder's own role
          // that nobody holds: adopting it claims the issue, so the builder
          // need not claim first (an urgent one once waited hours because no
          // builder could pick it up).
          ownRoleOrphan() ||
          // The factory handed this pull request to the seat for its task.
          (handingOff &&
            task !== undefined &&
            issues.some(({ id }) => id === task));
        if (!entitled)
          return {
            refuse: ownerRole
              ? `${subject} belongs to ${ownerRole}`
              : `${subject} has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
          };
      }

      const listed = listedSessions(run);
      if (!listed)
        return {
          refuse:
            'could not verify Paseo sessions; run crewmill-task outside the sandbox',
        };
      const live = listed.filter(({ status }) => !sessionGone(status));
      if (
        deps.expectedOwner !== undefined &&
        listed.some(({ id }) => id === deps.expectedOwner)
      )
        return { refuse: `${subject} predecessor is still listed by Paseo` };
      const recipientSession = live.find(({ id }) => id === recipient);
      const actorSession = live.find(({ id }) => id === actor);
      if (leadToFreeSlot && actorSession && !recipientSession)
        return requestStart(state, seat.role, { pull, listed });
      if (
        !actorSession ||
        !recipientSession ||
        hasParent(actorSession.labels) ||
        hasParent(recipientSession.labels) ||
        recipientProblem(live, recipient, seat.key)
      )
        return {
          refuse: 'adoption needs a live top-level builder of the target role',
        };
      if (
        owner &&
        owner !== recipient &&
        !ownerMayBeLive &&
        live.some(({ id }) => id === owner)
      )
        return {
          refuse: `${subject} still has a live owner session (${owner.slice(0, 8)})`,
        };

      const target = writer(seat.role, recipient);
      const predecessor = deps.expectedOwner;
      const predecessorWriter =
        predecessor &&
        !listed.some(({ id }) => id.startsWith(predecessor.slice(0, 8)))
          ? writer(seat.role, predecessor)
          : undefined;
      const at = now();
      if (
        deps.expectedClaim !== undefined &&
        (state.subjects[deps.expectedClaim]?.state !== 'open' ||
          liveClaim(state.subjects[deps.expectedClaim], at, state) !== target)
      )
        return {
          refuse: 'the transferred claim no longer belongs to the successor',
        };
      for (const issue of issues) {
        const claimant = liveClaim(issue, at, state);
        const recovery = readRecovery(issue.fields.pr_recovery);
        if (
          recovery?.repo === repository.repo &&
          recovery.number === Number(pr) &&
          recovery.owner &&
          recovery.owner !== recipient &&
          !recovery.handoff &&
          live.some(({ id }) => id === recovery.owner)
        )
          return { refuse: `${subject} recovered owner session is live again` };
        const recoveredClaim =
          recovery?.repo === repository.repo &&
          recovery.number === Number(pr) &&
          typeof issue.fields.claimed_by === 'string'
            ? issue.fields.claimed_by
            : undefined;
        if (
          (recoveredClaim &&
            recoveredClaim !== target &&
            live.some(({ id }) =>
              id.startsWith(recoveredClaim.split(':')[1]!),
            )) ||
          (claimant &&
            claimant !== target &&
            claimant !== predecessorWriter &&
            (deps.expectedOwner !== undefined ||
              live.some(({ id }) => claimant.split(':')[1] === id.slice(0, 8))))
        )
          return {
            refuse: `issue:${issue.id} is still claimed by ${claimant ?? recoveredClaim}`,
          };
      }

      const until = stamp(new Date(at.getTime() + CLAIM_TTL_MS));
      // Recycle alone decides which claim to hand over, including quiet retry.
      // Automatic revival only transfers the exact predecessor's PR markers.
      const toClaim = deps.expectedOwner === undefined ? issues : [];
      const body = withOwnerMarkers(
        pull.body,
        recipient,
        seat.role,
        PROJECT.team,
      );
      const stamped = readOwnerMarkers(body);
      if (
        stamped.malformed ||
        stamped.owner !== recipient ||
        stamped.role !== seat.role ||
        !namesTeam(stamped.project, PROJECT.team)
      )
        return {
          refuse: `could not write the owner markers into ${subject} in the project's marker format`,
        };
      message =
        `${subject}: owner ${target}` +
        (toClaim.length
          ? `; claimed until ${until}: ${toClaim.map(({ id }) => `issue:${id}`).join(', ')}`
          : '');
      return {
        drafts: [
          ...toClaim.map(
            ({ id }) =>
              ({
                by,
                op: 'set',
                subject: `issue:${id}`,
                fields: {
                  claimed_by: target,
                  claimed_at: stamp(at),
                  claim_until: until,
                },
              }) as const,
          ),
          ...issues.flatMap((issue) => {
            const recovery = readRecovery(issue.fields.pr_recovery);
            return recovery?.repo === repository.repo &&
              recovery.number === Number(pr)
              ? [
                  {
                    by: 'collector:recycle',
                    op: 'set' as const,
                    subject: `issue:${issue.id}`,
                    fields: { pr_recovery: null },
                  },
                ]
              : [];
          }),
          ...(!deps.factory && state.subjects[subject]?.fields.pr_recovery
            ? [
                {
                  by: 'collector:recycle',
                  op: 'set' as const,
                  subject,
                  fields: { pr_recovery: null },
                },
              ]
            : []),
        ],
        beforeWrite: () => {
          if (body === pull.body) return;
          if (deps.expectedOwner !== undefined || recovering) {
            const fresh = readPull();
            if (
              !validPull(fresh) ||
              fresh.body !== pull.body ||
              fresh.head?.ref !== pull.head?.ref ||
              (recovering && fresh.head?.sha !== pull.head?.sha) ||
              fresh.base?.ref !== pull.base?.ref ||
              !Array.isArray(fresh.labels) ||
              isHeldPull(repository.repo, fresh.labels)
            )
              return `${subject} changed during ${recovering ? 'recovery' : 'revival'}`;
            if (
              readRosterWithTasks(rosterPath(paths.root))?.roster[seat.key] !==
                recipient ||
              (deps.expectedClaim !== undefined &&
                liveClaim(state.subjects[deps.expectedClaim], now(), state) !==
                  target)
            )
              return `${subject} successor changed during ${recovering ? 'recovery' : 'revival'}`;
            if (recovering) {
              const sessions = listedSessions(run);
              const active = sessions?.filter(
                ({ status }) => !sessionGone(status),
              );
              if (
                !active ||
                recipientProblem(active, recipient, seat.key) ||
                active.some(
                  ({ id }) =>
                    id !== recipient &&
                    (((id === owner ||
                      recoveries.some((recovery) => recovery.owner === id)) &&
                      !ownerMayBeLive) ||
                      issues.some(
                        (issue) =>
                          typeof issue.fields.claimed_by === 'string' &&
                          id.startsWith(issue.fields.claimed_by.split(':')[1]!),
                      )),
                )
              )
                return `${subject} owner or claim holder changed during recovery`;
            }
          }
          const updated = readJson(
            run('gh', ['api', '--method', 'PATCH', path, '--input', '-'], {
              ...timeout,
              input: JSON.stringify({ body }),
            }),
          ) as Pull | null;
          // A timeout can occur after GitHub applied the edit. Verify before
          // writing claims. If confirmation fails, rerunning can finish the claims.
          const confirmed =
            validPull(updated) && updated.body === body ? updated : readPull();
          if (!validPull(confirmed) || confirmed.body !== body)
            return `GitHub did not confirm the owner change on ${subject}`;
        },
      };
    },
    { now },
  );
  if (!result.written) return refuse(result.reason);
  deps.out(message);
  return 0;
}
