import { relayBusy } from '../../relay/in-flight.ts';
import {
  hostOf,
  LOCAL_HOST,
  type AgentRuntime,
  type BuilderContact,
} from '../runtime.ts';
import { listedHost, readInstallationSettings } from '../settings.ts';
import { BUILDER_RESUME_WAIT_MS } from './remote-limits.ts';
import type { StandaloneRuntimeOptions } from './runtime.ts';
import { RunnerOffline, sshCall, sshHost } from './ssh.ts';
import type { SessionRecord, SessionStore } from './store.ts';
import type { WorkspaceStore } from './workspaces.ts';

type Options = Pick<StandaloneRuntimeOptions, 'home' | 'remoteCall'> & {
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  now: () => Date;
  env: NodeJS.ProcessEnv;
  statusOf: (record: SessionRecord) => string;
};

export function builderRelease(
  options: Options,
): Required<Pick<AgentRuntime, 'checkBuilder' | 'releaseBuilder'>> {
  const { home, env, sessions, workspaces, now, statusOf } = options;

  function probe(record: SessionRecord) {
    const name = hostOf(record);
    const config = listedHost(readInstallationSettings(home), name);
    if (!config) return 'removed';
    const call = options.remoteCall?.(config) ?? sshCall(home, config, env);
    try {
      const reply = call({ version: 1, op: 'work', session: record.id });
      if (
        !reply ||
        typeof reply !== 'object' ||
        !('work' in reply) ||
        reply.work !== null
      )
        return 'busy';
    } catch (error) {
      if (error instanceof RunnerOffline) return 'offline';
      throw error;
    }
    const contact: BuilderContact = {
      at: now().toISOString(),
      turns: record.turns,
    };
    try {
      const status = sshHost(name, sessions, call).git(record.cwd, [
        'status',
        '--porcelain=v2',
        '--branch',
        '--untracked-files=normal',
      ]);
      if (status.code) return contact;
      const lines = status.stdout.split('\n');
      const head = lines
        .find((line) => line.startsWith('# branch.oid '))
        ?.slice(13);
      const branch = lines
        .find((line) => line.startsWith('# branch.head '))
        ?.slice(14);
      if (
        head &&
        /^[0-9a-f]{40}$/.test(head) &&
        branch &&
        /^[a-zA-Z0-9][\w./-]{0,199}$/.test(branch) &&
        !branch.includes('..')
      ) {
        contact.branch = branch;
        contact.head = head;
        contact.dirty = lines.some((line) => line && !line.startsWith('# '));
      }
    } catch {
      // A work reply proves contact even when git cannot read the checkout.
    }
    return contact;
  }

  function idle(record: SessionRecord) {
    return (
      hostOf(record) !== LOCAL_HOST &&
      record.labels.team &&
      !record.labels.review &&
      statusOf(record) === 'idle' &&
      !relayBusy(home, record.id)
    );
  }

  return {
    checkBuilder(id, task, notify) {
      const before = sessions.read(id);
      if (!idle(before)) return;
      const result = probe(before);
      // A checkout sample belongs only to the turn that left it idle.
      const previous =
        before.contact?.turns === before.turns ? before.contact : undefined;
      sessions.update(id, (record) => {
        if (!idle(record) || record.turns !== before.turns) return record;
        const at = now().toISOString();
        if (typeof result === 'object') return { ...record, contact: result };
        if (result === 'busy')
          return { ...record, contact: { at, turns: record.turns } };
        const contact = {
          ...previous,
          turns: record.turns,
          missingSince: previous?.missingSince ?? previous?.at ?? at,
        };
        if (
          result === 'removed' ||
          Date.parse(at) - Date.parse(contact.missingSince) >=
            BUILDER_RESUME_WAIT_MS
        ) {
          contact.unreachable = true;
          if (!contact.notified)
            contact.notified = notify(
              `Idle builder ${id} on issue #${task} held by unreachable host ${hostOf(record)}. Last contact ${contact.at ?? record.lastTurn?.endedAt ?? 'unknown'}. To release: crewmill release-builder ${id} --reason "<reason>"`,
            );
        }
        return { ...record, contact };
      });
    },
    releaseBuilder(id, reason, acceptLoss, upstream, report) {
      if (!reason.trim()) throw Error('a release needs a reason');
      const before = sessions.read(id);
      if (
        !idle(before) ||
        !before.contact?.unreachable ||
        before.contact.turns !== before.turns
      )
        throw Error('no unreachable idle builder');
      let branch = before.contact.branch;
      if (!branch && before.workspaceId) {
        const workspace = workspaces.read(before.workspaceId);
        if (
          hostOf(workspace) !== hostOf(before) ||
          workspace.cwd !== before.cwd
        )
          throw Error('workspace changed');
        branch = workspace.branch;
      }
      const head = branch ? upstream(branch) : undefined;
      const clean =
        !!head &&
        branch === before.contact.branch &&
        head === before.contact.head &&
        before.contact.dirty === false;
      report(
        `Host ${hostOf(before)}, kept workspace ${before.cwd}, pushed branch ${branch ?? 'unknown'} at ${head ?? 'unknown'}, last local head ${before.contact.head ?? 'unknown'}, changes ${before.contact.dirty === undefined ? 'unknown' : before.contact.dirty ? 'yes' : 'no'}, unpushed work ${clean ? 'no' : 'possible or unknown'}`,
      );
      // Recheck the runner after the upstream lookup. Under the session lock,
      // a supervisor cannot claim an inbox message between this check and archive.
      const answer = probe(before);
      if (answer !== 'offline' && answer !== 'removed')
        throw Error('the runner answered');
      if (!clean && !acceptLoss)
        throw Error('use --accept-loss to accept possible loss of work');
      const next = sessions.update(id, (record) => {
        if (
          !idle(record) ||
          record.turns !== before.turns ||
          !record.contact?.unreachable ||
          record.updatedAt !== before.updatedAt
        )
          throw Error('session changed, check it again');

        const at = now().toISOString();
        return {
          ...record,
          status: 'archived',
          archivedAt: at,
          keepWorkspace: true,
          workspaceKept: {
            path: record.cwd,
            reason: 'released on unreachable runner ' + hostOf(record),
          },
          released: {
            at,
            reason,
            acceptedLoss: acceptLoss,
            ...(head ? { branch, head } : {}),
          },
        };
      });
      sessions.log(id, `released by lead: ${reason}; kept ${next.cwd}`);
    },
  };
}
