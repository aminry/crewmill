// The installation owns the records and retention policy. A runner reports
// observations only. Its paths are never opened on the installation.
import { basename, dirname, join } from 'node:path';
import { hostOf } from './runtime/runtime.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { sshHost, sshCall, type Call } from './runtime/standalone/ssh.ts';
import type { SessionStore } from './runtime/standalone/store.ts';
import type { WorkspaceStore } from './runtime/standalone/workspaces.ts';
import { UNCHANGED_MS } from './sweep.ts';

export function remoteCandidates(
  home: string,
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  now: Date,
  out: (line: string) => void,
  connect?: (name: string) => Call,
) {
  const candidates: { key: string; print: string; remove: () => void }[] = [];
  for (const config of readInstallationSettings(home).hosts) {
    const { name } = config;
    try {
      const host = sshHost(
        name,
        sessions,
        connect?.(name) ?? sshCall(home, config),
      );
      const folders = host.scratchEntries();
      function owners() {
        const records = workspaces.list().filter((one) => hostOf(one) === name);
        const live = sessions
          .ids()
          .map((id) => sessions.read(id))
          .filter(
            (one) =>
              hostOf(one) === name &&
              (one.status !== 'archived' ||
                sessions.activeTurn(one) !== undefined),
          );
        return (path: string) =>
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
          );
      }
      const owned = owners();
      const root = join(host.scratch!, '..', 'checkouts');
      for (const item of [
        ...folders.scratch,
        ...folders.worktrees.map((path) => ({
          path,
          newest: undefined,
          keep: undefined,
        })),
      ]) {
        const { path } = item;
        const key = JSON.stringify([name, path]);
        const keep = (reason: string) => out('kept ' + key + ': ' + reason);
        if (owned(path)) {
          keep('named by a workspace or session');
          continue;
        }
        if (item.newest !== undefined) {
          if (item.keep !== undefined) {
            keep(JSON.stringify(item.keep));
            continue;
          }
          if (item.newest >= now.getTime() - UNCHANGED_MS) {
            keep('changed in the last 24 h');
            continue;
          }
          candidates.push({
            key,
            print: String(item.newest),
            remove() {
              if (owners()(path)) throw Error('now owned');
              host.remove({ path, newest: item.newest });
            },
          });
        } else {
          const git = (...args: string[]) => {
            const answer = host.git(path, args);
            if (answer.code !== 0) throw Error('git unavailable');
            return answer.stdout.trim();
          };
          try {
            const repository = join(
              git('rev-parse', '--path-format=absolute', '--git-common-dir'),
              '..',
            );
            if (dirname(repository) !== root) throw Error('invalid repository');
            if (git('status', '--porcelain=v1', '--untracked-files=all')) {
              keep('uncommitted changes');
              continue;
            }
            const head = git('rev-parse', 'HEAD');
            if (!/^[0-9a-f]{40,64}$/.test(head)) throw Error('invalid head');
            candidates.push({
              key,
              print: JSON.stringify([repository, head]),
              remove() {
                if (owners()(path) || git('rev-parse', 'HEAD') !== head)
                  throw Error('now owned or changed');
                host.remove({ path, repository });
              },
            });
          } catch {
            keep('git could not inspect the worktree');
          }
        }
        out('listed ' + key + ' for removal');
      }
    } catch {
      out('kept folders on ' + name + ': runner or records unavailable');
    }
  }
  return candidates;
}
