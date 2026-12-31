import { join } from 'node:path';
import { withLock } from './lock.ts';
import { defaultContextDirs, type ContextDirs } from './context.ts';
import { refuseRealFactoryHome, sharedRoot, type Paths } from './log.ts';
import { FACTORY, PRODUCT_REPO, TASK_PROJECT } from './project.ts';
import { repositoryState, repositoryName } from './repository-name.ts';
import {
  REVIEW_LOCK_WAIT,
  storedReviews,
  withStoredReviews,
  reviewTarget,
  type ReviewRequest,
} from './review-request.ts';
import { reviewOccupant, resolveReviewCost } from './review-runner.ts';
import { sessionCostReader } from './tokens.ts';
import {
  hostOf,
  type AgentRuntime,
  type RuntimeSession,
} from './runtime/runtime.ts';
import { stamp } from './schema.ts';

// An inactive name alone proves nothing. Identify the repository in effect
// when the request was made, including a name later used by another ID.
function retiredRepository(state: ReturnType<typeof repositoryState>) {
  const { boundary, repositoryHistory } = state;
  const resolve = repositoryName(state);
  return (row: ReviewRequest) => {
    if (
      !boundary ||
      boundary.slug !== PRODUCT_REPO ||
      !repositoryHistory ||
      row.repo.toLowerCase() === FACTORY.repo.toLowerCase() ||
      resolve(row.repo, row.requestedAt)
    )
      return false;
    const requested = Math.floor(Date.parse(row.requestedAt) / 1000);
    const period = repositoryHistory.findIndex(
      (one) => one.cut && requested <= Math.floor(Date.parse(one.cut) / 1000),
    );
    if (period < 1) return false;
    const previous = repositoryHistory[period - 1]!;
    return (
      previous.id !== boundary.id &&
      repositoryHistory
        .slice(0, period)
        .some(
          (one) =>
            one.id === previous.id &&
            one.slug.toLowerCase() === row.repo.toLowerCase(),
        )
    );
  };
}

export function retiredReviewLines(
  paths: Paths,
  list: () => RuntimeSession[],
  state = repositoryState(paths),
) {
  // Before the first move a seat roster may have only a session ID and status.
  // There is no retired repository to report and no need for a full queue.
  if (!state.repositoryHistory?.some((one) => one.id !== state.boundary?.id))
    return [];
  const retired = retiredRepository(state);
  const rows = storedReviews(paths).filter(
    (row) => row.agent && !row.archivedAt && retired(row),
  );
  if (!rows.length) return [];
  let sessions: RuntimeSession[] = [];
  try {
    sessions = list();
  } catch {
    // Keep the recorded sessions visible when the daemon is unavailable.
  }
  return rows.map((row) => {
    const session = sessions.find((one) => one.id === row.agent);
    const updated = Date.parse(session?.updatedAt ?? '');
    const live = Number.isFinite(updated);
    const activity = live
      ? stamp(new Date(updated))
      : (row.finishedAt ?? row.startedAt ?? row.requestedAt);
    return `Retired repository: ${row.reviewer.toUpperCase()} ${reviewTarget(row)} session ${row.agent} last activity ${activity}${live ? '' : ' (queue record)'}`;
  });
}

function selected(paths: Paths, rows: ReviewRequest[], id: string) {
  const matches = rows.filter((row) => row.agent === id);
  const row = matches[0];
  if (
    !row ||
    matches.length !== 1 ||
    !retiredRepository(repositoryState(paths))(row)
  )
    throw new Error('Cannot verify a unique review of a retired repository');
  return row;
}

export function retireReviewSession(
  paths: Paths,
  id: string,
  runtime: Pick<AgentRuntime, 'list' | 'inspect' | 'archive'>,
  dirs: ContextDirs = {
    ...defaultContextDirs(),
    standaloneHome: sharedRoot(paths),
  },
) {
  refuseRealFactoryHome(paths.root);
  // Serialize with dispatch and other retirements, but keep runtime calls
  // outside the queue lock used by verdicts and new requests.
  return withLock(
    join(paths.root, 'review-dispatch.lock'),
    () => {
      const row = selected(paths, storedReviews(paths), id);
      if (row.archivedAt) return 'Already archived';
      const detail = runtime.inspect(id);
      if (detail.id !== id || typeof detail.archived !== 'boolean')
        throw new Error('Cannot verify review session');
      if (!detail.archived) {
        const listed = runtime.list().filter((one) => one.id === id);
        const session = listed[0];
        if (
          listed.length !== 1 ||
          !session ||
          !row.workspace ||
          hostOf(session) !== hostOf(row) ||
          !reviewOccupant(session, row)
        )
          throw new Error('Cannot verify review session ownership');
        if (
          (detail.status && detail.status !== 'idle') ||
          session.status !== 'idle' ||
          (session.backgroundWork?.count ?? 0) !== 0
        )
          throw new Error(
            'Review session must be idle with no background work',
          );
        if (!retiredRepository(repositoryState(paths))(row))
          throw new Error('Repository changed while checking session');
        runtime.archive(id, { keepWorkspace: true });
      }
      const now = stamp();
      const readSessionCost = sessionCostReader(dirs, TASK_PROJECT.team);
      withStoredReviews(paths, (rows, write) => {
        const current = selected(paths, rows, id);
        if (current.id !== row.id) throw new Error('Review session changed');
        if (!current.cost) {
          const resolved = resolveReviewCost(
            current,
            detail,
            now,
            readSessionCost,
          );
          if (resolved.cost) current.cost = resolved.cost;
        }
        current.archivedAt = now;
        write(rows);
      });
      return 'Archived';
    },
    { timeoutMs: REVIEW_LOCK_WAIT },
  );
}
