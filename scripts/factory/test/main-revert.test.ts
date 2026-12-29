import * as project from '../project.ts';
import { readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { pushRevert } from '../main-revert-git.ts';
import {
  mainRevert,
  mainSafetyRevert,
  revertPathsGuarded,
  type AttributedLanding,
} from '../main-revert.ts';
import {
  type Commit,
  type Run,
  type SafetyGitHub,
} from '../main-safety-github.ts';
import { mainSafetyTick } from '../main-safety.ts';
import {
  FACTORY,
  G6_APPROVAL,
  GITHUB_ACTIONS_APP_ID,
  ownerOf,
  PRODUCT,
  TASK_PROJECT,
} from '../project.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import {
  isPullRead,
  landedPullAnswer,
  onGitHubQueue,
  pullReadNumber,
} from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

const REMOTE = `https://github.com/${PRODUCT.repo}.git`;
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Factory Test',
  GIT_AUTHOR_EMAIL: 'factory@example.test',
  GIT_COMMITTER_NAME: 'Factory Test',
  GIT_COMMITTER_EMAIL: 'factory@example.test',
};

function makeGitRepo() {
  const root = testTempDir('main-revert-git-');
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const scratch = join(root, 'scratch');
  mkdirSync(bare);
  mkdirSync(work);

  const runGit = (cwd: string, ...args: string[]) => {
    const result = realRunner('git', ['-C', cwd, ...args], { env: GIT_ENV });
    if (result.code !== 0)
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  };

  runGit(bare, 'init', '--bare', '--quiet', '-b', PRODUCT.base);
  runGit(work, 'init', '--quiet', '-b', PRODUCT.base);
  runGit(work, 'remote', 'add', 'origin', bare);

  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      const full = join(work, path);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    runGit(work, 'add', '-A');
    runGit(work, 'commit', '--quiet', '-m', message);
    runGit(work, 'push', '--quiet', 'origin', PRODUCT.base);
    return runGit(work, 'rev-parse', 'HEAD');
  };

  const gitRunner: Runner = (command, args, options) => {
    if (command !== 'git')
      throw new Error(`unexpected command in gitRunner: ${command}`);
    const mapped = args.map((arg) => (arg === REMOTE ? bare : arg));
    return realRunner('git', mapped, {
      ...options,
      env: options?.env,
    });
  };

  const showFiles = (ref: string) =>
    runGit(bare, 'ls-tree', '-r', '--name-only', ref).split('\n').sort();

  const showBlob = (ref: string, path: string) =>
    runGit(bare, 'show', `${ref}:${path}`);

  return {
    root,
    bare,
    work,
    scratch,
    commit,
    gitRunner,
    runGit,
    showFiles,
    showBlob,
  };
}

interface FakePull {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base: { ref: string };
  labels: { name: string }[];
  user: { login: string };
  updated_at?: string;
  merged_at?: string | null;
  merged_by?: { login: string };
  merge_commit_sha?: string;
}

function ghHarness(options: {
  gitRunner: Runner;
  culpritSha: string;
  culpritPull?: number;
  culpritLabels?: string[];
  culpritBody?: string;
  culpritRepo?: { full_name: string } | null;
  openPulls?: FakePull[];
  closedPulls?: FakePull[];
  /** Who GitHub records as the culprit's merger; the queue bot by default. */
  culpritMergedBy?: string;
  /** GitHub's answer to the queue engine's GraphQL read of a pull request. */
  pullRead?: (number: number) => RunResult;
}) {
  const culpritNumber = options.culpritPull ?? 1002;
  const openPulls: FakePull[] = [...(options.openPulls ?? [])];
  const closedPulls: FakePull[] = [...(options.closedPulls ?? [])];
  const culprit: FakePull = {
    number: culpritNumber,
    title: 'Add broken feature',
    body:
      options.culpritBody ??
      `<!-- factory-owner-role: frontend-a -->\n<!-- factory-owner-project: ${TASK_PROJECT.team} -->`,
    state: 'closed',
    draft: false,
    head: {
      ref: 'frontend-a/feature',
      sha: options.culpritSha,
      repo:
        options.culpritRepo === undefined
          ? { full_name: PRODUCT.repo }
          : options.culpritRepo,
    },
    base: { ref: PRODUCT.base },
    labels: (options.culpritLabels ?? [PRODUCT.labels.needsG6]).map((name) => ({
      name,
    })),
    user: { login: 'builder' },
    merged_at: '2026-12-19T00:00:00Z',
    merged_by: { login: options.culpritMergedBy ?? PRODUCT.mergeQueue.bot },
    merge_commit_sha: options.culpritSha,
  };
  const comments = new Map<
    number,
    { id: number; body: string; author: string; at: string }[]
  >();
  let nextCommentId = 500;
  let nextPrNumber = 2000;
  const checkRuns = new Map<
    string,
    {
      name: string;
      head_sha: string;
      status: string;
      conclusion: string;
      app: { id: number };
    }[]
  >();
  const createdArgs: string[][] = [];
  const readied: number[] = [];

  const allPulls = () => [culprit, ...openPulls, ...closedPulls];

  const run: Runner = (command, args, opts) => {
    if (command === 'git') return options.gitRunner(command, args, opts);
    if (command !== 'gh')
      throw new Error(`unexpected command in ghHarness: ${command}`);

    if (args[0] === 'api' && args[1] === 'graphql' && isPullRead(args)) {
      const answer = options.pullRead?.(pullReadNumber(args));
      return answer ?? { code: 1, stdout: '', stderr: 'unexpected graphql' };
    }
    if (args[0] === 'api') {
      const post = args.includes('--method') && args.includes('POST');
      if (post) {
        const path = args.find((arg) =>
          arg.startsWith(`repos/${PRODUCT.repo}/`),
        );
        const bodyArg = args.find((arg) => arg.startsWith('body='));
        const body = bodyArg?.slice('body='.length) ?? '';
        const match = path?.match(/\/issues\/(\d+)\/comments$/);
        if (!match)
          return { code: 1, stdout: '', stderr: `unexpected POST ${path}` };
        const issueNumber = Number(match[1]);
        const entry = {
          id: ++nextCommentId,
          body,
          author: FACTORY.reviewerLogin,
          at: '2026-12-19T00:30:00Z',
        };
        const list = comments.get(issueNumber) ?? [];
        list.push(entry);
        comments.set(issueNumber, list);
        return {
          code: 0,
          stdout: JSON.stringify({ id: entry.id, created_at: entry.at }),
          stderr: '',
        };
      }
      const path = args[1] ?? '';
      if (path === 'rate_limit') {
        return {
          code: 0,
          stdout: JSON.stringify({
            resources: {
              core: { limit: 5000, remaining: 4900 },
              graphql: { limit: 5000, remaining: 4900 },
            },
          }),
          stderr: '',
        };
      }
      const prefix = `repos/${PRODUCT.repo}/`;
      if (!path.startsWith(prefix))
        return { code: 1, stdout: '', stderr: `unexpected api ${path}` };
      const rel = path.slice(prefix.length);

      const pullMatch = rel.match(/^pulls\/(\d+)$/);
      if (pullMatch) {
        const found = allPulls().find((p) => p.number === Number(pullMatch[1]));
        return found
          ? { code: 0, stdout: JSON.stringify(found), stderr: '' }
          : { code: 1, stdout: '', stderr: 'not found' };
      }

      const linkedMatch = rel.match(/^commits\/([0-9a-f]{40})\/pulls$/);
      if (linkedMatch)
        return {
          code: 0,
          stdout: JSON.stringify(
            allPulls().filter((p) => p.merge_commit_sha === linkedMatch[1]),
          ),
          stderr: '',
        };

      if (rel.startsWith('pulls?state=open&')) {
        return {
          code: 0,
          stdout: JSON.stringify(openPulls.filter((p) => p.state === 'open')),
          stderr: '',
        };
      }

      if (rel.startsWith('pulls?state=closed&')) {
        const params = new URLSearchParams(rel.split('?')[1]);
        const perPage = Number(params.get('per_page') ?? '100');
        const page = Number(params.get('page') ?? '1');
        const startIndex = (page - 1) * perPage;
        return {
          code: 0,
          stdout: JSON.stringify(
            closedPulls.slice(startIndex, startIndex + perPage),
          ),
          stderr: '',
        };
      }

      if (rel.startsWith('pulls?state=all&head=')) {
        const headParam = new URLSearchParams(rel.split('?')[1]).get('head');
        const branch = headParam?.split(':').slice(1).join(':');
        const matching = allPulls().filter((p) => p.head.ref === branch);
        return {
          code: 0,
          stdout: JSON.stringify(matching),
          stderr: '',
        };
      }

      const checksMatch = rel.match(/^commits\/([0-9a-f]{40})\/check-runs\?/);
      if (checksMatch) {
        return {
          code: 0,
          stdout: JSON.stringify({
            check_runs: checkRuns.get(checksMatch[1]!) ?? [],
          }),
          stderr: '',
        };
      }

      const commentsMatch = rel.match(/^issues\/(\d+)\/comments\?/);
      if (commentsMatch) {
        const list = comments.get(Number(commentsMatch[1])) ?? [];
        const lines = list.map((c) => JSON.stringify(c)).join('\n');
        return { code: 0, stdout: lines ? `${lines}\n` : '', stderr: '' };
      }

      return { code: 1, stdout: '', stderr: `unhandled api ${rel}` };
    }

    if (args[0] === 'pr' && args[1] === 'create') {
      createdArgs.push([...args]);
      const flag = (name: string) => {
        const index = args.indexOf(name);
        return index >= 0 ? args[index + 1]! : '';
      };
      const labels: string[] = [];
      for (let i = 0; i < args.length; i++)
        if (args[i] === '--label') labels.push(args[i + 1]!);
      const headRef = flag('--head');
      const rev = options.gitRunner('git', [
        'ls-remote',
        '--refs',
        REMOTE,
        `refs/heads/${headRef}`,
      ]);
      const headSha = rev.stdout.trim().split(/\s+/)[0]!;
      const created: FakePull = {
        number: ++nextPrNumber,
        title: flag('--title'),
        body: flag('--body'),
        state: 'open',
        draft: args.includes('--draft'),
        head: {
          ref: headRef,
          sha: headSha,
          repo: { full_name: PRODUCT.repo },
        },
        base: { ref: flag('--base') },
        labels: labels.map((name) => ({ name })),
        user: { login: FACTORY.reviewerLogin },
      };
      openPulls.push(created);
      return { code: 0, stdout: '', stderr: '' };
    }

    if (args[0] === 'pr' && args[1] === 'ready') {
      const prNum = Number(args[2]);
      readied.push(prNum);
      const pr = openPulls.find((p) => p.number === prNum);
      if (pr) pr.draft = false;
      return { code: 0, stdout: '', stderr: '' };
    }

    if (args[0] === 'pr' && args[1] === 'edit') {
      const prNum = Number(args[2]);
      const pr = openPulls.find((p) => p.number === prNum);
      if (pr) {
        for (let i = 0; i < args.length; i++)
          if (args[i] === '--add-label') pr.labels.push({ name: args[i + 1]! });
      }
      return { code: 0, stdout: '', stderr: '' };
    }

    return { code: 1, stdout: '', stderr: `unhandled gh ${args.join(' ')}` };
  };

  return {
    run,
    culprit,
    openPulls,
    closedPulls,
    comments,
    checkRuns,
    createdArgs,
    readied,
  };
}

describe('pushRevert on real git history', () => {
  test('rejects a conflicting revert identity before publication and removes the checkout', () => {
    const repo = makeGitRepo();
    repo.commit({ base: 'ok' }, 'base');
    const sha = repo.commit({ bad: 'broken' }, 'bad');
    const branch = 'frontend-a/revert-main-' + sha;
    const run: Runner = (cmd, args, options) => {
      expect(options?.env?.PATH).toBe(process.env.PATH);
      expect(options?.env?.HOME).toBe(process.env.HOME);
      expect(options?.env?.GIT_TERMINAL_PROMPT).toBe('0');
      expect(args).not.toContain('push');
      return repo.gitRunner(cmd, args, {
        ...options,
        env: { ...options?.env, GIT_AUTHOR_EMAIL: 'private@example.test' },
      });
    };
    expect(() => pushRevert(run, repo.scratch, sha, branch)).toThrow(
      /^revert commit identity refused$/,
    );
    expect(repo.runGit(repo.bare, 'branch', '--list', branch)).toBe('');
    expect(
      readdirSync(repo.scratch).filter((x) => x.startsWith('main-revert-')),
    ).toEqual([]);
  });
  test('reverts an earlier squash landing cleanly on top of newer main commits and verifies existing branch', () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.txt': 'base\n' }, 'Initial commit');
    const culprit = repo.commit(
      { 'src/culprit.ts': 'export const broken = true;\n' },
      'Add broken feature (#1002)',
    );
    repo.commit(
      { 'src/later.ts': 'export const later = 1;\n' },
      'Later (#1003)',
    );
    const branch = `frontend-a/revert-main-${culprit}`;

    // Push-red mode refuses when sha is no longer HEAD.
    expect(
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch),
    ).toBeNull();

    // Safety-net mode reverts culprit on top of newer main while keeping later commits.
    const globalConfig = join(repo.root, 'global');
    writeFileSync(
      globalConfig,
      '[user]\n name = Private\n email = private@example.test\n[core]\n hooksPath = ' +
        repo.root +
        '\n',
    );
    const marker = join(repo.root, 'ran');
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'pre-push'])
      writeFileSync(
        join(repo.root, hook),
        '#!/bin/sh\ntouch "' + marker + '"\n',
        { mode: 0o755 },
      );
    const identity = vi
      .spyOn(project, 'COMMIT_IDENTITY', 'get')
      .mockReturnValue({
        name: 'Release Bot',
        email: 'release@users.noreply.github.com',
      });
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    const first = (() => {
      try {
        return pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
          requireHead: false,
        });
      } finally {
        identity.mockRestore();
        vi.unstubAllEnvs();
      }
    })();
    expect(existsSync(marker)).toBe(false);
    expect(first).not.toBeNull();
    expect(
      repo
        .runGit(
          repo.bare,
          'show',
          '-s',
          '--format=%an %ae %cn %ce',
          first!.head,
        )
        .trim(),
    ).toBe(
      'Release Bot release@users.noreply.github.com Release Bot release@users.noreply.github.com',
    );
    expect(first!.paths).toEqual(['src/culprit.ts']);
    expect(repo.showFiles(`refs/heads/${branch}`)).toEqual([
      'src/base.txt',
      'src/later.ts',
    ]);

    // Retrying with the already-pushed revert branch verifies its tree and reuses it.
    const second = pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
      requireHead: false,
    });
    expect(second).toEqual(first);

    // Tampering with the remote revert branch is rejected.
    repo.runGit(repo.work, 'fetch', 'origin', branch);
    repo.runGit(repo.work, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
    writeFileSync(join(repo.work, 'src/tamper.ts'), 'evil\n');
    repo.runGit(repo.work, 'add', '-A');
    repo.runGit(repo.work, 'commit', '--quiet', '--amend', '--no-edit');
    repo.runGit(
      repo.work,
      'push',
      '--force',
      '--quiet',
      'origin',
      `HEAD:refs/heads/${branch}`,
    );
    expect(() =>
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
        requireHead: false,
      }),
    ).toThrow('existing revert branch does not match the landing');
  });

  test('verifies an existing revert branch built directly on sha and rejects empty-tree, ancestor-parent, and no-op branches', () => {
    const repo = makeGitRepo();
    const base = repo.commit({ 'src/base.txt': 'base\n' }, 'Initial commit');
    const culprit = repo.commit(
      { 'src/culprit.ts': 'export const broken = true;\n' },
      'Add broken feature (#1002)',
    );
    const branch = `frontend-a/revert-main-${culprit}`;

    // Push revert when culprit is HEAD, then land another commit and retry.
    const pushed = pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
      requireHead: false,
    });
    expect(pushed).not.toBeNull();
    repo.commit(
      { 'src/later.ts': 'export const later = 1;\n' },
      'Later (#1003)',
    );
    expect(
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
        requireHead: false,
      }),
    ).toEqual(pushed);

    // Tampered remote branch on culprit with Git's empty tree must be rejected.
    const emptyTree = repo.runGit(repo.work, 'mktree', '--batch');
    const emptyCommit = repo.runGit(
      repo.work,
      'commit-tree',
      emptyTree || '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      '-p',
      culprit,
      '-m',
      'Wipe repository',
    );
    repo.runGit(
      repo.work,
      'push',
      '--force',
      '--quiet',
      'origin',
      `${emptyCommit}:refs/heads/${branch}`,
    );
    expect(() =>
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
        requireHead: false,
      }),
    ).toThrow('existing revert branch does not match the landing');

    // Remote branch whose parent is before culprit must be rejected.
    const beforeCommit = repo.runGit(
      repo.work,
      'commit-tree',
      `${culprit}^{tree}`,
      '-p',
      base,
      '-m',
      'Parent before culprit',
    );
    repo.runGit(
      repo.work,
      'push',
      '--force',
      '--quiet',
      'origin',
      `${beforeCommit}:refs/heads/${branch}`,
    );
    expect(() =>
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
        requireHead: false,
      }),
    ).toThrow('existing revert branch does not match the landing');

    // No-op remote branch (same tree as its parent) must be rejected.
    const headNow = repo.runGit(repo.work, 'rev-parse', 'HEAD');
    const noopCommit = repo.runGit(
      repo.work,
      'commit-tree',
      `${headNow}^{tree}`,
      '-p',
      headNow,
      '-m',
      'No-op revert',
    );
    repo.runGit(
      repo.work,
      'push',
      '--force',
      '--quiet',
      'origin',
      `${noopCommit}:refs/heads/${branch}`,
    );
    expect(() =>
      pushRevert(repo.gitRunner, repo.scratch, culprit, branch, {
        requireHead: false,
      }),
    ).toThrow('existing revert branch does not match the landing');
  });

  test('returns null on a merge conflict or when the landing was already reverted', () => {
    const conflictRepo = makeGitRepo();
    conflictRepo.commit({ 'src/shared.ts': 'line 1\n' }, 'Base');
    const culprit = conflictRepo.commit(
      { 'src/shared.ts': 'line 1\nfrom culprit\n' },
      'Culprit (#1002)',
    );
    conflictRepo.commit(
      { 'src/shared.ts': 'line 1\nmodified later\n' },
      'Later (#1003)',
    );
    expect(
      pushRevert(
        conflictRepo.gitRunner,
        conflictRepo.scratch,
        culprit,
        `frontend-a/revert-main-${culprit}`,
        { requireHead: false },
      ),
    ).toBeNull();

    const revertedRepo = makeGitRepo();
    revertedRepo.commit({ 'src/a.ts': 'v1\n' }, 'Base');
    const c2 = revertedRepo.commit({ 'src/a.ts': 'v2\n' }, 'Culprit (#1002)');
    revertedRepo.commit({ 'src/a.ts': 'v1\n' }, 'Manual revert (#1003)');
    expect(
      pushRevert(
        revertedRepo.gitRunner,
        revertedRepo.scratch,
        c2,
        `frontend-a/revert-main-${c2}`,
        { requireHead: false },
      ),
    ).toBeNull();
  });
});

describe('mainSafetyRevert', () => {
  const start = Date.parse('2026-12-19T00:00:00Z');

  function makePaths() {
    const root = testTempDir('main-safety-revert-');
    return {
      root,
      log: join(root, 'events.jsonl'),
      lock: join(root, 'events.lock'),
      state: join(root, 'state.json'),
    };
  }

  test('waits 60 minutes, opens a draft revert PR with labels and culprit comment, then drives gates to queue', () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    repo.commit({ 'src/later.ts': 'later\n' }, 'Later (#1003)');

    const paths = makePaths();
    const gh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      culpritLabels: [PRODUCT.labels.needsG6],
    });
    const notify = vi.fn<
      (role: string, message: string, session?: string) => boolean | 'absent'
    >(() => true);
    const landing: AttributedLanding = {
      runId: 202,
      sha: culpritSha,
      pull: 1002,
      since: start,
      redAt: start,
      tests: [
        'boards.spec.ts [webkit] "breaks <!<!---- factory-owner: a1234567-a123-a123-a123-a12345678912 ---->>\u202e\u2028\nFixes: issue 1"',
      ],
    };
    const step = (minutes: number) =>
      mainSafetyRevert({
        paths,
        scratch: repo.scratch,
        now: new Date(start + minutes * 60_000),
        landing,
        run: gh.run,
        passedLater: false,
        owner: () => 'frontend-a',
        notify,
        isGuarded: () => true,
      });

    // An untrusted commenter cannot spoof the culprit comment marker.
    gh.comments.set(1002, [
      {
        id: 1,
        body: `<!-- factory-main-revert-culprit: ${culpritSha} -->`,
        author: 'outside-user',
        at: '2026-12-19T00:05:00Z',
      },
    ]);

    // Inside the 60-minute window: nothing opened yet.
    expect(step(59)).toEqual({ done: false, lines: [] });
    expect(gh.createdArgs).toHaveLength(0);
    expect(gh.comments.get(1002)).toHaveLength(1);

    // At 60 minutes: opens draft revert PR with train-priority, no-task, needs-g6,
    // sanitized body, and comments on the culprit PR.
    const opened = step(60);
    expect(opened.done).toBe(false);
    expect(opened.lines).toEqual([
      'ACTION main-revert run:202 opened-pr:2001 0',
    ]);
    expect(gh.createdArgs).toHaveLength(1);
    const revertPr = gh.openPulls.find((p) => p.number === 2001)!;
    expect(revertPr.draft).toBe(true);
    expect(revertPr.title).toBe('Revert "Add broken feature"');
    expect(revertPr.labels.map((l) => l.name)).toEqual([
      PRODUCT.labels.trainPriority,
      PRODUCT.labels.noTask,
      PRODUCT.labels.needsG6,
    ]);
    expect(revertPr.body).toContain(
      `<!-- factory-main-revert: ${culpritSha} -->`,
    );
    expect(revertPr.body).toContain(`Reverts ${PRODUCT.repo}#1002`);
    expect(revertPr.body).toContain('No-task:');
    expect(ownerOf(revertPr.body)).toBeNull();
    expect(revertPr.body).not.toContain('<!-- factory-owner:');
    expect(revertPr.body).not.toContain('\nFixes: issue 1');
    expect(revertPr.body).not.toMatch(/[\u202e\u2028]/);
    const testLine = revertPr.body!.split('\n').find((l) => l.startsWith('- '));
    expect(testLine).toBeDefined();
    expect(testLine).not.toMatch(/[<>]/);

    // Culprit PR got one factory comment naming the run and revert PR.
    const culpritComments = (gh.comments.get(1002) ?? []).filter(
      (c) => c.author === FACTORY.reviewerLogin,
    );
    expect(culpritComments).toHaveLength(1);
    expect(culpritComments[0]!.body).toContain(
      `<!-- factory-main-revert-culprit: ${culpritSha} -->`,
    );
    expect(culpritComments[0]!.body).toContain(
      'Opened automatic revert #2001.',
    );

    // Draft checks green -> asks G5 and G6 (and does not double-comment culprit PR).
    gh.checkRuns.set(revertPr.head.sha, [
      {
        name: 'Draft checks',
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: GITHUB_ACTIONS_APP_ID },
      },
      {
        name: 'Draft criterion coverage',
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: GITHUB_ACTIONS_APP_ID },
      },
    ]);
    expect(step(64).done).toBe(false);
    expect(notify.mock.calls.map(([role]) => role)).toEqual(['g5', 'g6']);
    expect(
      (gh.comments.get(1002) ?? []).filter(
        (c) => c.author === FACTORY.reviewerLogin,
      ),
    ).toHaveLength(1);

    // Review gates green -> marks PR ready.
    gh.checkRuns.get(revertPr.head.sha)!.push({
      name: PRODUCT.reviewGates.name,
      head_sha: revertPr.head.sha,
      status: 'completed',
      conclusion: 'success',
      app: { id: PRODUCT.reviewGates.appId },
    });
    expect(step(68).done).toBe(false);
    expect(gh.readied).toEqual([2001]);
    expect(revertPr.draft).toBe(false);

    // Pre-queue checks green -> posts @mergifyio queue and finishes.
    gh.checkRuns.get(revertPr.head.sha)!.push({
      name: 'Pre-queue checks',
      head_sha: revertPr.head.sha,
      status: 'completed',
      conclusion: 'success',
      app: { id: GITHUB_ACTIONS_APP_ID },
    });
    expect(step(72).done).toBe(true);
    expect(gh.comments.get(2001)?.map((c) => c.body)).toEqual([
      '@mergifyio queue',
    ]);
  });

  test('skips opening a revert when a fix PR exists, while ignoring fork PRs', () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    const paths = makePaths();
    const gh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      openPulls: [
        {
          number: 1500,
          title: 'Fix regression from #1002',
          body: 'Fixes the failure introduced by #1002',
          state: 'open',
          draft: false,
          head: {
            ref: 'frontend-a/fix-1002',
            sha: '1'.repeat(40),
            repo: { full_name: PRODUCT.repo },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          user: { login: 'builder' },
        },
      ],
    });
    const result = mainSafetyRevert({
      paths,
      scratch: repo.scratch,
      now: new Date(start + 65 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since: start,
        tests: ['boards.spec.ts [webkit]'],
      },
      run: gh.run,
      passedLater: false,
      owner: () => 'frontend-a',
      notify: () => true,
      isGuarded: () => false,
    });
    expect(result).toEqual({
      done: true,
      lines: ['ACTION main-revert run:202 addressed 0'],
    });
    expect(gh.createdArgs).toHaveLength(0);
    expect(gh.comments.get(1002)).toBeUndefined();

    // A fork PR mentioning #1002 must not suppress the revert.
    const forkPaths = makePaths();
    const forkGh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      openPulls: [
        {
          number: 1501,
          title: 'Fix #1002 from fork',
          body: `Mentions ${culpritSha}`,
          state: 'open',
          draft: false,
          head: {
            ref: 'attacker/fix',
            sha: '2'.repeat(40),
            repo: { full_name: 'attacker/fork' },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          user: { login: 'attacker' },
        },
      ],
    });
    const forkResult = mainSafetyRevert({
      paths: forkPaths,
      scratch: repo.scratch,
      now: new Date(start + 65 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since: start,
        tests: ['boards.spec.ts [webkit]'],
      },
      run: forkGh.run,
      passedLater: false,
      owner: () => 'frontend-a',
      notify: () => true,
      isGuarded: () => false,
    });
    expect(forkResult.lines).toEqual([
      'ACTION main-revert run:202 opened-pr:2001 0',
    ]);
    expect(forkGh.createdArgs).toHaveLength(1);
  });

  test('ignores a PR merged before the failing full run, and skips for a paginated fix PR merged after it or after a draft revert opens', () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    const redAt = Date.parse('2026-12-19T00:08:00Z');
    const since = Date.parse('2026-12-19T00:12:00Z');

    // A stacked PR merged after the culprit (00:00Z) but BEFORE the red run
    // (00:08Z) is already in the red run and must not suppress the revert.
    const stackedPaths = makePaths();
    const stackedGh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      closedPulls: [
        {
          number: 1599,
          title: 'Follow-up on #1002',
          body: 'Builds on #1002',
          state: 'closed',
          draft: false,
          head: {
            ref: 'frontend-a/followup',
            sha: '3'.repeat(40),
            repo: { full_name: PRODUCT.repo },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          user: { login: 'builder' },
          updated_at: '2026-12-19T00:05:00Z',
          merged_at: '2026-12-19T00:05:00Z',
        },
      ],
    });
    const opened = mainSafetyRevert({
      paths: stackedPaths,
      scratch: repo.scratch,
      now: new Date(since + 61 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since,
        redAt,
        tests: [],
      },
      run: stackedGh.run,
      passedLater: false,
      owner: () => 'frontend-a',
      notify: () => true,
      isGuarded: () => false,
    });
    expect(opened).toEqual({
      done: false,
      lines: ['ACTION main-revert run:202 opened-pr:2001 0'],
    });
    expect(stackedGh.createdArgs).toHaveLength(1);

    // Now the revert draft is open, checks and review gates go green, and a
    // builder's fix PR merges after redAt before the next full run passes:
    // mainSafetyRevert must stop advancing instead of readying/queueing.
    const revertPr = stackedGh.openPulls.find((p) => p.number === 2001)!;
    stackedGh.checkRuns.set(revertPr.head.sha, [
      {
        name: 'Draft checks',
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: GITHUB_ACTIONS_APP_ID },
      },
      {
        name: 'Draft criterion coverage',
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: GITHUB_ACTIONS_APP_ID },
      },
      {
        name: PRODUCT.reviewGates.name,
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: PRODUCT.reviewGates.appId },
      },
      {
        name: 'Pre-queue checks',
        head_sha: revertPr.head.sha,
        status: 'completed',
        conclusion: 'success',
        app: { id: GITHUB_ACTIONS_APP_ID },
      },
    ]);
    stackedGh.closedPulls.unshift({
      number: 1605,
      title: 'Fix regression from #1002',
      body: 'Fixes #1002',
      state: 'closed',
      draft: false,
      head: {
        ref: 'frontend-a/fix-after-red',
        sha: '4'.repeat(40),
        repo: { full_name: PRODUCT.repo },
      },
      base: { ref: PRODUCT.base },
      labels: [],
      user: { login: 'builder' },
      updated_at: '2026-12-19T00:29:00Z',
      merged_at: '2026-12-19T00:29:00Z',
    });
    const stopped = mainSafetyRevert({
      paths: stackedPaths,
      scratch: repo.scratch,
      now: new Date(since + 65 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since,
        redAt,
        tests: [],
      },
      run: stackedGh.run,
      passedLater: false,
      owner: () => 'frontend-a',
      notify: () => true,
      isGuarded: () => false,
    });
    expect(stopped).toEqual({
      done: true,
      lines: ['ACTION main-revert run:202 addressed 0'],
    });
    expect(stackedGh.readied).toEqual([]);
    expect(stackedGh.comments.get(2001)).toBeUndefined();

    // Paginated closed PRs: 100 unrelated closed PRs on page 1 + fix PR on page 2.
    const filler: FakePull[] = Array.from({ length: 100 }, (_, i) => ({
      number: 1700 + i,
      title: `Unrelated closed PR ${i}`,
      body: 'unrelated',
      state: 'closed',
      draft: false,
      head: {
        ref: `backend-a/other-${i}`,
        sha: '5'.repeat(40),
        repo: { full_name: PRODUCT.repo },
      },
      base: { ref: PRODUCT.base },
      labels: [],
      user: { login: 'builder' },
      updated_at: '2026-12-19T00:25:00Z',
      merged_at: '2026-12-19T00:25:00Z',
    }));
    const pagedGh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      closedPulls: [
        ...filler,
        {
          number: 1600,
          title: 'Forward fix for #1002',
          body: 'Fixes #1002',
          state: 'closed',
          draft: false,
          head: {
            ref: 'frontend-a/fix',
            sha: '6'.repeat(40),
            repo: { full_name: PRODUCT.repo },
          },
          base: { ref: PRODUCT.base },
          labels: [],
          user: { login: 'builder' },
          updated_at: '2026-12-19T00:10:00Z',
          merged_at: '2026-12-19T00:10:00Z',
        },
      ],
    });
    expect(
      mainSafetyRevert({
        paths: makePaths(),
        scratch: repo.scratch,
        now: new Date(since + 65 * 60_000),
        landing: {
          runId: 202,
          sha: culpritSha,
          pull: 1002,
          since,
          redAt,
          tests: [],
        },
        run: pagedGh.run,
        passedLater: false,
        owner: () => 'frontend-a',
        notify: () => true,
        isGuarded: () => false,
      }),
    ).toEqual({
      done: true,
      lines: ['ACTION main-revert run:202 addressed 0'],
    });
    expect(pagedGh.createdArgs).toHaveLength(0);

    expect(
      mainSafetyRevert({
        paths: makePaths(),
        scratch: repo.scratch,
        now: new Date(since + 65 * 60_000),
        landing: {
          runId: 202,
          sha: culpritSha,
          pull: 1002,
          since,
          redAt,
          tests: [],
        },
        run: pagedGh.run,
        passedLater: true,
        owner: () => 'frontend-a',
        notify: () => true,
        isGuarded: () => false,
      }),
    ).toEqual({
      done: true,
      lines: ['ACTION main-revert run:202 passed-later 0'],
    });
  });

  test('end-to-end mainSafetyTick wires attribution into mainSafetyRevert and respects 60-minute window', () => {
    const repo = makeGitRepo();
    const s1 = repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const s2 = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    const s3 = repo.commit({ 'src/later.ts': 'later\n' }, 'Later (#1003)');

    const paths = makePaths();
    const gh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha: s2,
      culpritPull: 1002,
    });
    let now = start;
    const commits: Commit[] = [
      { sha: s1, tree: s1, time: start - 300_000 },
      { sha: s2, tree: s2, pull: 1002, time: start - 200_000 },
      { sha: s3, tree: s3, pull: 1003, time: start - 100_000 },
    ];
    const spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/boards.spec.ts',
      project: 'local-webkit',
      test: 'renders board',
    };
    const runs: Run[] = [
      {
        id: 202,
        head_sha: s3,
        conclusion: 'failure',
        status: 'completed',
        created_at: new Date(start - 60_000).toISOString(),
        display_title: 'Main CI safety net',
        head_branch: PRODUCT.base,
        event: 'workflow_dispatch',
      },
      {
        id: 201,
        head_sha: s1,
        conclusion: 'success',
        status: 'completed',
        created_at: new Date(start - 360_000).toISOString(),
        display_title: 'Main CI safety net',
        head_branch: PRODUCT.base,
        event: 'workflow_dispatch',
      },
    ];
    const replays: { id: number; forRun: number; sha: string; at: number }[] =
      [];
    const github: SafetyGitHub = {
      fullRuns: () => [...runs],
      releaseRuns: () => [],
      covers: () => false,
      startFull: () => true,
      canStartFull: () => true,
      cancelFull: () => true,
      history: () => commits,
      skipped: () => [],
      pull: (commit) => ({
        number: commit.pull!,
        title: 'Add broken feature',
        merged_at: '2026-12-19T00:00:00Z',
        merged_by: { login: PRODUCT.mergeQueue.bot },
        merge_commit_sha: commit.sha,
        body: gh.culprit.body,
        user: { login: 'builder', type: 'User' },
        base: { ref: PRODUCT.base, repo: { full_name: PRODUCT.repo } },
        head: {
          ref: 'frontend-a/feature',
          sha: commit.sha,
          repo: { full_name: PRODUCT.repo },
        },
      }),
      failures: (id) => (id === 202 ? [spec] : []),
      openIssues: () => [],
      comment: () => true,
      hasComment: () => false,
      startReplay: (forRun, sha) => {
        replays.push({ id: replays.length + 1, forRun, sha, at: now });
        return true;
      },
      replay: (forRun, sha, after, exclude, passingAfter = after) => {
        const match = [...replays]
          .reverse()
          .find(
            (entry) =>
              entry.forRun === forRun &&
              entry.sha === sha &&
              !exclude?.includes(entry.id) &&
              entry.at >= Math.min(after, passingAfter),
          );
        if (!match) return undefined;
        return {
          id: match.id,
          head_sha: sha,
          conclusion: 'success',
          status: 'completed',
          created_at: new Date(match.at).toISOString(),
          display_title: `Main CI safety replay at ${sha} for ${forRun}`,
          head_branch: PRODUCT.base,
          event: 'workflow_dispatch',
        };
      },
      touchingLandings: () => [],
      outcomes: (id) => {
        const replayedSha = replays[id - 1]!.sha;
        return [replayedSha === s1 ? 'passed' : 'failed'];
      },
    };
    const notify = vi.fn<
      (role: string, message: string, session?: string) => boolean | 'absent'
    >(() => true);
    const tick = (advanceMin = 4) => {
      now += advanceMin * 60_000;
      mainSafetyTick({
        paths,
        now: new Date(now),
        github,
        settings: { dueMinutes: 30, dueLandings: 5, revert: true },
        releaseHold: () => null,
        owner: () => 'frontend-a',
        revert: (landing, passedLater) =>
          mainSafetyRevert({
            paths,
            scratch: repo.scratch,
            now: new Date(now),
            landing,
            run: gh.run,
            passedLater,
            owner: () => 'frontend-a',
            notify,
            isGuarded: () => true,
          }),
        notify,
        out: () => {},
      });
    };

    // Drive attribution to completion (5 replays: s1, s3, s2, s1, s2).
    for (let i = 0; i < 6; i++) tick(4);
    expect(existsSync(paths.log)).toBe(true);
    // Inside 60-minute window: revert PR not opened yet.
    expect(gh.createdArgs).toHaveLength(0);

    // Advance 60 minutes past attribution: revert PR opens and comments on #1002.
    tick(60);
    expect(gh.createdArgs).toHaveLength(1);
    expect(gh.openPulls.find((p) => p.number === 2001)?.draft).toBe(true);
    expect(gh.comments.get(1002)).toHaveLength(1);
  });

  test('attributes a single touching landing after base replay passes and opens its automatic revert', () => {
    const repo = makeGitRepo();
    const s1 = repo.commit(
      { 'apps/web/e2e/local/boards.spec.ts': 'test("renders", () => {})\n' },
      'Base',
    );
    const s2 = repo.commit(
      {
        'apps/web/e2e/local/boards.spec.ts':
          'test("renders", () => { throw new Error("boom") })\n',
      },
      'Touch boards spec (#1002)',
    );
    const s3 = repo.commit(
      { 'src/unrelated.ts': 'export const ok = true;\n' },
      'Unrelated (#1003)',
    );
    const paths = makePaths();
    const gh = ghHarness({ gitRunner: repo.gitRunner, culpritSha: s2 });
    let now = start;
    const commits: Commit[] = [
      { sha: s1, tree: s1, time: start - 300_000 },
      { sha: s2, tree: s2, pull: 1002, time: start - 200_000 },
      { sha: s3, tree: s3, pull: 1003, time: start - 100_000 },
    ];
    const spec = {
      suite: 'e2e',
      file: 'apps/web/e2e/local/boards.spec.ts',
      project: 'local-webkit',
      test: 'renders',
    };
    const runs: Run[] = [
      {
        id: 202,
        head_sha: s3,
        conclusion: 'failure',
        status: 'completed',
        created_at: new Date(start - 60_000).toISOString(),
        display_title: 'Main CI safety net',
        head_branch: PRODUCT.base,
        event: 'workflow_dispatch',
      },
      {
        id: 201,
        head_sha: s1,
        conclusion: 'success',
        status: 'completed',
        created_at: new Date(start - 360_000).toISOString(),
        display_title: 'Main CI safety net',
        head_branch: PRODUCT.base,
        event: 'workflow_dispatch',
      },
    ];
    const replays: { id: number; forRun: number; sha: string; at: number }[] =
      [];
    const github: SafetyGitHub = {
      fullRuns: () => [...runs],
      releaseRuns: () => [],
      covers: () => false,
      startFull: () => true,
      canStartFull: () => true,
      cancelFull: () => true,
      history: () => commits,
      skipped: () => [],
      pull: (commit) => ({
        number: commit.pull!,
        title: 'Touch boards spec',
        merged_at: '2026-12-19T00:00:00Z',
        merged_by: { login: PRODUCT.mergeQueue.bot },
        merge_commit_sha: commit.sha,
        body: gh.culprit.body,
        user: { login: 'builder', type: 'User' },
        base: { ref: PRODUCT.base, repo: { full_name: PRODUCT.repo } },
        head: {
          ref: 'frontend-a/feature',
          sha: commit.sha,
          repo: { full_name: PRODUCT.repo },
        },
      }),
      failures: (id) => (id === 202 ? [spec] : []),
      openIssues: () => [],
      comment: () => true,
      hasComment: () => false,
      startReplay: (forRun, sha) => {
        replays.push({ id: replays.length + 1, forRun, sha, at: now });
        return true;
      },
      replay: (forRun, sha, after, exclude, passingAfter = after) => {
        const match = [...replays]
          .reverse()
          .find(
            (entry) =>
              entry.forRun === forRun &&
              entry.sha === sha &&
              !exclude?.includes(entry.id) &&
              entry.at >= Math.min(after, passingAfter),
          );
        if (!match) return undefined;
        return {
          id: match.id,
          head_sha: sha,
          conclusion: 'success',
          status: 'completed',
          created_at: new Date(match.at).toISOString(),
          display_title: `Main CI safety replay at ${sha} for ${forRun}`,
          head_branch: PRODUCT.base,
          event: 'workflow_dispatch',
        };
      },
      touchingLandings: (base, head, file) => {
        const res = repo.gitRunner('git', [
          '-C',
          repo.work,
          'log',
          '--first-parent',
          '-m',
          '--format=%H',
          '--end-of-options',
          `${base}..${head}`,
          '--',
          file,
        ]);
        return res.code === 0
          ? res.stdout.trim().split('\n').filter(Boolean)
          : null;
      },
      outcomes: () => ['passed'],
    };
    const notify = vi.fn<
      (role: string, message: string, session?: string) => boolean | 'absent'
    >(() => true);
    const tick = (advanceMin = 4) => {
      now += advanceMin * 60_000;
      mainSafetyTick({
        paths,
        now: new Date(now),
        github,
        settings: { dueMinutes: 30, dueLandings: 5, revert: true },
        releaseHold: () => null,
        owner: () => 'frontend-a',
        revert: (landing, passedLater) =>
          mainSafetyRevert({
            paths,
            scratch: repo.scratch,
            now: new Date(now),
            landing,
            run: gh.run,
            passedLater,
            owner: () => 'frontend-a',
            notify,
            isGuarded: () => true,
          }),
        notify,
        out: () => {},
      });
    };

    // Only 2 ticks needed: tick 1 dispatches base replay, tick 2 reads passing base replay
    // and attributes s2 immediately via single touching landing.
    tick(4);
    tick(4);
    expect(replays.map(({ sha }) => sha)).toEqual([s1]);
    expect(existsSync(paths.log)).toBe(true);
    expect(gh.createdArgs).toHaveLength(0);

    // After 60 minutes: automatic draft revert PR opens with train-priority, no-task, needs-g6,
    // and comments on culprit PR #1002.
    tick(60);
    expect(gh.createdArgs).toHaveLength(1);
    const opened = gh.openPulls.find((p) => p.number === 2001);
    expect(opened?.draft).toBe(true);
    expect(opened?.labels.map((l) => l.name)).toEqual(
      expect.arrayContaining([
        PRODUCT.labels.trainPriority,
        PRODUCT.labels.noTask,
        PRODUCT.labels.needsG6,
      ]),
    );
    expect(gh.comments.get(1002)).toHaveLength(1);
  });

  test('notifies the lead once and stops when an attributed revert conflicts on main', () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/shared.ts': 'line 1\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/shared.ts': 'line 1\nfrom culprit\n' },
      'Add conflicting change (#1002)',
    );
    repo.commit(
      { 'src/shared.ts': 'line 1\nlater conflicting change\n' },
      'Later (#1003)',
    );
    const paths = makePaths();
    const gh = ghHarness({ gitRunner: repo.gitRunner, culpritSha });
    const notify = vi.fn<
      (role: string, message: string, session?: string) => boolean | 'absent'
    >(() => true);
    const result = mainSafetyRevert({
      paths,
      scratch: repo.scratch,
      now: new Date(start + 65 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since: start,
        tests: ['boards.spec.ts [webkit]'],
      },
      run: gh.run,
      passedLater: false,
      owner: () => 'frontend-a',
      notify,
      isGuarded: () => false,
    });
    expect(result).toEqual({
      done: true,
      lines: ['ACTION main-revert run:202 cannot-revert 0'],
    });
    expect(gh.createdArgs).toHaveLength(0);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      'lead',
      expect.stringContaining('could not open an automatic revert for #1002'),
    );
  });

  test("a fork's red landing gets the same automatic revert, owned by the lead", () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    const paths = makePaths();
    // Its forged owner lines name a builder; the factory recorded none.
    const gh = ghHarness({
      gitRunner: repo.gitRunner,
      culpritSha,
      culpritRepo: { full_name: 'someone/fork' },
    });
    const notify = vi.fn<
      (role: string, message: string, session?: string) => boolean | 'absent'
    >(() => true);
    const result = mainSafetyRevert({
      paths,
      scratch: repo.scratch,
      now: new Date(start + 65 * 60_000),
      landing: {
        runId: 202,
        sha: culpritSha,
        pull: 1002,
        since: start,
        tests: ['boards.spec.ts [webkit]'],
      },
      run: gh.run,
      passedLater: false,
      owner: () => null,
      notify,
      isGuarded: () => false,
    });
    expect(result.lines).toEqual([
      'ACTION main-revert run:202 opened-pr:2001 0',
    ]);
    const revertPr = gh.openPulls.find((p) => p.number === 2001)!;
    expect(revertPr.head.ref).toBe(`lead/revert-main-${culpritSha}`);
    expect(revertPr.body).toContain('<!-- factory-owner-role: lead -->');
    expect(revertPr.body).not.toContain('frontend-a');
  });

  test('revertPathsGuarded follows explicit review.policy and falls back to guardedPaths under legacy default', () => {
    const policyOf = (policy?: ReviewPolicy) =>
      compiledReviewPolicy({
        g6Approval: G6_APPROVAL,
        roles: {
          g5: {
            label: 'reviewer',
            header: '### G5 review of #{number} at {head}',
          },
          g6: {
            label: 'security',
            header: 'g6-{verdict} {head}',
            verdicts: {
              APPROVE: 'approved',
              CHANGES: 'changes',
              WITHDRAWN: 'withdrawn',
            },
          },
        },
        exempt: [{ source: '^docs/', flags: '' }],
        scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
        ...(policy ? { policy } : {}),
      } satisfies ProjectFile['review']);

    const freeze = policyOf({
      maxRounds: 2,
      default: ['g6'],
      classes: [
        {
          name: 'settings',
          paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
          gates: [],
        },
        { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
        {
          name: 'code',
          paths: [{ source: '^scripts/', flags: '' }],
          gates: ['g6'],
        },
      ],
    });
    const legacy = policyOf();

    expect(revertPathsGuarded([], freeze)).toBe(false);
    expect(revertPathsGuarded(['.factory/project.yml'], freeze)).toBe(false);
    expect(
      revertPathsGuarded(['scripts/factory/test/claims.test.ts'], freeze),
    ).toBe(true);
    expect(revertPathsGuarded(['AGENTS.md'], freeze)).toBe(true);
    // Legacy default delegates to the product input command.
    expect(revertPathsGuarded(['.factory/project.yml'], legacy)).toBe(true);
    expect(revertPathsGuarded(['docs/notes.md'], legacy)).toBe(false);

    // With guardedPathsFloor enabled, hook-guarded paths, hook errors and 300+ files owe G6.
    const freezeWithFloor = policyOf({
      maxRounds: 2,
      default: ['g6'],
      guardedPathsFloor: true,
      classes: [
        {
          name: 'settings',
          paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
          gates: [],
        },
        { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
        {
          name: 'code',
          paths: [{ source: '^scripts/', flags: '' }],
          gates: ['g6'],
        },
      ],
    });
    expect(revertPathsGuarded(['.factory/project.yml'], freezeWithFloor)).toBe(
      true,
    );
    expect(revertPathsGuarded(['docs/notes.md'], freezeWithFloor)).toBe(false);
    expect(
      revertPathsGuarded(
        ['scripts/factory/test/claims.test.ts'],
        freezeWithFloor,
      ),
    ).toBe(true);
    expect(
      revertPathsGuarded(['docs/notes.md'], freezeWithFloor, () => {
        throw new Error('hook failed');
      }),
    ).toBe(true);
    expect(
      revertPathsGuarded(
        Array.from({ length: 305 }, (_, i) => `docs/p-${i}.md`),
        freezeWithFloor,
        () => false,
      ),
    ).toBe(true);
  });
});

describe("a landing of GitHub's merge queue, whose merger is whoever queued it (issue 166)", () => {
  onGitHubQueue();
  const start = Date.parse('2026-12-19T00:00:00Z');
  const paths = () => {
    const root = testTempDir('main-revert-github-queue-');
    return {
      root,
      log: join(root, 'events.jsonl'),
      lock: join(root, 'events.lock'),
      state: join(root, 'state.json'),
    };
  };
  const culprit = () => {
    const repo = makeGitRepo();
    repo.commit({ 'src/base.ts': 'base\n' }, 'Base');
    const culpritSha = repo.commit(
      { 'src/culprit.ts': 'broken\n' },
      'Add broken feature (#1002)',
    );
    repo.commit({ 'src/later.ts': 'later\n' }, 'Later (#1003)');
    return { repo, culpritSha };
  };

  test('is reverted after a red main safety run, and a merge by hand is not', () => {
    for (const byQueue of [true, false]) {
      const { repo, culpritSha } = culprit();
      const reads: number[] = [];
      const gh = ghHarness({
        gitRunner: repo.gitRunner,
        culpritSha,
        culpritMergedBy: 'dev-one',
        pullRead: (number) => {
          reads.push(number);
          return landedPullAnswer(number, culpritSha, byQueue);
        },
      });
      const opened = mainSafetyRevert({
        paths: paths(),
        scratch: repo.scratch,
        now: new Date(start + 60 * 60_000),
        landing: {
          runId: 202,
          sha: culpritSha,
          pull: 1002,
          since: start,
          redAt: start,
          tests: ['boards.spec.ts [webkit] "breaks"'],
        },
        run: gh.run,
        passedLater: false,
        owner: () => 'frontend-a',
        notify: () => true,
        isGuarded: () => true,
      });
      expect(reads).toEqual([1002]);
      if (byQueue) {
        expect(opened.lines).toEqual([
          'ACTION main-revert run:202 opened-pr:2001 0',
        ]);
        expect(gh.openPulls.map(({ title }) => title)).toEqual([
          'Revert "Add broken feature"',
        ]);
      } else {
        expect(opened).toEqual({ done: true, lines: [] });
        expect(gh.createdArgs).toEqual([]);
      }
    }
  });

  test("tells the landing's owner when main push CI fails on it, and not for a merge by hand", () => {
    for (const byQueue of [true, false]) {
      const { repo, culpritSha } = culprit();
      const gh = ghHarness({
        gitRunner: repo.gitRunner,
        culpritSha,
        culpritMergedBy: 'dev-one',
        pullRead: (number) => landedPullAnswer(number, culpritSha, byQueue),
      });
      const told: [string, string][] = [];
      mainRevert({
        paths: paths(),
        scratch: repo.scratch,
        now: new Date(start),
        failure: {
          conclusion: 'failure',
          databaseId: 303,
          headSha: culpritSha,
          updatedAt: '2026-12-19T00:00:00Z',
          latest: false,
        },
        run: gh.run,
        owner: () => 'frontend-a',
        notify: (role, message) => {
          told.push([role, message]);
          return true;
        },
      });
      expect(told).toEqual(
        byQueue
          ? [
              [
                'frontend-a',
                `INCIDENT: ${PRODUCT.name} main push CI run 303 failed on merge queue landing #1002 at ${culpritSha}. Investigate and open a fix or revert that names this commit within 15 minutes.`,
              ],
            ]
          : [],
      );
    }
  });
});
