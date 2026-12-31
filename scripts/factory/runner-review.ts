import { createHash } from 'node:crypto';
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { realRunner } from './runner.ts';
import {
  checkoutChanges,
  githubRepo,
  metadataProblem,
  indexProblem,
  MISSING_INDEX,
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

// Bound the complete evidence sent by a runner independently of the
// per-request GitHub allowance. Never truncate a checkout to fit a query.
const MAX_TIPS = 4096;
const MAX_REF_ENTRIES = 8192;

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
        one.commits.length <= MAX_TIPS &&
        one.commits.every(oid) &&
        one.commits.includes(one.head),
    )
  );
}

export interface ReviewReading {
  clones: ReviewClone[];
  needsCompletion?: true;
}

// Only propose a batch. Never use these hints as evidence of a clean
// checkout. Git must independently reproduce the entire sorted set, origin,
// HEAD and checkout identity in the full reading before removal.
// Fall back to Git for nonstandard layouts and large metadata.
function proposedTips(source: string, identity: string, until: number) {
  let remaining = 1024 * 1024;
  const read = (file: string) => {
    const stat = lstatSync(file);
    remaining -= stat.size;
    if (!stat.isFile() || Date.now() >= until)
      throw Error('unsafe git metadata');
    if (remaining < 0) return '';
    return readFileSync(file, 'utf8').trim();
  };
  const config = read(join(source, 'config'));
  const urls = [...config.matchAll(/^[ \t]*url[ \t]*=[ \t]*(\S+)[ \t]*$/gm)];
  if (urls.length !== 1 || !config.includes('[remote "origin"]')) return;
  const repository = githubRepo(urls[0]![1]!);
  if (!repository) return;
  const refs = new Map<string, string>();
  const packed = join(source, 'packed-refs');
  if (existsSync(packed)) {
    let previous: string | undefined;
    for (const line of read(packed).split('\n')) {
      if (line.startsWith('#')) continue;
      // A packed annotated tag records its peeled target on the next line.
      // Git must still reproduce that target in the removal inspection.
      if (line.startsWith('^')) {
        const peeled = line.slice(1);
        if (!previous || !oid(peeled)) return;
        refs.set(previous, peeled);
        previous = undefined;
        continue;
      }
      const [tip, ref] = line.split(' ');
      if (!oid(tip) || !ref?.startsWith('refs/')) return;
      refs.set(ref, tip);
      previous = ref;
      if (refs.size > MAX_REF_ENTRIES) return;
    }
  }
  const tips = new Set<string>();
  for (const folder of ['refs', 'logs']) {
    const top = join(source, folder);
    if (!existsSync(top)) continue;
    const dirs = [top];
    let count = 0;
    for (const dir of dirs) {
      if (Date.now() >= until || !lstatSync(dir).isDirectory()) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (++count > MAX_REF_ENTRIES || Date.now() >= until) return;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) {
          dirs.push(file);
          continue;
        }
        const content = read(file);
        if (folder === 'refs') {
          // A loose tag can point at an annotated tag object. Only Git
          // can peel that object to the commit required by the proof.
          const name = file.slice(source.length + 1);
          if (name.startsWith('refs/tags/')) return;
          refs.set(name, content);
        } else {
          // A reset can leave the only copy of a tip on either side of
          // the transition. Never parse identities or messages as tips.
          for (const line of content.split('\n')) {
            for (const tip of line.slice(0, 81).split(' ')) {
              if (!oid(tip)) return;
              if (tip !== '0'.repeat(40)) tips.add(tip);
            }
          }
        }
      }
    }
  }
  const resolve = (ref: string) =>
    ref.startsWith('ref: ') ? refs.get(ref.slice(5)) : ref;
  const head = resolve(read(join(source, 'HEAD')));
  if (!oid(head)) return;
  tips.add(head);
  for (const value of refs.values()) {
    const tip = resolve(value);
    if (!oid(tip)) return;
    tips.add(tip);
  }
  if (remaining < 0) return;
  if (tips.size > MAX_TIPS) return 'invalid or excessive checkout tips';
  const clone = { identity, repository, head, commits: [...tips].sort() };
  if (validClones([clone])) return clone;
}

// A partial checkout may omit any paths. Compare every surviving file
// against HEAD as raw bytes, without consulting attributes or clean filters.
function partialCheckout(
  directory: string,
  git: (args: string[], input?: string) => string,
  until: number,
) {
  const entries = new Map<string, { mode: string; blob: string }>();
  for (const line of git(['ls-tree', '-rz', 'HEAD']).split('\0')) {
    if (!line) continue;
    const match =
      /^(100644|100755|120000) blob ([a-f0-9]{40})\t([^\uFFFD]+)$/u.exec(line);
    if (!match) return 'unsupported Git tree entry';
    entries.set(match[3]!, { mode: match[1]!, blob: match[2]! });
  }
  const blobs = new Set<string>();
  const pending = [''];
  let remaining = 128 * 1024 * 1024;
  while (pending.length) {
    const parent = pending.pop()!;
    for (const name of readdirSync(join(directory, parent))) {
      if (Date.now() >= until) return 'checkout time exhausted';
      if (!parent && name === '.git') continue;
      const path = join(parent, name);
      const file = join(directory, path);
      const stat = lstatSync(file);
      if (stat.isDirectory()) {
        pending.push(path);
        continue;
      }
      const entry = entries.get(path);
      if (!stat.isFile() || name.includes('\uFFFD') || !entry)
        return 'untracked or unsupported file without Git index';
      if (entry.mode !== (stat.mode & 0o100 ? '100755' : '100644'))
        return 'changed file mode without Git index';
      blobs.add(entry.blob);
      remaining -= stat.size;
      if (remaining < 0) return 'checkout exceeds comparison limit';
      const hash = createHash('sha1')
        .update('blob ' + stat.size + '\0')
        .update(readFileSync(file))
        .digest('hex');
      if (hash !== entry.blob) return 'changed file without Git index';
    }
  }
  // Empty partial clones can omit promised blobs. Only the objects used
  // for comparison must be available locally.
  if (blobs.size) {
    const types = git(
      ['cat-file', '--batch-check=%(objecttype)'],
      [...blobs].join('\n') + '\n',
    )
      .trim()
      .split('\n');
    if (types.length !== blobs.size || types.some((type) => type !== 'blob'))
      return 'missing checkout blob';
  }
}

// Git discovers only our private metadata directory. Treat origin as data,
// never load includes, filters, hooks or filesystem monitors from the guest.
export function inspectReview(
  home: string,
  directory: string,
  reading: ReviewReading | 'dependencies',
  until: number,
  shortlist = false,
  gitTimeoutMs = 5000,
) {
  const source = join(directory, '.git');
  const stat = lstatSync(source, { bigint: true });
  if (!stat.isDirectory()) return 'linked or unreadable checkout';
  if (existsSync(join(source, 'commondir'))) return 'linked checkout';
  const problem = metadataProblem(source);
  if (problem) return problem;
  // A clone interrupted before checkout can have objects and refs but
  // no index. Never infer that its working tree is clean.
  const index = indexProblem(source);
  const missing = index === MISSING_INDEX;
  if (index && (!missing || reading === 'dependencies')) return index;
  if (missing) {
    if (
      !existsSync(join(source, 'HEAD')) ||
      !existsSync(join(source, 'config'))
    )
      return MISSING_INDEX;
    const pending = [source];
    while (pending.length) {
      const dir = pending.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (Date.now() >= until) return 'checkout time exhausted';
        if (entry.name.endsWith('.lock') || entry.name.startsWith('tmp_pack_'))
          return 'Git lock file';
        if (entry.isDirectory()) pending.push(join(dir, entry.name));
        else if (!entry.isFile()) return 'unsafe Git metadata';
      }
    }
    if (existsSync(join(source, 'logs', 'refs', 'stash')))
      return 'checkout has a stash';
  }
  const identity = JSON.stringify([
    directory,
    String(stat.dev),
    String(stat.ino),
  ]);
  if (!missing && shortlist && reading !== 'dependencies') {
    const hint = proposedTips(source, identity, until);
    if (typeof hint === 'string') return hint;
    if (hint) {
      reading.clones.push(hint);
      return;
    }
  }
  const temp = mkdtempSync(join(home, '.review-read-'));
  try {
    const runGit = (args: string[], input?: string) => {
      const time = until - Date.now();
      if (time <= 0) throw Error('checkout time exhausted');
      const result = realRunner(
        'git',
        [
          '-C',
          temp,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          ...args,
        ],
        {
          input,
          timeoutMs: Math.min(time, gitTimeoutMs),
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
    const git = (...args: string[]) => runGit(args);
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
      (!missing &&
        !lstatSync(join(temp, 'index'), { throwIfNoEntry: false })?.isFile()) ||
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
    if (!repository) {
      if (missing && !git('for-each-ref')) return MISSING_INDEX;
      return 'holds a git checkout with unknown origin';
    }
    // Do not let status descend into a guest-controlled submodule.
    if (
      git('ls-files', '--stage', '-z')
        .split('\0')
        .some((line) => line.startsWith('160000 '))
    )
      return 'checkout contains a submodule';
    if (missing) {
      reading.needsCompletion = true;
      if (git('for-each-ref', 'refs/stash', 'refs/replace'))
        return 'stash or replacement ref';
    }
    const changes = missing
      ? partialCheckout(directory, runGit, until)
      : checkoutChanges(git, true);
    if (changes) return changes;
    const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
    // Tracking refs can be written locally too. Require upstream evidence
    // even for their tips, and include detached and reflog-only work.
    const tips = git('rev-list', '--no-walk', '--all', '--reflog', 'HEAD', '--')
      .trim()
      .split('\n');
    const commits = [...new Set(tips)].sort();
    const clone = { identity, repository, head, commits };
    if (!validClones([clone])) return 'invalid or excessive checkout tips';
    // Include ignored files too. A legacy listing must prove a strict clone.
    if (!missing && git('ls-files', '--others', '--directory', '-z'))
      reading.needsCompletion = true;
    reading.clones.push(clone);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
