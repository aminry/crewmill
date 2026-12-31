import {
  githubRepo,
  metadataProblem,
  checkoutChanges,
} from './checkout-state.ts';
import { createHash } from 'node:crypto';
import { writePrivate } from './seat-state.ts';
import { withLock } from './lock.ts';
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
import type { ReviewClone } from './runner-review.ts';

const sha = /^[a-f0-9]{40}$/;
export const CHECKOUTS_PER_TICK = 96;
const BATCH = CHECKOUTS_PER_TICK;
// One full clone can hold thousands of tracking tips. Ask for enough of them
// in one pass to finish it, and leave the rest to the saved position.
const REQUESTS_PER_PASS = 48;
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

// Each GraphQL request follows its own quota read. Only an exact positive
// reply is evidence. Reuse it during the final local inspection.
export class CommitProof {
  pending = new Set<string>();
  saved = new Set<string>();
  private readonly run: Runner;
  private readonly runAt: number;
  private readonly file?: string;
  private readonly receipts = new Map<string, Confirmation>();
  private readonly ids = new Map<string, string>();
  private readonly received: Confirmation[] = [];
  private resumeAfter = 0;
  private nextPosition?: number;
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
      const { entries, digest, resumeAfter } = JSON.parse(
        readFileSync(file, 'utf8'),
      );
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
      // This only changes request order. Never use a cursor as a receipt.
      if (Number.isSafeInteger(resumeAfter) && resumeAfter > 0)
        this.resumeAfter = resumeAfter;
    } catch {
      this.ids.clear();
      this.receipts.clear();
    }
  }

  // Storing an answer is optional. Only a positive response with the
  // repository's immutable node ID and the complete commit hash goes here.
  persist() {
    const file = this.file;
    if (!file || (!this.received.length && this.nextPosition === undefined))
      return;
    try {
      // Immediate cleanup can overlap a sweep. Merge only this request's
      // replies into the latest ledger without holding a lock across GitHub.
      withLock(
        file + '.lock',
        () => {
          const latest = new CommitProof(
            this.run,
            file,
            Math.max(this.runAt, Date.now()),
          );
          for (const row of this.received) {
            latest.ids.set(row.repository, row.id);
            latest.receipts.set(row.id + ':' + row.oid, row);
          }
          const entries = [...latest.receipts.values()]
            .filter((row) => latest.ids.get(row.repository) === row.id)
            .slice(-20_000);
          const resumeAfter = this.nextPosition ?? latest.resumeAfter;
          writePrivate(
            file,
            JSON.stringify({ entries, digest: checksum(entries), resumeAfter }),
          );
        },
        { timeoutMs: 250 },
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
    // Only retain the distinct misses this pass can actually ask about.
    if (this.pending.size < BATCH) this.pending.add(key);
    return false;
  }

  // Count positions, including hits and duplicates, so even identical private
  // clones cannot keep a later folder out of every request. A changed listing
  // can shift the start, but removal always checks every tip from the start.
  // Ask about each missing tip once, until the requests or the time run out.
  resolveReviews(
    folders: readonly { clones?: ReviewClone[] }[],
    deadline = Infinity,
  ) {
    const tips = folders.flatMap((folder) =>
      (folder.clones ?? []).flatMap(({ repository, commits }) =>
        commits.map((oid) => ({ repository, oid })),
      ),
    );
    const start = this.resumeAfter < tips.length ? this.resumeAfter : 0;
    const asked = new Set<string>();
    let offset = 0;
    for (let i = 0; i < REQUESTS_PER_PASS; i++) {
      this.pending.clear();
      while (offset < tips.length && this.pending.size < BATCH) {
        const { repository, oid } = tips[(start + offset++) % tips.length]!;
        const key = repository.toLowerCase() + ':' + oid;
        if (asked.has(key)) continue;
        asked.add(key);
        this.check(repository, oid);
      }
      if (!this.pending.size) break;
      const answered = this.resolve();
      // A pass that starts at a failing request moves on. A later failure
      // leaves its unasked tips first in line for the next pass.
      if (answered || i === 0)
        this.nextPosition = (start + offset) % tips.length;
      if (!answered || Date.now() >= deadline) break;
    }
    this.persist();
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
  // True only after a usable reply, so a caller can stop at an outage.
  resolve(): boolean {
    if (!this.pending.size && !this.pulls.size) return false;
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
          return false;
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
        return false;
      const failed = new Set<string>();
      if (reply.errors !== undefined) {
        if (!Array.isArray(reply.errors)) return false;
        for (const error of reply.errors) {
          const alias = error?.path?.[0];
          if (
            !Array.isArray(error?.path) ||
            typeof alias !== 'string' ||
            !/^[pr]\d+$/.test(alias)
          )
            return false;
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
          this.received.push({
            repository,
            id: answer.id,
            oid,
            at: this.runAt,
          });
        }
      });
      return true;
    } catch {
      // An unreadable answer saves nothing.
      return false;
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
  const problem = metadataProblem(metadata);
  if (problem) return problem;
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
    git('rev-parse', '--show-toplevel', '--git-common-dir') !==
      directory + '\n.git\n' ||
    checkoutChanges(git)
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
