import { withLock } from './lock.ts';
import { ensureRoot, refuseRealFactoryHome } from './log.ts';
import {
  readReplaced,
  readRestartRevivals,
  writeRestartRevivals,
} from './recycle.ts';
import { sharedScratchRoot, defaultScratchRoot } from './scratch.ts';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { worktreeRoot } from './runtime/standalone/workspaces.ts';
import {
  canonicalPath,
  fullPath,
  projectWorktrees,
  underRoots,
} from './session-listing.ts';
import { closedWork, modeRefusal, ROUTES } from './recycle.ts';
import {
  isBuilderRole,
  TASK_PROJECT,
  REVIEW_ROLES,
  PRODUCT,
} from './project.ts';
import type { Runner } from './runner.ts';
import { dependencyWait } from './dependency-ref.ts';
import { claimedIssue } from './task-runner.ts';
import {
  getReviewPull,
  readReviews,
  REVIEW_LABEL,
  withReviews,
} from './review-request.ts';
import { currentHandover, taskDependencies } from './task-idle.ts';
import { current } from './state.ts';
import { sharedRoot, type Paths } from './log.ts';
import { createSessionStore, writeWhole } from './runtime/standalone/store.ts';
import type { AgentRuntime, RuntimeSession } from './runtime/runtime.ts';
import type { Check } from './setup/step.ts';

const minute = 60_000;
const quietDeadline = 30 * minute;
const replyWindow = 10 * minute;
const nudge =
  'Doctor found no recent output. Report progress and update your handover now.';

interface SessionDeps {
  run: Runner;
  paths: Paths;
  runtime: AgentRuntime;
  program: string;
  now: () => Date;
  env: NodeJS.ProcessEnv;
  userHome: string;
  installation?: { roots: string[]; scratch: string; checkout: string };
}

function activeWork(deps: SessionDeps, session: RuntimeSession) {
  const { installation } = deps;
  const role = session.labels?.role;
  if (
    !role ||
    session.labels?.['paseo.parent-agent-id'] ||
    session.labels?.team !== TASK_PROJECT.team ||
    session.archivedAt
  )
    return;
  const builder = isBuilderRole(role);
  const lead = installation && role === TASK_PROJECT.desk;
  if (!lead && !builder && !session.labels?.[REVIEW_LABEL]) return;
  const info = deps.runtime.inspect(session.id);
  if (
    info.id !== session.id ||
    (installation &&
      (info.updatedAt !== session.updatedAt ||
        (info.status && info.status !== session.status))) ||
    info.archived !== false ||
    !info.cwd ||
    !info.mode ||
    modeRefusal(ROUTES, session.provider, info.mode)
  )
    return;
  if (lead) {
    if (canonicalPath(info.cwd) !== canonicalPath(installation.checkout))
      return;
    const last = deps.runtime
      .logs(session.id, 1, { filter: 'text' })
      .messages.at(-1);
    if (last?.type !== 'user_message') return;
    return { role, cwd: info.cwd, handover: '', target: last.id };
  }
  if (builder) {
    // Use this pass's installation, home and runtime. The normal listing
    // cache is process scoped and the owner may be diagnosing another home.
    const worktrees = installation
      ? undefined
      : deps.runtime.kind === 'standalone'
        ? worktreeRoot(sharedRoot(deps.paths, deps.env))
        : (deps.env.FACTORY_PASEO_WORKTREES ??
          projectWorktrees(deps.run, deps.userHome, undefined, deps.runtime));
    const roots = installation?.roots.slice() ?? [
      join(deps.program, PRODUCT.checkoutFromProgram),
    ];
    if (worktrees) roots.push(worktrees);
    if (!underRoots(info.cwd, roots)) return;
    const state = current(deps.paths);
    const work = closedWork(state, role, session.id, deps.now()).filter(
      (reason) => reason === 'claim' || reason === 'pr',
    );
    if (!work.length) return;
    const issue = claimedIssue(state, role, session.id);
    const openIssue = issue?.state === 'open' ? issue.id : undefined;
    const handover = currentHandover(
      deps.program,
      role,
      Date.parse(session.createdAt ?? '') || 0,
    );
    if (installation) {
      if (dependencyWait(issue)) return;
      const messages = deps.runtime.logs(session.id, 20, {
        filter: 'text',
      }).messages;
      if (taskDependencies(handover, messages).length) return;
      // An open pull can be waiting on checks or a verdict between turns.
      const last = messages.at(-1);
      if (
        (work.includes('pr') || /^(?:waiting|awaiting)\b/im.test(handover)) &&
        last?.type !== 'user_message'
      )
        return;
    } else if (taskDependencies(handover, []).length) return;
    return {
      role,
      cwd: info.cwd,
      handover,
      target: [openIssue, ...work].join(','),
    };
  }
  // The dispatch lock protects a recycle resume. Keep the queue lock
  // around just the row read so a slow head check cannot block verdicts.
  const rows = installation
    ? withReviews(deps.paths, (rows) => rows, { timeoutMs: 0 })
    : readReviews(deps.paths);
  const review = rows.find(
    (row) =>
      row.agent === session.id &&
      row.status === 'active' &&
      !row.verdict &&
      !row.archivedAt &&
      row.workspace === session.workspaceId &&
      row.id === session.labels?.[REVIEW_LABEL] &&
      REVIEW_ROLES[row.reviewer].label === role,
  );
  if (!review) return;
  const scratch =
    installation?.scratch ??
    sharedScratchRoot(
      deps.env.FACTORY_SCRATCH,
      defaultScratchRoot(deps.userHome),
    );
  const folder = join(scratch, `review-${review.id}`);
  if (resolve(info.cwd) !== folder || !underRoots(info.cwd, [scratch])) return;
  const pull = getReviewPull(deps.run, review);
  if (pull.state !== 'open' || pull.head?.sha !== review.head) return;
  return { role, cwd: info.cwd, handover: '', target: review.id };
}

function readMarker(file: string) {
  if (!existsSync(file)) return null;
  const record = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    unknown
  >;
  if (
    !record ||
    typeof record.identity !== 'string' ||
    typeof record.at !== 'number' ||
    !Number.isFinite(record.at) ||
    typeof record.activity !== 'number' ||
    !Number.isFinite(record.activity) ||
    !['resume', 'nudge', 'recycle'].includes(String(record.action)) ||
    (record.sentUpdate !== null && typeof record.sentUpdate !== 'number')
  )
    throw new Error('invalid turn marker');
  return {
    identity: record.identity,
    action: record.action,
    at: record.at,
    activity: record.activity,
    sentUpdate: record.sentUpdate,
  };
}

export function sessionDiagnosis(
  deps: SessionDeps,
  session: RuntimeSession,
  boot: number | 'provider-exit',
  listing: RuntimeSession[],
) {
  const { runtime, paths } = deps;
  const lost = session.status === 'error' && boot === 'provider-exit';
  if (boot === 'provider-exit' && !lost) return;
  if (!lost && session.status !== 'closed' && session.status !== 'running')
    return;
  const updated = Date.parse(session.updatedAt ?? '');
  if (
    !Number.isFinite(updated) ||
    session.archivedAt ||
    session.backgroundWork?.count
  )
    return;
  const closed = session.status === 'closed';
  if (session.host && session.host !== 'local') return;
  if (
    closed &&
    !(
      typeof boot === 'number' &&
      updated < boot &&
      boot <= deps.now().getTime()
    )
  )
    return;

  const now = deps.now().getTime();
  const key = createHash('sha256').update(session.id).digest('hex');
  const file = join(paths.root, `doctor-turn-${key}.json`);
  refuseRealFactoryHome(file, deps.env);
  const previous = readMarker(file);
  if (readReplaced(deps, true).some((one) => one.old === session.id)) return;
  if (closed) {
    const revived = readRestartRevivals(deps, new Date(boot).toISOString());
    if (!revived) throw new Error('unreadable restart revival record');
    if (revived.has(session.id)) return;
  }
  let activity = updated;
  let turn = '';
  if (!closed && runtime.kind === 'standalone') {
    const store = createSessionStore({
      home: sharedRoot(paths, deps.env),
      env: deps.env,
    });
    const running = store.read(session.id).turn;
    if (!running || running.stopping) return;
    turn = String(running.n);
    const output = join(store.turnPath(session.id, running.n), 'output.jsonl');
    activity = Math.max(
      Date.parse(running.startedAt),
      existsSync(output) ? lstatSync(output).mtimeMs : 0,
    );
  }
  // A steer can itself move the listing's activity clock. Attribute that
  // bump only to our own last message while the runtime still shows it.
  if (
    !closed &&
    !turn &&
    previous?.action === 'nudge' &&
    previous.sentUpdate === updated &&
    previous.at <= now &&
    now - previous.at >= replyWindow
  ) {
    const last = runtime
      .logs(session.id, 1, { filter: 'text' })
      .messages.at(-1);
    if (last?.type === 'user_message' && last.text === nudge)
      activity = previous.activity;
  }
  if (!lost && !closed && !(now - activity >= quietDeadline)) return;
  const work = activeWork(deps, session);
  if (!work) return;
  const sameFolder = (path: string) =>
    canonicalPath(fullPath(path, deps.userHome));
  const checkout = sameFolder(work.cwd);
  // A fresh occupant may have taken the seat or checkout between passes.
  if (
    listing.some(
      (peer) =>
        peer.id !== session.id &&
        peer.status !== 'closed' &&
        !peer.archivedAt &&
        ((peer.cwd && sameFolder(peer.cwd) === checkout) ||
          (session.workspaceId && peer.workspaceId === session.workspaceId) ||
          (isBuilderRole(work.role) &&
            peer.labels?.team === TASK_PROJECT.team &&
            peer.labels?.role === work.role)),
    )
  )
    return;
  const identity = JSON.stringify([
    work.cwd,
    session.workspaceId,
    session.provider,
    session.id,
    work.role,
    work.target,
    turn,
    closed ? boot : activity,
  ]);
  const same = previous?.identity === identity;
  let action: 'resume' | 'nudge' | 'recycle';
  if (closed || lost) {
    if (same) return;
    action = 'resume';
  } else {
    if (
      same &&
      (previous.action !== 'nudge' || !(now - previous.at >= replyWindow))
    )
      return;
    action = same ? 'recycle' : 'nudge';
  }
  // Do not include handover contents in command arguments or the audit log.
  const prompt =
    action === 'nudge'
      ? nudge
      : `Resume your existing ${work.role} assignment after ${lost ? 'a provider process exit' : closed ? 'a runtime restart' : 'a stalled turn'}. Check current ownership and open work before continuing. Read your current handover and continue from the last completed step. If a review, use the original review request and verify the exact head before posting a verdict.`;
  return {
    action,
    identity,
    role: work.role,
    assignment: work.target,
    prompt,
    file,
    updated,
    handover: work.handover,
    activity,
  };
}

export function sessionChecks(
  deps: SessionDeps & { approvedRuntime: () => AgentRuntime },
): Check[] {
  const { runtime } = deps;
  const boot = () => {
    if (runtime.supervisor && !runtime.supervisor().alive)
      throw new Error('runtime supervisor down');
    return runtime.startedAt?.().getTime() ?? NaN;
  };
  const sessions = runtime.list();
  const start = boot();
  const checks: Check[] = [];
  for (const session of sessions) {
    let plan;
    try {
      plan = sessionDiagnosis(deps, session, start, sessions);
    } catch (error) {
      checks.push({
        name: `session ${session.id}`,
        ok: false,
        lines: [],
        error: String(error),
      });
      continue;
    }
    if (!plan) continue;
    const name = `${plan.role} session ${session.id}`;
    checks.push({
      name,
      ok: false,
      lines: [
        plan.action === 'resume'
          ? 'closed before the runtime restarted with open work'
          : 'running without progress past the quiet deadline',
      ],
      repair: {
        access: 'lead-safe',
        preview: `${plan.action} ${name}${plan.action === 'recycle' ? ' by interrupting the turn and continuing from the handover' : ''}`,
        async apply() {
          ensureRoot(deps.paths);
          refuseRealFactoryHome(plan.file, deps.env);
          // The task runner can dispatch a review while holding its lock.
          // Always nest the review lock inside the recycle lock.
          withLock(
            join(deps.paths.root, 'recycle.lock'),
            () =>
              withLock(
                join(deps.paths.root, 'review-sessions.lock'),
                () => {
                  const listed = runtime.list();
                  const live = listed.find((one) => one.id === session.id);
                  const freshBoot = boot();
                  const again =
                    live && sessionDiagnosis(deps, live, freshBoot, listed);
                  if (
                    !again ||
                    again.identity !== plan.identity ||
                    again.action !== plan.action ||
                    again.updated !== plan.updated ||
                    again.handover !== plan.handover
                  )
                    throw new Error('session or work changed since preview');
                  const sender = deps.approvedRuntime();
                  const result =
                    plan.action === 'resume'
                      ? sender.resume(session.id, plan.prompt)
                      : sender.send(
                          session.id,
                          plan.prompt,
                          plan.action === 'nudge' ? 'steer' : 'interrupt',
                        );
                  if (!result.delivered)
                    throw new Error(result.error ?? 'runtime refused repair');
                  if (plan.action === 'resume') {
                    const at = new Date(freshBoot).toISOString();
                    const revived = readRestartRevivals(deps, at);
                    if (!revived) throw new Error('unreadable revival record');
                    writeRestartRevivals(deps, at, revived.add(session.id));
                  }
                  // A lost listing after delivery must not lose the successful send.
                  let sentUpdate: string | null | undefined;
                  if (plan.action === 'nudge' && runtime.kind === 'paseo') {
                    try {
                      sentUpdate = runtime
                        .list()
                        .find((one) => one.id === session.id)?.updatedAt;
                    } catch {
                      // Uncertain activity delays a follow-up until a full quiet deadline.
                    }
                  }
                  writeWhole(
                    plan.file,
                    JSON.stringify({
                      identity: plan.identity,
                      activity: plan.activity,
                      sentUpdate: Date.parse(sentUpdate ?? ''),
                      action: plan.action,
                      at: deps.now().getTime(),
                    }),
                  );
                },
                { timeoutMs: 0 },
              ),
            { timeoutMs: 0 },
          );
        },
      },
    });
  }
  return checks;
}
