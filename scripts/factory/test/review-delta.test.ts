import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { G6_APPROVAL, PRODUCT_REPO } from '../project.ts';
import { fetchedDeltaReader, type OwnChange } from '../review-delta.ts';
import { decideScope } from '../review-scope.ts';
import { tierOfDelta } from '../review-tier-read.ts';
import { classifyFiles, parseGitDiff } from '../review-tier.ts';
import type { ReviewComment } from '../review-facts.ts';

const REPO = 'acme/crewmill';
const LOGIN = 'acme-owner';

/** A working repository with `main` and a pull request branch `pr`, and a bare remote it pushes to. */
function project() {
  const cwd = testTempDir('review-delta-');
  const remote = testTempDir('review-delta-remote-');
  const invoke = (dir: string, ...args: string[]) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      },
    );
  const git = (...args: string[]) => {
    const result = invoke(cwd, ...args);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), text);
    }
  };
  const commit = (files: Record<string, string>, message = 'Change') => {
    write(files);
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const on = (branch: string) => git('switch', '-q', branch);
  /** Merge `main` into `pr`; a conflict is resolved with `resolve`, which is committed as the merge. */
  const mergeMain = (resolve?: Record<string, string>) => {
    on('pr');
    const merged = invoke(cwd, 'merge', '-q', '--no-edit', 'main');
    if (merged.status !== 0) {
      if (!resolve) throw new Error(merged.stderr + merged.stdout);
      write(resolve);
      git('add', '--all');
      git('commit', '-q', '--no-edit');
    }
    return git('rev-parse', 'HEAD');
  };
  const push = (...refs: string[]) =>
    git('push', '-q', '--force', remote, ...refs);
  const run = (...args: string[]) => {
    const result = spawnSync('git', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  run('init', '--bare', '--quiet', '--template=', remote);
  run('-C', remote, 'config', 'uploadpack.allowFilter', 'true');
  run('-C', remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git('init', '-qb', 'main', '--template=');
  commit(
    { 'scripts/a.ts': 'one\ntwo\nthree\n', 'scripts/kept.ts': 'old\n' },
    'Start',
  );
  git('switch', '-qc', 'pr');
  const approved = commit(
    { 'scripts/a.ts': 'one\nmine\nthree\n' },
    'Pull request',
  );
  on('main');
  const scratch = join(testTempDir('review-delta-scratch-'), 'scratch');
  const urls: string[] = [];
  const reader = () =>
    fetchedDeltaReader({
      scratch,
      url: (repo) => {
        urls.push(repo);
        return remote;
      },
    });
  return { git, commit, on, mergeMain, push, approved, reader, urls, scratch };
}

const main = (p: ReturnType<typeof project>) => p.git('rev-parse', 'main');

const approval = (head: string): ReviewComment[] => [
  {
    body: `### G5 review of #7 at ${head}\n\n**APPROVE**`,
    author: LOGIN,
    id: 1,
    createdAt: '2026-12-23T00:00:00Z',
  },
];

const review = {
  g6Approval: G6_APPROVAL,
  roles: {
    g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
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
  exempt: [],
  scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
  policy: {
    maxRounds: 2,
    default: ['g5'],
    defaultRisk: ['g5'],
    classes: [
      {
        name: 'code',
        paths: [{ source: '^(scripts|base)/', flags: '' }],
        gates: ['g5'],
      },
    ],
  },
};
const policy = compiledReviewPolicy(review);

describe('the change since an approved head, read with git', () => {
  test('a base merge that brings in more files than GitHub compares, with no change of the pull request own, is an empty delta review', () => {
    const p = project();
    p.commit(
      Object.fromEntries(
        Array.from({ length: 350 }, (_, i) => [`base/f${i}.ts`, `${i}\n`]),
      ),
      'Busy base',
    );
    // The base also changes the file the pull request changes, away from its lines.
    p.commit({ 'scripts/a.ts': 'one\ntwo\nthree\nfour\n' }, 'Base edits a.ts');
    const head = p.mergeMain();
    p.push('main', 'pr');
    const read = p.reader();
    const delta = read(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toEqual({
      onto: main(p),
      paths: [],
      conflicts: [],
      diff: '',
    });
    const scope = decideScope(
      { repo: REPO, number: 7, reviewer: 'g5', head },
      { base: { sha: main(p) } },
      approval(p.approved),
      LOGIN,
      { policy, delta: read },
    );
    expect(scope).toEqual({ kind: 'delta', from: p.approved, paths: [] });
    // The scope and the prompt share one fetch.
    expect(p.urls).toEqual([REPO]);
    // The scratch repository is gone; only the root's marker is left.
    expect(readdirSync(p.scratch)).toEqual(['.factory-scratch-root']);
  });

  test('an own change after a base merge is the whole delta, and the base merge is not in it', () => {
    const p = project();
    p.commit({ 'base/new.ts': 'from the base\n' }, 'Base');
    p.mergeMain();
    const head = p.commit(
      { 'scripts/b.ts': 'the fix since the approval\n' },
      'Fix',
    );
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toMatchObject({
      onto: main(p),
      paths: ['scripts/b.ts'],
      conflicts: [],
    });
    const { diff } = delta as OwnChange;
    expect(diff).toContain('+the fix since the approval');
    expect(diff).not.toContain('from the base');
  });

  test('a push of its own without a base merge is that push', () => {
    const p = project();
    p.on('pr');
    const head = p.commit(
      { 'scripts/a.ts': 'one\nmine again\nthree\n' },
      'Again',
    );
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toMatchObject({ paths: ['scripts/a.ts'], conflicts: [] });
    expect((delta as OwnChange).diff).toContain('-mine\n+mine again');
  });

  test('a conflict resolution during the merge shows in the delta, from the conflict markers', () => {
    const p = project();
    p.commit(
      { 'scripts/a.ts': 'one\ntheirs\nthree\n' },
      'Base edits the same line',
    );
    const head = p.mergeMain({
      'scripts/a.ts': 'one\nmine and theirs\nthree\n',
    });
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toMatchObject({
      paths: ['scripts/a.ts'],
      conflicts: ['scripts/a.ts'],
    });
    const { diff } = delta as OwnChange;
    expect(diff).toMatch(/^-<<<<<<< /m);
    expect(diff).toContain('+mine and theirs');
  });

  test('a conflict resolved to exactly one side is still in the delta', () => {
    const p = project();
    p.commit(
      { 'scripts/a.ts': 'one\ntheirs\nthree\n' },
      'Base edits the same line',
    );
    // Resolving to the base's side drops the approved change: the reviewer must see it.
    const head = p.mergeMain({ 'scripts/a.ts': 'one\ntheirs\nthree\n' });
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toMatchObject({
      paths: ['scripts/a.ts'],
      conflicts: ['scripts/a.ts'],
    });
  });

  test('a file the base changed that the head puts back is in the delta, though the head did not touch it since', () => {
    const p = project();
    p.on('pr');
    p.commit({ 'scripts/kept.ts': 'mine\n' }, 'Pull request edits kept.ts');
    const approved = p.git('rev-parse', 'HEAD');
    p.on('main');
    p.commit({ 'scripts/kept.ts': 'new\n' }, 'Base edits kept.ts');
    // The builder takes their own side of the conflict: the file at the head
    // is the file at the approved head, but now it undoes the base's change.
    const head = p.mergeMain({ 'scripts/kept.ts': 'mine\n' });
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from: approved, head, base: main(p) });
    expect(delta).toMatchObject({ paths: ['scripts/kept.ts'] });
  });

  test('a rebase of the approved head onto a newer base with no change of its own is an empty delta', () => {
    const p = project();
    p.commit({ 'base/new.ts': 'from the base\n' }, 'Base');
    p.on('pr');
    p.git('rebase', '-q', 'main');
    const head = p.git('rev-parse', 'HEAD');
    // The approved head stays fetchable, as GitHub keeps a force-pushed commit.
    p.push('main', 'pr', `${p.approved}:refs/heads/approved`);
    const delta = p.reader()(REPO, { from: p.approved, head, base: main(p) });
    expect(delta).toMatchObject({ paths: [], conflicts: [] });
  });

  test('a rewritten approved head that can no longer be fetched gives a full review with the reason', () => {
    const p = project();
    p.on('pr');
    p.git('reset', '-q', '--hard', 'main');
    const head = p.commit(
      { 'scripts/a.ts': 'one\nrewritten\nthree\n' },
      'Rewritten',
    );
    // The approved head was never pushed, so the remote does not have it.
    p.push('main', 'pr');
    const read = p.reader();
    const reason = `the approved head ${p.approved.slice(0, 8)} could not be fetched, so the branch may have been rewritten`;
    expect(read(REPO, { from: p.approved, head, base: main(p) })).toEqual({
      problem: reason,
    });
    expect(
      decideScope(
        { repo: REPO, number: 7, reviewer: 'g5', head },
        { base: { sha: main(p) } },
        approval(p.approved),
        LOGIN,
        { policy, delta: read },
      ),
    ).toEqual({ kind: 'full', from: p.approved, reason });
  });

  test('a remote that serves nothing, an invalid repository or a scratch root it cannot use each give a reason, never a delta', () => {
    const p = project();
    p.on('pr');
    const head = p.git('rev-parse', 'HEAD');
    const heads = { from: p.approved, head, base: main(p) };
    // Nothing pushed.
    expect(p.reader()(REPO, heads)).toEqual({
      problem: `could not fetch the head ${head.slice(0, 8)} and the base`,
    });
    expect(p.reader()('acme/..', heads)).toEqual({
      problem: 'the repository or a commit ID is not valid',
    });
    expect(p.reader()(REPO, { ...heads, from: 'abc' })).toEqual({
      problem: 'the repository or a commit ID is not valid',
    });
    const taken = testTempDir('review-delta-taken-');
    writeFileSync(join(taken, 'someone-else'), '');
    expect(fetchedDeltaReader({ scratch: taken })(REPO, heads)).toEqual({
      problem: 'the scratch root could not be opened',
    });
  });
});

describe('the tier of a delta review, from the change since the approved head', () => {
  const LIMIT_REASON =
    'assertions weakened: a tolerance, threshold, retries, budget or cap line changed in 1 file';
  test('a delta with no limit change, on a pull request whose earlier head changed one, is light while the whole pull request stays deep', () => {
    const p = project();
    p.on('pr');
    const from = p.commit(
      { 'scripts/budgets/caps.json': '{\n  "aggregate": 98433\n}\n' },
      'Declare a cap',
    );
    p.on('main');
    p.commit({ 'base/new.ts': 'from the base\n' }, 'Base');
    p.mergeMain();
    const head = p.commit(
      { 'scripts/a.ts': 'one\nmine again\nthree\n' },
      'Fix',
    );
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from, head, base: main(p) });
    expect(delta).toMatchObject({ paths: ['scripts/a.ts'] });
    const whole = parseGitDiff(p.git('diff', '-M', `${main(p)}...${head}`));
    expect(classifyFiles(whole, false, policy.isDeclarationPath)).toEqual({
      tier: 3,
      reasons: [LIMIT_REASON],
    });
    expect(
      tierOfDelta(REPO, delta as OwnChange, from, head, [], policy),
    ).toEqual({
      tier: 1,
      reasons: ['2 changed lines in 1 files, nothing guarded'],
      head,
      from,
    });
    // A label that asks for G6 makes a delta deep, as it does any change.
    expect(
      tierOfDelta(REPO, delta as OwnChange, from, head, ['needs-g6'], policy)
        ?.tier,
    ).toBe(3);
  });

  test('a delta that edits the limit line is deep, and one whose diff was not read gives no tier of its own', () => {
    const p = project();
    p.on('pr');
    const from = p.commit(
      { 'scripts/budgets/caps.json': '{\n  "aggregate": 98433\n}\n' },
      'Declare a cap',
    );
    const head = p.commit(
      { 'scripts/budgets/caps.json': '{\n  "aggregate": 120000\n}\n' },
      'Raise the cap',
    );
    p.push('main', 'pr');
    const delta = p.reader()(REPO, { from, head, base: main(p) }) as OwnChange;
    expect(tierOfDelta(REPO, delta, from, head, [], policy)).toEqual({
      tier: 3,
      reasons: [LIMIT_REASON],
      head,
      from,
    });
    expect(
      tierOfDelta(REPO, { ...delta, diff: undefined }, from, head, [], policy),
    ).toBeUndefined();
    // Nor does a diff that names a file the delta's paths do not.
    expect(
      tierOfDelta(REPO, { ...delta, paths: [] }, from, head, [], policy),
    ).toBeUndefined();
  });

  test('a guarded path in the delta makes it deep', () => {
    const p = project();
    p.on('pr');
    const head = p.commit(
      { 'scripts/a.ts': 'one\nmine again\nthree\n' },
      'Fix',
    );
    p.push('main', 'pr');
    const delta = p.reader()(REPO, {
      from: p.approved,
      head,
      base: main(p),
    }) as OwnChange;
    const guarded = compiledReviewPolicy({
      ...review,
      policy: { ...review.policy, default: ['g5', 'g6'], classes: [] },
    });
    expect(tierOfDelta(REPO, delta, p.approved, head, [], guarded)).toEqual({
      tier: 3,
      reasons: ['guarded, protected, CI or migration path'],
      head,
      from: p.approved,
    });
    // A product's guarded-paths hook that fails guards too, under the legacy
    // rule, rather than failing the request or the session start.
    const legacy = compiledReviewPolicy({ ...review, policy: undefined });
    const hook = (files: string[], at?: string) => {
      expect(files).toEqual(['scripts/a.ts']);
      expect(at).toBeUndefined();
      throw new Error('Invalid project review-path verdict');
    };
    expect(
      tierOfDelta(PRODUCT_REPO, delta, p.approved, head, [], legacy, hook)
        ?.reasons,
    ).toEqual(['guarded, protected, CI or migration path']);
    expect(
      tierOfDelta(
        PRODUCT_REPO,
        delta,
        p.approved,
        head,
        [],
        legacy,
        () => false,
      )?.tier,
    ).toBe(1);
  });
});
