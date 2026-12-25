import { issuesClosedBy } from '../train/fixed-issues.ts';
import { adoptableState, builderBranch, liveClaim, namedBy } from './claims.ts';
import { blockFacts, refsOf } from './collectors/github.ts';
import type { FactoryState } from './fold.ts';
import type { Paths } from './log.ts';
import {
  ownerSessions,
  type OwnerPull,
  readOwnerMarkers,
  readOwnerPull,
  withOwnerMarkers,
  writeOwnerBody,
} from './pr-owner-markers.ts';
import { readRoster } from './product.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  namesTeam,
  PRODUCT,
  TASK_PROJECT,
} from './project.ts';
import type { Runner } from './runner.ts';
import { readStoppedRoles, rosterPath } from './seat-state.ts';
import { current, recordBatch } from './state.ts';
import { factoryPullIssues } from './task-adopt.ts';
import { isHeldPull, pullHeldByDecision } from './task-idle.ts';
import { writer } from './task-runner.ts';
import { hasParent } from './session-caps.ts';

interface ObservedPull {
  number: number;
  body: string;
  branch: string;
  head: string;
}
type RecoveredPull = OwnerPull & { body: string };
type Recovery =
  | { kind: 'none' }
  | { kind: 'defer' }
  | { kind: 'repaired'; pull: RecoveredPull };
const NONE = { kind: 'none' } as const;
const DEFER = { kind: 'defer' } as const;

/** Repair a resurrected marker before using it to address a notice. */
export function ownerRecovery(
  paths: Paths,
  run: Runner,
  now: () => Date,
  log: (line: string) => void,
) {
  let snapshot: FactoryState | undefined;
  const rosterFile = rosterPath(paths.root);
  return (repo: string, pull: ObservedPull): Recovery => {
    const { number, body, branch, head } = pull;
    const { owner, role, project, malformed } = readOwnerMarkers(body);
    const branchIssue = /^([a-z][a-z0-9-]*)\/issue-([1-9]\d{0,6})(?:-|$)/.exec(
      branch,
    );
    if (
      !owner ||
      malformed ||
      // Another project's pull request is never this project's to restamp (issue 342).
      (project && !namesTeam(project, TASK_PROJECT.team)) ||
      !branchIssue ||
      !builderBranch(branch) ||
      (role && !BUILDER_SEATS.some((seat) => seat.role === role)) ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !/^[0-9a-f]{40}$/.test(head)
    )
      return NONE;
    const issue = branchIssue[2]!;
    // The branch alone cannot distinguish a factory PR from one for another
    // installation. Require an explicit reference to the issue as well.
    const refs =
      repo === PRODUCT.repo
        ? namedBy({ fields: { ...blockFacts(body), refs: refsOf(body) } })
        : new Set<string>();
    if (repo === PRODUCT.repo)
      for (const id of issuesClosedBy(body, repo)) refs.add(`issue:${id}`);
    if (repo === FACTORY.repo)
      for (const id of factoryPullIssues(
        body,
        undefined,
        repo !== PRODUCT.repo,
      ))
        refs.add(`issue:${id}`);
    if (!refs.has(`issue:${issue}`)) return NONE;
    const linkedIssues = (state: FactoryState) => {
      const linked = new Set(
        [...refs]
          .filter((ref) => ref.startsWith('issue:'))
          .map((ref) => ref.slice(6)),
      );
      for (const subject of Object.values(state.subjects))
        if (
          subject.kind === 'issue' &&
          typeof subject.fields.plan_id === 'string' &&
          refs.has(`task:${subject.fields.plan_id}`)
        )
          linked.add(subject.id);
      return linked;
    };
    const candidate = (state: FactoryState) => {
      const task = state.subjects[`issue:${issue}`];
      if (task?.state !== 'open') return;
      const claim = liveClaim(task, now(), state);
      const seat = BUILDER_SEATS.find((one) =>
        claim?.startsWith(`${one.role}:`),
      );
      if (!seat) return;
      const id = readRoster(rosterFile)?.[seat.key];
      if (id === owner && claim === writer(seat.role, id)) return;
      if (
        !id ||
        claim !== writer(seat.role, id) ||
        readStoppedRoles(paths.root).has(seat.role)
      )
        return 'unconfirmed' as const;
      return { id, role: seat.role };
    };
    const repairDeferred = () => {
      log(`${repo}#${number}: owner marker repair deferred`);
      return DEFER;
    };
    try {
      // No GitHub or Paseo request for the usual case of a current marker.
      if (!candidate((snapshot ??= current(paths)))) return NONE;
      // Paseo is read before the event lock, which other writers wait on for
      // only 10 s (issue 140). A live previous owner, never restamped, is
      // settled by the live listing; every other case reads the archive.
      const listing = ownerSessions(run);
      const old = listing.find(owner);
      if (old === null) return repairDeferred();
      if (
        (!old && repo === FACTORY.repo) ||
        (old &&
          (old.archivedAt === null ||
            old.labels?.team !== TASK_PROJECT.team ||
            !BUILDER_SEATS.some((seat) => seat.role === old.labels?.role) ||
            hasParent(old.labels) ||
            (role && old.labels.role !== role)))
      )
        // The previous owner is not an archived builder of this project.
        return NONE;
      const sessions = listing.all();
      if (!sessions) return repairDeferred();
      let repaired: RecoveredPull | undefined;
      const result = recordBatch(
        paths,
        (state) => {
          const target = candidate(state);
          if (!target || target === 'unconfirmed')
            return { skip: 'claim or roster changed' };
          const prior =
            repo === PRODUCT.repo ? state.subjects[`pr:${number}`] : undefined;
          if (prior && !adoptableState(prior))
            return { skip: 'PR is not open builder work' };
          // A shared factory repository needs the archived owner's project
          // provenance even when it is also this installation's product repo.
          // A leftover claim of that exact predecessor is not a competing seat.
          const oldRole = old?.labels?.role;
          const oldWriter =
            oldRole &&
            old &&
            !sessions.some(
              (one) =>
                one.id !== old.id && one.id.startsWith(old.id.slice(0, 8)),
            )
              ? writer(oldRole, old.id)
              : undefined;
          const linked = linkedIssues(state);
          if (pullHeldByDecision(repo, number, linked, state))
            return { skip: 'PR is held by a recorded decision' };
          for (const ref of linked) {
            const other = state.subjects[`issue:${ref}`];
            const holder =
              other?.state === 'open' && liveClaim(other, now(), state);
            if (
              holder &&
              holder !== writer(target.role, target.id) &&
              holder !== oldWriter
            )
              return { skip: 'another linked issue is claimed' };
          }
          const next = sessions.find(({ id }) => id === target.id);
          if (
            !next ||
            next.archivedAt !== null ||
            next.status === 'closed' ||
            next.labels?.team !== TASK_PROJECT.team ||
            next.labels.role !== target.role ||
            hasParent(next.labels) ||
            sessions.some(
              (one) =>
                one.id !== next.id &&
                one.id.startsWith(next.id.slice(0, 8)) &&
                one.labels?.team === TASK_PROJECT.team &&
                one.labels.role === target.role,
            )
          )
            return { skip: 'claim holder is not a confirmed live builder' };
          const path = `repos/${repo}/pulls/${number}`;
          const matches = (
            latest: ReturnType<typeof readOwnerPull>,
            expected: string,
          ): latest is RecoveredPull =>
            latest?.number === number &&
            latest.state === 'open' &&
            latest.head?.repo?.full_name === repo &&
            latest.head.ref === branch &&
            latest.head.sha === head &&
            latest.body === expected &&
            Array.isArray(latest.labels) &&
            !isHeldPull(repo, latest.labels) &&
            latest.base?.ref ===
              (repo === PRODUCT.repo ? PRODUCT.base : FACTORY.base);
          if (!matches(readOwnerPull(run, path), body))
            return { skip: 'PR changed' };
          const stamped = withOwnerMarkers(
            body,
            target.id,
            target.role,
            TASK_PROJECT.team,
          );
          return {
            drafts: [],
            beforeWrite: () => {
              const freshTarget = candidate(state);
              if (
                !freshTarget ||
                freshTarget === 'unconfirmed' ||
                freshTarget.id !== target.id
              )
                return 'claim holder changed before repair';
              const updated = writeOwnerBody(run, path, stamped);
              if (!matches(updated, stamped))
                return 'GitHub did not confirm the owner repair';
              repaired = updated;
            },
          };
        },
        { now },
      );
      if (result.written && repaired) {
        const next = readOwnerMarkers(repaired.body).owner!;
        log(
          `${repo}#${number}: restored owner marker ${owner.slice(0, 8)} to ${next.slice(0, 8)} (issue ${issue} claim)`,
        );
        return { kind: 'repaired', pull: repaired };
      }
      return repairDeferred();
    } catch {
      return repairDeferred();
    }
  };
}
