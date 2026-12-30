import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, expect, vi } from 'vitest';
import { parse } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { checkBase, mainHistory } from '../capture-links.ts';
import { captureArgs, extractUi, readCapture } from '../capture.ts';

test('a hostile head can change the UI alone and cannot link outside it', () => {
  const root = testTempDir('capture-');
  const repo = join(root, 'repo');
  const ui = join(repo, 'scripts/factory/dashboard/ui');
  mkdirSync(ui, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  function commit(label: string) {
    git('add', '.');
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.org',
      'commit',
      '-qm',
      label,
    );
    return git('rev-parse', 'HEAD');
  }
  const harness = join(repo, 'scripts/capture.ts');
  const page = join(ui, 'main.tsx');
  writeFileSync(page, 'before');
  writeFileSync(harness, 'trusted');
  const base = commit('base');
  writeFileSync(page, 'after');
  writeFileSync(harness, 'throw new Error()');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"install":"exit 1"}}');
  const head = commit('head');
  for (const [sha, expected] of [
    [head, 'after'],
    [base, 'before'],
  ] as const) {
    const source = join(root, expected);
    extractUi(repo, sha, source);
    expect(readFileSync(join(source, 'main.tsx'), 'utf8')).toBe(expected);
    expect(existsSync(join(source, 'scripts'))).toBe(false);
    expect(existsSync(join(source, 'package.json'))).toBe(false);
    const args = captureArgs(source, 'trial');
    expect(args).toContain('--network=none');
    expect(args).toContain('--read-only');
    expect(args.filter((arg) => arg.startsWith('type='))).toEqual([
      'type=bind,source=' +
        source +
        ',target=/app/scripts/factory/dashboard/candidate-ui,readonly',
    ]);
    expect(args).not.toContain('--env');
    expect(args).not.toContain('-e');
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(args).toContain('--user=1000:1000');
    expect(args).toContain('--security-opt=no-new-privileges');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--memory=2g');
    expect(args).toContain('--pids-limit=256');
  }
  symlinkSync('../src', join(ui, 'escape'));
  expect(() => extractUi(repo, commit('link'), join(root, 'unsafe'))).toThrow(
    'Unsafe UI entry',
  );
});

test('both jobs use hosted runners with only read permissions and an immutable harness', () => {
  const workflow = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/capture.yml'),
      'utf8',
    ),
  );
  expect(workflow.permissions).toEqual({});
  const resolve = workflow.jobs.resolve;
  expect(resolve.permissions).toEqual({
    contents: 'read',
    'pull-requests': 'read',
  });
  expect(workflow.jobs.resolve.if).toContain('github.ref_protected');
  expect(resolve.if).toContain("github.ref == 'refs/heads/main'");
  expect(resolve['runs-on']).toBe('ubuntu-24.04');
  const [checkout, setup, resolver] = resolve.steps;
  expect(resolve.steps).toHaveLength(3);
  expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(checkout.with).toEqual({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
    'sparse-checkout': 'scripts/ci',
    'sparse-checkout-cone-mode': false,
  });
  expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
  expect(JSON.stringify([checkout, setup])).not.toMatch(
    /pull_request|inputs\.pr/,
  );
  const pin = resolver.run;
  expect(pin).toContain('.state == "open"');
  expect(pin).toContain('.base.ref == "main"');
  expect(pin).toContain('.base.repo.id | tostring');
  expect(pin).toContain('== env.GITHUB_REPOSITORY_ID');
  expect(pin).toContain('node scripts/ci/capture-links.ts pin "$base"');
  expect(resolve.outputs.base).toBe('${{ steps.pin.outputs.base }}');
  const job = workflow.jobs.capture;
  expect(job.needs).toBe('resolve');
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job.strategy).toEqual({
    'fail-fast': false,
    matrix: { side: ['base', 'head'] },
  });
  expect(job.steps[0].with).toEqual({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  });
  expect(job.name).toContain('${{ needs.resolve.outputs.base }}');
  const runner = job.steps.find(
    (step: { run?: string }) => step.run === 'node scripts/ci/capture.ts',
  );
  expect(runner.env.BASE_SHA).toBe('${{ needs.resolve.outputs.base }}');
  expect(job.steps[2].run).toContain('git archive HEAD');
  const sanitize = job.steps.find(
    (step: { id?: string }) => step.id === 'sanitize',
  );
  expect(sanitize.run).toContain(
    '/usr/bin/python3 scripts/ci/capture-clean.py',
  );
  expect(
    JSON.stringify(
      job.steps.filter((step: { uses?: string }) =>
        step.uses?.startsWith('actions/checkout'),
      ),
    ),
  ).toBe(JSON.stringify([job.steps[0]]));
  expect(JSON.stringify(sanitize)).not.toMatch(
    /needs.resolve|BASE_SHA|HEAD_SHA|git checkout/,
  );
  expect(JSON.stringify(job)).not.toMatch(
    /secrets|github.token|actions\/cache/i,
  );
});

test('a failed assertion retains its image and cannot inject a pass or a log command', () => {
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000005a000000384',
    'hex',
  );
  const stdout = Buffer.from(
    JSON.stringify({
      visible: false,
      png: png.toString('base64'),
      status: '::notice::pass',
      exit: 0,
    }),
  );
  expect(readCapture(stdout)).toEqual({
    png,
    status: 'Inbox ask missing',
    exit: 1,
  });
  expect(() =>
    readCapture(Buffer.from('{"visible":true,"png":"bad"}')),
  ).toThrow();
});

test('the browser accepts a visible ask only with a matching screenshot header', () => {
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000005a000000384',
    'hex',
  );
  const read = (image: Buffer) =>
    readCapture(
      Buffer.from(
        JSON.stringify({ visible: true, png: image.toString('base64') }),
      ),
    );
  expect(read(png).exit).toBe(0);
  expect(() => read(png.subarray(0, 23))).toThrow('Bad screenshot');
  const wrong = Buffer.from(png);
  wrong.writeUInt32BE(899, 20);
  expect(() => read(wrong)).toThrow('Bad screenshot');
  png[12] = 0;
  expect(() => read(png)).toThrow('Bad screenshot');
});

test('UI limits and paths reject oversized and unsafe trees before any escape', () => {
  const root = testTempDir('capture-limits-');
  const git = join(root, 'git');
  const extract = (sha = 'a'.repeat(40)) =>
    extractUi(root, sha, join(root, 'source'));
  expect(() => extract('HEAD')).toThrow('Invalid revision');
  vi.stubEnv('PATH', root + ':' + process.env.PATH);
  try {
    const entry = '100644 blob ' + 'b'.repeat(40) + '\\t';
    for (const path of ['../escape', 'a/../../escape', 'bad:name']) {
      standIn(git, '#!/bin/sh\nprintf "' + entry + path + '\\000"\n');
      expect(() => extract()).toThrow('Unsafe UI entry');
    }
    expect(existsSync(join(root, 'escape'))).toBe(false);
    standIn(
      git,
      '#!/bin/sh\nfor i in $(seq 1001); do printf "' +
        entry +
        '$i\\000"; done\n',
    );
    expect(() => extract()).toThrow('Too many UI files');
    standIn(
      git,
      '#!/bin/sh\nif [ "$3" = ls-tree ]; then printf "' +
        entry +
        'a\\000' +
        entry +
        'b\\000"; else head -c 5000000 /dev/zero; fi\n',
    );
    expect(() => extract()).toThrow('UI too large');
  } finally {
    vi.unstubAllEnvs();
  }
});

function trial(overrides: NodeJS.ProcessEnv) {
  const root = testTempDir('capture-job-');
  const sha = 'a'.repeat(40);
  standIn(
    join(root, 'git'),
    `#!/bin/sh
echo "::error::untrusted" >&2
case "$1 $2" in
  "rev-parse HEAD") echo "${sha}" ;;
  "fetch --no-tags") exit 0 ;;
  "rev-parse FETCH_HEAD") echo "${'b'.repeat(40)}" ;;
  "-C .") printf "100644 blob ${sha}\\tmain.tsx\\000" ;;
  *) exit 1 ;;
esac
`,
  );
  standIn(
    join(root, 'docker'),
    `#!/bin/sh
echo "$@" >> "$RUNNER_TEMP/calls"
echo "::error::untrusted"
exit 1
`,
  );
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '../capture.ts')],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        HOME: process.env.HOME,
        PATH: root + ':' + process.env.PATH,
        RUNNER_TEMP: root,
        PR: '12',
        GITHUB_REPOSITORY: 'example/repo',
        GITHUB_SHA: sha,
        HEAD_SHA: sha,
        BASE_SHA: sha,
        SIDE: 'head',
        GITHUB_RUN_ATTEMPT: '3',
        ...overrides,
      },
    },
  );
  expect(run.stdout + run.stderr).not.toContain('::error::untrusted');
  return { root, run };
}

test.each([
  { GITHUB_SHA: 'c'.repeat(40) },
  { PR: '12/other' },
  { HEAD_SHA: 'main' },
  { BASE_SHA: 'origin/main' },
  { SIDE: 'merge' },
])('rejects invalid or unverified inputs %o', (inputs) => {
  const { root, run } = trial(inputs);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Invalid capture inputs');
  expect(existsSync(join(root, 'capture'))).toBe(false);
  expect(existsSync(join(root, 'calls'))).toBe(false);
});

test('a moved PR head leaves an explicit revision failure and never runs the browser', () => {
  const { root, run } = trial({});
  expect(run.status).toBe(2);
  expect(existsSync(join(root, 'calls'))).toBe(false);
  const receipt = readFileSync(join(root, 'capture/result.json'), 'utf8');
  expect(run.stdout.trim()).toBe(receipt);
  expect(JSON.parse(receipt)).toMatchObject({
    status: 'revision unavailable',
    exit: 2,
    attempt: '3',
    revision: 'a'.repeat(40),
  });
});

test('a failed browser removes only its named container without echoing diagnostics', () => {
  const { root, run } = trial({ SIDE: 'base' });
  expect(run.status).toBe(2);
  expect(JSON.parse(run.stdout)).toMatchObject({
    status: 'browser capture failed',
    exit: 2,
  });
  const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n');
  const name = calls[0]!.match(/--name (capture-[a-f0-9-]+)/)?.[1];
  expect(name).toBeDefined();
  expect(calls[1]).toBe('rm -f ' + name);
});

test('a candidate shared helper is bundled as browser code without replacing a Node import', async () => {
  const { bundleUi } = await import('../../factory/dashboard/src/bundle.ts');
  const candidate = testTempDir('candidate-');
  writeFileSync(
    join(candidate, 'main.tsx'),
    "import './words.ts'; import './style.css';",
  );
  writeFileSync(
    join(candidate, 'words.ts'),
    "if (typeof window === 'undefined') throw Error('candidate loaded in Node'); document.title='candidate-only';",
  );
  writeFileSync(join(candidate, 'style.css'), 'main { display: block }');
  expect((await bundleUi(candidate)).js.toString()).toContain('candidate-only');
  expect((await bundleUi()).js.toString()).not.toContain('candidate-only');
});

test('only base materializes the verified earlier tree and the harness keeps its main revision', () => {
  const older = 'b'.repeat(40);
  const { run } = trial({ SIDE: 'base', BASE_SHA: older });
  expect(JSON.parse(run.stdout)).toMatchObject({
    base: older,
    revision: older,
    harness: 'a'.repeat(40),
    status: 'browser capture failed',
  });
  const moved = trial({ SIDE: 'base', BASE_SHA: 'c'.repeat(40) });
  expect(JSON.parse(moved.run.stdout).status).toBe('revision unavailable');
  expect(existsSync(join(moved.root, 'calls'))).toBe(false);
});

test('accepts only full first-parent commits up to 50 hops from dispatch', () => {
  const chain = Array.from({ length: 52 }, (_, i) =>
    i.toString(16).padStart(40, '0'),
  );
  const tip = chain[0]!;
  for (const offset of [0, 1, 50])
    expect(() => checkBase(chain, tip, chain[offset]!)).not.toThrow();
  expect(() => checkBase(chain, tip, chain[51]!)).toThrow();
  expect(() => checkBase(chain.slice(0, 7), tip, chain[7]!)).toThrow();
  expect(() => checkBase(chain, chain[2]!, tip)).toThrow();
  expect(() => checkBase([], tip, tip)).toThrow();
  expect(() => checkBase(chain, tip, tip.slice(1))).toThrow();
  expect(() => checkBase(chain, 'main', tip)).toThrow();
});

test('reads main once without credentials, excluding the merged side, fork and too-old commit', () => {
  const root = testTempDir('first-parent-');
  const repo = join(root, 'upstream');
  mkdirSync(repo);
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (...args: string[]) =>
    execFileSync(
      real,
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowFilter', 'true');
  const tree = git('mktree');
  const commit = (name: string, ...parents: string[]) =>
    git(
      'commit-tree',
      tree,
      '-m',
      name,
      ...parents.flatMap((parent) => ['-p', parent]),
    );
  const old = commit('old');
  const boundary = commit('boundary', old);
  const merged = commit('merged', boundary);
  const fork = commit('fork', boundary);
  let main = commit('merge', boundary, merged);
  for (let i = 1; i < 50; i++) main = commit(String(i), main);
  git('branch', 'fork', fork);
  git('branch', 'main', main);
  standIn(
    join(root, 'git'),
    `#!/bin/sh
set -eu
test -z "\${GH_TOKEN-}\${GITHUB_TOKEN-}"
test "$GIT_TERMINAL_PROMPT" = 0
case "$*" in
  *" fetch "*)
    echo "$*" >> "${root}/fetches"
    export GIT_ALLOW_PROTOCOL=file
    exec "${real}" -c "url.file://${repo}.insteadOf=https://github.com/example/fixture.git" "$@"
    ;;
  *) exec "${real}" "$@" ;;
esac
`,
  );
  try {
    vi.stubEnv('PATH', root + ':' + process.env.PATH);
    vi.stubEnv('GH_TOKEN', 'fixture');
    vi.stubEnv('RUNNER_TEMP', root);
    const history = mainHistory('example/fixture');
    expect(history).toHaveLength(51);
    expect(() => checkBase(history, main, main)).not.toThrow();
    expect(() => checkBase(history, main, boundary)).not.toThrow();
    for (const other of [merged, fork, old])
      expect(() => checkBase(history, main, other)).toThrow();
    expect(
      readFileSync(join(root, 'fetches'), 'utf8').trim().split('\n'),
    ).toEqual([
      expect.stringContaining(
        '--filter=tree:0 --depth=51 https://github.com/example/fixture.git refs/heads/main',
      ),
    ]);
    const pin = (revision: string) =>
      spawnSync(
        process.execPath,
        [join(import.meta.dirname, '../capture-links.ts'), 'pin', revision],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_REPOSITORY: 'example/fixture',
            GITHUB_SHA: main,
          },
        },
      );
    expect(pin(boundary).status).toBe(0);
    expect(pin(merged).status).toBe(1);
    expect(pin(fork).status).toBe(1);
    expect(pin(old).status).toBe(1);
    expect(pin('main').status).toBe(1);
    git('commit', '--allow-empty', '-qm', 'landing');
    const recent = mainHistory('example/fixture', 513);
    expect(() => checkBase(recent, main, boundary)).not.toThrow();
    expect(() => checkBase(recent, merged, merged)).toThrow();
    expect(() => checkBase(recent, main, old)).toThrow();
    expect(
      readFileSync(join(root, 'fetches'), 'utf8').trim().split('\n').at(-1),
    ).toContain('--depth=513');
    standIn(join(root, 'git'), '#!/bin/sh\nexit 1\n');
    expect(() => mainHistory('example/fixture')).toThrow(/cannot read main/);
  } finally {
    vi.unstubAllEnvs();
  }
});
