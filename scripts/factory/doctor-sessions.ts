import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { installationRoots, underRoots } from './session-listing.ts';
import { closedWork, modeRefusal, ROUTES } from './recycle.ts';
import { isBuilderRole, TASK_PROJECT, REVIEW_ROLES } from './project.ts';
import type { Runner } from './runner.ts';
import { claimedIssue } from './task-runner.ts';
import { getReviewPull, readReviews, REVIEW_LABEL } from './review-request.ts';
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
}

function activeWork(deps: SessionDeps, session: RuntimeSession) {
  const role = session.labels?.role;
  if (
    !role ||
    session.labels?.['paseo.parent-agent-id'] ||
    session.labels?.team !== TASK_PROJECT.team ||
    session.archivedAt
  )
    return;
  if (isBuilderRole(role)) {
    if (session.status === 'closed') {
      // Waking an unloaded builder starts its provider again. Use the same
      // provider, mode and installation boundary the recycle job enforces.
      const inspected = deps.runtime.inspect(session.id);
      if (
        inspected.id !== session.id ||
        inspected.archived !== false ||
        !inspected.cwd ||
        !inspected.mode ||
        modeRefusal(ROUTES, session.provider, inspected.mode) ||
        !underRoots(
          inspected.cwd,
          installationRoots(
            { ...process.env, FACTORY_PROGRAM_DIR: deps.program },
            deps.run,
          ),
        )
      )
        return;
    }
    const state = current(deps.paths);
    const work = closedWork(state, role, session.id, deps.now()).filter(
      (reason) => reason === 'claim' || reason === 'pr',
    );
    if (!work.length) return;
    const issue = claimedIssue(state, role, session.id);
    if (issue && issue.state !== 'open') return;
    const handover = currentHandover(
      deps.program,
      role,
      Date.parse(session.createdAt ?? '') || 0,
    );
    if (taskDependencies(handover, []).length) return;
    return { role, handover, target: [issue?.id, ...work].join(',') };
  }
  const review = readReviews(deps.paths).find(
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
  const pull = getReviewPull(deps.run, review);
  if (pull.state !== 'open' || pull.head?.sha !== review.head) return;
  return { role, handover: '', target: review.id };
}

function diagnosis(deps: SessionDeps, session: RuntimeSession, boot: number) {
  const { runtime, paths } = deps;
  if (session.status !== 'closed' && session.status !== 'running') return;
  const updated = Date.parse(session.updatedAt ?? '');
  if (
    !Number.isFinite(updated) ||
    session.archivedAt ||
    session.backgroundWork?.count
  )
    return;
  const closed = session.status === 'closed';
  if (session.host && session.host !== 'local') return;
  if (closed && !(updated < boot && boot <= deps.now().getTime())) return;

  const now = deps.now().getTime();
  const key = createHash('sha256').update(session.id).digest('hex');
  const file = join(paths.root, `doctor-turn-${key}.json`);
  const previous = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : null;
  let activity = updated;
  let turn = '';
  if (!closed && runtime.kind === 'standalone') {
    const store = createSessionStore({ home: sharedRoot(paths) });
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
  if (!closed && !(now - activity >= quietDeadline)) return;
  const work = activeWork(deps, session);
  if (!work) return;
  const identity = JSON.stringify([
    session.id,
    work.role,
    work.target,
    turn,
    closed ? boot : activity,
  ]);
  const same = previous?.identity === identity;
  let action: 'resume' | 'nudge' | 'recycle';
  if (closed) {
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
      : `Resume your existing ${work.role} assignment after ${closed ? 'a runtime restart' : 'a stalled turn'}. Check current ownership and open work before continuing. Read your current handover and continue from the last completed step. If a review, use the original review request and verify the exact head before posting a verdict.`;
  return {
    action,
    identity,
    role: work.role,
    prompt,
    file,
    updated,
    handover: work.handover,
    activity,
  };
}

export function sessionChecks(deps: SessionDeps): Check[] {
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
    const plan = diagnosis(deps, session, start);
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
          const live = runtime.list().find((one) => one.id === session.id);
          const again = live && diagnosis(deps, live, boot());
          if (
            !again ||
            again.identity !== plan.identity ||
            again.action !== plan.action ||
            again.updated !== plan.updated ||
            again.handover !== plan.handover
          )
            throw new Error('session or work changed since preview');
          const result =
            plan.action === 'resume'
              ? runtime.resume(session.id, plan.prompt)
              : runtime.send(
                  session.id,
                  plan.prompt,
                  plan.action === 'nudge' ? 'steer' : 'interrupt',
                );
          if (!result.delivered)
            throw new Error(result.error ?? 'runtime refused repair');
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
      },
    });
  }
  return checks;
}
