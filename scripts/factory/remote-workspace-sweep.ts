import type { CommitProof } from './sweep-checkout.ts';
import type { ReviewClone } from './runner-review.ts';
import { sessionReservations } from './scratch-root.ts';
import { publication, reportedHead } from './worktree-evidence.ts';
// The installation owns the records and retention policy. A runner reports
// observations only. Its paths are never opened on the installation.
import { basename, dirname, join } from 'node:path';
import { cleanupStatus, worktreeIdentity } from './worktree-evidence.ts';
import { names } from './scratch-tree.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { sshHost, sshCall, type Call } from './runtime/standalone/ssh.ts';
import type { SessionStore } from './runtime/standalone/store.ts';
import type { WorkspaceStore } from './runtime/standalone/workspaces.ts';
import { UNCHANGED_MS } from './sweep.ts';

export interface RemoteCandidate {
  kind: 'folder' | 'worktree';
  key: string;
  print: string;
  finishedReview?: boolean;
  clones?: ReviewClone[];
  remove: () => void | string;
}

export function remoteCandidates(
  home: string,
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  now: Date,
  out: (line: string, keepReason?: string) => void,
  connect?: (name: string) => Call,
  handovers: () => string = () => {
    throw Error('handover source missing');
  },
  retained?: (
    host: ReturnType<typeof sshHost>,
    paths: string[],
    reported: Set<string>,
  ) => RemoteCandidate[],
  reviewReady?: (
    folder: string,
    clones?: ReviewClone[],
    notes?: boolean,
    host?: string,
  ) => boolean | 'finished',
  proof?: CommitProof,
) {
  const all: RemoteCandidate[] = [];
  for (const config of readInstallationSettings(home).hosts) {
    const { name } = config;
    const candidates: RemoteCandidate[] = [];
    try {
      const host = sshHost(
        name,
        sessions,
        connect?.(name) ?? sshCall(home, config),
      );
      const folders = host.scratchEntries((reason) =>
        out('kept an entry on ' + name + ': ' + reason, reason),
      );
      const reported = new Set<string>();
      if (retained)
        candidates.push(...retained(host, folders.worktrees, reported));
      function owners() {
        // A renamed runner or a second SSH alias can still own this path.
        const records = workspaces
          .list()
          .filter((one) => hostOf(one) !== LOCAL_HOST);
        const history = sessions.ids().map((id) => sessions.read(id));
        const reservation = sessionReservations(
          history.map((one) =>
            one.released || sessions.activeTurn(one)
              ? { ...one, archivedAt: null }
              : one,
          ),
          now.getTime(),
        );
        const live = history.filter(
          (one) =>
            hostOf(one) !== LOCAL_HOST &&
            (one.status !== 'archived' ||
              !!one.released ||
              sessions.activeTurn(one) !== undefined),
        );
        return {
          reservation,
          held: (path: string) =>
            records.some(
              (one) => one.cwd === path || one.cwd.startsWith(path + '/'),
            ) ||
            live.some(
              (one) =>
                one.cwd === path ||
                one.cwd.startsWith(path + '/') ||
                basename(path)
                  .toLowerCase()
                  .includes(one.id.slice(0, 4).toLowerCase()),
            ),
        };
      }
      const owned = owners();
      const notes = folders.scratch.length ? handovers() : '';
      const root = join(host.scratch!, '..', 'checkouts');
      for (const item of [
        ...folders.scratch,
        ...folders.worktrees.map((path) => ({
          path,
          reserved: undefined,
          newest: undefined,
          notes: undefined,
          needsCompletion: undefined,
          clones: undefined,
          keep: undefined,
        })),
      ]) {
        const { path } = item;
        const key = JSON.stringify([name, path]);
        const keep = (reason: string) =>
          out('kept ' + key + ': ' + reason, reason);
        if (owned.held(path)) {
          // The recorded pass has already reported this same runner worktree.
          if (!reported.has(path)) keep('named by a workspace or session');
          continue;
        }
        if (item.newest !== undefined) {
          if (names(notes, basename(path))) {
            keep('a current handover names it');
            continue;
          }
          if (item.keep !== undefined) {
            keep(JSON.stringify(item.keep));
            continue;
          }
          const folder = basename(path);
          const eligibility = () =>
            folder.startsWith('review-')
              ? reviewReady?.(folder, item.clones, item.notes, name)
              : true;
          const initial = eligibility();
          const hold = (
            state: ReturnType<typeof owners>,
            ready = eligibility(),
          ) => {
            if (item.needsCompletion && ready !== 'finished')
              return 'review completion record unavailable';
            if (!ready) return 'review archive or verdict unavailable';
            if (item.reserved) return state.reservation(folder, item.newest);
          };
          const reason = hold(owned, initial);
          if (reason) {
            keep(reason);
            continue;
          }
          const finishedReview = initial === 'finished';
          if (!finishedReview && item.newest >= now.getTime() - UNCHANGED_MS) {
            keep('changed in the last 24 h');
            continue;
          }
          candidates.push({
            key,
            kind: 'folder',
            clones: item.clones,
            finishedReview,
            print: item.clones
              ? JSON.stringify([item.newest, item.clones, item.notes])
              : String(item.newest),
            remove() {
              const fresh = owners();
              if (fresh.held(path) || names(handovers(), basename(path)))
                throw Error('now owned');
              const current = eligibility();
              const reasonNow = hold(fresh, current);
              if (reasonNow) throw Error(reasonNow);
              if (finishedReview && current !== 'finished')
                throw Error('review changed');
              host.remove({
                path,
                newest: item.newest,
                ...(item.needsCompletion ? { needsCompletion: true } : {}),
                ...(item.notes ? { notes: true } : {}),
                ...(item.clones ? { clones: item.clones } : {}),
                ...(item.reserved ? { reserved: true } : {}),
              });
            },
          });
        } else {
          const git = (...args: string[]) => {
            const answer = host.git(path, args);
            if (
              host.containers &&
              answer.code &&
              answer.stderr === 'container recovery quarantined'
            )
              throw Error('container recovery quarantined');
            if (answer.code !== 0) throw Error('git unavailable');
            return answer.stdout.trim();
          };
          try {
            const repository = join(
              git('rev-parse', '--path-format=absolute', '--git-common-dir'),
              '..',
            );
            if (dirname(repository) !== root) throw Error('invalid repository');
            if (git(...cleanupStatus())) {
              keep('uncommitted changes');
              continue;
            }
            const expected = worktreeIdentity(
              git('worktree', 'list', '--porcelain'),
              repository,
              path,
            );
            if (expected === 'missing') throw Error('invalid head');
            const report = host.containers
              ? publication(
                  home,
                  repository,
                  expected,
                  reportedHead(host.git(path, ['rev-parse', 'HEAD'])),
                )
              : undefined;
            if (!report && git('rev-parse', 'HEAD') !== expected.head)
              throw Error('invalid head');
            candidates.push({
              key,
              kind: 'worktree',
              print: JSON.stringify(
                report
                  ? [
                      repository,
                      expected,
                      { guestReportedHead: report.guestReportedHead },
                    ]
                  : [repository, expected],
              ),
              remove() {
                if (
                  owners().held(path) ||
                  (!report && git('rev-parse', 'HEAD') !== expected.head)
                )
                  throw Error('now owned or changed');
                const proof = report
                  ? publication(
                      home,
                      repository,
                      expected,
                      report.guestReportedHead,
                    )
                  : undefined;
                if (
                  host.remove({ path, repository, expected, ...proof }) ===
                  'dirty'
                )
                  throw Error(
                    report
                      ? 'worktree changed or not confirmed upstream'
                      : 'worktree became dirty',
                  );
              },
            });
          } catch (error) {
            keep(
              error instanceof Error &&
                error.message === 'container recovery quarantined'
                ? error.message
                : 'git could not inspect the worktree',
            );
            continue;
          }
        }
        // Retained worktrees already reported their archive listing.
        if (!item.clones) out('listed ' + key + ' for removal');
      }
      all.push(...candidates);
    } catch {
      out(
        'kept folders on ' + name + ': runner or records unavailable',
        'runner or records unavailable',
      );
    }
  }
  for (const candidate of all)
    for (const { repository, commits } of candidate.clones ?? [])
      for (const oid of commits) proof?.check(repository, oid);
  proof?.resolve();
  return all.filter((candidate) => {
    if (
      candidate.clones?.some(({ repository, commits }) =>
        commits.some((oid) => !proof?.check(repository, oid)),
      )
    ) {
      const reason = proof
        ? 'checkout commit unpublished or unconfirmed'
        : 'checkout proof unavailable';
      out('kept ' + candidate.key + ': ' + reason, reason);
      return false;
    }
    if (candidate.clones) out('listed ' + candidate.key + ' for removal');
    return true;
  });
}
