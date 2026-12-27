import {
  existsSync,
  lstatSync,
  cpSync,
  mkdtempSync,
  rmSync,
  constants,
} from 'node:fs';
import { join } from 'node:path';
import { RATE_FLOOR } from './github-reads.ts';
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

  // Resolve a missing verdict only for a recorded, archived session.
  // Include it in the same metered request as independent commit tips.
  private readonly pulls = new Map<string, Set<string>>();
  retired = new Set<string>();
  pull(repo: string, number: number, head: string) {
    if (
      !validRepository(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !sha.test(head)
    )
      return false;
    const key = repo.toLowerCase() + ':' + number;
    if (this.retired.has(key + ':' + head)) return true;
    const heads = this.pulls.get(key) ?? new Set<string>();
    heads.add(head);
    this.pulls.set(key, heads);
    return false;
  }
  resolve() {
    if (!this.pending.size && !this.pulls.size) return;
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
          remaining > limit * RATE_FLOOR + BATCH
        ))
          return;
      }
      const entries = [...this.pending.keys()].slice(0, BATCH);
      const fields = entries.map((key, i) => {
        const [repo, oid] = key.split(':');
        const [owner, name] = repo!.split('/');
        return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){object(oid:"${oid}"){... on Commit{oid}}}`;
      });
      const pulls = [...this.pulls.keys()].slice(0, BATCH - fields.length);
      pulls.forEach((key, i) => {
        const [repo, number] = key.split(':');
        const [owner, name] = repo!.split('/');
        fields.push(
          `p${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${number}){number state headRefOid}}`,
        );
      });
      const reply = api([
        'graphql',
        '-f',
        `query=query { ${fields.join(' ')} }`,
      ]);
      if (reply.errors) return;
      pulls.forEach((key, i) => {
        const pr = reply.data?.['p' + i]?.pullRequest;
        if (!pr || pr.number !== Number(key.split(':')[1])) return;
        for (const head of this.pulls.get(key)!)
          if (
            ['CLOSED', 'MERGED'].includes(pr.state) ||
            (pr.state === 'OPEN' &&
              typeof pr.headRefOid === 'string' &&
              sha.test(pr.headRefOid) &&
              pr.headRefOid !== head)
          )
            this.retired.add(key + ':' + head);
      });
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
  root: string,
  projects: ReadonlySet<string>,
  proof: CommitProof,
  until: number,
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
  const budget = () => {
    const time = until - Date.now();
    if (time <= 0) throw new Error('checkout time exhausted');
    return Math.min(time, 5000);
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
      { env, timeoutMs: budget() },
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
    '--parents',
    '--all',
    '--reflog',
    'HEAD',
    '--not',
    '--remotes=origin',
    '--',
  ).trim();
  if (!local) return;
  if (!repo) return 'local commit';
  // rev-list includes the tips of reflogs too. A saved child proves all
  // its ancestors, even on an unpublished branch of hundreds of commits.
  const parents = new Set<string>();
  const candidates = new Map<string, string[]>();
  for (const line of local.split('\n')) {
    const [commit, ...parts] = line.split(' ');
    if (!commit || !sha.test(commit) || !parts.every((part) => sha.test(part)))
      return 'invalid commit';
    candidates.set(commit, parts);
    for (const part of parts) parents.add(part);
  }
  const tips = [...candidates.keys()].filter((commit) => !parents.has(commit));
  if (!tips.length || tips.length > BATCH) return 'too many independent tips';
  let pending = false;
  const needed = new Set(tips);
  for (const oid of needed) {
    const parts = candidates.get(oid);
    if (parts?.length === 2 && matchesMerge(oid, parts[0]!, parts[1]!)) {
      for (const parent of parts)
        if (candidates.has(parent)) needed.add(parent);
    } else if (!proof.check(repo, oid)) pending = true;
  }
  if (pending) return 'commit unconfirmed';

  function matchesMerge(commit: string, first: string, second: string) {
    // merge-tree can freshen loose objects and packs, even via alternates.
    // Use a private copy for this uncommon path. A shallow or oversized
    // checkout falls back to the remote proof for the merge itself.
    if (existsSync(join(metadata, 'shallow'))) return false;
    const tree = git('rev-parse', commit + '^{tree}').trim();
    if (!sha.test(tree)) return false;
    const temp = mkdtempSync(join(root, 'sweep-merge-'));
    try {
      let bytes = 0;
      const objects = join(temp, 'objects');
      cpSync(join(metadata, 'objects'), objects, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter: (file) => {
          budget();
          const info = lstatSync(file);
          bytes += info.size;
          if (
            !(info.isDirectory() || info.isFile()) ||
            bytes > 128 * 1024 * 1024
          )
            throw new Error('uncertain git object store');
          return true;
        },
      });
      const result = run(
        'git',
        [
          '-C',
          directory,
          '-c',
          'core.hooksPath=/dev/null',
          'merge-tree',
          '--write-tree',
          first,
          second,
        ],
        { env: { ...env, GIT_OBJECT_DIRECTORY: objects }, timeoutMs: budget() },
      );
      return (
        result.code === 0 &&
        !result.signal &&
        !result.stderr &&
        result.stdout.trim() === tree
      );
    } catch {
      return false;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}
