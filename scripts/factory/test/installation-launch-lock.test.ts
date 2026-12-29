import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { BUILDERS } from '../builders.ts';
import type { Entry, Routes } from '../capacity.ts';
import { appendLines, factoryPaths, sharedRoot } from '../log.ts';
import { releaseLocksOf } from '../pass-watchdog.ts';
import { PRODUCT, PRODUCT_REPO, PROJECT, REVIEW_ROLES } from '../project.ts';
import { recycle, type PaseoAgent } from '../recycle.ts';
import { runtimeFor } from '../runtime/index.ts';
import { RuntimeError } from '../runtime/runtime.ts';
import { readDispatch } from '../review-dispatch.ts';
import {
  enqueueReview,
  readReviews,
  REVIEW_LABEL,
  REVIEW_ROLLOUT,
} from '../review-request.ts';
import { dispatchReviews } from '../review-runner.ts';
import type { RunResult, Runner } from '../runner.ts';
import { saveSeatState } from '../seat-state.ts';
import {
  INSTALLATION_LAUNCH_LOCK,
  installationLaunchLockPath,
  readPendingLaunches,
  type ProjectCaps,
} from '../session-caps.ts';
import { current } from '../state.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const WORKER = join(
  import.meta.dirname,
  'fixtures',
  'installation-launch-worker.ts',
);
const NOW = '2026-12-10T10:00:00.000Z';
const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const HEAD = 'a'.repeat(40);
const HOLDER_PID = 2 ** 22 + 11;
const HOLDER_OWNER = { pid: HOLDER_PID, start: 'Tue Dec  1 06:00:00 2026' };

const SONNET: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-6',
  thinking: 'high',
  mode: 'auto',
};
const ONE_ENTRY: Routes = {
  ...Object.fromEntries(BUILDERS.map((role) => [role, [SONNET]])),
  [REVIEW_ROLES.g5.label]: [SONNET],
  [REVIEW_ROLES.g6.label]: [SONNET],
};

const savedInstallHome = process.env.FACTORY_INSTALLATION_HOME;
afterEach(() => {
  if (savedInstallHome === undefined)
    delete process.env.FACTORY_INSTALLATION_HOME;
  else process.env.FACTORY_INSTALLATION_HOME = savedInstallHome;
});

function holdLock(path: string, owner = HOLDER_OWNER) {
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, 'owner'), JSON.stringify(owner), { mode: 0o600 });
}

function lockFiles(dir: string) {
  return readdirSync(dir).filter((name) => /\.lock(\.breaker)?$/.test(name));
}

function prepareProjectHome(
  projectHome: string,
  options: {
    issues?: number[];
    reviewSessionsEnabled?: boolean;
    queuedReviews?: { number: number; reviewer: 'g5' | 'g6'; head?: string }[];
  } = {},
) {
  mkdirSync(projectHome, { recursive: true, mode: 0o700 });
  const paths = factoryPaths({ FACTORY_HOME: projectHome });
  saveSeatState(projectHome, []);
  writeFileSync(
    join(projectHome, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${LEAD} | Claude |`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(projectHome, 'recycle-seen.json'),
    JSON.stringify(
      Object.fromEntries(
        BUILDERS.map((slot) => [
          slot,
          { since: '2026-12-10T09:50:00Z', seen: '2026-12-10T09:50:00Z' },
        ]),
      ),
    ),
  );
  if (options.reviewSessionsEnabled)
    writeFileSync(join(projectHome, REVIEW_ROLLOUT), '');
  if (options.issues?.length) {
    appendLines(
      paths,
      options.issues.map((issue) =>
        JSON.stringify({
          v: 1,
          ts: '2026-12-10T08:00:00Z',
          by: 'collector:test',
          op: 'set',
          subject: `issue:${issue}`,
          state: 'open',
          fields: {
            task_role: 'backend',
            wave: 'factory',
          },
        }),
      ),
    );
  }
  for (const review of options.queuedReviews ?? []) {
    enqueueReview(
      paths,
      {
        repo: PRODUCT_REPO,
        number: review.number,
        reviewer: review.reviewer,
        head: review.head ?? HEAD,
        proofPlan: false,
      },
      new Date(NOW),
    );
  }
  return paths;
}

function makeSiblingProductCheckout(team: string, prefix: string) {
  const dir = testTempDir(`sibling-product-${team}-`);
  return exampleProjectCheckout(dir, (settings) => {
    (settings.project as Record<string, unknown>).team = team;
    (settings.task as Record<string, unknown>).prefix = prefix;
    delete settings.scratchSweep;
  });
}

interface WorkerSummary {
  workerId: string;
  team: string;
  result: string;
  launches: {
    id: string;
    heldInstallLockBySelf: boolean;
    labels: Record<string, string>;
  }[];
  archivedWorkspaces: string[];
  outLines: string[];
}

function spawnWorker(
  configPath: string,
  env: Record<string, string>,
): { done: Promise<number | null>; stderr: () => string } {
  const proc = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      WORKER,
      configPath,
    ],
    {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  proc.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<number | null>((resolve) =>
    proc.on('exit', (code) => resolve(code)),
  );
  return { done, stderr: () => stderr };
}

async function waitForFiles(
  paths: string[],
  procs: { done: Promise<number | null>; stderr: () => string }[],
  timeoutMs = 15_000,
) {
  let exited: string | null = null;
  for (const proc of procs) {
    void proc.done.then((code) => {
      exited = `worker exited early with code ${code}: ${proc.stderr()}`;
    });
  }
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((p) => existsSync(p))) {
    if (exited) throw new Error(exited);
    if (Date.now() > deadline)
      throw new Error(
        `timed out waiting for ${paths.filter((p) => !existsSync(p)).join(', ')} (stderr: ${procs.map((p) => p.stderr()).join(' | ')})`,
      );
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('installation-launch.lock ordering, fail-closed, and busy behavior', () => {
  test('review launch obeys review-dispatch.lock -> installation-launch.lock (in sharedRoot) -> review-sessions.lock', () => {
    const shared = testTempDir('install-shared-');
    const projectHome = join(shared, 'projects', 'a');
    const scratch = testTempDir('install-scratch-');
    process.env.FACTORY_INSTALLATION_HOME = shared;
    const paths = prepareProjectHome(projectHome, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 301, reviewer: 'g5' }],
    });
    const installLock = installationLaunchLockPath(paths);
    expect(installLock).toBe(join(shared, INSTALLATION_LAUNCH_LOCK));
    const dispatchLock = join(projectHome, 'review-dispatch.lock');
    const sessionsLock = join(projectHome, 'review-sessions.lock');

    const observed: Record<
      string,
      { dispatch: boolean; install: boolean; sessions: boolean }
    > = {};
    let lsCalls = 0;
    const snapshot = () => ({
      dispatch: existsSync(dispatchLock),
      install: existsSync(installLock),
      sessions: existsSync(sessionsLock),
    });

    const run: Runner = (command, args): RunResult => {
      const ok = (stdout: string): RunResult => ({
        code: 0,
        stdout,
        stderr: '',
      });
      if (command === 'paseo' && args[0] === 'permit') return ok('[]');
      if (command === 'paseo' && args[0] === 'ls') {
        lsCalls += 1;
        if (lsCalls === 2) observed.capCheckLs = snapshot();
        return ok('[]');
      }
      if (command === 'paseo' && args[0] === 'workspace' && args[1] === 'ls')
        return ok('[]');
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      ) {
        observed.workspaceCreate = snapshot();
        const cwd = args[args.indexOf('--path') + 1]!;
        mkdirSync(cwd, { recursive: true });
        return ok(JSON.stringify({ workspaceId: 'wks_a0000001', cwd }));
      }
      if (command === 'paseo' && args[0] === 'run') {
        observed.paseoRun = snapshot();
        return ok(
          JSON.stringify({
            id: '11111111-1111-4222-8333-000000000001',
            agentId: '11111111-1111-4222-8333-000000000001',
          }),
        );
      }
      if (command === 'gh' && args[0] === 'api') {
        const path = args[1] ?? '';
        if (path.includes('/pulls/') && !path.includes('/files')) {
          observed.ghPull ??= snapshot();
          return ok(
            JSON.stringify({
              number: 301,
              state: 'open',
              body: '## Proof plan\n\n- Covered.\n',
              labels: [],
              changed_files: 1,
              base: { sha: '0'.repeat(40) },
              head: { sha: HEAD, repo: { full_name: PRODUCT_REPO } },
            }),
          );
        }
        if (path.includes('/pulls/') && path.includes('/files'))
          return ok(JSON.stringify([{ filename: 'src/a.ts' }]));
        return ok('[]');
      }
      return ok('');
    };

    const out: string[] = [];
    dispatchReviews({
      paths,
      run,
      now: () => new Date(NOW),
      scratch,
      routes: ONE_ENTRY,
      seenLimits: () => [],
      reviewLimits: { g5: 6, g6: 6 },
      projectCaps: { installation: 4, siblings: [] },
      out: (line) => out.push(line),
    });

    // GitHub reads and workspace creation happen outside installation-launch.lock.
    expect(observed.ghPull).toEqual({
      dispatch: true,
      install: false,
      sessions: false,
    });
    expect(observed.workspaceCreate).toEqual({
      dispatch: true,
      install: false,
      sessions: false,
    });
    // Pre-launch Paseo listing and `paseo run` run under installation-launch.lock,
    // without holding review-sessions.lock across Paseo calls.
    expect(observed.capCheckLs).toEqual({
      dispatch: true,
      install: true,
      sessions: false,
    });
    expect(observed.paseoRun).toEqual({
      dispatch: true,
      install: true,
      sessions: false,
    });
    expect(readReviews(paths)[0]?.status).toBe('active');
    expect(lockFiles(shared)).toEqual([]);
    expect(lockFiles(projectHome)).toEqual([]);
  });

  test('builder launch obeys recycle.lock -> installation-launch.lock (in sharedRoot) -> seat-state.lock', () => {
    const shared = testTempDir('install-shared-');
    const projectHome = join(shared, 'projects', 'a');
    const program = testTempDir('install-program-');
    const checkout = join(program, 'main');
    const scratch = testTempDir('install-scratch-');
    mkdirSync(join(program, 'handover'), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    process.env.FACTORY_INSTALLATION_HOME = shared;
    const paths = prepareProjectHome(projectHome, { issues: [4100] });

    const recycleLock = join(projectHome, 'recycle.lock');
    const installLock = installationLaunchLockPath(paths);
    const seatLock = join(projectHome, 'seat-state.lock');
    const snapshot = () => ({
      recycle: existsSync(recycleLock),
      install: existsSync(installLock),
      seat: existsSync(seatLock),
    });

    const observed: Record<
      string,
      { recycle: boolean; install: boolean; seat: boolean }
    > = {};
    let lsCalls = 0;

    const run: Runner = (command, args): RunResult => {
      const ok = (stdout: string): RunResult => ({
        code: 0,
        stdout,
        stderr: '',
      });
      if (command === 'paseo' && args[0] === 'project' && args[1] === 'ls')
        return ok(JSON.stringify([{ projectId: PRODUCT.paseoProjectId }]));
      if (command === 'paseo' && args[0] === 'permit') return ok('[]');
      if (command === 'paseo' && args[0] === 'ls') {
        // The global listing rides along with each plain one (session-listing.ts).
        if (!args.includes('--global')) lsCalls += 1;
        if (lsCalls === 3 && !args.includes('--global'))
          observed.lockedPreLaunchLs = snapshot();
        return ok(
          JSON.stringify([
            {
              id: LEAD,
              name: 'lead',
              status: 'idle',
              labels: { team: PROJECT.team, role: 'lead' },
            },
          ]),
        );
      }
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      ) {
        observed.workspaceCreate = snapshot();
        const cwd = join(scratch, 'wt-1');
        mkdirSync(cwd, { recursive: true });
        return ok(JSON.stringify({ workspaceId: 'wks_b0000001', cwd }));
      }
      if (command === 'paseo' && args[0] === 'run') {
        observed.paseoRun = snapshot();
        return ok(
          JSON.stringify({
            id: '22222222-1111-4222-8333-000000000001',
            agentId: '22222222-1111-4222-8333-000000000001',
          }),
        );
      }
      if (command === 'gh' && args[0] === 'api') {
        const path = args[1] ?? '';
        if (
          path.includes('/dependencies/blocked_by') ||
          path.includes('/pulls?')
        )
          return ok('[]');
        if (path.includes('/issues/'))
          return ok(
            JSON.stringify({
              number: 4100,
              title: 'Task 4100',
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
        return ok('[]');
      }
      return ok('');
    };

    const out: string[] = [];
    const result = recycle(
      {
        paths,
        run,
        now: () => new Date(NOW),
        mode: 'on',
        program,
        roots: [checkout, scratch],
        checkout,
        scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: { installation: 4, siblings: [] },
        out: (line) => out.push(line),
      },
      current(paths),
    );

    expect(result, out.join('\n')).toBe('done');
    expect(observed.workspaceCreate).toEqual({
      recycle: true,
      install: false,
      seat: false,
    });
    expect(observed.lockedPreLaunchLs).toEqual({
      recycle: true,
      install: true,
      seat: false,
    });
    expect(observed.paseoRun).toEqual({
      recycle: true,
      install: true,
      seat: true,
    });
    expect(lockFiles(shared)).toEqual([]);
    expect(lockFiles(projectHome)).toEqual([]);
  });

  test('a builder start the runtime refuses before running holds no pending launch under the cap', () => {
    const shared = testTempDir('install-refused-');
    const projectHome = join(shared, 'projects', 'a');
    const program = testTempDir('install-refused-program-');
    const checkout = join(program, 'main');
    const scratch = testTempDir('install-refused-scratch-');
    mkdirSync(join(program, 'handover'), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    process.env.FACTORY_INSTALLATION_HOME = shared;
    const paths = prepareProjectHome(projectHome, { issues: [4100] });
    const archived: string[] = [];
    const run: Runner = (command, args): RunResult => {
      const ok = (stdout: string): RunResult => ({
        code: 0,
        stdout,
        stderr: '',
      });
      if (command === 'paseo' && args[0] === 'project' && args[1] === 'ls')
        return ok(JSON.stringify([{ projectId: PRODUCT.paseoProjectId }]));
      if (command === 'paseo' && args[0] === 'permit') return ok('[]');
      if (command === 'paseo' && args[0] === 'ls')
        return ok(
          JSON.stringify([
            {
              id: LEAD,
              name: 'lead',
              status: 'idle',
              labels: { team: PROJECT.team, role: 'lead' },
            },
          ]),
        );
      if (command === 'paseo' && args[0] === 'workspace') {
        if (args[1] === 'archive') archived.push(args[2]!);
        const cwd = join(scratch, 'wt-1');
        mkdirSync(cwd, { recursive: true });
        return ok(JSON.stringify({ workspaceId: 'wks_b0000001', cwd }));
      }
      if (command === 'gh' && args[0] === 'api') {
        const path = args[1] ?? '';
        if (path.includes('/issues/') && !path.includes('/dependencies/'))
          return ok(
            JSON.stringify({
              number: 4100,
              title: 'Task 4100',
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
        return ok('[]');
      }
      return ok('');
    };
    const base = runtimeFor(run, { root: sharedRoot(paths) });
    let starts = 0;
    const out: string[] = [];
    recycle(
      {
        paths,
        run,
        runtime: {
          ...base,
          start: () => {
            starts++;
            throw new RuntimeError('the title would read as a flag', {
              reason: 'invalid-shape',
            });
          },
        },
        now: () => new Date(NOW),
        mode: 'on',
        program,
        roots: [checkout, scratch],
        checkout,
        scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: { installation: 4, siblings: [] },
        out: (line) => out.push(line),
      },
      current(paths),
    );
    // Every free builder slot tries, and none of them holds a cap slot.
    expect(starts, out.join('\n')).toBeGreaterThan(0);
    expect(out.join('\n')).toContain(
      'the runtime refused the start: the title would read as a flag',
    );
    expect(
      readPendingLaunches(paths, Date.parse(NOW), {
        FACTORY_INSTALLATION_HOME: shared,
      }),
    ).toEqual([]);
    expect(archived).toEqual(Array(starts).fill('wks_b0000001'));
    expect(lockFiles(shared)).toEqual([]);
  });

  test('review launch fails closed and skips cleanly when installation-launch.lock is busy or broken', () => {
    const shared = testTempDir('install-shared-busy-');
    const projectHome = join(shared, 'projects', 'a');
    const scratch = testTempDir('install-scratch-busy-');
    process.env.FACTORY_INSTALLATION_HOME = shared;
    const paths = prepareProjectHome(projectHome, {
      reviewSessionsEnabled: true,
      queuedReviews: [
        { number: 311, reviewer: 'g5' },
        { number: 312, reviewer: 'g6' },
      ],
    });
    const installLock = installationLaunchLockPath(paths);
    holdLock(installLock);

    const launches: string[][] = [];
    const run: Runner = (command, args): RunResult => {
      const ok = (stdout: string): RunResult => ({
        code: 0,
        stdout,
        stderr: '',
      });
      if (command === 'paseo' && args[0] === 'permit') return ok('[]');
      if (command === 'paseo' && args[0] === 'ls') return ok('[]');
      if (command === 'paseo' && args[0] === 'workspace' && args[1] === 'ls')
        return ok('[]');
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      ) {
        const cwd = args[args.indexOf('--path') + 1]!;
        mkdirSync(cwd, { recursive: true });
        return ok(JSON.stringify({ workspaceId: 'wks_c0000001', cwd }));
      }
      if (command === 'paseo' && args[0] === 'run') {
        launches.push(args);
        return ok(
          JSON.stringify({ id: '33333333-1111-4222-8333-000000000001' }),
        );
      }
      if (command === 'gh' && args[0] === 'api') {
        const path = args[1] ?? '';
        if (path.includes('/pulls/') && !path.includes('/files'))
          return ok(
            JSON.stringify({
              number: 311,
              state: 'open',
              body: '## Proof plan\n\n- Covered.\n',
              labels: [],
              changed_files: 1,
              base: { sha: '0'.repeat(40) },
              head: { sha: HEAD, repo: { full_name: PRODUCT_REPO } },
            }),
          );
        if (path.includes('/pulls/') && path.includes('/files'))
          return ok(JSON.stringify([{ filename: 'src/a.ts' }]));
        return ok('[]');
      }
      return ok('');
    };

    const out: string[] = [];
    dispatchReviews({
      paths,
      run,
      now: () => new Date(NOW),
      scratch,
      routes: ONE_ENTRY,
      seenLimits: () => [],
      reviewLimits: { g5: 6, g6: 6 },
      projectCaps: { installation: 4, siblings: [] },
      launchLockOptions: { timeoutMs: 25, alive: () => true },
      out: (line) => out.push(line),
    });

    expect(launches).toHaveLength(0);
    // Both rows rolled back cleanly with zero attempts and no 5-min retry penalty,
    // and G6 was skipped without burning a second lock wait.
    expect(readReviews(paths)).toMatchObject([
      { number: 311, reviewer: 'g5', status: 'queued', attempts: 0 },
      { number: 312, reviewer: 'g6', status: 'queued', attempts: 0 },
    ]);
    expect(readReviews(paths).every((r) => r.retryAt === undefined)).toBe(true);
    expect(
      out.filter((l) => l.includes('busy: installation launch lock is held')),
    ).toHaveLength(1);
    expect(readDispatch(paths).job).toBe(NOW);

    // Broken lock path (file where lock directory goes): fail closed, roll back,
    // and stop the remaining queued roles without repeating GitHub/workspace work.
    const shared2 = testTempDir('install-shared-broken-');
    const projectHome2 = join(shared2, 'projects', 'a');
    process.env.FACTORY_INSTALLATION_HOME = shared2;
    const paths2 = prepareProjectHome(projectHome2, {
      reviewSessionsEnabled: true,
      queuedReviews: [
        { number: 313, reviewer: 'g5' },
        { number: 314, reviewer: 'g6' },
      ],
    });
    writeFileSync(installationLaunchLockPath(paths2), 'not-a-dir');
    const out2: string[] = [];
    dispatchReviews({
      paths: paths2,
      run,
      now: () => new Date(NOW),
      scratch,
      routes: ONE_ENTRY,
      seenLimits: () => [],
      reviewLimits: { g5: 6, g6: 6 },
      projectCaps: { installation: 4, siblings: [] },
      launchLockOptions: { timeoutMs: 25 },
      out: (line) => out2.push(line),
    });
    expect(launches).toHaveLength(0);
    expect(readReviews(paths2)).toMatchObject([
      { number: 313, reviewer: 'g5', status: 'queued', attempts: 0 },
      { number: 314, reviewer: 'g6', status: 'queued', attempts: 0 },
    ]);
    expect(readReviews(paths2).every((r) => r.retryAt === undefined)).toBe(
      true,
    );
    expect(
      out2.filter((l) =>
        l.includes(
          'REVIEW ACTION: could not take installation launch lock before starting',
        ),
      ),
    ).toHaveLength(1);
  });

  test('builder launch re-checks cap under installation-launch.lock and fails closed on busy, broken, or unreadable listing', () => {
    const setupBuilder = (issues: number[]) => {
      const shared = testTempDir('install-builder-shared-');
      const projectHome = join(shared, 'projects', 'a');
      const program = testTempDir('install-builder-program-');
      const checkout = join(program, 'main');
      const scratch = testTempDir('install-builder-scratch-');
      mkdirSync(join(program, 'handover'), { recursive: true });
      mkdirSync(checkout, { recursive: true });
      process.env.FACTORY_INSTALLATION_HOME = shared;
      const paths = prepareProjectHome(projectHome, { issues });
      return { shared, projectHome, program, checkout, scratch, paths };
    };

    const makeRunner = (opts: {
      agents: PaseoAgent[];
      scratch: string;
      onWorkspaceCreate?: () => void;
      failLockedList?: boolean;
    }) => {
      const launches: string[][] = [];
      const archived: string[] = [];
      let lsCalls = 0;
      const run: Runner = (command, args): RunResult => {
        const ok = (stdout: string): RunResult => ({
          code: 0,
          stdout,
          stderr: '',
        });
        if (command === 'paseo' && args[0] === 'project' && args[1] === 'ls')
          return ok(JSON.stringify([{ projectId: PRODUCT.paseoProjectId }]));
        if (command === 'paseo' && args[0] === 'permit') return ok('[]');
        if (command === 'paseo' && args[0] === 'ls') {
          // The global listing rides along with each plain one (session-listing.ts).
          if (!args.includes('--global')) lsCalls += 1;
          if (opts.failLockedList && lsCalls >= 3)
            return { code: 1, stdout: '', stderr: 'daemon unavailable' };
          return ok(JSON.stringify(opts.agents));
        }
        if (
          command === 'paseo' &&
          args[0] === 'workspace' &&
          args[1] === 'create'
        ) {
          opts.onWorkspaceCreate?.();
          const cwd = join(opts.scratch, `wt-${archived.length + 1}`);
          mkdirSync(cwd, { recursive: true });
          return ok(
            JSON.stringify({
              workspaceId: `wks_d000000${archived.length + 1}`,
              cwd,
            }),
          );
        }
        if (
          command === 'paseo' &&
          args[0] === 'workspace' &&
          args[1] === 'archive'
        ) {
          archived.push(args[2]!);
          return ok('');
        }
        if (command === 'paseo' && args[0] === 'run') {
          launches.push(args);
          return ok(
            JSON.stringify({ id: '44444444-1111-4222-8333-000000000001' }),
          );
        }
        if (command === 'gh' && args[0] === 'api') {
          const path = args[1] ?? '';
          if (
            path.includes('/dependencies/blocked_by') ||
            path.includes('/pulls?')
          )
            return ok('[]');
          const match = /\/issues\/(\d+)$/.exec(path);
          if (match)
            return ok(
              JSON.stringify({
                number: Number(match[1]),
                title: `Task ${match[1]}`,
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
          return ok('[]');
        }
        return ok('');
      };
      return { run, launches, archived };
    };

    // Case 1: Sibling session appears during workspace creation and fills cap 3/3.
    const c1 = setupBuilder([4100]);
    const agents1: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: PROJECT.team, role: 'lead' },
      },
      {
        id: '55555555-1111-4222-8333-000000000001',
        name: 'own-b',
        status: 'running',
        labels: { team: PROJECT.team, role: 'backend-b' },
      },
      {
        id: '55555555-1111-4222-8333-000000000002',
        name: 'sib-rev',
        status: 'running',
        labels: {
          team: 'other',
          role: 'reviewer',
          [REVIEW_LABEL]: 'eeee0001-1111-4222-8333-000000000001',
        },
      },
    ];
    const r1 = makeRunner({
      agents: agents1,
      scratch: c1.scratch,
      onWorkspaceCreate: () => {
        agents1.push({
          id: '55555555-1111-4222-8333-000000000003',
          name: 'mid-create-sib',
          status: 'running',
          labels: { team: 'other', role: 'other-a' },
        });
      },
    });
    const out1: string[] = [];
    recycle(
      {
        paths: c1.paths,
        run: r1.run,
        now: () => new Date(NOW),
        mode: 'on',
        program: c1.program,
        roots: [c1.checkout, c1.scratch],
        checkout: c1.checkout,
        scratch: c1.scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: {
          installation: 3,
          siblings: [
            { team: 'other', roles: ['other-a'], reviewRoles: ['reviewer'] },
          ],
        },
        out: (line) => out1.push(line),
      },
      current(c1.paths),
    );
    expect(r1.launches).toHaveLength(0);
    expect(r1.archived).toEqual(['wks_d0000001']);
    expect(out1.join('\n')).toContain("the installation's cap is 3");
    // Sighting preserved so the next tick can start once a slot opens.
    expect(
      JSON.parse(
        readFileSync(join(c1.projectHome, 'recycle-seen.json'), 'utf8'),
      ),
    ).toHaveProperty('backend-a');

    // Case 2: Listing fails inside installation-launch.lock -> fail closed ('refused').
    const c2 = setupBuilder([4101]);
    const r2 = makeRunner({
      agents: [
        {
          id: LEAD,
          name: 'lead',
          status: 'idle',
          labels: { team: PROJECT.team, role: 'lead' },
        },
      ],
      scratch: c2.scratch,
      failLockedList: true,
    });
    const out2: string[] = [];
    const res2 = recycle(
      {
        paths: c2.paths,
        run: r2.run,
        now: () => new Date(NOW),
        mode: 'on',
        program: c2.program,
        roots: [c2.checkout, c2.scratch],
        checkout: c2.checkout,
        scratch: c2.scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: { installation: 3, siblings: [] },
        out: (line) => out2.push(line),
      },
      current(c2.paths),
    );
    expect(res2).toBe('refused');
    expect(r2.launches).toHaveLength(0);
    expect(r2.archived).toEqual(['wks_d0000001']);
    expect(out2.join('\n')).toContain('the session list could not be read');

    // Case 3: installation-launch.lock held past bounded wait -> skips cleanly,
    // archives workspace, and holds remaining slots in this tick without re-waiting.
    const c3 = setupBuilder([4102, 4103]);
    holdLock(installationLaunchLockPath(c3.paths));
    const r3 = makeRunner({
      agents: [
        {
          id: LEAD,
          name: 'lead',
          status: 'idle',
          labels: { team: PROJECT.team, role: 'lead' },
        },
      ],
      scratch: c3.scratch,
    });
    const out3: string[] = [];
    const res3 = recycle(
      {
        paths: c3.paths,
        run: r3.run,
        now: () => new Date(NOW),
        mode: 'on',
        program: c3.program,
        roots: [c3.checkout, c3.scratch],
        checkout: c3.checkout,
        scratch: c3.scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: { installation: 4, siblings: [] },
        launchLockOptions: { timeoutMs: 25, alive: () => true },
        out: (line) => out3.push(line),
      },
      current(c3.paths),
    );
    expect(res3).toBe('idle');
    expect(r3.launches).toHaveLength(0);
    expect(r3.archived).toEqual(['wks_d0000001']);
    expect(out3.join('\n')).toContain(
      'installation launch lock is busy; skipping start this tick',
    );
    expect(out3.join('\n')).toContain(
      'installation launch lock is busy; the next tick tries again',
    );

    // Case 4: Broken lock path (file instead of directory) -> fail closed ('failed').
    const c4 = setupBuilder([4104]);
    writeFileSync(installationLaunchLockPath(c4.paths), 'not-a-dir');
    const r4 = makeRunner({
      agents: [
        {
          id: LEAD,
          name: 'lead',
          status: 'idle',
          labels: { team: PROJECT.team, role: 'lead' },
        },
      ],
      scratch: c4.scratch,
    });
    const out4: string[] = [];
    const res4 = recycle(
      {
        paths: c4.paths,
        run: r4.run,
        now: () => new Date(NOW),
        mode: 'on',
        program: c4.program,
        roots: [c4.checkout, c4.scratch],
        checkout: c4.checkout,
        scratch: c4.scratch,
        routes: ONE_ENTRY,
        maxBuilderSessions: 9,
        projectCaps: { installation: 4, siblings: [] },
        launchLockOptions: { timeoutMs: 25 },
        out: (line) => out4.push(line),
      },
      current(c4.paths),
    );
    expect(res4).toBe('failed');
    expect(r4.launches).toHaveLength(0);
    expect(r4.archived).toEqual(['wks_d0000001']);
    expect(out4.join('\n')).toContain(
      'could not take the installation launch lock',
    );
  });

  test('pass-watchdog releaseLocksOf releases installation-launch.lock under sharedRoot', () => {
    const shared = testTempDir('install-watchdog-shared-');
    const projectHome = join(shared, 'projects', 'a');
    mkdirSync(projectHome, { recursive: true, mode: 0o700 });
    const lockPath = join(shared, INSTALLATION_LAUNCH_LOCK);
    holdLock(lockPath, HOLDER_OWNER);

    const released = releaseLocksOf([projectHome, shared], HOLDER_OWNER);
    expect(released).toContain(INSTALLATION_LAUNCH_LOCK);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('does not touch installation-launch.lock when caps.installation is unset', () => {
    const shared = testTempDir('install-uncapped-');
    const projectHome = join(shared, 'projects', 'a');
    const scratch = testTempDir('install-uncapped-scratch-');
    process.env.FACTORY_INSTALLATION_HOME = shared;
    const paths = prepareProjectHome(projectHome, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 320, reviewer: 'g5' }],
    });
    // Hold installation-launch.lock with an immortal owner: uncapped launches never touch it.
    holdLock(installationLaunchLockPath(paths));
    const run: Runner = (command, args): RunResult => {
      const ok = (stdout: string): RunResult => ({
        code: 0,
        stdout,
        stderr: '',
      });
      if (command === 'paseo' && args[0] === 'permit') return ok('[]');
      if (command === 'paseo' && args[0] === 'ls') return ok('[]');
      if (command === 'paseo' && args[0] === 'workspace' && args[1] === 'ls')
        return ok('[]');
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      ) {
        const cwd = args[args.indexOf('--path') + 1]!;
        mkdirSync(cwd, { recursive: true });
        return ok(JSON.stringify({ workspaceId: 'wks_e0000001', cwd }));
      }
      if (command === 'paseo' && args[0] === 'run')
        return ok(
          JSON.stringify({ id: '66666666-1111-4222-8333-000000000001' }),
        );
      if (command === 'gh' && args[0] === 'api') {
        const path = args[1] ?? '';
        if (path.includes('/pulls/') && !path.includes('/files'))
          return ok(
            JSON.stringify({
              number: 320,
              state: 'open',
              body: '## Proof plan\n\n- Covered.\n',
              labels: [],
              changed_files: 1,
              base: { sha: '0'.repeat(40) },
              head: { sha: HEAD, repo: { full_name: PRODUCT_REPO } },
            }),
          );
        if (path.includes('/pulls/') && path.includes('/files'))
          return ok(JSON.stringify([{ filename: 'src/a.ts' }]));
        return ok('[]');
      }
      return ok('');
    };
    dispatchReviews({
      paths,
      run,
      now: () => new Date(NOW),
      scratch,
      routes: ONE_ENTRY,
      seenLimits: () => [],
      reviewLimits: { g5: 6, g6: 6 },
      projectCaps: { siblings: [] },
      launchLockOptions: { timeoutMs: 10, alive: () => true },
      out: () => undefined,
    });
    expect(readReviews(paths)[0]?.status).toBe('active');
  });
});

describe('multi-process installation-cap contention at the final slot', () => {
  test('concurrent sibling builder (recycle) and review (dispatchReviews) cannot overshoot the final slot', async () => {
    const shared = testTempDir('contention-builder-review-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const programA = testTempDir('contention-prog-a-');
    const checkoutA = join(programA, 'main');
    const scratchA = testTempDir('contention-scratch-a-');
    const scratchB = testTempDir('contention-scratch-b-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(join(programA, 'handover'), { recursive: true });
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    prepareProjectHome(projectA, { issues: [4100] });
    const pathsB = prepareProjectHome(projectB, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 301, reviewer: 'g5' }],
    });

    // Installation cap = 4. Initial live sessions = 3 (1 shop builder + 1 blog builder + 1 blog review).
    // Exactly 1 final slot remains; both processes race simultaneously on installation-launch.lock.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: '77770001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77770002-1111-4222-8333-000000000002',
        name: 'blog-b',
        status: 'running',
        labels: { team: 'blog', role: 'backend-b' },
      },
      {
        id: '77770003-1111-4222-8333-000000000003',
        name: 'blog-rev',
        status: 'running',
        labels: {
          team: 'blog',
          role: 'reviewer',
          [REVIEW_LABEL]: '88880001-1111-4222-8333-000000000001',
        },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const capsA: ProjectCaps = {
      installation: 4,
      siblings: [
        {
          team: 'blog',
          roles: [...BUILDERS],
          reviewRoles: ['reviewer', 'security'],
        },
      ],
    };
    const capsB: ProjectCaps = {
      installation: 4,
      siblings: [
        {
          team: 'shop',
          roles: [...BUILDERS],
          reviewRoles: ['reviewer', 'security'],
        },
      ],
    };

    const cfgA = join(shared, 'worker-a.json');
    const cfgB = join(shared, 'worker-b.json');
    const resAFile = join(shared, 'res-a.json');
    const resBFile = join(shared, 'res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        barrierDir,
        workerId: 'a1',
        launchDelayMs: 120,
        projectCaps: capsA,
        issue: 4100,
        checkout: checkoutA,
        program: programA,
        scratch: scratchA,
        resultFile: resAFile,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        barrierDir,
        workerId: 'b1',
        launchDelayMs: 120,
        projectCaps: capsB,
        prNumber: 301,
        prHead: HEAD,
        scratch: scratchB,
        resultFile: resBFile,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });

    await waitForFiles(
      [join(barrierDir, 'ready-a1'), join(barrierDir, 'ready-b1')],
      [procA, procB],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeA, codeB] = await Promise.all([procA.done, procB.done]);
    expect(codeA, procA.stderr()).toBe(0);
    expect(codeB, procB.stderr()).toBe(0);

    const sumA = JSON.parse(readFileSync(resAFile, 'utf8')) as WorkerSummary;
    const sumB = JSON.parse(readFileSync(resBFile, 'utf8')) as WorkerSummary;
    const finalAgents = JSON.parse(
      readFileSync(agentsFile, 'utf8'),
    ) as PaseoAgent[];
    const nonLead = finalAgents.filter((a) => a.labels?.role !== 'lead');

    expect(nonLead).toHaveLength(4);
    expect(sumA.launches.length + sumB.launches.length).toBe(1);
    const winner = sumA.launches.length === 1 ? sumA : sumB;
    expect(winner.launches[0]!.heldInstallLockBySelf).toBe(true);

    if (sumA.launches.length === 0) {
      expect(sumA.archivedWorkspaces).toHaveLength(1);
      expect(sumA.outLines.join('\n')).toContain("the installation's cap is 4");
    } else {
      expect(readReviews(pathsB)[0]).toMatchObject({
        number: 301,
        status: 'queued',
        attempts: 0,
      });
      expect(readDispatch(pathsB)).toMatchObject({
        atInstallationCap: ['g5'],
        installationCap: { limit: 4, running: 4 },
      });
    }
    expect(lockFiles(shared)).toEqual([]);
    expect(lockFiles(projectA)).toEqual([]);
    expect(lockFiles(projectB)).toEqual([]);
  }, 30_000);

  // AC1 concurrency proof: exercises all five locks (recycle.lock,
  // review-dispatch.lock, installation-launch.lock, review-sessions.lock,
  // seat-state.lock) concurrently across two processes to prove no deadlock.
  // Cross-project overshoot prevention (AC3) is proven by the sibling tests
  // above and below, where neither project sees the other's review queue.
  test('same-project recycle and dispatchReviews race across all five locks without deadlock or overshoot', async () => {
    const shared = testTempDir('contention-same-project-');
    const projectHome = shared;
    const program = testTempDir('contention-same-prog-');
    const checkout = join(program, 'main');
    const scratch = testTempDir('contention-same-scratch-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(join(program, 'handover'), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    // Start with review-sessions.on enabled and NO queued reviews yet so recycle's
    // initial tickReviews pass finishes and releases review-dispatch.lock before
    // runTasks enters the workspace barrier.
    const paths = prepareProjectHome(projectHome, {
      issues: [4100],
      reviewSessionsEnabled: true,
    });

    // Cap = 4, 3 sessions running (1 own builder + 1 own review + 1 sibling builder).
    // With 1 own review already running, builders reserve 0 extra slots before PR #302
    // is queued, so both builder and review reach the final slot barrier.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: '77771001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77771002-1111-4222-8333-000000000002',
        name: 'shop-rev',
        status: 'running',
        labels: {
          team: 'shop',
          role: 'reviewer',
          [REVIEW_LABEL]: '88881001-1111-4222-8333-000000000001',
        },
      },
      {
        id: '77771003-1111-4222-8333-000000000003',
        name: 'other-b',
        status: 'running',
        labels: { team: 'other', role: 'other-a' },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const caps: ProjectCaps = {
      installation: 4,
      siblings: [
        { team: 'other', roles: ['other-a'], reviewRoles: ['reviewer'] },
      ],
    };
    const cfgBuilder = join(shared, 'same-builder.json');
    const cfgReview = join(shared, 'same-review.json');
    const resBuilder = join(shared, 'same-res-builder.json');
    const resReview = join(shared, 'same-res-review.json');
    writeFileSync(
      cfgBuilder,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome,
        agentsFile,
        barrierDir,
        workerId: 'aa',
        launchDelayMs: 120,
        projectCaps: caps,
        issue: 4100,
        checkout,
        program,
        scratch,
        resultFile: resBuilder,
      }),
    );
    writeFileSync(
      cfgReview,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome,
        agentsFile,
        barrierDir,
        workerId: 'bb',
        launchDelayMs: 120,
        projectCaps: caps,
        prNumber: 302,
        prHead: HEAD,
        scratch,
        resultFile: resReview,
      }),
    );

    const builderProc = spawnWorker(cfgBuilder, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectHome,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    // Wait until recycle holds recycle.lock and is creating the builder workspace.
    await waitForFiles([join(barrierDir, 'ready-aa')], [builderProc]);

    // Queue a G5 review now and start dispatchReviews concurrently in the same project home.
    enqueueReview(
      paths,
      {
        repo: PRODUCT_REPO,
        number: 302,
        reviewer: 'g5',
        head: HEAD,
        proofPlan: false,
      },
      new Date(NOW),
    );
    const reviewProc = spawnWorker(cfgReview, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectHome,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    await waitForFiles(
      [join(barrierDir, 'ready-bb')],
      [builderProc, reviewProc],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeBuilder, codeReview] = await Promise.all([
      builderProc.done,
      reviewProc.done,
    ]);
    expect(codeBuilder, builderProc.stderr()).toBe(0);
    expect(codeReview, reviewProc.stderr()).toBe(0);

    const sumBuilder = JSON.parse(
      readFileSync(resBuilder, 'utf8'),
    ) as WorkerSummary;
    const sumReview = JSON.parse(
      readFileSync(resReview, 'utf8'),
    ) as WorkerSummary;
    const finalAgents = JSON.parse(
      readFileSync(agentsFile, 'utf8'),
    ) as PaseoAgent[];
    const nonLead = finalAgents.filter((a) => a.labels?.role !== 'lead');

    expect(nonLead).toHaveLength(4);
    expect(sumBuilder.launches.length + sumReview.launches.length).toBe(1);
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);

  test('two sibling projects racing on builders at the final slot cannot overshoot', async () => {
    const shared = testTempDir('contention-two-builders-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const programA = testTempDir('contention-2b-prog-a-');
    const programB = testTempDir('contention-2b-prog-b-');
    const checkoutA = join(programA, 'main');
    const checkoutB = join(programB, 'main');
    const scratchA = testTempDir('contention-2b-scratch-a-');
    const scratchB = testTempDir('contention-2b-scratch-b-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(join(programA, 'handover'), { recursive: true });
    mkdirSync(join(programB, 'handover'), { recursive: true });
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(checkoutB, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    prepareProjectHome(projectA, { issues: [4201] });
    prepareProjectHome(projectB, { issues: [4202] });

    // Cap = 3, 2 sessions running (1 shop builder + 1 blog review) -> 1 final slot left.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: '77772001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77772002-1111-4222-8333-000000000002',
        name: 'blog-rev',
        status: 'running',
        labels: {
          team: 'blog',
          role: 'reviewer',
          [REVIEW_LABEL]: '88882001-1111-4222-8333-000000000001',
        },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const cfgA = join(shared, 'b-a.json');
    const cfgB = join(shared, 'b-b.json');
    const resA = join(shared, 'b-res-a.json');
    const resB = join(shared, 'b-res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        barrierDir,
        workerId: 'a2',
        launchDelayMs: 120,
        projectCaps: {
          installation: 3,
          siblings: [
            {
              team: 'blog',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        issue: 4201,
        checkout: checkoutA,
        program: programA,
        scratch: scratchA,
        resultFile: resA,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        barrierDir,
        workerId: 'b2',
        launchDelayMs: 120,
        projectCaps: {
          installation: 3,
          siblings: [
            {
              team: 'shop',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        issue: 4202,
        checkout: checkoutB,
        program: programB,
        scratch: scratchB,
        resultFile: resB,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });
    await waitForFiles(
      [join(barrierDir, 'ready-a2'), join(barrierDir, 'ready-b2')],
      [procA, procB],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeA, codeB] = await Promise.all([procA.done, procB.done]);
    expect(codeA, procA.stderr()).toBe(0);
    expect(codeB, procB.stderr()).toBe(0);

    const sumA = JSON.parse(readFileSync(resA, 'utf8')) as WorkerSummary;
    const sumB = JSON.parse(readFileSync(resB, 'utf8')) as WorkerSummary;
    const finalAgents = JSON.parse(
      readFileSync(agentsFile, 'utf8'),
    ) as PaseoAgent[];
    const nonLead = finalAgents.filter((a) => a.labels?.role !== 'lead');

    expect(
      nonLead,
      `A=${JSON.stringify(sumA)} B=${JSON.stringify(sumB)}`,
    ).toHaveLength(3);
    expect(sumA.launches.length + sumB.launches.length).toBe(1);
    const loser = sumA.launches.length === 0 ? sumA : sumB;
    expect(loser.archivedWorkspaces).toHaveLength(1);
    expect(loser.outLines.join('\n')).toContain("the installation's cap is 3");
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);

  test('two sibling projects hitting the zero-reviews deadlock breaker simultaneously launch only one review total', async () => {
    const shared = testTempDir('contention-deadlock-breaker-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const scratchA = testTempDir('contention-db-scratch-a-');
    const scratchB = testTempDir('contention-db-scratch-b-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(barrierDir, { recursive: true });

    const pathsA = prepareProjectHome(projectA, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 501, reviewer: 'g5' }],
    });
    const pathsB = prepareProjectHome(projectB, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 502, reviewer: 'g5' }],
    });

    // Cap = 4, 4 builders running, 0 reviews running: both projects are eligible
    // for the zero-reviews deadlock breaker, but only ONE review may launch.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: '77773001-1111-4222-8333-000000000001',
        name: 'shop-1',
        status: 'running',
        labels: { team: 'shop', role: 'backend-a' },
      },
      {
        id: '77773002-1111-4222-8333-000000000002',
        name: 'shop-2',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77773003-1111-4222-8333-000000000003',
        name: 'blog-1',
        status: 'running',
        labels: { team: 'blog', role: 'backend-a' },
      },
      {
        id: '77773004-1111-4222-8333-000000000004',
        name: 'blog-2',
        status: 'running',
        labels: { team: 'blog', role: 'backend-b' },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const cfgA = join(shared, 'db-a.json');
    const cfgB = join(shared, 'db-b.json');
    const resA = join(shared, 'db-res-a.json');
    const resB = join(shared, 'db-res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        barrierDir,
        workerId: 'a3',
        launchDelayMs: 120,
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'blog',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 501,
        prHead: HEAD,
        scratch: scratchA,
        resultFile: resA,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        barrierDir,
        workerId: 'b3',
        launchDelayMs: 120,
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'shop',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 502,
        prHead: HEAD,
        scratch: scratchB,
        resultFile: resB,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });
    await waitForFiles(
      [join(barrierDir, 'ready-a3'), join(barrierDir, 'ready-b3')],
      [procA, procB],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeA, codeB] = await Promise.all([procA.done, procB.done]);
    expect(codeA, procA.stderr()).toBe(0);
    expect(codeB, procB.stderr()).toBe(0);

    const sumA = JSON.parse(readFileSync(resA, 'utf8')) as WorkerSummary;
    const sumB = JSON.parse(readFileSync(resB, 'utf8')) as WorkerSummary;
    const finalAgents = JSON.parse(
      readFileSync(agentsFile, 'utf8'),
    ) as PaseoAgent[];

    // 4 builders + exactly 1 deadlock-breaker review = 5 (never 6).
    expect(finalAgents).toHaveLength(5);
    expect(sumA.launches.length + sumB.launches.length).toBe(1);
    const loserPaths = sumA.launches.length === 0 ? pathsA : pathsB;
    const loserPr = sumA.launches.length === 0 ? 501 : 502;
    expect(readReviews(loserPaths)[0]).toMatchObject({
      number: loserPr,
      status: 'queued',
      attempts: 0,
    });
    expect(readDispatch(loserPaths)).toMatchObject({
      atInstallationCap: ['g5'],
      installationCap: { limit: 4, running: 5 },
    });
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);

  test('bounded wait serializes and allows both launches when two slots remain', async () => {
    const shared = testTempDir('contention-two-slots-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const programA = testTempDir('contention-2s-prog-a-');
    const checkoutA = join(programA, 'main');
    const scratchA = testTempDir('contention-2s-scratch-a-');
    const scratchB = testTempDir('contention-2s-scratch-b-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(join(programA, 'handover'), { recursive: true });
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    prepareProjectHome(projectA, { issues: [4301] });
    const pathsB = prepareProjectHome(projectB, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 601, reviewer: 'g5' }],
    });

    // Cap = 5, 3 sessions running -> 2 slots remain: second waiter blocks on
    // installation-launch.lock (~120 ms), acquires it once released, and launches.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: '77774001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77774002-1111-4222-8333-000000000002',
        name: 'blog-b',
        status: 'running',
        labels: { team: 'blog', role: 'backend-b' },
      },
      {
        id: '77774003-1111-4222-8333-000000000003',
        name: 'blog-rev',
        status: 'running',
        labels: {
          team: 'blog',
          role: 'reviewer',
          [REVIEW_LABEL]: '88884001-1111-4222-8333-000000000001',
        },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const cfgA = join(shared, 'twoslots-a.json');
    const cfgB = join(shared, 'twoslots-b.json');
    const resA = join(shared, 'twoslots-res-a.json');
    const resB = join(shared, 'twoslots-res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        barrierDir,
        workerId: 'a4',
        launchDelayMs: 120,
        projectCaps: {
          installation: 5,
          siblings: [
            {
              team: 'blog',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        issue: 4301,
        checkout: checkoutA,
        program: programA,
        scratch: scratchA,
        resultFile: resA,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        barrierDir,
        workerId: 'b4',
        launchDelayMs: 120,
        projectCaps: {
          installation: 5,
          siblings: [
            {
              team: 'shop',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 601,
        prHead: HEAD,
        scratch: scratchB,
        resultFile: resB,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });
    await waitForFiles(
      [join(barrierDir, 'ready-a4'), join(barrierDir, 'ready-b4')],
      [procA, procB],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeA, codeB] = await Promise.all([procA.done, procB.done]);
    expect(codeA, procA.stderr()).toBe(0);
    expect(codeB, procB.stderr()).toBe(0);

    const sumA = JSON.parse(readFileSync(resA, 'utf8')) as WorkerSummary;
    const sumB = JSON.parse(readFileSync(resB, 'utf8')) as WorkerSummary;
    const finalAgents = JSON.parse(
      readFileSync(agentsFile, 'utf8'),
    ) as PaseoAgent[];
    const nonLead = finalAgents.filter((a) => a.labels?.role !== 'lead');

    expect(nonLead).toHaveLength(5);
    expect(sumA.launches).toHaveLength(1);
    expect(sumB.launches).toHaveLength(1);
    expect(sumA.launches[0]!.heldInstallLockBySelf).toBe(true);
    expect(sumB.launches[0]!.heldInstallLockBySelf).toBe(true);
    expect(readReviews(pathsB)[0]?.status).toBe('active');
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);

  test('pending launch record prevents overshoot even when Paseo listing lags behind paseo run', async () => {
    const shared = testTempDir('contention-delayed-list-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const programA = testTempDir('contention-dl-prog-a-');
    const checkoutA = join(programA, 'main');
    const scratchA = testTempDir('contention-dl-scratch-a-');
    const scratchB = testTempDir('contention-dl-scratch-b-');
    const barrierDir = join(shared, 'barrier');
    mkdirSync(join(programA, 'handover'), { recursive: true });
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });

    const pathsA = prepareProjectHome(projectA, { issues: [4401] });
    const pathsB = prepareProjectHome(projectB, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 701, reviewer: 'g5' }],
    });

    // Cap = 4, 3 sessions running -> 1 final slot left. Neither worker appends
    // its launched session to `agentsFile`, simulating Paseo listing lag past
    // `installation-launch.lock` release; `installation-launches.json` still
    // prevents overshoot across the two sibling projects.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: LEAD,
        name: 'lead',
        status: 'idle',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: '77775001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77775002-1111-4222-8333-000000000002',
        name: 'blog-b',
        status: 'running',
        labels: { team: 'blog', role: 'backend-b' },
      },
      {
        id: '77775003-1111-4222-8333-000000000003',
        name: 'blog-rev',
        status: 'running',
        labels: {
          team: 'blog',
          role: 'reviewer',
          [REVIEW_LABEL]: '88885001-1111-4222-8333-000000000001',
        },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const cfgA = join(shared, 'dl-a.json');
    const cfgB = join(shared, 'dl-b.json');
    const resA = join(shared, 'dl-res-a.json');
    const resB = join(shared, 'dl-res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'builder',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        barrierDir,
        workerId: 'a5',
        launchDelayMs: 100,
        omitFromRegistryAfterRun: true,
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'blog',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        issue: 4401,
        checkout: checkoutA,
        program: programA,
        scratch: scratchA,
        resultFile: resA,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        barrierDir,
        workerId: 'b5',
        launchDelayMs: 100,
        omitFromRegistryAfterRun: true,
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'shop',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 701,
        prHead: HEAD,
        scratch: scratchB,
        resultFile: resB,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });
    await waitForFiles(
      [join(barrierDir, 'ready-a5'), join(barrierDir, 'ready-b5')],
      [procA, procB],
    );
    writeFileSync(join(barrierDir, 'go'), '1');

    const [codeA, codeB] = await Promise.all([procA.done, procB.done]);
    expect(codeA, procA.stderr()).toBe(0);
    expect(codeB, procB.stderr()).toBe(0);

    const sumA = JSON.parse(readFileSync(resA, 'utf8')) as WorkerSummary;
    const sumB = JSON.parse(readFileSync(resB, 'utf8')) as WorkerSummary;
    // Even though Paseo's listing never showed the winner's new agent, only one launched.
    expect(sumA.launches.length + sumB.launches.length).toBe(1);
    const pending = readPendingLaunches(pathsA, Date.parse(NOW), {
      FACTORY_INSTALLATION_HOME: shared,
    });
    expect(pending).toHaveLength(1);
    if (sumA.launches.length === 0) {
      expect(sumA.archivedWorkspaces).toHaveLength(1);
      expect(sumA.outLines.join('\n')).toContain("the installation's cap is 4");
    } else {
      expect(readReviews(pathsB)[0]).toMatchObject({
        number: 701,
        status: 'queued',
        attempts: 0,
      });
      expect(readDispatch(pathsB)).toMatchObject({
        atInstallationCap: ['g5'],
        installationCap: { limit: 4, running: 4 },
      });
    }
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);

  test('unconfirmed launch records a pending slot so a sibling project cannot overshoot into it', async () => {
    const shared = testTempDir('contention-unconfirmed-');
    const projectA = join(shared, 'projects', 'shop');
    const projectB = join(shared, 'projects', 'blog');
    const siblingCheckout = makeSiblingProductCheckout('blog', 'blog');
    const scratchA = testTempDir('contention-unc-scratch-a-');
    const scratchB = testTempDir('contention-unc-scratch-b-');

    prepareProjectHome(projectA, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 801, reviewer: 'g5' }],
    });
    const pathsB = prepareProjectHome(projectB, {
      reviewSessionsEnabled: true,
      queuedReviews: [{ number: 802, reviewer: 'g5' }],
    });

    // Cap = 4, 3 sessions running -> 1 final slot. Project A's review launch
    // returns non-zero (unconfirmed); Project B then runs and must treat the
    // unconfirmed slot as occupied rather than launching a second session.
    const agentsFile = join(shared, 'paseo-agents.json');
    const initialAgents: PaseoAgent[] = [
      {
        id: '77776001-1111-4222-8333-000000000001',
        name: 'shop-b',
        status: 'running',
        labels: { team: 'shop', role: 'backend-b' },
      },
      {
        id: '77776002-1111-4222-8333-000000000002',
        name: 'blog-b',
        status: 'running',
        labels: { team: 'blog', role: 'backend-b' },
      },
      {
        id: '77776003-1111-4222-8333-000000000003',
        name: 'blog-rev',
        status: 'running',
        labels: {
          team: 'blog',
          role: 'reviewer',
          [REVIEW_LABEL]: '88886001-1111-4222-8333-000000000001',
        },
      },
    ];
    writeFileSync(agentsFile, JSON.stringify(initialAgents));

    const cfgA = join(shared, 'unc-a.json');
    const cfgB = join(shared, 'unc-b.json');
    const resA = join(shared, 'unc-res-a.json');
    const resB = join(shared, 'unc-res-b.json');
    writeFileSync(
      cfgA,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectA,
        agentsFile,
        workerId: 'a6',
        unconfirmedLaunch: true,
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'blog',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 801,
        prHead: HEAD,
        scratch: scratchA,
        resultFile: resA,
      }),
    );
    writeFileSync(
      cfgB,
      JSON.stringify({
        mode: 'review',
        sharedRoot: shared,
        projectHome: projectB,
        agentsFile,
        workerId: 'b6',
        projectCaps: {
          installation: 4,
          siblings: [
            {
              team: 'shop',
              roles: [...BUILDERS],
              reviewRoles: ['reviewer', 'security'],
            },
          ],
        },
        prNumber: 802,
        prHead: HEAD,
        scratch: scratchB,
        resultFile: resB,
      }),
    );

    const procA = spawnWorker(cfgA, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectA,
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    expect(await procA.done, procA.stderr()).toBe(0);

    const procB = spawnWorker(cfgB, {
      FACTORY_INSTALLATION_HOME: shared,
      FACTORY_HOME: projectB,
      FACTORY_PRODUCT_DIR: siblingCheckout,
    });
    expect(await procB.done, procB.stderr()).toBe(0);

    const sumB = JSON.parse(readFileSync(resB, 'utf8')) as WorkerSummary;
    expect(sumB.launches).toHaveLength(0);
    expect(readReviews(pathsB)[0]).toMatchObject({
      number: 802,
      status: 'queued',
      attempts: 0,
    });
    expect(readDispatch(pathsB)).toMatchObject({
      atInstallationCap: ['g5'],
      installationCap: { limit: 4, running: 4 },
    });
    expect(lockFiles(shared)).toEqual([]);
  }, 30_000);
});
