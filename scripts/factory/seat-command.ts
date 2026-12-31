import { isBuilderRole } from './builders.ts';
import { leadOrOwner } from './lead-check.ts';
import { launchLead } from './lead-launch.ts';
import { withLock } from './lock.ts';
import { ensureRoot, sharedRoot, type Paths } from './log.ts';
import { readRoster } from './product.ts';
import { assignRoster, type PaseoAgent } from './roster.ts';
import {
  callerSessionId,
  runtimeFor,
  type AgentRuntime,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { projectScope } from './session-listing.ts';
import { importSeats, writeSeatPointers } from './seat-migration.ts';
import {
  initSeatState,
  repairHandover,
  rosterLockPath,
  seatStateLockPath,
  rosterPath,
  updateSeat,
  validReason,
} from './seat-state.ts';
import { commandRole, ROLE_LABEL } from './send.ts';
import { current } from './state.ts';

export function seatCommand(
  paths: Paths,
  args: string[],
  env: NodeJS.ProcessEnv,
  run: Runner,
  now: Date,
  out: (line: string) => void,
  runtime?: AgentRuntime,
) {
  const [action, name, third, reason] = args;
  const rosterFile = rosterPath(paths.root);
  const recorded =
    readRoster(rosterFile)?.lead ??
    (action === 'import' || action === 'init'
      ? current(paths).subjects['agent:lead']?.fields.agent
      : undefined);
  const lead = typeof recorded === 'string' ? recorded : undefined;
  const fromOwnerShell = !callerSessionId(env) && !env.FACTORY_AGENT_ROLE;
  if (!leadOrOwner(env, () => lead)) {
    out('crewmill seat: use the owner shell or current lead session');
    return 2;
  }
  if (
    action === 'init' &&
    (args.length === 1 || (name === '--repair-handover' && args.length === 2))
  ) {
    ensureRoot(paths);
    return withLock(seatStateLockPath(paths.root), () => {
      if (name === '--repair-handover') {
        repairHandover(paths.root);
        out('created empty private handover folder');
        return 0;
      }
      out(
        initSeatState(paths.root)
          ? 'initialized private factory seat state'
          : 'private factory seat state is already initialized',
      );
      return 0;
    });
  }
  if (
    (action === 'import' || action === 'pointers') &&
    name &&
    args.length === 2
  ) {
    ensureRoot(paths);
    return withLock(seatStateLockPath(paths.root), () => {
      if (action === 'import') {
        out(
          importSeats(paths.root, name, now)
            ? 'imported private factory seat state'
            : 'private factory seat state is already initialized',
        );
      } else {
        out(`wrote ${writeSeatPointers(paths.root, name)} legacy pointers`);
      }
      return 0;
    });
  }
  if (action === 'launch') {
    // A lead launching a lead is the recycle job's restart, not this.
    if (!fromOwnerShell) {
      out('crewmill seat launch: use the owner shell');
      return 2;
    }
    if (
      name !== 'lead' ||
      (third !== '--model' && third !== '--setup-model') ||
      !reason ||
      args.length !== 4
    ) {
      out('usage: crewmill seat launch lead --model <route>');
      return 2;
    }
    ensureRoot(paths);
    return launchLead(
      { paths, env, run, out, runtime, now: () => now },
      reason,
      third === '--setup-model',
    );
  }
  const role = name && commandRole(name);
  if (action === 'assign' && role && third && args.length === 3) {
    ensureRoot(paths);
    return withLock(rosterLockPath(paths.root), () => {
      // A session Paseo created late counts as listed too (session-listing.ts).
      const agents = runtimeFor(run, {
        runtime,
        root: sharedRoot(paths, env),
        env,
      }).list({ lateStarts: projectScope() }) as PaseoAgent[];
      assignRoster(paths.root, role, third, agents);
      out(`assigned ${role} in the private factory roster`);
      return 0;
    });
  }
  if (
    (action === 'stop' || action === 'start') &&
    role &&
    role !== 'lead' &&
    role !== 'releaseManager' &&
    args.length === 4 &&
    third === '--reason' &&
    validReason(reason)
  ) {
    if (isBuilderRole(ROLE_LABEL[role] ?? '')) {
      out('crewmill seat: builder slots are managed by the session cap');
      return 2;
    }
    updateSeat(paths, {
      role,
      action,
      reason: reason.trim(),
      at: now.toISOString(),
    });
    out(`recorded ${action} for ${role}`);
    return 0;
  }
  out(
    'usage: crewmill seat init [--repair-handover] | stop|start <role> --reason <reason> | assign <lead|g5|g6> <session> | launch lead --model <route> | import|pointers <legacy-program>',
  );
  return 2;
}
