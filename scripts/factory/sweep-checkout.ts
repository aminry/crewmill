import { createHash } from 'node:crypto';
import { writePrivate } from './seat-state.ts';
import {
  readFileSync,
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
export const CHECKOUTS_PER_TICK = 96;
const BATCH = CHECKOUTS_PER_TICK;
const WEEK = 7 * 24 * 60 * 60_000;

interface Confirmation {
  repository: string;
  id: string;
  oid: string;
  at: number;
}

// The private cache is separate from the arming file. A damaged answer
// ledger should cost a remote lookup, never delete or invalidate a listing.
function checksum(entries: Confirmation[]) {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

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
  private readonly runAt: number;
  private readonly file?: string;
  private readonly receipts = new Map<string, Confirmation>();
  private readonly ids = new Map<string, string>();
  constructor(run: Runner, file?: string, time = Date.now()) {
    this.run = run;
    this.runAt = time;
    this.file = file;
    if (!file) return;
    try {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid!() ||
        stat.mode & 0o077 ||
        stat.size > 8 * 1024 * 1024
      )
        return;
      const { entries, digest } = JSON.parse(readFileSync(file, 'utf8'));
      if (
        !Array.isArray(entries) ||
        entries.length > 20_000 ||
        checksum(entries) !== digest
      )
        return;
      for (const item of entries as Confirmation[]) {
        if (
          !item ||
          typeof item.repository !== 'string' ||
          !validRepository(item.repository) ||
          typeof item.id !== 'string' ||
          !/^[a-z0-9_=-]{1,120}$/i.test(item.id) ||
          typeof item.oid !== 'string' ||
          !sha.test(item.oid) ||
          !Number.isSafeInteger(item.at) ||
          item.at > time
        )
          throw new Error('invalid receipt');
        if (time - item.at >= WEEK) continue;
        const known = this.ids.get(item.repository);
        if (known && known !== item.id)
          throw new Error('repository identity changed');
        this.ids.set(item.repository, item.id);
        this.receipts.set(item.id + ':' + item.oid, item);
      }
    } catch {
      this.ids.clear();
      this.receipts.clear();
    }
  }

  // Storing an answer is optional. Only a positive response with the
  // repository's immutable node ID and the complete commit hash goes here.
  persist() {
    if (!this.file || !this.saved.size) return;
    try {
      const entries = [...this.receipts.values()]
        .filter((row) => this.ids.get(row.repository) === row.id)
        .slice(-20_000);
      writePrivate(
        this.file,
        JSON.stringify({ entries, digest: checksum(entries) }),
      );
    } catch {
      // A read-only cache cannot turn an unknown commit into a saved one.
    }
  }

  check(repo: string, oid: string) {
    repo = repo.toLowerCase();
    const key = repo + ':' + oid;
    const id = this.ids.get(repo);
    if (this.saved.has(key)) return true;
    if (id && this.receipts.get(id + ':' + oid)?.repository === repo) {
      this.saved.add(key);
      return true;
    }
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
        const partial = args[0] === 'graphql' && result.code === 1;
        if (result.signal || (!partial && (result.code !== 0 || result.stderr)))
          throw new Error('GitHub unavailable');
        const reply = JSON.parse(result.stdout);
        if (partial && !reply.errors?.length) throw new Error('failed query');
        return reply;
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
        return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){id nameWithOwner object(oid:"${oid}"){... on Commit{oid}}}`;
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
      // gh exits 1 on partial GraphQL responses. A path scopes the
      // uncertainty to one field, even if it has a plausible data value.
      if (
        !reply.data ||
        typeof reply.data !== 'object' ||
        Array.isArray(reply.data)
      )
        return;
      const failed = new Set<string>();
      if (reply.errors !== undefined) {
        if (!Array.isArray(reply.errors)) return;
        for (const error of reply.errors) {
          const alias = error?.path?.[0];
          if (
            !Array.isArray(error?.path) ||
            typeof alias !== 'string' ||
            !/^[pr]\d+$/.test(alias)
          )
            return;
          failed.add(alias);
        }
      }
      pulls.forEach((key, i) => {
        if (failed.has('p' + i)) return;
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
        const [repository, oid] = key.split(':');
        if (failed.has('r' + i)) return;
        const answer = reply.data?.['r' + i];
        if (!repository || !oid || answer?.object?.oid !== oid) return;
        if (
          answer.nameWithOwner !== undefined &&
          answer.nameWithOwner.toLowerCase() !== repository.toLowerCase()
        )
          return;
        this.saved.add(key);
        if (
          typeof answer.id === 'string' &&
          /^[a-z0-9_=-]{1,120}$/i.test(answer.id) &&
          answer.nameWithOwner
        ) {
          this.ids.set(repository, answer.id);
          this.receipts.set(answer.id + ':' + oid, {
            repository,
            id: answer.id,
            oid,
            at: this.runAt,
          });
        }
      });
    } catch {
      // An unreadable answer saves nothing.
    }
  }
}

// Sessions can write repository configuration. Read literal settings before
// entering the checkout, even for a status check, and use a clean cwd for Git.
function sessionSettings(folder: string, run: Runner, until: number) {
  const dir = join(folder, '.git');
  const stat = (file: string) =>
    lstatSync(join(dir, file), { throwIfNoEntry: false });
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    return 'linked worktree';
  if (
    [
      'commondir',
      'modules',
      'worktrees',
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
      'objects/info/http-alternates',
    ].some((file) => stat(file)) ||
    lstatSync(join(folder, '.gitmodules'), { throwIfNoEntry: false })
  )
    return 'unsupported checkout layout';
  const config = stat('config');
  if (!config?.isFile() || config.nlink !== 1 || config.size > 65536)
    return 'untrusted repository configuration';

  // Read literal values only. Git must not discover the checkout while
  // reading its configuration or contacting the publishing server.
  const git = (...args: string[]) => {
    const reply = run('git', args, {
      cwd: '/',
      timeoutMs: Math.min(15000, Math.max(1, until - Date.now())),
      env: {
        PATH: process.env.PATH,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
      },
    });
    return !reply.signal && reply.code === 0 ? reply.stdout.trim() : null;
  };
  const read = (file: string) =>
    git(
      'config',
      '--no-includes',
      '--file',
      join(dir, file),
      '--null',
      '--list',
    );
  const layout = stat('config.worktree');
  if (layout) {
    if (!layout.isFile() || layout.nlink !== 1 || layout.size > 4096)
      return 'untrusted worktree configuration';
    const raw = read('config.worktree');
    if (
      !raw?.endsWith('\0') ||
      raw
        .slice(0, -1)
        .split('\0')
        .some(
          (line) => !/^core\.sparsecheckout(cone)?\n(true|false)$/.test(line),
        )
    )
      return 'untrusted worktree configuration';
  }
  const settings = read('config');
  if (!settings?.endsWith('\0')) return 'untrusted repository configuration';
  let origin = '';
  for (const line of settings.slice(0, -1).split('\0')) {
    const [key, value, ...extra] = line.split('\n');
    if (!key || value === undefined || extra.length)
      return 'untrusted repository configuration';
    if (key === 'remote.origin.url') {
      if (
        origin ||
        !/^(https:\/\/github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+$/.test(
          value,
        )
      )
        return 'unverified GitHub origin';
      origin = value.replace('git@github.com:', 'https://github.com/');
    } else if (
      !/^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|sparsecheckout|sparsecheckoutcone)|extensions\.(worktreeconfig|objectformat)|remote\.origin\.(fetch|tagopt|promisor|partialclonefilter)|branch\.[^\n]+\.(remote|merge)|user\.(name|email)|commit\.gpgsign)$/.test(
        key,
      ) ||
      (key === 'core.bare' && value !== 'false')
    )
      return 'untrusted repository configuration';
  }
  if (!origin) return 'unverified GitHub origin';
  return { origin, readRemote: git };
}

export type HistoryCheck = (
  repository: string,
  commit: string,
  heads: readonly string[],
) => boolean;

// The compare API reports the merge base even for a shallow client. An
// object lookup by ID alone cannot distinguish a dangling or fork-only object.
// Compare only to a head advertised in the immediately preceding inspection.
export function historyProof(run: Runner, until: number): HistoryCheck {
  const known = new Map<string, Set<string>>();
  let left = 8;
  return (repository, commit, heads) => {
    if (!validRepository(repository) || !sha.test(commit)) return false;
    const key = repository + ':' + commit;
    for (const head of heads) {
      if (!sha.test(head)) return false;
      if (known.get(key)?.has(head)) return true;
    }
    for (const head of new Set(heads)) {
      if (left-- <= 0 || Date.now() >= until) return false;
      const result = run(
        'gh',
        [
          'api',
          'repos/' +
            repository +
            '/compare/' +
            commit +
            '...' +
            head +
            '?per_page=1',
        ],
        { timeoutMs: Math.min(8000, Math.max(1, until - Date.now())) },
      );
      if (result.code || result.signal || result.stderr) continue;
      try {
        const data = JSON.parse(result.stdout);
        if (
          data.base_commit?.sha === commit &&
          data.merge_base_commit?.sha === commit &&
          ['identical', 'ahead'].includes(data.status) &&
          data.behind_by === 0
        ) {
          known.set(key, new Set([head]));
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  };
}

// Session callers use the daily checkout guard with a stronger publication
// requirement. In particular a cached tracking ref never certifies a commit.
export function checkoutHold(
  folder: string,
  run: Runner,
  projects?: ReadonlySet<string>,
  published?: HistoryCheck,
  until = Date.now() + 60000,
) {
  try {
    return (
      checkoutProblem(
        run,
        folder,
        folder,
        projects ?? new Set(),
        undefined,
        until,
        { published, projects },
      ) ?? null
    );
  } catch {
    return 'checkout proof unavailable';
  }
}

export function checkoutProblem(
  run: Runner,
  directory: string,
  root: string,
  projects: ReadonlySet<string>,
  proof: CommitProof | undefined,
  until: number,
  seat?: {
    projects: ReadonlySet<string> | undefined;
    published: HistoryCheck | undefined;
  },
) {
  const settings = seat && sessionSettings(directory, run, until);
  if (typeof settings === 'string') return settings;
  const metadata = join(directory, '.git');
  if (!lstatSync(metadata).isDirectory())
    return seat ? 'linked worktree' : 'linked or unreadable checkout';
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
  if (seat) {
    // A deleted index entry can still expose an executable child in HEAD.
    for (const listing of [
      git('ls-files', '--stage', '-z'),
      git('ls-tree', '-r', '-z', 'HEAD'),
    ]) {
      if (listing.split('\0').some((line) => line.startsWith('160000 ')))
        return 'contains a gitlink';
    }
  }
  if (
    git('rev-parse', '--show-toplevel', '--git-common-dir') !==
      directory + '\n.git\n' ||
    git('for-each-ref', 'refs/stash', 'refs/replace') ||
    git('worktree', 'list', '--porcelain', '-z').split('worktree ').length !==
      2 ||
    git('ls-files', '-v', '-z')
      .split('\0')
      .some((line) => {
        if (!line || line.startsWith('H ')) return false;
        if (!seat || !line.startsWith('S ')) return true;
        // Only a missing path in an actual sparse checkout can be skipped.
        const file = line.slice(2);
        return (
          !file ||
          file.startsWith('/') ||
          file.split('/').includes('..') ||
          git('config', '--bool', 'core.sparseCheckout').trim() !== 'true' ||
          !!lstatSync(join(directory, file), { throwIfNoEntry: false })
        );
      }) ||
    git(
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored',
      seat ? '--ignore-submodules=all' : '--ignore-submodules=none',
    )
  )
    return seat
      ? 'dirty or untracked files, stash or uncertain state'
      : 'checkout has unsaved files, stash or uncertain state';

  const origin = git('remote', 'get-url', 'origin').trim();
  const repo = githubRepo(origin);
  if (seat && settings) {
    if (!repo || (seat.projects && !seat.projects.has(repo)))
      return 'unknown checkout origin';
    // Include all branches, detached HEADs and reflog-only work. Start
    // with the refs actually advertised, not those stored when cloned.
    const advertised = settings.readRemote(
      'ls-remote',
      '--refs',
      settings.origin,
      'refs/heads/*',
      'refs/pull/*/head',
    );
    if (!advertised) return 'cannot verify published commits';
    const heads = new Set<string>();
    for (const line of advertised.split('\n')) {
      const [oid, ref, ...rest] = line.split('\t');
      if (
        !oid ||
        !sha.test(oid) ||
        !ref ||
        rest.length ||
        !/^refs\/(heads\/.+|pull\/[1-9][0-9]*\/head)$/.test(ref)
      )
        return 'cannot verify published commits';
      heads.add(oid);
    }
    const lines = git(
      'rev-list',
      '--parents',
      '--all',
      '--reflog',
      'HEAD',
      '--',
    )
      .trim()
      .split('\n');
    const parents = new Set<string>();
    const commits: string[] = [];
    for (const line of lines) {
      const [oid, ...ancestors] = line.split(' ');
      if (!oid || !sha.test(oid) || !ancestors.every((one) => sha.test(one)))
        return 'invalid commit';
      commits.push(oid);
      for (const parent of ancestors) parents.add(parent);
    }
    const tips = commits.filter((oid) => !parents.has(oid));
    if (!tips.length || tips.length > BATCH)
      return 'uncertain checkout history';
    const local = commits.filter((oid) => heads.has(oid)).slice(0, BATCH);
    for (const tip of tips) {
      if (heads.has(tip)) continue;
      if (
        local.length &&
        git('rev-list', '--max-count=1', tip, '--not', ...local, '--') === ''
      )
        continue;
      if (!seat.published?.(repo, tip, [...heads])) return 'unpushed commit';
    }
    return;
  }
  if (!proof) return 'missing commit evidence';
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
