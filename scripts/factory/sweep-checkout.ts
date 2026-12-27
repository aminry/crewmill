import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { validRepository } from './scratch-git.ts';
import { gitEnvironment } from './project-bootstrap.ts';
import type { Runner } from './runner.ts';

const sha = /^[a-f0-9]{40}$/;
const BATCH = 40;

function githubRepo(url: string) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
      url,
    );
  return match && validRepository(match[1]!)
    ? match[1]!.toLowerCase()
    : undefined;
}

// One quota read and at most one GraphQL request per pass. Only an exact
// positive reply is evidence. Reuse it during the final local inspection.
export class CommitProof {
  pending = new Set<string>();
  saved = new Set<string>();
  private readonly run: Runner;
  constructor(run: Runner) {
    this.run = run;
  }

  check(repo: string, oid: string) {
    const key = repo + ':' + oid;
    if (this.saved.has(key)) return true;
    this.pending.add(key);
    return false;
  }

  resolve() {
    if (!this.pending.size) return;
    try {
      const api = (args: string[]) => {
        const result = this.run('gh', ['api', ...args], { timeoutMs: 10000 });
        if (result.code !== 0 || result.signal || result.stderr)
          throw new Error('GitHub unavailable');
        return JSON.parse(result.stdout);
      };
      const limits = api(['rate_limit']).resources;
      for (const kind of ['core', 'graphql']) {
        const { remaining, limit } = limits[kind];
        if (!(
          Number.isSafeInteger(limit) &&
          limit > 0 &&
          Number.isSafeInteger(remaining) &&
          remaining > limit * 0.4 + BATCH
        ))
          return;
      }
      const entries = [...this.pending.keys()].slice(0, BATCH);
      const fields = entries.map((key, i) => {
        const [repo, oid] = key.split(':');
        const [owner, name] = repo!.split('/');
        return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){object(oid:"${oid}"){... on Commit{oid}}}`;
      });
      const reply = api([
        'graphql',
        '-f',
        `query=query { ${fields.join(' ')} }`,
      ]);
      if (reply.errors) return;
      entries.forEach((key, i) => {
        if (reply.data?.['r' + i]?.object?.oid === key.split(':')[1])
          this.saved.add(key);
      });
    } catch {
      // An unreadable answer saves nothing.
    }
  }
}

export function checkoutProblem(
  run: Runner,
  directory: string,
  projects: ReadonlySet<string>,
  proof: CommitProof,
) {
  const metadata = join(directory, '.git');
  if (!lstatSync(metadata).isDirectory())
    return 'linked or unreadable checkout';
  for (const path of [
    'worktrees',
    'modules',
    'rebase-apply',
    'rebase-merge',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'index.lock',
    'BISECT_LOG',
    'sequencer',
    'refs/bisect',
    'info/grafts',
    'objects/info/alternates',
  ])
    if (existsSync(join(metadata, path)))
      return 'linked worktree or unfinished git operation';

  const env = {
    ...gitEnvironment(),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args: string[]) => {
    const result = run(
      'git',
      [
        '-C',
        directory,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { env, timeoutMs: 5000 },
    );
    if (
      result.code !== 0 ||
      result.signal ||
      result.stderr ||
      result.stdout.includes('\uFFFD')
    )
      throw new Error('git inspection failed');
    return result.stdout;
  };
  if (
    git('rev-parse', '--show-toplevel').trimEnd() !== directory ||
    git('rev-parse', '--git-common-dir').trim() !== '.git' ||
    git('for-each-ref', 'refs/stash', 'refs/replace') ||
    git('worktree', 'list', '--porcelain', '-z').split('worktree ').length !==
      2 ||
    git('ls-files', '-v', '-z')
      .split('\0')
      .some((line) => line && !line.startsWith('H ')) ||
    git(
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    )
  )
    return 'checkout has unsaved files, stash or uncertain state';

  const origin = git('remote', 'get-url', 'origin').trim();
  const repo = githubRepo(origin);
  if (
    !(repo && projects.has(repo)) &&
    !(projects.has(origin) && origin.startsWith('/'))
  )
    return 'unknown checkout origin';
  // Include detached heads, other branches, tags and reflog-only commits.
  // Only origin tracking branches are local evidence of a push.
  if (
    !repo &&
    !git('for-each-ref', '--format=%(objectname)', 'refs/remotes/origin').trim()
  )
    return 'no remote evidence';
  const local = git(
    'rev-list',
    '--max-count=' + String(BATCH + 1),
    '--all',
    '--reflog',
    'HEAD',
    '--not',
    '--remotes=origin',
    '--',
  ).trim();
  if (!local) return;
  if (!repo) return 'local commit';
  let pending = false;
  for (const oid of local.split('\n').slice(0, BATCH)) {
    if (!sha.test(oid)) return 'invalid commit';
    const parts = git('show', '-s', '--format=%T %P', oid).trim().split(' ');
    if (parts.length === 3 && parts.every((part) => sha.test(part))) {
      // Compare raw file deltas in both directions, including mode and blob.
      // A temporary merge must contain exactly each parent's changes on top
      // of the other. Even merge-tree with alternate storage can freshen a
      // pack in the checkout and so spoil the unchanged-since-listing test.
      const [, first, second] = parts;
      const base = git('merge-base', '--all', first!, second!).trim();
      const delta = (from: string, to: string) =>
        git(
          'diff-tree',
          '--no-commit-id',
          '--raw',
          '--no-abbrev',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          '-r',
          '-z',
          from,
          to,
          '--',
        );
      if (
        sha.test(base) &&
        delta(base, first!) === delta(second!, oid) &&
        delta(base, second!) === delta(first!, oid)
      )
        continue;
    }
    if (!proof.check(repo, oid)) pending = true;
  }
  if (pending || local.split('\n').length > BATCH) return 'commit unconfirmed';
}
