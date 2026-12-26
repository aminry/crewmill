import { BUILDER_SEATS } from '../builders.ts';
import { adoptableState, heldByLabel, liveClaim } from '../claims.ts';
import type { Context } from '../collect.ts';
import type { FactoryState } from '../fold.ts';
import { readRoster } from '../product.ts';
import { namesTeam, PRODUCT, TASK_PROJECT } from '../project.ts';
import { productQueueEngine } from '../merge-queue/index.ts';
import {
  type OwnerSession,
  ownerSessions,
  readOwnerMarkers,
  readOwnerPull,
  withOwnerMarkers,
  writeOwnerBody,
} from '../pr-owner-markers.ts';
import { rosterPath } from '../seat-state.ts';
import { hasParent } from '../session-caps.ts';
import { recordBatch } from '../state.ts';
import { writer } from '../task-runner.ts';
import type { ListedPull } from '../github-reads.ts';

type Sessions = readonly OwnerSession[];
type MarkerProblem =
  'missing markers' | 'invalid markers' | 'repair unconfirmed';

function claimant(
  context: Context,
  state: FactoryState,
  pull: ListedPull,
  sessions: Sessions,
  linkedIssues: readonly string[],
  now = context.now,
) {
  const match = /^([a-z][a-z0-9-]*)\/issue-([1-9]\d{0,6})-.+$/.exec(
    pull.headRefName,
  );
  if (!match) return;
  const [, role, issue] = match;
  if (!linkedIssues.includes(`issue:${issue}`)) return;
  const seat = BUILDER_SEATS.find((candidate) => candidate.role === role);
  if (!seat) return;
  const id = readRoster(rosterPath(context.paths.root))?.[seat.key];
  const session = sessions.find((one) => one.id === id);
  const task = state.subjects[`issue:${issue}`];
  if (
    !session ||
    session.archivedAt !== null ||
    session.labels?.team !== TASK_PROJECT.team ||
    session.labels.role !== seat.role ||
    hasParent(session.labels) ||
    sessions.some(
      (other) =>
        other.id !== session.id &&
        other.id.startsWith(session.id.slice(0, 8)) &&
        other.labels?.team === TASK_PROJECT.team &&
        other.labels.role === seat.role,
    ) ||
    task?.state !== 'open' ||
    liveClaim(task, now, state) !== writer(seat.role, session.id)
  )
    return;
  return { id: session.id, role: seat.role, issue };
}

/** Reconcile ownership without changing any notice recipient or claim. */
export function repairOwnerMarkers(
  context: Context,
  pulls: readonly ListedPull[],
  linkedIssuesOf: (body: string) => readonly string[],
) {
  const problems = new Map<number, MarkerProblem | null>();
  if (context.env.FACTORY_REPAIR_PR_OWNERS !== '1') return problems;
  // Another project's pull request is not this project's to repair (issue 342).
  const builders = pulls.filter(
    (pull) =>
      !pull.foreignHead &&
      ((project) =>
        project === undefined || namesTeam(project, TASK_PROJECT.team))(
        readOwnerMarkers(pull.body).project,
      ) &&
      !productQueueEngine().isDraft({ branch: pull.headRefName }) &&
      BUILDER_SEATS.some(({ role }) => pull.headRefName.startsWith(`${role}/`)),
  );
  if (!builders.length) return problems;
  const sessions = ownerSessions(context.run);
  const live = sessions.live();
  if (!live) return problems;

  for (const pull of builders) {
    const { owner, role, project, malformed } = readOwnerMarkers(pull.body);
    const known = owner ? sessions.find(owner) : undefined;
    // An unreadable archive leaves this pull request unjudged.
    if (known === null) continue;
    // A body from before the project line whose session another project's
    // team carries is that project's (issue 342).
    if (
      project === undefined &&
      known?.labels?.team !== undefined &&
      known.labels.team !== TASK_PROJECT.team
    )
      continue;
    const linkedIssues = linkedIssuesOf(pull.body);
    const targetIn = (listed: Sessions) =>
      claimant(context, context.state, pull, listed, linkedIssues);
    const liveOwner =
      !malformed &&
      known &&
      known.archivedAt === null &&
      known.labels?.team === TASK_PROJECT.team &&
      role === known.labels.role &&
      !hasParent(known.labels) &&
      BUILDER_SEATS.some((seat) => seat.role === role);
    // A live owner is settled on the live listing (issue 140) unless that
    // names another claimant, which an archived session sharing the
    // claimant's id prefix can still rule out.
    const liveTarget = liveOwner ? targetIn(live) : undefined;
    const all =
      liveOwner && (!liveTarget || liveTarget.id === owner)
        ? undefined
        : sessions.all();
    if (all === null) continue;
    const target = all ? targetIn(all) : liveTarget;
    if (liveOwner && (!target || target.id === owner)) {
      problems.set(pull.number, null);
      continue;
    }
    problems.set(
      pull.number,
      malformed || owner ? 'invalid markers' : 'missing markers',
    );
    if (
      malformed ||
      !target ||
      (role && role !== target.role) ||
      (owner &&
        owner !== target.id &&
        (known || owner.slice(0, 8) !== target.id.slice(0, 8))) ||
      heldByLabel(pull.labels) ||
      !Number.isSafeInteger(pull.number) ||
      pull.number <= 0 ||
      !/^[0-9a-f]{40}$/.test(pull.headRefOid)
    )
      continue;

    const subject = `pr:${pull.number}`;
    const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
    const body = withOwnerMarkers(
      pull.body,
      target.id,
      target.role,
      TASK_PROJECT.team,
    );
    const stamped = readOwnerMarkers(body);
    if (
      stamped.malformed ||
      stamped.owner !== target.id ||
      stamped.role !== target.role ||
      !namesTeam(stamped.project, TASK_PROJECT.team)
    )
      continue;
    const matches = (
      read: ReturnType<typeof readOwnerPull>,
      expected: string,
    ) =>
      read?.number === pull.number &&
      read.state === 'open' &&
      read.head?.repo?.full_name === PRODUCT.repo &&
      read.head.ref === pull.headRefName &&
      read.head.sha === pull.headRefOid &&
      (read.body ?? '') === expected &&
      Array.isArray(read.labels) &&
      !heldByLabel(read.labels);
    // A fresh full listing, read before the event lock that other writers
    // wait on for only 10 s (issue 140): the repair needs the archive to
    // confirm the old owner is still an id Paseo never had.
    const freshSessions = ownerSessions(context.run).all();
    const result = recordBatch(context.paths, (state) => {
      const prior = state.subjects[subject];
      if (prior && !adoptableState(prior))
        return { skip: 'PR is not open builder work' };
      if (
        !freshSessions ||
        claimant(context, state, pull, freshSessions, linkedIssues, new Date())
          ?.id !== target.id ||
        (owner &&
          owner !== target.id &&
          freshSessions.some(({ id }) => id === owner))
      )
        return { skip: 'claim or session changed during the collect' };
      if (!matches(readOwnerPull(context.run, path), pull.body))
        return { skip: 'PR changed during the collect' };
      return {
        drafts: [
          {
            by: 'collector:github',
            op: 'set',
            subject,
            fields: {
              owner_marker_repair: {
                head: pull.headRefOid,
                from: owner ?? null,
                to: target.id,
                role: target.role,
                issue: target.issue,
                at: context.now.toISOString(),
              },
            },
          },
        ],
        beforeWrite: () =>
          matches(writeOwnerBody(context.run, path, body), body)
            ? undefined
            : 'GitHub did not confirm the owner repair',
      };
    });
    if (!result.written) {
      if (result.refused) problems.set(pull.number, 'repair unconfirmed');
      continue;
    }
    pull.body = body;
    problems.set(pull.number, null);
  }
  return problems;
}
