// The platform module: what differs between the machines an installation runs
// on. The scheduler that runs its jobs (scheduler.ts) and the folders that
// depend on the system are asked for here, so the rest of the factory names
// neither launchd nor systemd.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Runner } from '../runner.ts';
import { launchdPlistPath, launchdScheduler } from './launchd.ts';
import {
  schedulerKind,
  type Scheduler,
  type SchedulerDeps,
  type SchedulerKind,
} from './scheduler.ts';
import { systemdScheduler, systemdUnitDir, unitName } from './systemd.ts';

export * from './scheduler.ts';

/** The scheduler `kind` names, else the one `FACTORY_SCHEDULER` or this machine gives. */
export function createScheduler(
  deps: SchedulerDeps,
  kind: SchedulerKind = schedulerKind(deps.env ?? process.env),
): Scheduler {
  return kind === 'launchd' ? launchdScheduler(deps) : systemdScheduler(deps);
}

/** This process's own scheduler: its user's home and ID, and its environment. */
export function localScheduler(
  run: Runner,
  env: NodeJS.ProcessEnv = process.env,
): Scheduler {
  return createScheduler({
    run,
    userHome: env.HOME || homedir(),
    uid: process.getuid?.() ?? 0,
    env,
  });
}

/**
 * The temporary folder a job is given. launchd gives a job none, so it gets
 * the per-user one macOS asks for by name (`getconf DARWIN_USER_TEMP_DIR`),
 * which agents and the heavy slots share; on Linux the system's /tmp, where
 * the heavy slots are too.
 */
export function jobTempDir(run: Runner, kind: SchedulerKind): string {
  if (kind === 'systemd') return '/tmp';
  const result = run('getconf', ['DARWIN_USER_TEMP_DIR']);
  const dir = result.stdout.trim();
  if (result.code !== 0 || !dir)
    throw new Error('getconf DARWIN_USER_TEMP_DIR gave no folder');
  return dir;
}

/** The file that defines a job, without a scheduler to ask. */
export function jobDefinitionPath(
  userHome: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
  kind: SchedulerKind = schedulerKind(env),
): string {
  return kind === 'launchd'
    ? launchdPlistPath(userHome, label)
    : join(systemdUnitDir(userHome, env), unitName(label));
}
