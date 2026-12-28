import { cleanupGit } from '../../worktree-evidence.ts';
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
import { RunnerCallFailed, RunnerOffline, sshCall, sshHost } from './ssh.ts';
import type { SessionRecord, SessionStore } from './store.ts';
import type { WorkspaceStore } from './workspaces.ts';

const failures = {
  removed: 'runner removed from settings',
  master: 'no SSH master connection',
  connection: 'SSH connection failed (exit 255)',
  timeout: 'runner call timed out',
  daemon: 'SSH answered but the runner daemon is unavailable',
};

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

  function probe(
    record: SessionRecord,
    sampleCheckout = true,
  ): BuilderContact | 'answered' | keyof typeof failures {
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
        return 'answered';
    } catch (error) {
      if (error instanceof RunnerOffline || error instanceof RunnerCallFailed)
        return error.causeKind;
      throw error;
    }
    if (!sampleCheckout) return 'answered';
    const contact: BuilderContact = {
      at: now().toISOString(),
      turns: record.turns,
    };
    try {
      const status = sshHost(name, sessions, call).git(record.cwd, [
        ...cleanupGit,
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

  function disconnected(failure: BuilderContact['failure']) {
    return failure === 'master' || failure === 'connection';
  }

  function eligible(contact: BuilderContact) {
    return (
      contact.failure === 'removed' ||
      (disconnected(contact.failure) &&
        !!contact.missingSince &&
        now().getTime() - Date.parse(contact.missingSince) >=
          BUILDER_RESUME_WAIT_MS)
    );
  }

  // Keep the checkout sample but start a new wait and delivery whenever
  // calls over an intact connection give way to a transport outage or vice versa.
  function failureSample(
    record: SessionRecord,
    result: keyof typeof failures,
  ): BuilderContact {
    const previous =
      record.contact?.turns === record.turns ? record.contact : undefined;
    const at = now().toISOString();
    const previousCall =
      previous?.failure === 'daemon' || previous?.failure === 'timeout';
    const call = result === 'daemon' || result === 'timeout';
    const sameOutage = previousCall === call;
    const contact: BuilderContact = {
      ...previous,
      turns: record.turns,
      failure: result,
      notified: sameOutage ? previous?.notified : undefined,
      unreachable: undefined,
      missingSince: undefined,
      callFailedSince: undefined,
    };
    if (call)
      contact.callFailedSince = previousCall
        ? (previous?.callFailedSince ?? at)
        : at;
    if (disconnected(result)) {
      // Only a successful sample immediately preceding the disconnect can
      // supply a last-contact time. An earlier failed call cannot.
      const start = previous?.failure ? at : (previous?.at ?? at);
      contact.missingSince = disconnected(previous?.failure)
        ? (previous?.missingSince ?? start)
        : start;
    }
    if (eligible(contact)) contact.unreachable = true;
    return contact;
  }

  return {
    checkBuilder(id, task, notify) {
      const before = sessions.read(id);
      if (!idle(before)) return;
      const result = probe(before);
      sessions.update(id, (record) => {
        // A slower sample must not replace a newer checkout or repeat a delivery.
        if (
          !idle(record) ||
          record.turns !== before.turns ||
          record.updatedAt !== before.updatedAt ||
          record.contact?.notified !== before.contact?.notified
        )
          return record;
        const at = now().toISOString();
        if (typeof result === 'object') return { ...record, contact: result };
        if (result === 'answered')
          return { ...record, contact: { at, turns: record.turns } };
        const contact = failureSample(record, result);
        const stalled =
          contact.callFailedSince &&
          Date.parse(at) - Date.parse(contact.callFailedSince) >=
            BUILDER_RESUME_WAIT_MS;
        if (!contact.notified && (contact.unreachable || stalled)) {
          const action = contact.unreachable
            ? `To release: crewmill release-builder ${id} --reason "<reason>"`
            : 'Check the runner daemon and connection. Release is blocked.';
          contact.notified = notify(
            `Idle builder ${id} on issue #${task} on host ${hostOf(record)} (${failures[result]}). Last contact ${contact.at ?? record.lastTurn?.endedAt ?? 'unknown'}. ${action}`,
          );
        }
        return { ...record, contact };
      });
    },
    releaseBuilder(id, reason, acceptLoss, base, upstream, report) {
      if (!reason.trim()) throw Error('a release needs a reason');
      const before = sessions.read(id);
      if (
        !idle(before) ||
        !before.contact ||
        before.contact.turns !== before.turns
      )
        throw Error('no unreachable idle builder');
      const failure = before.contact.failure;
      if (failure === 'daemon' || failure === 'timeout') {
        report('Last check: ' + failures[failure]);
        throw Error(failures[failure]);
      }
      if (!before.contact.unreachable || !eligible(before.contact))
        throw Error('no unreachable idle builder');
      let branch: string | undefined;
      if (before.workspaceId) {
        const workspace = workspaces.read(before.workspaceId);
        if (
          hostOf(workspace) !== hostOf(before) ||
          workspace.cwd !== before.cwd
        )
          throw Error('workspace changed');
        // Only the installation can identify the task branch. The runner
        // may have checked out a different ref since its workspace was made.
        if (!workspace.archivedAt && workspace.branch !== base)
          branch = workspace.branch;
      }
      const head = branch ? upstream(branch) : undefined;
      const changes =
        before.contact.dirty === undefined
          ? 'unknown'
          : before.contact.dirty
            ? 'yes'
            : 'no';
      const clean =
        !!head &&
        branch === before.contact.branch &&
        head === before.contact.head &&
        before.contact.dirty === false;
      report(
        `Host ${hostOf(before)} (${before.contact.failure ? failures[before.contact.failure] : 'unknown'}), workspace ${before.cwd}, pushed branch ${branch ?? 'unknown'} at ${head ?? 'unknown'}, last local branch ${before.contact.branch ?? 'unknown'} at ${before.contact.head ?? 'unknown'}, changes ${changes}, unpushed work ${clean ? 'no' : 'possible or unknown'}`,
      );
      // Recheck after the upstream lookup. A new turn or inbox claim
      // during the call prevents the archive under the session lock below.
      const answer = probe(before, false);
      if (typeof answer === 'object' || answer === 'answered') {
        sessions.update(id, (record) =>
          record.updatedAt === before.updatedAt && idle(record)
            ? {
                ...record,
                contact: { turns: record.turns, at: now().toISOString() },
              }
            : record,
        );
        throw Error('the runner answered');
      }
      report('Final check: ' + failures[answer]);
      if (answer === 'daemon' || answer === 'timeout') {
        // A release attempt can itself be the first evidence SSH returned.
        sessions.update(id, (record) =>
          record.updatedAt === before.updatedAt && idle(record)
            ? { ...record, contact: failureSample(record, answer) }
            : record,
        );
        throw Error(failures[answer]);
      }
      if (!clean && !acceptLoss)
        throw Error('use --accept-loss to accept possible loss of work');
      const next = sessions.update(id, (record) => {
        if (
          !idle(record) ||
          record.turns !== before.turns ||
          !record.contact?.unreachable ||
          !eligible(record.contact) ||
          record.contact.failure !== before.contact?.failure ||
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
