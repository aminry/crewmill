// Every job installer gives its job a PATH on which each tool resolves to the
// program the installer found (issue 347): the real installers, with launchd
// stand-ins, on a PATH where a later tool's folder holds a copy of every tool
// found before it, as /usr/bin holds an older gh beside git.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runtimeCommands } from '../runtime/standalone/adapters.ts';
import {
  install,
  installerTools,
  scripts,
  stub,
} from './product-pin-fixture.ts';

vi.setConfig({ testTimeout: 240_000 });

/** Each installer that gives a job a PATH: its arguments, runtime and jobs. */
const INSTALLERS = [
  ['install.sh', [], 'paseo', ['collect']],
  ['recycle/install.sh', ['on'], 'paseo', ['recycle', 'reviews']],
  ['cost/install.sh', [], 'paseo', ['cost']],
  ['agents/install.sh', ['on'], 'standalone', ['agents']],
  ['relay/install.sh', ['on'], 'standalone', ['relay']],
  ['dashboard/install.sh', [], 'paseo', ['dashboard', 'truth']],
  ['workspace-sweep/install.sh', ['dry'], 'paseo', ['workspace-sweep']],
  ['contract-runs/install.sh', ['on'], 'paseo', ['contract-runs']],
  ['sweep/install.sh', ['on'], 'paseo', ['sweep']],
  ['watch/install.sh', [], 'paseo', ['watch']],
  ['backup/install.sh', ['on'], 'paseo', ['backup']],
] as const;

const source = (installer: string) =>
  readFileSync(join(scripts, 'factory', installer), 'utf8');

/** The tools an installer looks up, with its runtime's commands, each once. */
const toolsOf = (installer: string, runtime: 'paseo' | 'standalone') => [
  ...new Set(installerTools(source(installer), runtimeCommands(runtime))),
];

test('no installer prepends the folder of each tool it finds to its job PATH', () => {
  const installers = execFileSync(
    'git',
    ['ls-files', 'scripts/factory/install.sh', 'scripts/factory/*/install.sh'],
    { cwd: join(scripts, '..'), encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean)
    .map((path) => path.replace(/^scripts\/factory\//, ''));
  for (const installer of installers) {
    const text = source(installer);
    expect([installer, text]).not.toEqual([
      installer,
      expect.stringMatching(/dirname "\$found"/),
    ]);
    // A job PATH comes from job_path, and every such installer is run below.
    if (text.includes('--env "PATH=$path"')) {
      expect([installer, text]).toEqual([
        installer,
        expect.stringMatching(/^\s*path=\$\(job_path /m),
      ]);
      expect(installerTools(text, [])).toContain('python3');
      if (installer !== 'resets/install.sh')
        expect(INSTALLERS.map(([name]) => name)).toContain(installer);
    }
  }
});

test('in every job, each tool runs as the program its installer found, though a later tool’s folder holds a copy', () => {
  const { env, factory, root, bin } = install();
  const home = env.FACTORY_HOME;
  const fixturePath = env.PATH;
  const which = (path: string, tool: string) =>
    spawnSync('/bin/sh', ['-c', `command -v ${tool}`], {
      env: { PATH: path, HOME: env.HOME },
      encoding: 'utf8',
    }).stdout.trim();
  // The program a tool runs as. A version manager's shim (pyenv's python3)
  // searches PATH again and would find the copy this test puts first.
  const program = (tool: string) =>
    tool === 'python3'
      ? execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], {
          env: { PATH: fixturePath, HOME: env.HOME },
          encoding: 'utf8',
        }).trim()
      : which(fixturePath, tool);
  stub(bin, 'claude', 'exit 0');
  // The standalone supervisor and the commands every session runs.
  const supervisor = join(
    home,
    'app/scripts/factory/runtime/standalone/supervisor-main.ts',
  );
  const relay = join(home, 'app/scripts/factory/relay/relay-main.ts');
  // install.sh, run first, writes the installation's own commands here.
  const commands = join(env.HOME, '.local/bin');
  const plist = (job: string) =>
    readFileSync(
      join(env.HOME, 'Library/LaunchAgents', `io.github.crewmill.${job}.plist`),
      'utf8',
    );
  const jobPath = (job: string) =>
    /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(plist(job))![1]!;

  for (const [installer, args, runtime, jobs] of INSTALLERS) {
    const tools = toolsOf(installer, runtime).filter((tool) =>
      which(fixturePath, tool),
    );
    expect(tools.length, installer).toBeGreaterThan(1);
    // One folder per tool, in the installer's order: the tool itself, as the
    // fixture has it, and an impostor of every tool before it.
    const layout = join(root, 'layout', installer.replace(/\W/g, '-'));
    const folders = tools.map((tool, index) => {
      const folder = join(layout, `${index}-${tool}`);
      stub(folder, tool, `exec '${program(tool)}' "$@"`);
      for (const earlier of tools.slice(0, index))
        stub(folder, earlier, `echo "the copy beside ${tool}" >&2; exit 97`);
      return folder;
    });
    env.PATH = [...folders, fixturePath].join(':');
    if (installer === 'agents/install.sh') {
      mkdirSync(join(supervisor, '..'), { recursive: true });
      writeFileSync(supervisor, '');
    }
    if (installer === 'relay/install.sh') {
      mkdirSync(join(relay, '..'), { recursive: true });
      writeFileSync(relay, '');
    }
    const done = spawnSync(
      'bash',
      [join(factory, 'scripts/factory', installer), ...args],
      {
        env: {
          ...env,
          FACTORY_PRODUCT_REPO: join(root, 'product-source'),
          FACTORY_PRODUCT_DIR: join(root, 'product-source'),
        },
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    expect([installer, done.status, done.stderr]).toEqual([
      installer,
      0,
      expect.any(String),
    ]);
    for (const job of jobs) {
      const path = jobPath(job);
      for (const [index, tool] of tools.entries())
        expect
          .soft([installer, job, tool, which(path, tool)])
          .toEqual([installer, job, tool, join(folders[index]!, tool)]);
      expect(path.split(':')).not.toContain('');
    }
    // The supervisor's sessions find the installation's own commands first.
    if (installer === 'agents/install.sh')
      expect(jobPath('agents').split(':')[0]).toBe(commands);
  }
});

test('agents/install.sh refuses a provider CLI that the installation’s own commands folder would shadow', () => {
  const { env, factory, root, bin } = install();
  stub(bin, 'claude', 'exit 0');
  const supervisor = join(
    env.FACTORY_HOME,
    'app/scripts/factory/runtime/standalone/supervisor-main.ts',
  );
  mkdirSync(join(supervisor, '..'), { recursive: true });
  writeFileSync(supervisor, '');
  // A native claude in ~/.local/bin, after the one this shell finds first.
  const commands = join(env.HOME, '.local/bin');
  stub(commands, 'crewmill-task', 'exit 0');
  stub(commands, 'claude', 'exit 0');
  const done = spawnSync(
    'bash',
    [join(factory, 'scripts/factory/agents/install.sh'), 'on'],
    {
      env: {
        ...env,
        PATH: `${env.PATH}:${commands}`,
        FACTORY_PRODUCT_DIR: join(root, 'product-source'),
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  expect(done.status).toBe(1);
  expect(done.stderr.trim()).toBe(
    `agents/install.sh: ${commands}, which the job searches first, has another claude than ${join(bin, 'claude')}; remove one of them, or put ${commands} before ${bin} on PATH`,
  );
});

test('the installed dry sweep tick resolves gh with only its job environment', () => {
  const { env, run, root } = install();
  run('scripts/factory/install.sh');
  const cli = join(root, 'isolated-gh');
  stub(cli, 'gh', 'echo isolated-gh');
  const job = join(
    env.HOME,
    'Library/LaunchAgents/io.github.crewmill.sweep.plist',
  );
  const result = spawnSync(
    'bash',
    [join(env.FACTORY_HOME, 'app/scripts/factory/sweep/install.sh'), 'dry'],
    { env: { ...env, PATH: cli + ':' + env.PATH }, encoding: 'utf8' },
  );
  expect([result.status, result.stderr]).toEqual([0, expect.any(String)]);
  const xml = readFileSync(job, 'utf8');
  const values = xml
    .split('<key>EnvironmentVariables</key>')[1]!
    .split('</dict>')[0]!;
  const fields = Array.from(
    values.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g),
    (m) => m[1] + '=' + m[2],
  );
  expect(fields).toContain('FACTORY_SWEEP=dry');
  expect(fields).toContain('FACTORY_SWEEP_WAKE=300');
  expect(xml).toMatch(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
  // Use the installed shell entry point and exercise tool lookup at the CLI
  // boundary without querying a real repository or running a live sweep.
  writeFileSync(
    join(env.FACTORY_HOME, 'app/scripts/factory/factory.ts'),
    `import {execFileSync} from 'node:child_process';
if(process.argv[2]!=='sweep'||process.env.FACTORY_SWEEP!=='dry')process.exit(2);
execFileSync('gh',['api','rate_limit'],{stdio:'inherit'});`,
  );
  writeFileSync(
    join(env.FACTORY_HOME, 'product', 'tempfile.py'),
    "raise RuntimeError('unexpected checkout import')",
  );
  const tick = execFileSync(
    '/usr/bin/env',
    [
      '-i',
      ...fields,
      '/bin/bash',
      join(env.FACTORY_HOME, 'app/scripts/factory/sweep/tick.sh'),
    ],
    { encoding: 'utf8' },
  );
  expect(tick.trim()).toBe('isolated-gh');
  const stamp = join(env.FACTORY_HOME, 'scratch-sweep.start');
  const wake = () =>
    execFileSync(
      '/usr/bin/env',
      [
        '-i',
        ...fields,
        '/bin/bash',
        join(env.FACTORY_HOME, 'app/scripts/factory/sweep/tick.sh'),
      ],
      { encoding: 'utf8' },
    ).trim();
  const started = readFileSync(stamp, 'utf8');
  // Even an expired timestamp cannot bypass another running pass.
  writeFileSync(stamp, '0\n');
  expect(
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import fcntl, subprocess, sys
with open(sys.argv[1] + '.lock', 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    subprocess.run(sys.argv[2:], check=True)
`,
        stamp,
        '/usr/bin/env',
        '-i',
        ...fields,
        '/bin/bash',
        join(env.FACTORY_HOME, 'app/scripts/factory/sweep/tick.sh'),
      ],
      { encoding: 'utf8' },
    ),
  ).toBe('');
  expect(readFileSync(stamp, 'utf8')).toBe('0\n');
  writeFileSync(stamp, started);
  expect(wake()).toBe('');
  expect(readFileSync(stamp, 'utf8')).toBe(started);
  for (const value of [
    'bad',
    String(Math.floor(Date.now() / 1000) + 600),
    String(Math.floor(Date.now() / 1000) - 3600),
  ]) {
    writeFileSync(stamp, value + ' 0\n');
    expect(wake()).toBe('isolated-gh');
  }
  // Scheduler health follows real passes only. A later successful wake clears the refusal.
  const failed = Math.floor(Date.now() / 1000) + ' 1\n';
  writeFileSync(stamp, failed);
  const skippedWake = () =>
    spawnSync(
      '/usr/bin/env',
      [
        '-i',
        ...fields,
        '/bin/bash',
        join(env.FACTORY_HOME, 'app/scripts/factory/sweep/tick.sh'),
      ],
      { encoding: 'utf8' },
    );
  const skipped = skippedWake();
  expect([skipped.status, skipped.stdout, skipped.stderr]).toEqual([1, '', '']);
  const pending = Math.floor(Date.now() / 1000) + ' pending\n';
  writeFileSync(stamp, pending);
  expect(skippedWake().status).toBe(1);
  expect(readFileSync(stamp, 'utf8')).toBe(pending);
  writeFileSync(stamp, '1 1\n');
  expect(wake()).toBe('isolated-gh');
  expect(wake()).toBe('');
  // Use the real wrapper and priority tools. Only shorten the timeout in
  // the fixture copy. Keep both the CLI and its helper alive until stopped.
  const tickFile = join(env.FACTORY_HOME, 'app/scripts/factory/sweep/tick.sh');
  const entry = join(env.FACTORY_HOME, 'app/scripts/factory/factory.ts');
  writeFileSync(
    entry,
    `
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const child = spawn(process.execPath, ['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
writeFileSync(process.env.FACTORY_HOME+'/pids',process.pid+' '+child.pid);
setInterval(()=>{},1000);
`,
  );
  for (const mode of ['stop', 'timeout']) {
    if (mode === 'timeout') {
      const source = readFileSync(tickFile, 'utf8');
      expect(source).toContain('job.wait(timeout=29 * 60)');
      writeFileSync(
        tickFile,
        source.replace('job.wait(timeout=29 * 60)', 'job.wait(timeout=3)'),
      );
    }
    writeFileSync(stamp, '0\n');
    const result = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        `
import os, signal, subprocess, sys, time
home, mode = sys.argv[1:3]
path = os.path.join(home, "pids")
if os.path.exists(path):
    os.unlink(path)
parent = subprocess.Popen(sys.argv[3:])
try:
    for _ in range(500):
        if os.path.isfile(path) and os.path.getsize(path):
            break
        time.sleep(.02)
    with open(path) as f:
        pids = list(map(int, f.read().split()))
    assert len(pids) == 2
    if mode == 'stop':
        parent.terminate()
    assert parent.wait(timeout=10) == (143 if mode == 'stop' else 124)
    for pid in pids:
        for _ in range(100):
            try:
                os.kill(pid, 0)
                state = subprocess.run(['ps','-p',str(pid),'-o','stat='],capture_output=True,text=True)
                if state.stdout.strip().startswith('Z'):
                    break
            except ProcessLookupError:
                break
            time.sleep(.02)
        else:
            raise AssertionError("sweep process survived")
finally:
    if parent.poll() is None:
        parent.terminate()
        parent.wait(timeout=10)
`,
        env.FACTORY_HOME,
        mode,
        '/usr/bin/env',
        '-i',
        ...fields,
        '/bin/bash',
        tickFile,
      ],
      { encoding: 'utf8', timeout: 30000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const exit = mode === 'stop' ? 143 : 124;
    expect(
      readFileSync(stamp, 'utf8')
        .trimEnd()
        .endsWith(' ' + exit),
    ).toBe(true);
    expect(skippedWake().status).toBe(exit);
    if (mode === 'timeout')
      expect(result.stderr).toContain('29 minute pass limit reached');
  }
});
