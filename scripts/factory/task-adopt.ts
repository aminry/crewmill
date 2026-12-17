import { fixedIssueLines, issuesClosedBy } from '../train/fixed-issues.ts';
import {
  CLAIM_TTL_MS,
  adoptableState,
  builderBranch,
  heldByLabel,
  liveClaim,
  namedBy,
} from './claims.ts';
import { blockFacts, refsOf } from './collectors/github.ts';
import type { Paths } from './log.ts';
import { readRosterWithTasks } from './product.ts';
import { readOwnerMarkers, withOwnerMarkers } from './pr-owner-markers.ts';
import { BUILDER_SEATS, FACTORY, PRODUCT } from './project.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';
import { stamp } from './schema.ts';
import { rosterPath } from './seat-state.ts';
import { recipientProblem } from './send.ts';
import { recordBatch } from './state.ts';
import { handoffRefs, type SlotSession, writer } from './task-runner.ts';

interface Pull {
  number?: number;
  state?: string;
  body?: string | null;
  labels?: { name?: string }[];
  head?: { ref?: string; repo?: { full_name?: string } | null };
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
  out: (message: string) => void;
  err: (message: string) => void;
}

/**
 * The product issues a factory pull request names (issue 4890): its branch
 * (`<role>/issue-N-...`), a `Refs:`, `Fixes:` or `Part of` line that gives the
 * issue as `issue N`, `<repository>#N` or `<owner>/<repository>#N`, and the
 * project's own landing line. A factory repository has no task issues of its
 * own, so a bare `issue N` is the product's.
 */
export function factoryPullIssues(body: string, branch?: string): string[] {
  const landing = FACTORY.landing;
  if (landing?.issueRepo !== PRODUCT.repo) return [];
  const found = new Set<string>();
  const branchIssue = /(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(
    branch ?? '',
  )?.[1];
  if (branchIssue) found.add(branchIssue);
  for (const issue of fixedIssueLines(body, landing.fixLine))
    found.add(String(issue));
  for (const issue of handoffRefs(body, landing.issueRepo)) found.add(issue);
  // The configured repository can contain dots, the only regexp metacharacter
  // allowed in a GitHub owner/repository name.
  const qualified = landing.issueRepo.replaceAll('.', '\\.');
  const name = qualified.split('/').at(-1);
  const line = new RegExp(
    `^ {0,3}(?:(?:Refs?|Fixes):[ \\t]*|(?:No-task:[ \\t]*)?Part of[ \\t]+)(?:(?:${qualified}|${name})(?:#|[ \\t]+issue[ \\t]+#?)|issue[ \\t]+#?)([1-9]\\d{0,6})(?=$|[ \\t.,(:])`,
    'i',
  );
  for (const issue of fixedIssueLines(body, line)) found.add(String(issue));
  return [...found].sort();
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
export function listedSessions(run: Runner): Session[] | null {
  const listed = readJson(
    run('paseo', ['ls', '--json', '--background'], {
      timeoutMs: 5_000,
    }),
  );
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

function liveSessions(run: Runner): Session[] | null {
  return (
    listedSessions(run)?.filter(({ status }) => status !== 'closed') ?? null
  );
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
  // `--for` names is what the claims and the markers go to (G6, issue 4337).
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
      : !pull.head.ref.startsWith(PRODUCT.mergeQueue.branchPrefix));

  let message = '';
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
      const { owner, role: ownerRole, malformed } = readOwnerMarkers(pull.body);
      // A marker that is missing is written below. One that is there but is not
      // a session ID or a builder role is somebody's edit: refuse it.
      if (
        malformed ||
        (ownerRole !== undefined &&
          !BUILDER_SEATS.some(({ role }) => role === ownerRole))
      )
        return {
          refuse: `${subject} needs a valid builder owner and role marker`,
        };

      // A factory pull request names the product's issues (issue 4890); it
      // has no plan criteria, and the collector holds no subject for it.
      const refs = deps.factory
        ? new Set(
            factoryPullIssues(pull.body, pull.head?.ref).map(
              (id) => `issue:${id}`,
            ),
          )
        : namedBy({
            fields: {
              ...blockFacts(pull.body),
              refs: refsOf(pull.body, pull.head?.ref),
            },
          });
      if (!deps.factory && pull.base?.ref === PRODUCT.base)
        for (const id of issuesClosedBy(pull.body, PRODUCT.repo))
          refs.add(`issue:${id}`);
      const issues = Object.values(state.subjects).filter(
        (issue) =>
          issue.kind === 'issue' &&
          issue.state === 'open' &&
          (refs.has(`issue:${issue.id}`) ||
            refs.has(`task:${String(issue.fields.plan_id)}`)),
      );
      // A builder may take a pull request of another slot, or one with no
      // owner marker, when the pull request is of its own slot (its branch) or
      // names the task the roster gives its session (issue 4337: #4192, #4206
      // and #4284 each needed the lead to edit the body by hand).
      // A pull request with no session marker is nobody's, whatever slot its
      // branch names: the builder that holds the live claim on an issue it
      // names may take it over (issue 4400, #4334).
      if (!isLead && ownerRole !== seat.role) {
        const task = read?.tasks[seat.key];
        const holder = writer(seat.role, recipient);
        // Only a builder's open work: never the lead's pull request, a
        // train's, one in the queue or on hold (G6, issue 4400).
        const collected = deps.factory ? undefined : state.subjects[subject];
        const builderWork =
          builderBranch(pull.head?.ref) && !heldByLabel(pull.labels);
        const takeable =
          builderWork && (collected === undefined || adoptableState(collected));
        // A builder's own slot branch is its own work, held or not; the roster
        // task and the live claim name an issue, which the lead's pull request
        // or one on hold can name as well (G6, issue 4890: #225 shape).
        const entitled =
          pull.head?.ref?.startsWith(`${seat.role}/`) ||
          (builderWork &&
            task !== undefined &&
            issues.some(({ id }) => id === task)) ||
          (owner === undefined &&
            takeable &&
            issues.some((issue) => liveClaim(issue, now(), state) === holder));
        if (!entitled)
          return {
            refuse: ownerRole
              ? `${subject} belongs to ${ownerRole}`
              : `${subject} has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
          };
      }

      const live = liveSessions(run);
      if (!live)
        return {
          refuse:
            'could not verify Paseo sessions; run crewmill-task outside the sandbox',
        };
      const recipientSession = live.find(({ id }) => id === recipient);
      const actorSession = live.find(({ id }) => id === actor);
      if (
        !actorSession ||
        !recipientSession ||
        'paseo.parent-agent-id' in (actorSession.labels ?? {}) ||
        'paseo.parent-agent-id' in (recipientSession.labels ?? {}) ||
        recipientProblem(live, recipient, seat.key)
      )
        return {
          refuse: 'adoption needs a live top-level builder of the target role',
        };
      if (owner && owner !== recipient && live.some(({ id }) => id === owner))
        return {
          refuse: `${subject} still has a live owner session (${owner.slice(0, 8)})`,
        };

      const target = writer(seat.role, recipient);
      const at = now();
      for (const issue of issues) {
        const claimant = liveClaim(issue, at, state);
        if (
          claimant &&
          claimant !== target &&
          live.some(({ id }) => claimant.split(':')[1] === id.slice(0, 8))
        )
          return {
            refuse: `issue:${issue.id} is still claimed by ${claimant}`,
          };
      }

      const until = stamp(new Date(at.getTime() + CLAIM_TTL_MS));
      const body = withOwnerMarkers(pull.body, recipient, seat.role);
      const stamped = readOwnerMarkers(body);
      if (
        stamped.malformed ||
        stamped.owner !== recipient ||
        stamped.role !== seat.role
      )
        return {
          refuse: `could not write the owner markers into ${subject} in the project's marker format`,
        };
      message =
        `${subject}: owner ${target}` +
        (issues.length
          ? `; claimed until ${until}: ${issues.map(({ id }) => `issue:${id}`).join(', ')}`
          : '');
      return {
        drafts: issues.map(({ id }) => ({
          by,
          op: 'set',
          subject: `issue:${id}`,
          fields: {
            claimed_by: target,
            claimed_at: stamp(at),
            claim_until: until,
          },
        })),
        beforeWrite: () => {
          if (body === pull.body) return;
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
