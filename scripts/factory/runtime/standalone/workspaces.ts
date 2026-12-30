// The standalone runtime's workspaces (docs/plans/easy-setup-and-runtimes.md,
// "Workspaces"): a local folder, or a worktree the runtime adds with
// `git worktree add` on a new branch in `<home>/worktrees/`. Archiving removes
// a worktree with `git worktree remove` only when it is clean, never with
// `--force`, and keeps a dirty one with the reason, so no uncommitted work is
// lost. A workspace record is `<home>/workspaces/<id>.json`.
import {
  cleanupStatus,
  publication,
  reportedHead,
  cleanupGit,
  worktreeIdentity,
  type ExpectedWorktree,
} from '../../worktree-evidence.ts';
import { ID } from '../../projects.ts';
import { issueFetchGrant } from '../../relay/git-probe.ts';
import type { TurnHost } from './turn-host.ts';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { refuseRealSettings } from '../../installation-registry.ts';
import type { RunResult, Runner } from '../../runner.ts';
import {
  REVIEW_FOLDER,
  hostOf,
  LOCAL_HOST,
  RuntimeError,
  type RuntimeWorkspace,
  type WorkspaceSpec,
} from '../runtime.ts';
import { isHostName, writeWhole } from './store.ts';

export interface WorkspaceRecord {
  version: 1;
  id: string;
  isolation: 'local' | 'worktree';
  cwd: string;
  /** The repository a worktree was added from. */
  repository?: string;
  branch?: string;
  base?: string;
  title?: string;
  /** The host its folder is on (WorkspaceSpec.host); omitted, `local`. */
  host?: string;
  createdAt: string;
  archivedAt?: string;
  /** Why archiving kept the worktree. */
  kept?: { at: string; reason: string };
}

export interface ArchiveOutcome {
  removed: boolean;
  /** Why the worktree was kept, when it was. */
  reason?: string;
}

const WORKSPACE_ID = /^ws-[0-9a-f]{12}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (message: string): never => {
  throw new RuntimeError(message, { reason: 'invalid-shape' });
};

/** A worktree folder's name, as the factory's slugs are. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Where the runtime adds its worktrees: `<home>/worktrees`. */
export const worktreeRoot = (home: string): string => join(home, 'worktrees');

export type WorkspaceStoreOptions = {
  home: string;
  remote?: (host: string) => TurnHost | undefined;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
} &
  /** Runs git on this installation's own host. */
  (
    | { run: Runner }
    | {
        /** Runs git in a folder on `host`: the supervisor's turn host (turn-host.ts). */
        git: (cwd: string, args: readonly string[]) => RunResult;
        /** The host that git runs on, whose workspaces alone this store can archive. */
        host: string;
      }
  );

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;

export function createWorkspaceStore(options: WorkspaceStoreOptions) {
  const { home } = options;
  const now = options.now ?? (() => new Date());
  const records = join(home, 'workspaces');
  const worktrees = worktreeRoot(home);
  refuseRealSettings(records, options.env ?? process.env);
  const recordPath = (id: string) => {
    if (!WORKSPACE_ID.test(id))
      fail(`not a standalone workspace ID: ${JSON.stringify(id)}`);
    return join(records, `${id}.json`);
  };

  const gitHost = 'git' in options ? options.host : LOCAL_HOST;
  const runGit =
    'git' in options
      ? options.git
      : (cwd: string, args: readonly string[]) =>
          options.run('git', ['-C', cwd, ...args], { timeoutMs: 120_000 });
  const git = (cwd: string, args: string[], command = args[0]) => {
    const result = runGit(cwd, args);
    if (result.code !== 0)
      throw new RuntimeError(
        `git ${command} failed: ${(result.stderr || result.stdout).trim()}`,
        {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      );
    return result.stdout;
  };

  const save = (record: WorkspaceRecord) => {
    mkdirSync(records, { recursive: true, mode: 0o700 });
    chmodSync(records, 0o700);
    writeWhole(recordPath(record.id), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  };

  const view = (record: WorkspaceRecord): RuntimeWorkspace => ({
    id: record.id,
    cwd: record.cwd,
    ...(record.branch ? { branch: record.branch } : {}),
    isolation: record.isolation,
    ...(record.title ? { name: record.title } : {}),
    ...(record.host ? { host: record.host } : {}),
  });

  const store = {
    read(id: string): WorkspaceRecord {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(recordPath(id), 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return fail(`no standalone workspace ${id}`);
        throw new RuntimeError(`workspace record ${id} is unreadable`, {
          reason: 'invalid-json',
        });
      }
      if (
        !isObject(raw) ||
        raw.version !== 1 ||
        raw.id !== id ||
        typeof raw.cwd !== 'string' ||
        (raw.isolation !== 'local' && raw.isolation !== 'worktree') ||
        (raw.host !== undefined && !isHostName(raw.host))
      )
        fail(`workspace record ${id} is not a readable record`);
      return raw as unknown as WorkspaceRecord;
    },

    create(spec: WorkspaceSpec): WorkspaceRecord {
      if (!spec.path || !isAbsolute(spec.path))
        fail('a workspace needs an absolute path');
      const path = spec.path!;
      const target = hostOf(spec);
      const remote = target !== LOCAL_HOST;
      if (!remote && (!existsSync(path) || !statSync(path).isDirectory()))
        fail(`${path} is not a folder`);
      const id = `ws-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const title =
        spec.title && !/[\n\r]/.test(spec.title) ? spec.title : undefined;
      // A local workspace on a worktree this runtime made is a record of its
      // own: the worktree goes with the last session working in it (archive.ts).
      if (spec.isolation === 'local' && remote) {
        const previous = store
          .list()
          .find(
            (one) =>
              hostOf(one) === target &&
              one.isolation === 'worktree' &&
              one.cwd === path &&
              !one.archivedAt,
          );
        if (previous)
          return save({
            version: 1,
            id,
            isolation: 'local',
            host: target,
            cwd: path,
            ...(previous.branch ? { branch: previous.branch } : {}),
            ...(title ? { title } : {}),
            createdAt: now().toISOString(),
          });
        const scratch = options.remote?.(target)?.scratch;
        if (
          !scratch ||
          !REVIEW_FOLDER.test(basename(path)) ||
          path !== join(scratch, basename(path))
        )
          return fail('a runner needs a review folder under scratch');
        // The daemon creates the private directory at first launch.
        return save({
          version: 1,
          id,
          isolation: 'local',
          host: target,
          cwd: path,
          ...(title ? { title } : {}),
          createdAt: now().toISOString(),
        });
      }
      if (spec.isolation === 'local')
        return save({
          version: 1,
          id,
          isolation: 'local',
          cwd: realpathSync(path),
          ...(title ? { title } : {}),
          createdAt: now().toISOString(),
        });
      const isolation: unknown = (spec as { isolation: unknown }).isolation;
      if (isolation !== 'worktree')
        fail(`unknown workspace isolation ${JSON.stringify(isolation)}`);
      const { branch, base, slug } = spec;
      const resume = base === 'origin/' + branch;
      // Fetch into the branch with a non-forced refspec. Git refuses if
      // another worktree holds it or the upstream lacks any local commit.
      // This also retries an add whose workspace was later deferred.
      const head = 'refs/heads/' + branch;
      const fetchHead = ['fetch', '--no-tags', 'origin', head + ':' + head];
      if (!branch || branch.startsWith('-'))
        fail('a worktree workspace needs a new branch name');
      if (!remote) git(path, ['check-ref-format', '--branch', branch]);
      else if (
        !/^[a-zA-Z0-9][\w./-]{0,199}$/.test(branch) ||
        branch.includes('..')
      )
        fail('invalid relay branch');
      if (!base || base.startsWith('-'))
        fail(`invalid base ${JSON.stringify(base)}`);
      if (!SLUG.test(slug ?? ''))
        fail(`invalid worktree folder name ${JSON.stringify(slug)}`);
      if (remote) {
        const host = options.remote?.(target);
        if (!host?.scratch) return fail('no workspace host');
        const project =
          spec.project ??
          (options.env ?? process.env).FACTORY_PROJECT_ID ??
          'factory';
        if (!ID.test(project)) return fail('invalid relay project');
        const repository = join(host.scratch, '..', 'checkouts', project);
        const cwd = join(host.scratch, '..', 'worktrees', slug);
        const ref = base.replace(
          /^(refs\/remotes\/origin\/|origin\/|refs\/heads\/)/,
          '',
        );
        const run = (args: string[], token?: string) => {
          const result = host.git(repository, args, token);
          if (result.code !== 0)
            throw new RuntimeError(
              'runner git ' + args[0] + ' failed on ' + target,
            );
        };
        const grant = issueFetchGrant(home, target, project);
        try {
          run(
            resume
              ? fetchHead
              : [
                  'fetch',
                  '--prune',
                  'origin',
                  '+refs/heads/*:refs/remotes/origin/*',
                ],
            grant.token,
          );
        } finally {
          grant.revoke();
        }
        run(['check-ref-format', '--branch', branch]);
        run(['check-ref-format', 'refs/heads/' + ref]);
        if (resume) run(['worktree', 'add', '--', cwd, branch]);
        else
          run([
            'worktree',
            'add',
            '-b',
            branch,
            '--',
            cwd,
            'refs/remotes/origin/' + ref,
          ]);
        return save({
          version: 1,
          id,
          isolation: 'worktree',
          host: target,
          cwd,
          repository,
          branch,
          base,
          ...(title ? { title } : {}),
          createdAt: now().toISOString(),
        });
      }
      const repository = git(path, ['rev-parse', '--show-toplevel']).trim();
      mkdirSync(worktrees, { recursive: true, mode: 0o700 });
      // The slug keeps the folder inside worktrees/; git refuses a non-empty one there, as it does a branch name taken.
      const cwd = join(worktrees, slug);
      if (resume) {
        git(repository, fetchHead);
        git(repository, ['worktree', 'add', '--', cwd, branch]);
      } else
        git(repository, ['worktree', 'add', '-b', branch, '--', cwd, base]);
      return save({
        version: 1,
        id,
        isolation: 'worktree',
        cwd: realpathSync(cwd),
        repository,
        branch,
        base,
        ...(title ? { title } : {}),
        createdAt: now().toISOString(),
      });
    },

    list(): WorkspaceRecord[] {
      let names: string[];
      try {
        names = readdirSync(records);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      return names
        .filter((name) => /^ws-[0-9a-f]{12}\.json$/.test(name))
        .map((name) => store.read(name.slice(0, -'.json'.length)))
        .filter((record) => !record.archivedAt)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    view,

    /**
     * Archive a workspace. A worktree goes with `git worktree remove` when
     * `git status` shows nothing to commit; a dirty one stays, and the reason
     * is recorded and returned. A local folder is never removed.
     */
    archive(id: string, expected?: ExpectedWorktree): ArchiveOutcome {
      const record = store.read(id);
      if (record.archivedAt)
        return { removed: record.isolation === 'worktree' };
      const target = hostOf(record);
      // A private review directory is a record only. Its host may have
      // left settings after the review posted. Never run git to retire it.
      const review =
        record.isolation === 'local' &&
        REVIEW_FOLDER.test(basename(record.cwd)) &&
        basename(dirname(record.cwd)) === 'scratch';
      const remote =
        target !== LOCAL_HOST && !review ? options.remote?.(target) : undefined;
      if (!review && !remote && target !== gitHost)
        // Its folder is on another host, which this store's git cannot reach.
        return {
          removed: false,
          reason: `the workspace's folder is on host ${hostOf(record)}, where this runtime cannot archive it`,
        };
      if (record.isolation === 'local') {
        save({ ...record, archivedAt: now().toISOString() });
        return { removed: false };
      }
      if (remote) {
        if (!remote.remove) throw Error('runner cannot remove worktrees');
        let why: string;
        try {
          const repository = record.repository!;
          if (!expected) {
            const listing = remote.git(repository, [
              'worktree',
              'list',
              '--porcelain',
            ]);
            if (listing.code) throw Error('runner listing failed');
            expected = worktreeIdentity(listing.stdout, repository, record.cwd);
          }
          if (
            expected !== 'missing' &&
            expected.branch !== 'refs/heads/' + record.branch
          )
            throw Error('runner branch changed');
          const proof =
            remote.containers && expected !== 'missing'
              ? publication(
                  home,
                  repository,
                  expected,
                  expected.guestReportedHead ??
                    reportedHead(remote.git(record.cwd, ['rev-parse', 'HEAD'])),
                  'run' in options ? options.run : undefined,
                )
              : undefined;
          const outcome = remote.remove({
            expected,
            path: record.cwd,
            repository,
            ...proof,
          });
          if (outcome !== 'dirty') {
            save({ ...record, archivedAt: now().toISOString() });
            return { removed: true };
          }
          why = remote.containers
            ? 'was held after the clean, branch or publication check; inspect it before archiving again'
            : 'is dirty; commit or discard the changes and archive again';
        } catch (error) {
          why = String(error).includes('container recovery quarantined')
            ? 'is held: container recovery quarantined'
            : 'is in use or could not be removed';
        }
        const reason = `the worktree ${record.cwd} on ${target} ${why}`;
        save({ ...record, kept: { at: now().toISOString(), reason } });
        return { removed: false, reason };
      }
      if (!existsSync(record.cwd)) {
        // Already gone (removed by hand): let git forget it, then record the archive.
        git(record.repository!, ['worktree', 'prune']);
        save({ ...record, archivedAt: now().toISOString() });
        return { removed: true };
      }
      const status = git(record.cwd, cleanupStatus(), 'status');
      const changed = status.split('\n').filter((line) => line.trim()).length;
      if (changed) {
        const reason = `the worktree ${record.cwd} has ${changed} uncommitted ${changed === 1 ? 'change' : 'changes'}; commit or discard them, then archive again`;
        save({ ...record, kept: { at: now().toISOString(), reason } });
        return { removed: false, reason };
      }
      git(
        record.repository!,
        [...cleanupGit, 'worktree', 'remove', '--', record.cwd],
        'worktree',
      );
      save({ ...record, archivedAt: now().toISOString() });
      return { removed: true };
    },
  };
  return store;
}
