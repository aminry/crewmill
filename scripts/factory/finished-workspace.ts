// Only for a finished builder's exclusive workspace, after its session has
// stopped. The runtime still owns removal and gets no force flag.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { gitEnvironment } from './project-bootstrap.ts';
import { isIssueNumber } from './task-runner.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { taskStore } from './task-store/index.ts';
import { printable } from './printable.ts';

// Only our own fixed explanations can go to the lead. Command errors may
// contain credentials, filenames or a private remote.
class Hold extends Error {}

const holds = 'recycle-held-workspaces';

export function heldWorkspaces(home: string): string[] {
  const dir = join(home, holds);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const [folder, message] = readFileSync(join(dir, name), 'utf8').split(
        '\n',
      );
      if (!folder || !message)
        return [`unreadable workspace hold ${printable(name)}`];
      return existsSync(folder)
        ? [printable(`${message} Folder: ${folder}`)]
        : [];
    });
}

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
    '--head',
    branch,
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
  const at = (cwd: string, ...args: string[]) => {
    const result = run('git', ['-C', cwd, ...args], { env: gitEnvironment() });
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
  const pushed = remote
    .split('\n')
    .some((line) => line.startsWith(before + '\t'));
  if (tracked || (!pushed && !merged(run, branch, before))) {
    if (
      !issue ||
      !isIssueNumber(issue) ||
      !branch.startsWith(`${slot}/issue-${issue}-`) ||
      branch === PRODUCT.base
    )
      throw new Hold('cannot match the branch to a builder issue');
    if (tracked) {
      git('commit', '-a', '-m', `WIP: save unfinished work for issue ${issue}`);
    }
    const saved = head();
    expected = saved;
    if (git('symbolic-ref', '--short', 'HEAD').trim() !== branch)
      throw new Hold('branch changed');
    git('push', '--no-follow-tags', 'origin', `${saved}:${ref}`);
    taskStore(run).comment(
      issue,
      `Recycle saved unfinished work on branch \`${branch}\` at \`${saved}\`. Resume from this commit.`,
    );
    out(`saved issue ${issue} on ${branch} at ${saved}`);
  }
  // Never publish untracked drafts. Keep them privately outside the worktree
  // and outside the scratch sweep. A cross-device move fails closed.
  const files = git('ls-files', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter(Boolean);
  if (files.length) {
    const saved = mkdtempSync(join(work.home, 'recycle-files-'));
    for (const file of files) {
      if (
        isAbsolute(file) ||
        file.split('/').includes('..') ||
        file.endsWith('/')
      )
        throw new Hold('unexpected untracked path');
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
