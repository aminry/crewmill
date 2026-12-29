import { checkRange } from '../ci/check-commit-identities.ts';
import { commitEnvironment } from './commit-identity.ts';
// Only for a finished builder's exclusive workspace, after its session has
// stopped. The runtime still owns removal and gets no force flag.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { gitEnvironment } from './project-bootstrap.ts';
import { isIssueNumber } from './task-runner.ts';
import { PRODUCT, COMMIT_IDENTITY } from './project.ts';
import type { Runner } from './runner.ts';
import { taskStore } from './task-store/index.ts';
import { WORKSPACE_ID } from './runtime/runtime.ts';
import { holds } from './workspace-holds.ts';
import { printable } from './printable.ts';

// Only our own fixed explanations can go to the lead. Command errors may
// contain credentials, filenames or a private remote.
class Hold extends Error {}

interface Finished {
  run: Runner;
  home: string;
  checkout: string;
  folder: string;
  id: string;
  issue: string | null;
  slot: string;
  out: (line: string) => void;
  report: (message: string) => boolean;
}

function merged(run: Runner, branch: string, head: string) {
  const result = run('gh', [
    'pr',
    'list',
    '--repo',
    PRODUCT.repo,
    '--state',
    'merged',
    `--head=${branch}`,
    '--json',
    'headRefOid,isCrossRepository',
  ]);
  if (result.code !== 0) throw new Hold('cannot verify merged branches');
  const pulls: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(pulls)) throw new Hold('cannot read merged branches');
  return pulls.some(
    (pr) => pr?.headRefOid === head && pr.isCrossRepository === false,
  );
}

function prepare(work: Finished) {
  const { run, folder, checkout, issue, slot, out } = work;
  const invoke = (cwd: string, args: string[]) =>
    run(
      'git',
      [
        '--no-replace-objects',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgsign=false',
        '-C',
        cwd,
        ...args,
      ],
      {
        env: {
          ...gitEnvironment(),
          ...commitEnvironment(
            COMMIT_IDENTITY ?? {
              name: 'Factory Branch Updater',
              email: 'factory@users.noreply.github.com',
            },
            '/dev/null',
          ),
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    );
  const at = (cwd: string, ...args: string[]) => {
    const result = invoke(cwd, args);
    if (result.code !== 0) throw new Hold(`git ${args[0]} failed`);
    return result.stdout;
  };
  const git = (...args: string[]) => at(folder, ...args);
  // A local runtime workspace can be an empty folder with no worktree.
  if (!readdirSync(folder).length) return;
  const common = (cwd: string) =>
    realpathSync(
      at(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim(),
    );
  if (
    !lstatSync(join(folder, '.git')).isFile() ||
    common(folder) !== common(checkout) ||
    realpathSync(git('rev-parse', '--show-toplevel').trim()) !==
      realpathSync(folder)
  )
    throw new Hold('cannot verify the project worktree');
  const branch = git('symbolic-ref', '--short', 'HEAD').trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(branch))
    throw new Hold('unsafe branch name');
  const ref = `refs/heads/${branch}`;
  const head = () => git('rev-parse', 'HEAD').trim();
  const before = head();
  let expected = before;
  const status = () =>
    git(
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    );
  const tracked = git(
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=no',
    '--ignore-submodules=none',
  );
  // A per-worktree push URL must never redirect the owner's work.
  const origin = at(checkout, 'remote', 'get-url', 'origin').trim();
  if (
    git('remote', 'get-url', 'origin').trim() !== origin ||
    git('remote', 'get-url', '--push', '--all', 'origin').trim() !== origin
  )
    throw new Hold('origin has a different push destination');
  // A merged pull can outlive its deleted branch. Match the exact tip
  // even when the merge was a squash. A previous merge of the same name
  // says nothing about later commits.
  const remote = git(
    'ls-remote',
    '--heads',
    'origin',
    ref,
    `refs/heads/${PRODUCT.base}`,
  );
  const tips = new Map<string, string>();
  for (const line of remote.trim().split('\n')) {
    const [sha, name] = line.split('\t');
    if (sha && name) tips.set(name, sha);
  }
  const main = `refs/heads/${PRODUCT.base}`;
  const baseTip = () => {
    const base = tips.get(main);
    if (!base || !/^[a-f0-9]{40}$/.test(base))
      throw new Hold('cannot verify the base tip');
    // Origin may have advanced beyond the objects in this checkout. Bring
    // in its history without touching any shared tracking ref or FETCH_HEAD.
    const present = () =>
      invoke(folder, ['cat-file', '-e', base + '^{commit}']).code === 0;
    if (!present()) {
      git(
        'fetch',
        '--no-write-fetch-head',
        '--no-tags',
        '--no-recurse-submodules',
        '--refmap=',
        'origin',
        main,
      );
      if (!present()) throw new Hold('cannot verify the base tip');
    }
    return base;
  };
  const reachable = () => {
    if (tips.get(ref) === before) return true;
    const base = baseTip();
    if (before === base) return true;
    const ancestor = () =>
      invoke(folder, ['merge-base', '--is-ancestor', before, base]).code;
    const code = ancestor();
    if (code !== 0 && code !== 1)
      throw new Hold('cannot establish base ancestry');
    return code === 0;
  };
  // Validate the whole list before creating a recovery folder or moving a file.
  const files = git('ls-files', '--others', '--exclude-standard', '-z').split(
    '\0',
  );
  if (files.pop() !== '') throw new Hold('incomplete untracked listing');
  for (const file of files) {
    if (
      isAbsolute(file) ||
      file.includes('\uFFFD') ||
      file.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Hold('unexpected untracked path');
  }
  if (tracked || (!reachable() && !merged(run, branch, before))) {
    if (
      !issue ||
      !isIssueNumber(issue) ||
      !branch.startsWith(`${slot}/issue-${issue}-`) ||
      branch === PRODUCT.base
    )
      throw new Hold('cannot match the branch to a builder issue');
    if (tracked) {
      git(
        'commit',
        '--no-verify',
        '-a',
        '-m',
        `WIP: save unfinished work for issue ${issue}`,
      );
    }
    const saved = head();
    expected = saved;
    if (git('symbolic-ref', '--short', 'HEAD').trim() !== branch)
      throw new Hold('branch changed');
    const exclude = [baseTip()];
    const published = tips.get(ref);
    if (
      published &&
      /^[a-f0-9]{40}$/.test(published) &&
      invoke(folder, ['cat-file', '-e', published + '^{commit}']).code === 0
    )
      exclude.push(published);
    if (checkRange(exclude, saved, folder).length)
      throw new Hold('commit identity refused');
    git('push', '--no-verify', '--no-follow-tags', 'origin', `${saved}:${ref}`);
    taskStore(run).comment(
      issue,
      `Recycle saved unfinished work on branch \`${branch}\` at \`${saved}\`. Resume from this commit.`,
    );
    out(`saved issue ${issue} on ${branch} at ${saved}`);
  }
  // Never publish untracked drafts. Keep them privately outside the worktree
  // and outside the scratch sweep. A cross-device move fails closed.
  if (files.length) {
    const saved = mkdtempSync(join(work.home, 'recycle-files-'));
    for (const file of files) {
      const target = join(saved, file);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      renameSync(join(folder, file), target);
      out(printable(`saved untracked ${JSON.stringify(file)} in ${saved}`));
    }
  }
  if (head() !== expected) throw new Hold('HEAD changed');
  if (status()) throw new Hold('worktree is still dirty');
}

export function readyToArchive(work: Finished): boolean {
  if (!WORKSPACE_ID.test(work.id)) {
    work.out('invalid workspace ID');
    return false;
  }
  try {
    prepare(work);
    return true;
  } catch (error) {
    const reason =
      error instanceof Hold
        ? error.message
        : 'workspace inspection or preservation failed';
    const message = `Recycle held workspace ${work.id} (${work.slot}, issue ${work.issue ?? 'unknown'}): ${reason}. Inspect it before archiving.`;
    work.out(message);
    const dir = join(work.home, holds);
    const file = join(dir, work.id);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!existsSync(file)) {
        writeFileSync(file, `${work.folder}\n${message}`, {
          flag: 'wx',
          mode: 0o600,
        });
        if (!work.report(message))
          work.out('could not deliver the workspace hold');
      }
    } catch {
      work.out('could not record or report the workspace hold');
    }
    return false;
  }
}
