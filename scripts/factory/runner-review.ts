import { createHash } from 'node:crypto';
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  type BigIntStats,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { realRunner } from './runner.ts';
import {
  checkoutChanges,
  githubRepo,
  metadataProblem,
  indexProblem,
  MISSING_INDEX,
} from './checkout-state.ts';
import { validRepository } from './scratch-git.ts';
import { reviewDownloads } from './scratch-tree.ts';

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

interface SelfContainedWorktree {
  adminDir: string;
  adminStat: BigIntStats;
  gitFile: string;
  worktreeDir: string;
}

const MAX_WORKTREES = 32;
const WORKTREE_FORBIDDEN = [
  'worktrees',
  'objects',
  'modules',
  'rebase-apply',
  'rebase-merge',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'index.lock',
  'HEAD.lock',
  'shallow.lock',
  'BISECT_LOG',
  'BISECT_START',
  'sequencer',
  'refs/bisect',
  'refs/rewritten',
  'info/grafts',
  'objects/info/alternates',
  'locked',
  'config.worktree',
];

function readSmallText(file: string, dev: bigint, uid: bigint) {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (
      !stat.isFile() ||
      stat.dev !== dev ||
      stat.uid !== uid ||
      stat.size > 4096n
    )
      return;
    const raw = readFileSync(file, 'utf8');
    if (raw.includes('\0') || raw.includes('\r')) return;
    const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    if (text.includes('\n')) return;
    return { stat, text };
  } catch {
    return;
  }
}

function hasEmbeddedParent(rawPath: string) {
  const parts = rawPath.split('/');
  let sawNamed = isAbsolute(rawPath);
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (sawNamed) return true;
    } else {
      sawNamed = true;
    }
  }
  return false;
}

// Resolve a gitdir reference strictly inside reviewRoot without allowing
// any symlink below reviewRoot or any path escaping and returning.
function resolveInsideReview(
  reviewRoot: string,
  realReviewRoot: string,
  dev: bigint,
  uid: bigint,
  baseDir: string,
  rawTarget: string,
) {
  if (
    !rawTarget ||
    rawTarget.includes('\0') ||
    rawTarget.includes('\n') ||
    rawTarget.includes('\r') ||
    hasEmbeddedParent(rawTarget)
  )
    return;
  try {
    const lexical = isAbsolute(rawTarget)
      ? resolve(rawTarget)
      : resolve(baseDir, rawTarget);
    const realTarget = realpathSync(lexical);
    if (!realTarget.startsWith(realReviewRoot + '/')) return;
    const rel = relative(realReviewRoot, realTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    const expectedLexical = join(reviewRoot, rel);
    const expectedReal = join(realReviewRoot, rel);
    if (lexical !== expectedLexical && lexical !== expectedReal) return;
    const segments = rel.split('/');
    let cursor = reviewRoot;
    let finalStat: BigIntStats | undefined;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (!seg || seg === '.' || seg === '..') return;
      const parent = cursor;
      cursor = join(parent, seg);
      const info = lstatSync(cursor, { bigint: true });
      if (info.dev !== dev || info.uid !== uid || info.isSymbolicLink()) return;
      if (i < segments.length - 1) {
        if (!info.isDirectory()) return;
      } else {
        if (!readdirSync(parent).includes(seg)) return;
        finalStat = info;
      }
    }
    if (!finalStat || realpathSync(cursor) !== realTarget) return;
    return { path: cursor, real: realTarget, rel, stat: finalStat };
  } catch {
    return;
  }
}

function worktreeAdminProblem(
  wtAdmin: string,
  dev: bigint,
  uid: bigint,
  until: number,
) {
  for (const name of WORKTREE_FORBIDDEN)
    if (lstatSync(join(wtAdmin, name), { throwIfNoEntry: false }))
      return 'linked worktree or unfinished git operation';
  const pending = [wtAdmin];
  let count = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (Date.now() >= until) return 'checkout time exhausted';
      if (++count > MAX_REF_ENTRIES)
        return 'linked worktree or unfinished git operation';
      if (entry.name.endsWith('.lock') || entry.name.startsWith('tmp_pack_'))
        return 'linked worktree or unfinished git operation';
      const file = join(dir, entry.name);
      const stat = lstatSync(file, { bigint: true });
      if (stat.dev !== dev || stat.uid !== uid || stat.isSymbolicLink())
        return 'linked worktree or unfinished git operation';
      if (stat.isDirectory()) pending.push(file);
      else if (!stat.isFile())
        return 'linked worktree or unfinished git operation';
    }
  }
  const common = readSmallText(join(wtAdmin, 'commondir'), dev, uid);
  if (common?.text !== '../..')
    return 'linked worktree or unfinished git operation';
  const head = lstatSync(join(wtAdmin, 'HEAD'), {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!head?.isFile() || head.dev !== dev || head.uid !== uid)
    return 'linked worktree or unfinished git operation';
}

function reviewRootInfo(reviewRoot: string) {
  try {
    const stat = lstatSync(reviewRoot, { bigint: true });
    const expectedUid = process.getuid ? BigInt(process.getuid()) : stat.uid;
    if (!stat.isDirectory() || stat.uid !== expectedUid) return;
    const real = realpathSync(reviewRoot);
    return { stat, real };
  } catch {
    return;
  }
}

function validateSelfContainedWorktrees(
  reviewRoot: string,
  commonDir: string,
  until: number,
): SelfContainedWorktree[] | string {
  const root = reviewRootInfo(reviewRoot);
  if (!root) return 'linked worktree or unfinished git operation';
  const { dev, uid } = root.stat;
  const checkedCommon = resolveInsideReview(
    reviewRoot,
    root.real,
    dev,
    uid,
    reviewRoot,
    commonDir,
  );
  if (!checkedCommon?.stat.isDirectory())
    return 'linked worktree or unfinished git operation';
  const worktreesDir = join(checkedCommon.path, 'worktrees');
  const wtDirStat = lstatSync(worktreesDir, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!wtDirStat) return [];
  if (
    !wtDirStat.isDirectory() ||
    wtDirStat.dev !== dev ||
    wtDirStat.uid !== uid
  )
    return 'linked worktree or unfinished git operation';
  const entries = readdirSync(worktreesDir, { withFileTypes: true });
  if (entries.length > MAX_WORKTREES) return 'folder exceeds checkout budget';
  const mainDir = dirname(checkedCommon.path);
  const seenDirs = new Set<string>([mainDir]);
  const result: SelfContainedWorktree[] = [];
  for (const entry of entries) {
    if (Date.now() >= until) return 'checkout time exhausted';
    const wtAdmin = join(worktreesDir, entry.name);
    const wtAdminStat = lstatSync(wtAdmin, { bigint: true });
    if (
      !wtAdminStat.isDirectory() ||
      wtAdminStat.dev !== dev ||
      wtAdminStat.uid !== uid
    )
      return 'linked worktree or unfinished git operation';
    const problem = worktreeAdminProblem(wtAdmin, dev, uid, until);
    if (problem) return problem;
    const gitdir = readSmallText(join(wtAdmin, 'gitdir'), dev, uid);
    if (!gitdir) return 'linked worktree or unfinished git operation';
    const target = resolveInsideReview(
      reviewRoot,
      root.real,
      dev,
      uid,
      wtAdmin,
      gitdir.text,
    );
    if (!target?.stat.isFile() || basename(target.path) !== '.git')
      return 'linked worktree or unfinished git operation';
    const wtDir = dirname(target.path);
    if (wtDir === reviewRoot || seenDirs.has(wtDir))
      return 'linked worktree or unfinished git operation';
    const wtParts = relative(reviewRoot, wtDir).toLowerCase().split('/');
    if (
      wtParts.includes('.git') ||
      wtParts.includes('node_modules') ||
      reviewDownloads.includes(wtParts[0]!)
    )
      return 'linked worktree or unfinished git operation';
    const gitFile = readSmallText(target.path, dev, uid);
    if (!gitFile?.text.startsWith('gitdir: '))
      return 'linked worktree or unfinished git operation';
    const back = resolveInsideReview(
      reviewRoot,
      root.real,
      dev,
      uid,
      wtDir,
      gitFile.text.slice('gitdir: '.length),
    );
    if (
      !back?.stat.isDirectory() ||
      back.stat.dev !== wtAdminStat.dev ||
      back.stat.ino !== wtAdminStat.ino
    )
      return 'linked worktree or unfinished git operation';
    seenDirs.add(wtDir);
    result.push({
      adminDir: wtAdmin,
      adminStat: wtAdminStat,
      gitFile: target.path,
      worktreeDir: wtDir,
    });
  }
  return result;
}

function resolveLinkedWorktree(
  reviewRoot: string,
  directory: string,
  gitFileStat: BigIntStats,
  until: number,
) {
  const root = reviewRootInfo(reviewRoot);
  if (!root || directory === reviewRoot) return 'linked or unreadable checkout';
  const { dev, uid } = root.stat;
  const checkedDir = resolveInsideReview(
    reviewRoot,
    root.real,
    dev,
    uid,
    reviewRoot,
    directory,
  );
  if (!checkedDir?.stat.isDirectory()) return 'linked or unreadable checkout';
  const source = join(checkedDir.path, '.git');
  const gitFile = readSmallText(source, dev, uid);
  if (
    !gitFile?.text.startsWith('gitdir: ') ||
    gitFile.stat.dev !== gitFileStat.dev ||
    gitFile.stat.ino !== gitFileStat.ino
  )
    return 'linked or unreadable checkout';
  const wtAdmin = resolveInsideReview(
    reviewRoot,
    root.real,
    dev,
    uid,
    checkedDir.path,
    gitFile.text.slice('gitdir: '.length),
  );
  if (
    !wtAdmin?.stat.isDirectory() ||
    basename(dirname(wtAdmin.path)) !== 'worktrees'
  )
    return 'linked or unreadable checkout';
  const commonDir = dirname(dirname(wtAdmin.path));
  if (
    basename(commonDir) !== '.git' ||
    !readdirSync(dirname(commonDir)).includes('.git')
  )
    return 'linked or unreadable checkout';
  const commonStat = lstatSync(commonDir, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (
    !commonStat?.isDirectory() ||
    commonStat.dev !== dev ||
    commonStat.uid !== uid
  )
    return 'linked or unreadable checkout';
  if (existsSync(join(commonDir, 'commondir'))) return 'linked checkout';
  const problem = metadataProblem(commonDir, { allowWorktrees: true });
  if (problem) return problem;
  const validated = validateSelfContainedWorktrees(
    reviewRoot,
    commonDir,
    until,
  );
  if (typeof validated === 'string') return validated;
  const matched = validated.find(
    (entry) =>
      entry.adminStat.dev === wtAdmin.stat.dev &&
      entry.adminStat.ino === wtAdmin.stat.ino &&
      entry.worktreeDir === checkedDir.path,
  );
  if (!matched) return 'linked or unreadable checkout';
  return {
    commonDir,
    commonStat,
    adminDir: matched.adminDir,
    adminStat: matched.adminStat,
  };
}

// Only propose a batch. Never use these hints as evidence of a clean
// checkout. Git must independently reproduce the entire sorted set, origin,
// HEAD and checkout identity in the full reading before removal.
// Fall back to Git for nonstandard layouts and large metadata.
function proposedTips(
  commonDir: string,
  worktreeDir: string,
  identity: string,
  until: number,
) {
  let remaining = 1024 * 1024;
  const read = (file: string) => {
    const stat = lstatSync(file);
    remaining -= stat.size;
    if (!stat.isFile() || Date.now() >= until)
      throw Error('unsafe git metadata');
    if (remaining < 0) return '';
    return readFileSync(file, 'utf8').trim();
  };
  const config = read(join(commonDir, 'config'));
  const urls = [...config.matchAll(/^[ \t]*url[ \t]*=[ \t]*(\S+)[ \t]*$/gm)];
  if (urls.length !== 1 || !config.includes('[remote "origin"]')) return;
  const repository = githubRepo(urls[0]![1]!);
  if (!repository) return;
  const refs = new Map<string, string>();
  const packed = join(commonDir, 'packed-refs');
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
  const linked = worktreeDir !== commonDir;
  const walkFolder = (
    base: string,
    folder: 'refs' | 'logs',
    options?: { skipHeadLog?: boolean; disallowCollision?: boolean },
  ) => {
    const top = join(base, folder);
    if (!existsSync(top)) return true;
    const dirs = [top];
    let count = 0;
    for (const dir of dirs) {
      if (Date.now() >= until || !lstatSync(dir).isDirectory()) return false;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (++count > MAX_REF_ENTRIES || Date.now() >= until) return false;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) {
          dirs.push(file);
          continue;
        }
        if (options?.skipHeadLog && file === join(top, 'HEAD')) continue;
        const content = read(file);
        if (folder === 'refs') {
          // A loose tag can point at an annotated tag object. Only Git
          // can peel that object to the commit required by the proof.
          const name = file.slice(base.length + 1);
          if (name.startsWith('refs/tags/')) return false;
          if (options?.disallowCollision && refs.has(name)) return false;
          refs.set(name, content);
        } else {
          // A reset can leave the only copy of a tip on either side of
          // the transition. Never parse identities or messages as tips.
          for (const line of content.split('\n')) {
            for (const tip of line.slice(0, 81).split(' ')) {
              if (!oid(tip)) return false;
              if (tip !== '0'.repeat(40)) tips.add(tip);
            }
          }
        }
      }
    }
    return true;
  };
  if (
    !walkFolder(commonDir, 'refs') ||
    (linked && !walkFolder(worktreeDir, 'refs', { disallowCollision: true })) ||
    !walkFolder(commonDir, 'logs', { skipHeadLog: linked }) ||
    (linked && !walkFolder(worktreeDir, 'logs'))
  )
    return;
  const resolveRef = (ref: string) =>
    ref.startsWith('ref: ') ? refs.get(ref.slice(5)) : ref;
  const head = resolveRef(read(join(worktreeDir, 'HEAD')));
  if (!oid(head)) return;
  tips.add(head);
  for (const value of refs.values()) {
    const tip = resolveRef(value);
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

function isNestedInCheckout(reviewRoot: string, wtDir: string) {
  for (
    let dir = dirname(wtDir);
    dir !== reviewRoot && dir !== dirname(dir);
    dir = dirname(dir)
  ) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return true;
  }
  return !!lstatSync(join(reviewRoot, '.git'), { throwIfNoEntry: false });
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
  reviewRoot?: string,
): string | undefined {
  const source = join(directory, '.git');
  const stat = lstatSync(source, { bigint: true });
  let commonDir = source;
  let worktreeDir = source;
  let identity = JSON.stringify([
    directory,
    String(stat.dev),
    String(stat.ino),
  ]);
  let nestedWorktrees: SelfContainedWorktree[] = [];
  if (stat.isDirectory()) {
    if (existsSync(join(source, 'commondir'))) return 'linked checkout';
    const problem = metadataProblem(source, { allowWorktrees: !!reviewRoot });
    if (problem) return problem;
    if (
      reviewRoot &&
      lstatSync(join(source, 'worktrees'), { throwIfNoEntry: false })
    ) {
      const validated = validateSelfContainedWorktrees(
        reviewRoot,
        source,
        until,
      );
      if (typeof validated === 'string') return validated;
      nestedWorktrees = validated.filter((wt) =>
        isNestedInCheckout(reviewRoot, wt.worktreeDir),
      );
    }
  } else if (stat.isFile() && reviewRoot) {
    const resolved = resolveLinkedWorktree(reviewRoot, directory, stat, until);
    if (typeof resolved === 'string') return resolved;
    commonDir = resolved.commonDir;
    worktreeDir = resolved.adminDir;
    identity = JSON.stringify([
      directory,
      String(stat.dev),
      String(stat.ino),
      String(resolved.adminStat.dev),
      String(resolved.adminStat.ino),
      String(resolved.commonStat.dev),
      String(resolved.commonStat.ino),
    ]);
  } else {
    return 'linked or unreadable checkout';
  }
  const linked = worktreeDir !== commonDir;
  // A clone interrupted before checkout can have objects and refs but
  // no index. Never infer that its working tree is clean.
  const index = indexProblem(worktreeDir);
  const missing = index === MISSING_INDEX;
  if (index && (!missing || reading === 'dependencies')) return index;
  if (
    !missing &&
    (lstatSync(join(worktreeDir, 'HEAD.lock'), { throwIfNoEntry: false }) ||
      lstatSync(join(commonDir, 'HEAD.lock'), { throwIfNoEntry: false }) ||
      lstatSync(join(commonDir, 'shallow.lock'), { throwIfNoEntry: false }))
  )
    return 'Git lock file';
  if (missing) {
    if (
      !existsSync(join(worktreeDir, 'HEAD')) ||
      !existsSync(join(commonDir, 'config'))
    )
      return MISSING_INDEX;
    const pending = [commonDir];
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
    if (
      existsSync(join(commonDir, 'logs', 'refs', 'stash')) ||
      (linked && existsSync(join(worktreeDir, 'logs', 'refs', 'stash')))
    )
      return 'checkout has a stash';
  }
  const inspectNested = () => {
    if (
      !shortlist ||
      reading === 'dependencies' ||
      linked ||
      !reviewRoot ||
      !nestedWorktrees.length
    )
      return;
    for (const wt of nestedWorktrees) {
      if (Date.now() >= until) return 'checkout time exhausted';
      if (
        reading.clones.some((clone) => {
          try {
            return JSON.parse(clone.identity)[0] === wt.worktreeDir;
          } catch {
            return false;
          }
        })
      )
        continue;
      if (reading.clones.length >= MAX_WORKTREES)
        return 'folder exceeds checkout budget';
      const keep = inspectReview(
        home,
        wt.worktreeDir,
        reading,
        until,
        true,
        gitTimeoutMs,
        reviewRoot,
      );
      if (keep) return keep;
    }
  };
  if (!missing && shortlist && reading !== 'dependencies') {
    const hint = proposedTips(commonDir, worktreeDir, identity, until);
    if (typeof hint === 'string') return hint;
    if (hint) {
      reading.clones.push(hint);
      return inspectNested();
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
    const checkCopy = (path: string) => {
      const info = lstatSync(path);
      bytes += info.size;
      if (bytes > 128 * 1024 * 1024) throw Error('metadata exceeds copy limit');
      if (Date.now() >= until || !(info.isDirectory() || info.isFile()))
        throw Error('unsafe git metadata');
      return info;
    };
    const copyTree = (src: string, dst: string) => {
      cpSync(src, dst, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter(path) {
          checkCopy(path);
          return true;
        },
      });
    };
    const copyOverlay = (src: string, dst: string) => {
      const info = checkCopy(src);
      if (info.isDirectory()) {
        const existing = lstatSync(dst, { throwIfNoEntry: false });
        if (existing && !existing.isDirectory())
          throw Error('unsafe git metadata');
        if (!existing) mkdirSync(dst, { recursive: true });
        for (const entry of readdirSync(src))
          copyOverlay(join(src, entry), join(dst, entry));
        return;
      }
      if (lstatSync(dst, { throwIfNoEntry: false }))
        throw Error('unsafe git metadata');
      cpSync(src, dst, { mode: constants.COPYFILE_FICLONE });
    };
    for (const name of ['refs', 'packed-refs', 'logs', 'shallow', 'config']) {
      const file = join(commonDir, name);
      if (!existsSync(file)) continue;
      copyTree(file, join(temp, name === 'config' ? 'origin-data' : name));
    }
    if (linked) {
      rmSync(join(temp, 'logs', 'HEAD'), { force: true });
      for (const name of ['HEAD', 'index']) {
        const file = join(worktreeDir, name);
        if (!existsSync(file)) continue;
        copyTree(file, join(temp, name));
      }
      for (const name of ['logs', 'refs']) {
        const file = join(worktreeDir, name);
        if (!existsSync(file)) continue;
        copyOverlay(file, join(temp, name));
      }
    } else {
      for (const name of ['HEAD', 'index']) {
        const file = join(commonDir, name);
        if (!existsSync(file)) continue;
        copyTree(file, join(temp, name));
      }
    }
    if (
      (!missing &&
        !lstatSync(join(temp, 'index'), { throwIfNoEntry: false })?.isFile()) ||
      !lstatSync(join(commonDir, 'objects'), {
        throwIfNoEntry: false,
      })?.isDirectory()
    )
      return 'unreadable object store';
    symlinkSync(join(commonDir, 'objects'), join(temp, 'objects'));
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
    return inspectNested();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
