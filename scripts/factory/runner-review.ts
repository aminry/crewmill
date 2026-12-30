import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { realRunner } from './runner.ts';
import {
  checkoutChanges,
  githubRepo,
  metadataProblem,
} from './checkout-state.ts';
import { validRepository } from './scratch-git.ts';

export interface ReviewClone {
  identity: string;
  repository: string;
  head: string;
  commits: string[];
}

const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

export function validClones(value: unknown): value is ReviewClone[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 32 &&
    value.every(
      (one) =>
        one &&
        Object.getPrototypeOf(one) === Object.prototype &&
        typeof one.identity === 'string' &&
        one.identity.length > 0 &&
        one.identity.length <= 8192 &&
        !/[\p{Cc}]/u.test(one.identity) &&
        typeof one.repository === 'string' &&
        one.repository.length <= 256 &&
        validRepository(one.repository) &&
        oid(one.head) &&
        Array.isArray(one.commits) &&
        one.commits.length <= 96 &&
        one.commits.every(oid) &&
        one.commits.includes(one.head),
    )
  );
}

export interface ReviewReading {
  clones: ReviewClone[];
  needsCompletion?: true;
}

// Git discovers only our private metadata directory. Treat origin as data,
// never load includes, filters, hooks or filesystem monitors from the guest.
export function inspectReview(
  home: string,
  directory: string,
  reading: ReviewReading | 'dependencies',
  until: number,
) {
  const source = join(directory, '.git');
  const stat = lstatSync(source, { bigint: true });
  if (!stat.isDirectory()) return 'linked or unreadable checkout';
  if (existsSync(join(source, 'commondir'))) return 'linked checkout';
  const problem = metadataProblem(source);
  if (problem) return problem;
  // A clone interrupted before checkout can have objects and refs but
  // no index. Never infer that its working tree is clean.
  if (!lstatSync(join(source, 'index'), { throwIfNoEntry: false })?.isFile())
    return 'missing or invalid checkout index';
  const temp = mkdtempSync(join(home, '.review-read-'));
  try {
    const git = (...args: string[]) => {
      const time = until - Date.now();
      if (time <= 0) throw Error('checkout time exhausted');
      const result = realRunner(
        'git',
        ['-C', temp, '-c', 'core.untrackedCache=false', ...args],
        {
          timeoutMs: Math.min(time, 5000),
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
            GIT_NO_REPLACE_OBJECTS: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_DIR: temp,
            GIT_WORK_TREE: directory,
          },
        },
      );
      // An absent config key is a negative answer, like a non-ignored path.
      const negative = args[0] === 'config' || args[0] === 'check-ignore';
      const absent = negative && result.code === 1 && !result.stdout;
      if (
        (result.code && !absent) ||
        result.signal ||
        result.stderr ||
        result.stdout.includes('\uFFFD')
      )
        throw Error(
          'review git ' +
            args[0] +
            ' ' +
            (result.signal
              ? 'signal'
              : result.code
                ? 'exit ' + result.code
                : result.stderr
                  ? 'stderr'
                  : 'encoding'),
        );
      return result.stdout;
    };
    let bytes = 0;
    for (const name of [
      'HEAD',
      'index',
      'refs',
      'packed-refs',
      'logs',
      'shallow',
      'config',
    ]) {
      const file = join(source, name);
      if (!existsSync(file)) continue;
      cpSync(file, join(temp, name === 'config' ? 'origin-data' : name), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter(path) {
          const stat = lstatSync(path);
          bytes += stat.size;
          if (bytes > 128 * 1024 * 1024)
            throw Error('metadata exceeds copy limit');
          if (Date.now() >= until || !(stat.isDirectory() || stat.isFile()))
            throw Error('unsafe git metadata');
          return true;
        },
      });
    }
    if (
      !lstatSync(join(temp, 'index'), { throwIfNoEntry: false })?.isFile() ||
      !lstatSync(join(source, 'objects'), {
        throwIfNoEntry: false,
      })?.isDirectory()
    )
      return 'unreadable object store';
    symlinkSync(join(source, 'objects'), join(temp, 'objects'));
    if (reading === 'dependencies') {
      // The index misses staged deletions. A literal pathspec also misses
      // case variants that resolve to this directory on a folding volume.
      const tracked = (listing: string) =>
        listing.split('\0').some((name) => /^node_modules(?:\/|$)/i.test(name));
      if (
        tracked(git('ls-files', '-z')) ||
        tracked(git('ls-tree', '--name-only', '-z', 'HEAD')) ||
        git('check-ignore', '--no-index', 'node_modules/') !== 'node_modules/\n'
      )
        return 'dependencies are tracked or not ignored';
      return;
    }
    const repository = githubRepo(
      git(
        'config',
        '--file',
        'origin-data',
        '--no-includes',
        '--get-all',
        'remote.origin.url',
      ).trim(),
    );
    if (!repository) return 'holds a git checkout with unknown origin';
    // Do not let status descend into a guest-controlled submodule.
    if (
      git('ls-files', '--stage', '-z')
        .split('\0')
        .some((line) => line.startsWith('160000 '))
    )
      return 'checkout contains a submodule';
    const changes = checkoutChanges(git, true);
    if (changes) return changes;
    const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
    // Tracking refs can be written locally too. Require upstream evidence
    // even for their tips, and include detached and reflog-only work.
    const tips = git('rev-list', '--no-walk', '--all', '--reflog', 'HEAD', '--')
      .trim()
      .split('\n');
    const commits = [...new Set(tips)].sort();
    const identity = JSON.stringify([
      directory,
      String(stat.dev),
      String(stat.ino),
    ]);
    const clone = { identity, repository, head, commits };
    if (!validClones([clone])) return 'invalid or excessive checkout tips';
    // Include ignored files too. A legacy listing must prove a strict clone.
    if (git('ls-files', '--others', '--directory', '-z'))
      reading.needsCompletion = true;
    reading.clones.push(clone);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
