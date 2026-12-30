import { seedRepository } from './project-fixture.ts';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { install, stub } from './product-pin-fixture.ts';
import { FACTORY } from '../project.ts';
import { factoryPaths } from '../log.ts';
import { selfCheckTemplate } from '../review-checklist.ts';
import { REVIEW_JOB_SECONDS } from '../review-dispatch.ts';
import { withReviews } from '../review-request.ts';
import { runtimeCommands } from '../runtime/standalone/adapters.ts';

vi.setConfig({ testTimeout: 120_000 });

/** The real installer and tick, with stand-ins for launchd and the system tools. */
function installation() {
  const { env: original, factory, root, bin } = install();
  const env = { ...original, PASEO_HOME: join(root, 'paseo') };
  mkdirSync(join(env.PASEO_HOME, 'agents'), { recursive: true });
  const home = env.FACTORY_HOME;
  const launchctlLog = join(root, 'launchctl.log');
  stub(bin, 'launchctl', `echo "$*" >> '${launchctlLog}'\ntest "$1" != print`);
  /** What launchctl was asked since the last read. */
  let read = 0;
  const launchctl = () => {
    const all = existsSync(launchctlLog)
      ? readFileSync(launchctlLog, 'utf8').split('\n').filter(Boolean)
      : [];
    const fresh = all.slice(read);
    read = all.length;
    return fresh;
  };
  const product = join(root, 'product-source');
  mkdirSync(join(home, 'app/.git'), { recursive: true });
  symlinkSync(product, join(home, 'product'));
  seedRepository(home, 'acme/shop');
  const shell = (
    script: string,
    args: string[],
    more: Record<string, string>,
  ) =>
    spawnSync('bash', [join(factory, 'scripts/factory', script), ...args], {
      env: {
        ...env,
        ...more,
        FACTORY_PRODUCT_DIR: product,
        ...(script === 'recycle/reviews-tick.sh'
          ? { FACTORY_RECYCLE: 'on' }
          : {}),
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
  const bash = (script: string, ...args: string[]) => shell(script, args, {});
  /** One review tick with more environment, non-blocking so idle waits can overlap. */
  const tickAsync = (more: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          'bash',
          [join(factory, 'scripts/factory/recycle/reviews-tick.sh')],
          {
            env: {
              ...env,
              ...more,
              FACTORY_PRODUCT_DIR: product,
              FACTORY_RECYCLE: 'on',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => (stdout += chunk));
        child.stderr.on('data', (chunk: string) => (stderr += chunk));
        const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      },
    );
  const agents = join(env.HOME, 'Library/LaunchAgents');
  const plist = (name: string) =>
    join(agents, `io.github.crewmill.${name}.plist`);
  const cli = (more: Record<string, string>, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(factory, 'scripts/factory/factory.ts'),
        ...args,
      ],
      {
        cwd: product,
        env: { ...env, FACTORY_PRODUCT_DIR: product, ...more },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  const reviews = (mode: string | undefined, ...args: string[]) =>
    cli(
      mode === undefined ? {} : { FACTORY_RECYCLE: mode },
      'reviews',
      ...args,
    );
  return {
    root,
    bin,
    factory,
    home,
    bash,
    tickAsync,
    plist,
    cli,
    reviews,
    launchctl,
  };
}

const HEAD = 'a'.repeat(40);
const AGENT = 'f0000000-0000-4000-8000-000000000001';

/**
 * Stand-ins for `gh` and `paseo` with one open pull request, which keep the
 * review session they are asked to start.
 */
function reviewSystem(bin: string, root: string, home?: string) {
  const state = join(root, 'review-system.json');
  const script = join(root, 'review-system.cjs');
  const write = (value: object) => writeFileSync(state, JSON.stringify(value));
  const body = selfCheckTemplate(['g5'], HEAD).replaceAll(
    '<what you checked>',
    'done',
  );
  const read = () =>
    JSON.parse(readFileSync(state, 'utf8')) as {
      agents: { id: string; status: string; workspaceId: string }[];
      workspaces: { workspaceId: string; cwd: string }[];
      launches: string[][];
      inspectDown?: boolean;
      hangList?: boolean;
      /** The \`gh\` calls made while the review queue lock was held. */
      ghUnderLock?: string[];
    };
  write({ agents: [], workspaces: [], launches: [] });
  writeFileSync(
    script,
    `const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const [tool, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'));
const value = (name) => args[args.indexOf(name) + 1];
const reply = (body) => {
  writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
  process.stdout.write(typeof body === 'string' ? body : JSON.stringify(body));
};
const refuse = () => {
  process.stderr.write('unexpected ' + tool + ' ' + args.join(' '));
  process.exit(1);
};
if (tool === 'gh' && ${JSON.stringify(home ?? '')}) {
  if (existsSync(${JSON.stringify(join(home ?? '', 'review-sessions.lock'))}))
    state.ghUnderLock = [...(state.ghUnderLock ?? []), args.join(' ')];
}
if (tool === 'gh') {
  const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
  if (/\\/pulls\\/42$/.test(path))
    reply({
      state: 'open',
      mergeable: true,
      head: { sha: '${HEAD}', repo: { full_name: '${FACTORY.repo}' } },
      base: { sha: '${'b'.repeat(40)}' },
      body: ${JSON.stringify(body)},
    });
  else if (path.includes('/pulls/42/files')) reply([{ filename: 'README.md' }]);
  else if (path.includes('/issues/42/comments')) reply([]);
  else if (path.includes('/compare/')) reply('diff --git a/a b/a\\n+ a\\n');
  else if (path.includes('/check-runs')) reply({ check_runs: [] });
  else refuse();
} else if (args[0] === 'ls' && state.hangList) {
  // A listing that never answers and ignores its timeout's SIGTERM.
  writeFileSync(
    ${JSON.stringify(join(root, 'hung-paseo.json'))},
    JSON.stringify({ pid: process.pid, stepFd: process.env.FACTORY_PASS_STEP_FD ?? null }),
  );
  process.on('SIGTERM', () => undefined);
  setInterval(() => undefined, 1000);
} else if (args[0] === 'ls') reply(state.agents);
else if (args[0] === 'permit' && args[1] === 'ls') reply([]);
else if (args[0] === 'workspace' && args[1] === 'ls') reply(state.workspaces);
else if (args[0] === 'workspace' && args[1] === 'create') {
  const workspace = { workspaceId: 'wks_1', cwd: value('--path') };
  state.workspaces.push(workspace);
  reply(workspace);
} else if (args[0] === 'run') {
  state.launches.push(args);
  state.agents.push({
    id: '${AGENT}',
    status: 'running',
    workspaceId: value('--workspace'),
    labels: Object.fromEntries(
      args.flatMap((arg, i) =>
        arg === '--label' ? [args[i + 1].split('=')] : [],
      ),
    ),
  });
  reply({ agentId: '${AGENT}' });
} else if (args[0] === 'inspect' && !state.inspectDown)
  reply({ Id: args[1], Archived: false });
else refuse();
`,
  );
  for (const tool of ['gh', 'paseo'])
    stub(bin, tool, `exec '${process.execPath}' '${script}' ${tool} "$@"`);
  return {
    read,
    change: (edit: (value: ReturnType<typeof read>) => void) => {
      const value = read();
      edit(value);
      write(value);
    },
  };
}

test('recycle/install.sh on installs the review job beside recycling, and dry or off removes it', () => {
  const { bash, plist, launchctl } = installation();
  const domain = `gui/${process.getuid!()}`;
  const job = (name: string) => `${domain}/io.github.crewmill.${name}`;
  // Each job is loaded again from its new plist; a removed one is checked unloaded.
  const load = (name: string) => [
    `bootout ${job(name)}`,
    `bootstrap ${domain} ${plist(name)}`,
  ];
  const unload = (name: string) => [
    `bootout ${job(name)}`,
    `print ${job(name)}`,
  ];
  const on = bash('recycle/install.sh', 'on');
  expect([on.status, on.stderr]).toEqual([0, '']);
  expect(launchctl()).toEqual([...load('recycle'), ...load('reviews')]);
  const installed = readFileSync(plist('reviews'), 'utf8');
  expect(installed).toContain('scripts/factory/recycle/reviews-tick.sh');
  expect(installed).toContain(
    `<key>StartInterval</key><integer>${REVIEW_JOB_SECONDS}</integer>`,
  );
  expect(installed).toContain('<key>FACTORY_RECYCLE</key><string>on</string>');
  expect(readFileSync(plist('recycle'), 'utf8')).toContain(
    '<key>StartInterval</key><integer>600</integer>',
  );

  expect(bash('recycle/install.sh', 'dry').status).toBe(0);
  expect(launchctl()).toEqual([...unload('reviews'), ...load('recycle')]);
  expect(existsSync(plist('reviews'))).toBe(false);
  expect(existsSync(plist('recycle'))).toBe(true);

  expect(bash('recycle/install.sh', 'on').status).toBe(0);
  expect(launchctl()).toEqual([...load('recycle'), ...load('reviews')]);
  expect(bash('recycle/install.sh', '--uninstall').status).toBe(0);
  expect(launchctl()).toEqual([...unload('recycle'), ...unload('reviews')]);
  expect(existsSync(plist('reviews'))).toBe(false);
  expect(existsSync(plist('recycle'))).toBe(false);
});

test('recycle/install.sh on a standalone installation needs the provider CLI on PATH, not paseo', () => {
  const { bin, factory, home, root, plist, launchctl } = installation();
  writeFileSync(
    join(home, 'installation-settings.json'),
    '{"version": 1, "runtime": "standalone"}\n',
  );
  // A PATH with the stand-ins and only the real tools the installer looks
  // for, so no `paseo` is found anywhere on it.
  const tools = join(root, 'tools');
  mkdirSync(tools);
  for (const tool of ['node', 'git'])
    symlinkSync(
      spawnSync('/bin/sh', ['-c', `command -v ${tool}`], {
        encoding: 'utf8',
      }).stdout.trim(),
      join(tools, tool),
    );
  // The fixture stands in for every runtime's command: here none is there.
  for (const tool of ['paseo', ...runtimeCommands('standalone')])
    rmSync(join(bin, tool));
  const path = `${bin}:${tools}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const run = () =>
    spawnSync(
      'bash',
      [join(factory, 'scripts/factory/recycle/install.sh'), 'on'],
      {
        env: {
          PATH: path,
          HOME: join(root, 'home'),
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: join(root, 'product-source'),
          // The test reads the job as a launchd property list on any system.
          FACTORY_SCHEDULER: 'launchd',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  const without = run();
  expect(without.status).toBe(1);
  expect(without.stderr).toContain(
    'no provider CLI the standalone runtime runs is on PATH (claude, codex, agy, gemini)',
  );
  stub(bin, 'claude', 'exit 0');
  const on = run();
  expect([on.status, on.stderr]).toEqual([0, '']);
  expect(launchctl()).toContain(
    `bootstrap gui/${process.getuid!()} ${plist('recycle')}`,
  );
  expect(readFileSync(plist('recycle'), 'utf8')).toMatch(
    new RegExp(`<key>PATH</key><string>[^<]*${bin}`),
  );
});

test('the review tick runs a dispatch pass only once reviews get their own sessions', () => {
  const { home, bash } = installation();
  const before = bash('recycle/reviews-tick.sh');
  expect([before.status, before.stdout, before.stderr]).toEqual([0, '', '']);
  writeFileSync(join(home, 'review-sessions.on'), '');
  const after = bash('recycle/reviews-tick.sh');
  expect([after.status, after.stderr]).toEqual([0, '']);
  expect(after.stdout).toContain(
    'DOUBT: private factory seat state must be initialized',
  );
});

test('the short tick reaches a held builder even with review sessions off', () => {
  const { home, bash } = installation();
  writeFileSync(
    join(home, 'contract-builders.json'),
    JSON.stringify({
      [home]: [
        { role: 'backend-a', issue: '42', since: Date.now(), urgent: true },
      ],
    }),
  );
  const retry = bash('recycle/reviews-tick.sh');
  expect([retry.status, retry.stderr]).toEqual([0, '']);
  expect(retry.stdout).toContain(
    'private factory seat state must be initialized',
  );
});

test('an idle review tick refreshes its log heartbeat', () => {
  const { home, bash } = installation();
  const log = join(home, 'reviews.log');
  writeFileSync(log, '');
  utimesSync(log, 1, 1);
  const before = statSync(log).mtimeMs;
  const pass = bash('recycle/reviews-tick.sh');
  expect([pass.status, pass.stdout, pass.stderr]).toEqual([0, '', '']);
  expect(statSync(log).mtimeMs).toBeGreaterThan(before);
});

test('the review tick starts a queued review, waits out a brief idle and logs a failing inspect once', () => {
  const { root, bin, home, bash, cli } = installation();
  const system = reviewSystem(bin, root);
  writeFileSync(join(home, 'review-sessions.on'), '');
  writeFileSync(
    join(home, 'seat-state.json'),
    JSON.stringify({ version: 1, decisions: [] }),
  );
  const asked = cli({}, 'review', `${FACTORY.repo}#42`, '--as', 'g5');
  expect([asked.status, asked.stderr]).toEqual([0, '']);
  const stored = join(home, 'review-sessions.json');
  const review = () => JSON.parse(readFileSync(stored, 'utf8'))[0];
  const tick = () => {
    const pass = bash('recycle/reviews-tick.sh');
    expect([pass.status, pass.stderr]).toEqual([0, '']);
    return pass.stdout.split('\n').filter(Boolean);
  };

  expect(tick()).toEqual([
    expect.stringContaining(`review started: g5 ${FACTORY.repo}#42 at ${HEAD}`),
  ]);
  expect(system.read().launches).toHaveLength(1);
  expect(review()).toMatchObject({ status: 'active', agent: AGENT });

  // A long review between turns, twenty minutes in: each pass is a new process.
  writeFileSync(
    stored,
    JSON.stringify([
      {
        ...review(),
        startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      },
    ]),
  );
  system.change((value) => (value.agents[0]!.status = 'idle'));
  expect(tick()).toEqual([]);
  expect(review()).toMatchObject({
    status: 'active',
    settledAt: expect.any(String),
  });

  system.change((value) => {
    value.agents = [];
    value.inspectDown = true;
  });
  expect(tick()).toEqual([
    expect.stringContaining(
      `REVIEW ACTION: could not reconcile g5 ${FACTORY.repo}#42`,
    ),
  ]);
  expect(tick()).toEqual([]);
});

test('crewmill reviews dispatches only with FACTORY_RECYCLE=on and no argument', () => {
  const { home, reviews } = installation();
  writeFileSync(join(home, 'review-sessions.on'), '');
  writeFileSync(
    join(home, 'seat-state.json'),
    JSON.stringify({ version: 1, decisions: [] }),
  );
  const dispatched = () => existsSync(join(home, 'review-dispatch.json'));
  const refusals: [mode: string | undefined, ...args: string[]][] = [
    [undefined],
    ['off'],
    ['dry'],
    ['on', '--dry'],
  ];
  for (const [mode, ...args] of refusals) {
    const refused = reviews(mode, ...args);
    expect([mode, args, refused.status, refused.stderr]).toEqual([
      mode,
      args,
      2,
      expect.stringContaining('runs only with FACTORY_RECYCLE=on'),
    ]);
    expect(dispatched()).toBe(false);
  }
  const run = reviews('on');
  expect([run.status, run.stderr]).toEqual([0, '']);
  expect(dispatched()).toBe(true);
});

test('the review tick exits 0 with one log line when the review queue lock is busy', () => {
  const { root, bin, home, bash, cli } = installation();
  const system = reviewSystem(bin, root, home);
  writeFileSync(join(home, 'review-sessions.on'), '');
  writeFileSync(
    join(home, 'seat-state.json'),
    JSON.stringify({ version: 1, decisions: [] }),
  );
  const asked = cli({}, 'review', `${FACTORY.repo}#42`, '--as', 'g5');
  expect([asked.status, asked.stderr]).toEqual([0, '']);
  // A request reads GitHub with the queue lock free (criterion 5); the probe
  // sees a call made under it.
  expect(system.read().ghUnderLock).toBeUndefined();
  const probe = join(bin, 'gh');
  withReviews(factoryPaths({ FACTORY_HOME: home }), () =>
    spawnSync(probe, ['api', `repos/${FACTORY.repo}/pulls/42`]),
  );
  expect(system.read().ghUnderLock).toEqual([
    `api repos/${FACTORY.repo}/pulls/42`,
  ]);

  const started = Date.now();
  const skipped = withReviews(factoryPaths({ FACTORY_HOME: home }), () =>
    bash('recycle/reviews-tick.sh'),
  );
  // Skipped at once, not after the lock's 60 s wait: with several projects,
  // the next project's pass follows straight on (criterion 6).
  expect(Date.now() - started).toBeLessThan(20_000);
  expect([skipped.status, skipped.stderr]).toEqual([0, '']);
  const lines = skipped.stdout.split('\n').filter(Boolean);
  expect(lines).toEqual([
    expect.stringContaining(
      'busy: review queue lock is held; skipped dispatch pass',
    ),
  ]);
  expect(system.read().launches).toEqual([]);

  const resumed = bash('recycle/reviews-tick.sh');
  expect([resumed.status, resumed.stderr]).toEqual([0, '']);
  expect(system.read().launches).toHaveLength(1);
});

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

test.concurrent(
  'a review pass blocked in its own code is ended at its bound, names the step and exits 0',
  async () => {
    const { home, tickAsync } = installation();
    writeFileSync(join(home, 'review-sessions.on'), '');
    // A read that never returns, with no child and no socket (issue 334, criterion 7).
    const seat = join(home, 'seat-state.json');
    const made = spawnSync('mkfifo', [seat]);
    expect(made.status).toBe(0);
    // The total bound also covers the pass's start (node and the factory's
    // imports, seconds on a loaded runner): 20 s is well past it.
    const hung = await tickAsync({ FACTORY_REVIEWS_PASS_SECONDS: '20' });
    expect([hung.status, hung.stderr]).toEqual([0, '']);
    expect(hung.stdout.split('\n').filter(Boolean)).toEqual([
      expect.stringMatching(
        /Z REVIEW ACTION: reviews pass hung: pass ran \d+ s \(bound 20 s\) in step "reviews pass > read seat state"; killed pid \d+, released no locks$/,
      ),
    ]);

    rmSync(seat);
    writeFileSync(seat, JSON.stringify({ version: 1, decisions: [] }));
    const next = await tickAsync();
    expect([next.status, next.stdout, next.stderr]).toEqual([0, '', '']);
  },
);

test.concurrent(
  'a review pass hung on a command is killed with it, releases its lock, and the next pass starts the review',
  async () => {
    const { root, bin, home, tickAsync, cli } = installation();
    const system = reviewSystem(bin, root);
    writeFileSync(join(home, 'review-sessions.on'), '');
    writeFileSync(
      join(home, 'seat-state.json'),
      JSON.stringify({ version: 1, decisions: [] }),
    );
    const asked = cli({}, 'review', `${FACTORY.repo}#42`, '--as', 'g5');
    expect([asked.status, asked.stderr]).toEqual([0, '']);
    system.change((value) => {
      value.hangList = true;
    });

    // The total bound also covers the pass's start (node and the factory's
    // imports, seconds on a loaded runner): 20 s is well past it.
    const hung = await tickAsync({ FACTORY_REVIEWS_PASS_SECONDS: '20' });
    expect([hung.status, hung.stderr]).toEqual([0, '']);
    expect(hung.stdout.split('\n').filter(Boolean)).toEqual([
      expect.stringMatching(
        /Z REVIEW ACTION: reviews pass hung: pass ran \d+ s \(bound 20 s\) in step "reviews pass > paseo ls --json"; killed pid \d+, released review-dispatch\.lock$/,
      ),
    ]);
    expect(existsSync(join(home, 'review-dispatch.lock'))).toBe(false);
    const { pid: command, stepFd } = JSON.parse(
      readFileSync(join(root, 'hung-paseo.json'), 'utf8'),
    ) as { pid: number; stepFd: string | null };
    // The pass's commands do not report steps of their own.
    expect(stepFd).toBeNull();
    await vi.waitFor(() => expect(gone(command)).toBe(true), {
      timeout: 10_000,
    });

    system.change((value) => {
      value.hangList = false;
    });
    const next = await tickAsync();
    expect([next.status, next.stderr]).toEqual([0, '']);
    expect(next.stdout).toContain(
      `review started: g5 ${FACTORY.repo}#42 at ${HEAD}`,
    );
    expect(system.read().launches).toHaveLength(1);
  },
);
