import { execFileSync } from 'node:child_process';
import {
  symlinkSync,
  renameSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { standIn } from '../../testing/stand-in.ts';
import { projectFixture } from './project-fixture.ts';
import { sweepBranches } from '../branch-sweep.ts';
import { realRunner, type Runner } from '../runner.ts';

const slug = 'example/shop';
const url = 'https://github.com/' + slug + '.git';
function fixture() {
  const home = testTempDir('branches-');
  const repo = join(home, 'source');
  const upstream = join(home, 'upstream');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Branch test');
  git('config', 'user.email', 'branch-test@example.invalid');
  git('commit', '--allow-empty', '-qm', 'one');
  const sha = git('rev-parse', 'HEAD');
  git('branch', 'topic');
  git('config', 'branch.topic.remote', 'origin');
  git('remote', 'add', 'origin', url);
  git('clone', '-q', '--bare', repo, upstream);
  git('push', '-q', upstream, 'topic:refs/pull/7/head');
  const settings = {
    merged: '2025-01-01T00:00:00Z',
    protected: false,
    base: false,
    openHead: false,
    closed: '2025-01-01T00:00:00Z',
    state: 'closed',
    head: sha,
    owner: slug,
    unreadable: false,
    defaultBranch: 'main',
  };
  const logs: string[] = [];
  const pushes: string[] = [];
  const run: Runner = (cmd, args, opts) => {
    if (cmd === 'gh') {
      const route = args[1];
      if (settings.unreadable && route.includes('pulls'))
        return { code: 1, stdout: '', stderr: 'failed' };
      const data =
        route === 'rate_limit'
          ? { resources: { core: { limit: 5000, remaining: 4000 } } }
          : route.endsWith(slug)
            ? { default_branch: settings.defaultBranch, full_name: slug }
            : route.includes('/branches/')
              ? {
                  name: 'topic',
                  protected: settings.protected,
                  commit: { sha },
                }
              : route.includes('state=open&head=')
                ? settings.openHead
                  ? [{}]
                  : []
                : route.includes('base=')
                  ? settings.base
                    ? [{}]
                    : []
                  : [
                      {
                        state: settings.state,
                        merged_at: settings.merged,
                        closed_at: settings.closed,
                        number: 7,
                        head: {
                          sha: settings.head,
                          ref: 'topic',
                          repo: { full_name: settings.owner },
                        },
                      },
                    ];
      return { code: 0, stdout: JSON.stringify(data), stderr: '' };
    }
    if (args.includes('push')) pushes.push(args.at(-2)!);
    return realRunner(
      cmd,
      args.map((arg) => (arg === url ? upstream : arg)),
      opts,
    );
  };
  const deps = {
    repo,
    slug,
    home,
    installationHome: home,
    run,
    now: Date.parse('2026-01-01T00:00:00Z'),
    armed: true,
    remote: false,
    keep: [] as string[],
    log: (line: string) => logs.push(line),
  };
  const pass = () => sweepBranches(deps);
  const heads = (dir = repo) =>
    git(
      '-C',
      dir,
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
    ).split('\n');
  return {
    repo,
    upstream,
    git,
    sha,
    settings,
    logs,
    pushes,
    deps,
    pass,
    heads,
    home,
  };
}

test('list first, then delete only the leased local head with hooks and push rewrites disabled', () => {
  const { git, repo, home, upstream, pass, heads, pushes, logs, sha } =
    fixture();
  const marker = join(home, 'marker');
  for (const hook of [
    'pre-push',
    'pre-receive',
    'update',
    'post-receive',
    'reference-transaction',
  ])
    standIn(
      join(repo, '.git/hooks', hook),
      '#!/bin/sh\ntouch "' + marker + '"\n',
    );
  git('config', 'remote.origin.pushurl', upstream);
  git('config', 'core.hooksPath', join(repo, '.git/hooks'));
  git('config', 'url.' + upstream + '.pushInsteadOf', repo);
  pass();
  expect(pushes).toEqual([]);
  expect(logs).toContain('listed topic ' + sha + ' #7');
  pass();
  expect(pushes).toEqual([repo]);
  expect(heads()).toEqual(['main']);
  expect(heads(upstream)).toContain('topic');
  expect(git('config', '--local', '--list')).not.toContain('branch.topic.');
  expect(existsSync(marker)).toBe(false);
});

test('the owner switch needs a fresh listing, then leases the remote deletion too', () => {
  const { pass, deps, heads, upstream, pushes, repo } = fixture();
  pass();
  deps.remote = true;
  pass();
  expect(pushes).toEqual([]);
  pass();
  expect(pushes).toEqual([url, repo]);
  expect(heads(upstream)).toEqual(['main']);
  expect(heads()).toEqual(['main']);
});

test('closing without landing revokes an armed remote deletion', () => {
  const { deps, pass, settings, heads, upstream, pushes } = fixture();
  deps.remote = true;
  pass();
  settings.merged = '';
  pass();
  expect(pushes).toEqual([]);
  expect(heads(upstream)).toContain('topic');
  expect(heads()).toContain('topic');
});

test('recheck every exclusion after a listing', () => {
  const { pass, deps, settings, git, pushes, heads, repo, logs } = fixture();
  pass();
  for (const change of [
    { protected: true },
    { defaultBranch: 'topic' },
    { state: 'open' },
    { closed: '2025-12-26T00:00:01Z' },
    { base: true },
    { openHead: true },
    { owner: 'fork/shop' },
    { unreadable: true },
    { head: 'a'.repeat(40) },
  ]) {
    const original = { ...settings };
    Object.assign(settings, change);
    pass();
    Object.assign(settings, original);
    pass();
    expect(pushes).toEqual([]);
  }
  deps.keep = ['topic'];
  pass();
  deps.keep = [];
  git('branch', 'release/1');
  git('worktree', 'add', '-q', repo + '-linked', 'topic');
  pass();
  expect(
    logs.some(
      (line) =>
        line.startsWith('kept release/1') &&
        line.endsWith('default, release or keep list'),
    ),
  ).toBe(true);
  expect(heads()).toContain('topic');
  expect(pushes).toEqual([]);
});

test('a reused branch with a new unpushed commit stays', () => {
  const { git, pass, heads, pushes } = fixture();
  pass();
  git('commit', '--allow-empty', '-qm', 'new');
  git('branch', '-f', 'topic', 'HEAD');
  pass();
  expect(heads()).toContain('topic');
  expect(pushes).toEqual([]);
});

test.each(['main', 'linked', 'moved', 'remote moved'])(
  'Git itself refuses %s racing a deletion',
  (kind) => {
    const { repo, upstream, git, pass, heads, deps } = fixture();
    git('config', 'receive.denyDeleteCurrent', 'ignore');
    git('config', 'receive.denyCurrentBranch', 'ignore');
    deps.remote = kind === 'remote moved';
    pass();
    const run = deps.run;
    deps.run = (cmd, args, opts) => {
      if (args.includes('push')) {
        if (kind === 'main') git('switch', '-q', 'topic');
        else if (kind === 'linked')
          git('worktree', 'add', '-q', repo + '-linked', 'topic');
        else {
          git('commit', '--allow-empty', '-qm', 'moved');
          if (kind === 'moved') git('branch', '-f', 'topic', 'HEAD');
          else git('push', '-q', upstream, 'HEAD:refs/heads/topic');
        }
      }
      return run(cmd, args, opts);
    };
    pass();
    expect(heads()).toContain('topic');
    expect(heads(upstream)).toContain('topic');
    expect(git('config', 'branch.topic.remote')).toBe('origin');
  },
);

test.each(['BISECT_START', 'rebase-merge/head-name', 'rebase-apply/head-name'])(
  'detached worktree retains %s',
  (file) => {
    const { git, pass, repo, pushes } = fixture();
    pass();
    const linked = repo + '-linked';
    git('worktree', 'add', '-q', '--detach', linked);
    const dir = git('-C', linked, 'rev-parse', '--absolute-git-dir');
    if (file.includes('/')) mkdirSync(join(dir, file.split('/')[0]));
    writeFileSync(
      join(dir, file),
      file === 'BISECT_START' ? 'topic\n' : 'refs/heads/topic\n',
    );
    pass();
    expect(pushes).toEqual([]);
  },
);

test('dry passes page through names, respect the shared floor and never push', () => {
  const { pass, git, logs, pushes, deps } = fixture();
  deps.armed = false;
  git('branch', 'aaa');
  for (let i = 0; i < 12; i++) git('branch', 'release/' + i);
  pass();
  expect(logs).toHaveLength(12);
  pass();
  pass();
  expect(logs.some((line) => line.startsWith('listed topic '))).toBe(true);
  expect(pushes).toEqual([]);
  const run = deps.run;
  deps.run = (cmd, args, opts) =>
    args.includes('rate_limit')
      ? {
          code: 0,
          stdout: JSON.stringify({
            resources: { core: { remaining: 1, limit: 5000 } },
          }),
          stderr: '',
        }
      : run(cmd, args, opts);
  pass();
  expect(logs.at(-1)).toContain('quota left');
  expect(pushes).toEqual([]);
});

test('a local branch already absent upstream needs the retained pull ref', () => {
  const { pass, git, upstream, heads, deps, pushes } = fixture();
  git('push', '-q', upstream, ':refs/heads/topic');
  pass();
  git('push', '-q', upstream, ':refs/pull/7/head');
  pass();
  expect(pushes).toEqual([]);
  git('push', '-q', upstream, 'topic:refs/pull/7/head');
  pass();
  pass();
  expect(heads()).toEqual(['main']);
  expect(deps.remote).toBe(false);
});

test.each(['CREWMILL_SESSION_ID', 'PASEO_AGENT_ID', 'FACTORY_AGENT_ROLE'])(
  'a session identified by %s cannot install the remote switch',
  (id) => {
    const result = realRunner(
      'bash',
      [join(import.meta.dirname, '../workspace-sweep/install.sh'), 'on'],
      {
        env: {
          ...process.env,
          FACTORY_HOME: testTempDir('branch-job-'),
          PASEO_AGENT_ID: '',
          CREWMILL_SESSION_ID: '',
          FACTORY_AGENT_ROLE: '',
          ...{ [id]: 'builder' },
          FACTORY_BRANCH_REMOTE: 'owner-approved',
          FACTORY_PRODUCT_DIR: join(import.meta.dirname, '../example-project'),
        },
      },
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('only the owner shell');
  },
);

test.each(['before the pass', 'after the listing read'])(
  'a linked checkout %s prevents even the first remote push',
  (when) => {
    const { deps, git, repo, pass, pushes, logs } = fixture();
    deps.remote = true;
    pass();
    const checkout = () =>
      git('worktree', 'add', '-q', repo + '-linked', 'topic');
    if (when === 'before the pass') checkout();
    else {
      const run = deps.run;
      deps.run = (cmd, args, opts) => {
        if (args.includes('refs/pull/7/head')) checkout();
        return run(cmd, args, opts);
      };
    }
    pass();
    expect(pushes).toEqual([]);
    expect(
      logs.some(
        (line) => line.startsWith('kept topic ') && line.includes('worktree'),
      ),
    ).toBe(true);
  },
);

test('skip a symbolic head by name while progressing on ordinary heads', () => {
  const { pass, logs, git, heads } = fixture();
  git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  pass();
  pass();
  expect(
    logs.some(
      (line) =>
        line.startsWith('kept alias ') &&
        line.endsWith('symbolic local branch'),
    ),
  ).toBe(true);
  expect(heads()).toEqual(['alias', 'main']);
});

test('an unreadable registration names the worktree and Git failure and keeps all branches', () => {
  const { git, repo, pass, pushes } = fixture();
  pass();
  const linked = repo + '-missing';
  git('worktree', 'add', '-q', '--detach', linked);
  renameSync(linked, linked + '-moved');
  expect(pass).toThrow(/git rev-parse failed for worktree .*missing.*fatal:/);
  expect(pushes).toEqual([]);
});

function job(home: string, checkout: string, installationHome = home) {
  return realRunner(
    process.execPath,
    [join(import.meta.dirname, '../branch-sweep-job.ts')],
    {
      env: {
        ...process.env,
        CREWMILL_SESSION_ID: 'builder',
        FACTORY_BRANCH_SWEEP: 'on',
        FACTORY_BRANCH_REMOTE: 'owner-approved',
        FACTORY_HOME: home,
        FACTORY_INSTALLATION_HOME: installationHome,
        FACTORY_PRODUCT_DIR: checkout,
      },
    },
  );
}
test.each(['workspace-sweep.off', 'branch-sweep.off'])(
  '%s stops the armed job before it needs a checkout',
  (file) => {
    const home = testTempDir('stopped-');
    writeFileSync(join(home, file), '');
    const result = job(home, join(home, 'absent'));
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  },
);
test('the armed entry point refuses a session', () => {
  const home = testTempDir('armed-');
  const result = job(home, projectFixture(join(home, 'checkout')));
  expect(result.stderr).toContain('requires the job or owner shell');
  expect(result.code).not.toBe(0);
});

test('the installation stop link blocks a future project before loading settings', () => {
  const root = testTempDir('installation-');
  const home = join(root, 'project');
  mkdirSync(home);
  symlinkSync('absent', join(root, 'workspace-sweep.off'));
  const result = job(home, join(home, 'absent'), root);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
});

test.each(['before remote', 'between pushes'])(
  'an installation stop %s guards the next deletion in this project',
  (when) => {
    const { deps, pass, heads, upstream, pushes } = fixture();
    deps.installationHome = testTempDir('installation-');
    deps.remote = true;
    pass();
    const run = deps.run;
    deps.run = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (
        when === 'before remote'
          ? args.includes('refs/pull/7/head')
          : args.includes('push')
      ) {
        writeFileSync(join(deps.installationHome, 'workspace-sweep.off'), '');
      }
      return result;
    };
    pass();
    expect(pushes).toEqual(when === 'before remote' ? [] : [url]);
    expect(heads()).toContain('topic');
    expect(heads(upstream).includes('topic')).toBe(when === 'before remote');
  },
);
