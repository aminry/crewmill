import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { BUILDERS } from '../../builders.ts';
import type { Entry, Routes } from '../../capacity.ts';
import { withLock } from '../../lock.ts';
import { factoryPaths } from '../../log.ts';
import {
  FACTORY,
  PRODUCT,
  PRODUCT_REPO,
  PROJECT,
  REVIEW_ROLES,
  TASK_PROJECT,
} from '../../project.ts';
import { recycle, type PaseoAgent } from '../../recycle.ts';
import { dispatchReviews } from '../../review-runner.ts';
import type { RunResult, Runner } from '../../runner.ts';
import {
  INSTALLATION_LAUNCH_LOCK,
  type ProjectCaps,
} from '../../session-caps.ts';
import { current } from '../../state.ts';

interface WorkerConfig {
  mode: 'builder' | 'review';
  sharedRoot: string;
  projectHome: string;
  agentsFile: string;
  barrierDir?: string;
  workerId: string;
  launchDelayMs?: number;
  /** Simulate Paseo listing lag: return the new agent ID without adding it to `agentsFile`. */
  omitFromRegistryAfterRun?: boolean;
  /** Simulate an unconfirmed launch (`paseo run` exits non-zero after potentially starting). */
  unconfirmedLaunch?: boolean;
  projectCaps: ProjectCaps;
  reviewLimits?: { g5: number; g6: number };
  launchLockOptions?: { timeoutMs?: number };
  issue?: number;
  checkout?: string;
  program?: string;
  scratch: string;
  prNumber?: number;
  prHead?: string;
  resultFile: string;
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleep(ms: number) {
  Atomics.wait(sleeper, 0, 0, ms);
}

const config = JSON.parse(
  readFileSync(process.argv[2]!, 'utf8'),
) as WorkerConfig;

const NOW = '2026-12-10T10:00:00Z';
const SONNET: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-6',
  thinking: 'high',
  mode: 'auto',
};
const ROUTES: Routes = {
  ...Object.fromEntries(BUILDERS.map((role) => [role, [SONNET]])),
  [REVIEW_ROLES.g5.label]: [SONNET],
  [REVIEW_ROLES.g6.label]: [SONNET],
};

function readAgents(): PaseoAgent[] {
  return withLock(
    `${config.agentsFile}.lock`,
    () => JSON.parse(readFileSync(config.agentsFile, 'utf8')) as PaseoAgent[],
  );
}

function appendAgent(agent: PaseoAgent) {
  withLock(`${config.agentsFile}.lock`, () => {
    const list = JSON.parse(
      readFileSync(config.agentsFile, 'utf8'),
    ) as PaseoAgent[];
    list.push(agent);
    const tmp = `${config.agentsFile}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(list));
    renameSync(tmp, config.agentsFile);
  });
}

function waitBarrier() {
  if (!config.barrierDir) return;
  writeFileSync(
    join(config.barrierDir, `ready-${config.workerId}`),
    String(process.pid),
  );
  const deadline = Date.now() + 15_000;
  while (!existsSync(join(config.barrierDir, 'go'))) {
    if (Date.now() > deadline)
      throw new Error(`barrier timeout for ${config.workerId}`);
    sleep(5);
  }
}

function lockOwnerPid(lockPath: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(join(lockPath, 'owner'), 'utf8')) as {
      pid?: number;
    };
    return typeof raw.pid === 'number' ? raw.pid : null;
  } catch {
    return null;
  }
}

const launches: {
  id: string;
  heldInstallLockBySelf: boolean;
  labels: Record<string, string>;
}[] = [];
const archivedWorkspaces: string[] = [];
const outLines: string[] = [];
let workspacesCreated = 0;

const parseLabels = (args: string[]) => {
  const labels: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== '--label') continue;
    const raw = args[i + 1] ?? '';
    const eq = raw.indexOf('=');
    if (eq > 0) labels[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return labels;
};

const flagValue = (args: string[], flag: string) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const run: Runner = (command, args): RunResult => {
  const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
  if (command === 'paseo') {
    if (args[0] === 'permit') return ok('[]');
    if (args[0] === 'project' && args[1] === 'ls')
      return ok(JSON.stringify([{ projectId: PRODUCT.paseoProjectId }]));
    if (args[0] === 'ls') return ok(JSON.stringify(readAgents()));
    if (args[0] === 'workspace' && args[1] === 'ls') return ok('[]');
    if (args[0] === 'workspace' && args[1] === 'create') {
      waitBarrier();
      workspacesCreated += 1;
      const cwd =
        flagValue(args, '--isolation') === 'local'
          ? flagValue(args, '--path')!
          : join(
              config.program ?? config.scratch,
              `wt-${config.workerId}-${workspacesCreated}`,
            );
      mkdirSync(cwd, { recursive: true });
      const hex = `${workspacesCreated}`.padStart(8, '0');
      const tag = config.workerId
        .replace(/[^0-9a-f]/gi, '')
        .padEnd(8, 'a')
        .slice(0, 8)
        .toLowerCase();
      return ok(JSON.stringify({ workspaceId: `wks_${tag}${hex}`, cwd }));
    }
    if (args[0] === 'workspace' && args[1] === 'archive') {
      if (args[2]) archivedWorkspaces.push(args[2]);
      return ok('');
    }
    if (args[0] === 'run') {
      const heldInstallLockBySelf =
        lockOwnerPid(join(config.sharedRoot, INSTALLATION_LAUNCH_LOCK)) ===
        process.pid;
      if (config.launchDelayMs) sleep(config.launchDelayMs);
      const id = randomUUID();
      const labels = parseLabels(args);
      const workspaceId = flagValue(args, '--workspace');
      const provider =
        flagValue(args, '--provider') ?? 'claude/claude-sonnet-5-6';
      const name =
        flagValue(args, '--title') ??
        `${TASK_PROJECT.prefix} ${labels.role ?? ''}`;
      if (config.unconfirmedLaunch) {
        launches.push({ id, heldInstallLockBySelf, labels });
        return { code: 1, stdout: '', stderr: 'connection reset' };
      }
      if (!config.omitFromRegistryAfterRun) {
        appendAgent({
          id,
          name,
          status: 'running',
          workspaceId,
          provider,
          labels,
        });
      }
      launches.push({ id, heldInstallLockBySelf, labels });
      return ok(JSON.stringify({ id, agentId: id }));
    }
    if (args[0] === 'inspect') {
      const target = readAgents().find((a) => a.id === args[1]);
      return ok(
        JSON.stringify({
          Id: args[1],
          Name: target?.name ?? 'agent',
          Mode: 'auto',
          Model: 'claude-sonnet-5-6',
          Cwd: config.checkout ?? config.scratch,
          Archived: !target,
          CreatedAt: NOW,
          UpdatedAt: NOW,
        }),
      );
    }
    return ok('');
  }
  if (command === 'gh' && args[0] === 'api') {
    const path = args[1] ?? '';
    if (path.includes('/pulls/') && !path.includes('/files')) {
      return ok(
        JSON.stringify({
          number: config.prNumber ?? 301,
          state: 'open',
          draft: false,
          body: '## Proof plan\n\n- Tested.\n',
          labels: [],
          changed_files: 1,
          base: { sha: '0'.repeat(40), ref: PRODUCT.base },
          head: {
            sha: config.prHead ?? 'a'.repeat(40),
            ref: 'feature/test',
            repo: { full_name: PRODUCT_REPO },
          },
        }),
      );
    }
    if (path.includes('/pulls/') && path.includes('/files')) {
      return ok(
        JSON.stringify([{ filename: 'src/index.ts', status: 'modified' }]),
      );
    }
    if (path.includes('/issues/') && path.includes('/comments'))
      return ok('[]');
    if (path.includes('/issues/') && path.includes('/dependencies/blocked_by'))
      return ok('[]');
    if (path.includes('/issues/')) {
      return ok(
        JSON.stringify({
          number: config.issue ?? 4100,
          title: `Task ${config.issue ?? 4100}`,
          state: 'open',
          labels: [
            { name: 'role:backend' },
            { name: 'wave:factory' },
            { name: 'epic:FAC' },
            { name: 'ready' },
          ],
          body: '',
        }),
      );
    }
    if (path.includes('/pulls?')) return ok('[]');
    if (path.includes('/commits/') && path.includes('/check-runs'))
      return ok(JSON.stringify({ check_runs: [] }));
    if (path.includes('/commits/') && path.includes('/status'))
      return ok(JSON.stringify({ statuses: [] }));
    if (path.includes('/compare/'))
      return ok(JSON.stringify({ files: [{ filename: 'src/index.ts' }] }));
    return ok('[]');
  }
  if (command === 'git') return ok('');
  return {
    code: 1,
    stdout: '',
    stderr: `unexpected command: ${command} ${args.join(' ')}`,
  };
};

const paths = factoryPaths({ FACTORY_HOME: config.projectHome });
let result: string | undefined;

if (config.mode === 'builder') {
  result = recycle(
    {
      paths,
      run,
      now: () => new Date(NOW),
      mode: 'on',
      program: config.program!,
      roots: [config.program!, config.checkout!],
      checkout: config.checkout!,
      scratch: config.scratch,
      routes: ROUTES,
      // A fork runs outside Vitest's host mock. Both contenders must reach
      // workspace creation before either may acquire the launch lock.
      hostHold: () => null,
      maxBuilderSessions: 9,
      projectCaps: config.projectCaps,
      launchLockOptions: config.launchLockOptions,
      out: (line) => outLines.push(line),
    },
    current(paths),
  );
} else {
  dispatchReviews({
    paths,
    run,
    now: () => new Date(NOW),
    scratch: config.scratch,
    routes: ROUTES,
    seenLimits: () => [],
    reviewLimits: config.reviewLimits ?? { g5: 10, g6: 8 },
    projectCaps: config.projectCaps,
    launchLockOptions: config.launchLockOptions,
    out: (line) => outLines.push(line),
  });
  result = 'dispatched';
}

writeFileSync(
  config.resultFile,
  JSON.stringify({
    workerId: config.workerId,
    team: PROJECT.team,
    repo: PRODUCT_REPO,
    factoryRepo: FACTORY.repo,
    result,
    launches,
    archivedWorkspaces,
    outLines,
  }),
);
