import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { install, stub } from './product-pin-fixture.ts';
import { FACTORY } from '../project.ts';
import { selfCheckTemplate } from '../review-checklist.ts';
import { REVIEW_JOB_SECONDS } from '../review-dispatch.ts';

vi.setConfig({ testTimeout: 120_000 });

/** The real installer and tick, with stand-ins for launchd and the system tools. */
function installation() {
  const { env, factory, root, bin } = install();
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
  const bash = (script: string, ...args: string[]) =>
    spawnSync('bash', [join(factory, 'scripts/factory', script), ...args], {
      env: {
        ...env,
        FACTORY_PRODUCT_DIR: product,
        ...(script === 'recycle/reviews-tick.sh'
          ? { FACTORY_RECYCLE: 'on' }
          : {}),
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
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
  return { root, bin, home, bash, plist, cli, reviews, launchctl };
}

const HEAD = 'a'.repeat(40);
const AGENT = 'f0000000-0000-4000-8000-000000000001';

/**
 * Stand-ins for `gh` and `paseo` with one open pull request, which keep the
 * review session they are asked to start.
 */
function reviewSystem(bin: string, root: string) {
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
    };
  write({ agents: [], workspaces: [], launches: [] });
  writeFileSync(
    script,
    `const { readFileSync, writeFileSync } = require('node:fs');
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
if (tool === 'gh') {
  const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
  if (/\\/pulls\\/42$/.test(path))
    reply({
      state: 'open',
      head: { sha: '${HEAD}', repo: { full_name: '${FACTORY.repo}' } },
      base: { sha: '${'b'.repeat(40)}' },
      body: ${JSON.stringify(body)},
    });
  else if (path.includes('/pulls/42/files')) reply([{ filename: 'README.md' }]);
  else if (path.includes('/issues/42/comments')) reply([]);
  else if (path.includes('/compare/')) reply('diff --git a/a b/a\\n+ a\\n');
  else if (path.includes('/check-runs')) reply({ check_runs: [] });
  else refuse();
} else if (args[0] === 'ls') reply(state.agents);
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
  const unload = [`bootout ${job('recycle')}`, `bootout ${job('reviews')}`];
  const load = (name: string) => `bootstrap ${domain} ${plist(name)}`;
  const on = bash('recycle/install.sh', 'on');
  expect([on.status, on.stderr]).toEqual([0, '']);
  expect(launchctl()).toEqual([...unload, load('recycle'), load('reviews')]);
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
  expect(launchctl()).toEqual([...unload, load('recycle')]);
  expect(existsSync(plist('reviews'))).toBe(false);
  expect(existsSync(plist('recycle'))).toBe(true);

  expect(bash('recycle/install.sh', 'on').status).toBe(0);
  expect(launchctl()).toEqual([...unload, load('recycle'), load('reviews')]);
  expect(bash('recycle/install.sh', '--uninstall').status).toBe(0);
  expect(launchctl()).toEqual(unload);
  expect(existsSync(plist('reviews'))).toBe(false);
  expect(existsSync(plist('recycle'))).toBe(false);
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
