// The standalone implementation of AgentRuntime (docs/plans/easy-setup-and-runtimes.md,
// section "The standalone runtime"). It runs provider CLIs directly: this
// side writes session records, workspaces and inbox messages in the
// installation home, and the supervisor (supervisor.ts, the `agents` launchd
// agent) runs the turns. Claude Code is its first adapter.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Runner } from '../../runner.ts';
import {
  RuntimeError,
  type AgentRuntime,
  type Delivery,
  type ListScope,
  type LogMessage,
  type LogsOptions,
  type ProviderInfo,
  type RuntimeSession,
  type SendBehavior,
  type SessionDetail,
  type SessionLogs,
  type SessionSpec,
  type StartedSession,
} from '../runtime.ts';
import { sessionsIn, settleArchivedWorkspace } from './archive.ts';
import {
  claudeAdapter,
  readClaudeOutput,
  type ProviderAdapter,
} from './claude.ts';
import { createSessionStore, SESSION_ID, type SessionRecord } from './store.ts';
import { createWorkspaceStore } from './workspaces.ts';

/** The providers the factory routes to that this runtime has no adapter for yet. */
const NO_ADAPTER_YET = ['codex', 'antigravity', 'gemini'];

const LABEL_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BEHAVIORS: readonly SendBehavior[] = ['queue', 'steer', 'interrupt'];

export interface StandaloneRuntimeOptions {
  /** The installation home that holds `sessions/`, `workspaces/` and `worktrees/`. */
  home: string;
  run: Runner;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  adapters?: Record<string, ProviderAdapter>;
}

const refuse = (message: string): never => {
  throw new RuntimeError(message, { reason: 'invalid-shape' });
};

function singleLine(value: string, what: string): string {
  if (/[\n\r\0]/.test(value)) refuse(`${what} must be one line`);
  return value;
}

/**
 * A session's status in the names the factory reads (RuntimeSession.status):
 * `running` while a turn runs or a message waits for one, `error` once a turn
 * failed or turns are held until `resume`, `closed` once archived, and `idle`
 * between turns with nothing waiting. The record keeps the runtime's own.
 */
export function factoryStatus(
  record: SessionRecord,
  waiting: boolean,
): 'running' | 'idle' | 'error' | 'closed' {
  if (record.status === 'archived') return 'closed';
  if (record.turn) return 'running';
  if (record.held) return 'error';
  if (waiting) return 'running';
  return record.status === 'failed' ? 'error' : 'idle';
}

const providerName = (record: SessionRecord) =>
  record.entry.model === undefined
    ? record.entry.provider
    : `${record.entry.provider}/${record.entry.model}`;

function sessionView(
  record: SessionRecord,
  status: RuntimeSession['status'],
): RuntimeSession {
  return {
    id: record.id,
    ...(record.title ? { name: record.title } : {}),
    provider: providerName(record),
    status,
    cwd: record.cwd,
    workspaceId: record.workspaceId ?? null,
    labels: { ...record.labels },
    createdAt: record.createdAt,
    updatedAt: record.lastActivityAt,
    archivedAt: record.archivedAt ?? null,
  };
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export function createStandaloneRuntime(
  options: StandaloneRuntimeOptions,
): AgentRuntime {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const sessions = createSessionStore({ home: options.home, env, now });
  const workspaces = createWorkspaceStore({
    home: options.home,
    run: options.run,
    env,
    now,
  });
  const adapters = options.adapters ?? { claude: claudeAdapter };

  const session = (id: string): SessionRecord => {
    if (!SESSION_ID.test(id) || !sessions.exists(id))
      refuse(`no standalone session ${JSON.stringify(id)}`);
    return sessions.read(id);
  };

  const statusOf = (record: SessionRecord) => {
    let waiting: boolean;
    try {
      waiting = sessions.waiting(record.id);
    } catch {
      // An inbox it cannot read holds work all the same.
      waiting = true;
    }
    return factoryStatus(record, waiting);
  };

  const live = (id: string): SessionRecord => {
    const record = session(id);
    if (record.status === 'archived') refuse(`session ${id} is archived`);
    return record;
  };

  const placeWorkspace = (
    workspace: string,
  ): { cwd: string; workspaceId?: string } => {
    if (/^ws-[0-9a-f]{12}$/.test(workspace)) {
      const record = workspaces.read(workspace);
      if (record.archivedAt) refuse(`workspace ${workspace} is archived`);
      return { cwd: record.cwd, workspaceId: record.id };
    }
    if (!isAbsolute(workspace))
      refuse('a session needs a standalone workspace ID or an absolute folder');
    if (!existsSync(workspace) || !statSync(workspace).isDirectory())
      refuse(`${workspace} is not a folder`);
    // The real path, as workspace folders are kept, so a session in one is found by its folder.
    return { cwd: realpathSync(workspace) };
  };

  return {
    kind: 'standalone',

    providers(): ProviderInfo[] {
      return [
        ...Object.values(adapters).map((adapter): ProviderInfo => {
          const availability = adapter.available(options.run);
          return {
            provider: adapter.provider,
            available: availability.available,
            ...(availability.reason ? { reason: availability.reason } : {}),
          };
        }),
        ...NO_ADAPTER_YET.filter((provider) => !adapters[provider]).map(
          (provider): ProviderInfo => ({
            provider,
            available: false,
            reason: `the standalone runtime has no ${provider} adapter yet`,
          }),
        ),
      ];
    },

    start(spec: SessionSpec): StartedSession {
      const adapter = adapters[spec.entry.provider];
      if (!adapter)
        throw new RuntimeError(
          `the standalone runtime has no ${spec.entry.provider} adapter yet`,
          { reason: 'not-implemented' },
        );
      const refusal = adapter.entryRefusal(spec.entry);
      if (refusal) refuse(refusal);
      if (!spec.role) refuse('a session needs a role');
      if (!spec.prompt.trim()) refuse('a session needs a first prompt');
      const labels: Record<string, string> = {};
      for (const [key, value] of Object.entries(spec.labels ?? {})) {
        if (!LABEL_KEY.test(key))
          refuse(`invalid label ${JSON.stringify(key)}`);
        labels[key] = singleLine(value, `label ${key}`);
      }
      const sessionEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(spec.env ?? {})) {
        if (value === undefined) continue;
        if (!ENV_NAME.test(name))
          refuse(`invalid environment variable ${JSON.stringify(name)}`);
        sessionEnv[name] = value;
      }
      const place = placeWorkspace(spec.workspace);
      const at = now().toISOString();
      const record: SessionRecord = {
        version: 1,
        id: randomUUID(),
        role: singleLine(spec.role, 'role'),
        ...(spec.title ? { title: singleLine(spec.title, 'title') } : {}),
        labels,
        entry: { ...spec.entry },
        cwd: place.cwd,
        ...(place.workspaceId ? { workspaceId: place.workspaceId } : {}),
        env: sessionEnv,
        provider: { sessionId: randomUUID(), started: false },
        status: 'starting',
        costUsd: 0,
        turns: 0,
        createdAt: at,
        updatedAt: at,
        lastActivityAt: at,
      };
      sessions.create(record);
      sessions.enqueue(record.id, spec.prompt, 'queue');
      sessions.log(
        record.id,
        `started: role ${record.role}, ${providerName(record)}, in ${record.cwd}`,
      );
      return {
        id: record.id,
        ...(place.workspaceId ? { workspaceId: place.workspaceId } : {}),
      };
    },

    list(scope: ListScope = {}): RuntimeSession[] {
      let label: [string, string] | undefined;
      if (scope.label !== undefined) {
        const at = scope.label.indexOf('=');
        if (at < 1) refuse(`a label filter is key=value: ${scope.label}`);
        label = [scope.label.slice(0, at), scope.label.slice(at + 1)];
      }
      return sessions.ids().flatMap((id) => {
        let record: SessionRecord;
        try {
          record = sessions.read(id);
        } catch {
          return [];
        }
        if (record.status === 'archived' && !scope.includeArchived) return [];
        if (label && record.labels[label[0]] !== label[1]) return [];
        return [sessionView(record, statusOf(record))];
      });
    },

    send(id: string, message: string, behavior?: SendBehavior): Delivery {
      // Omitted, a message waits for the running turn to end.
      behavior ??= 'queue';
      if (!BEHAVIORS.includes(behavior))
        refuse(`unknown send behavior ${JSON.stringify(behavior)}`);
      if (!message.trim()) refuse('a message needs text');
      let record: SessionRecord;
      try {
        record = live(id);
      } catch (error) {
        return { delivered: false, error: (error as Error).message };
      }
      sessions.enqueue(record.id, message, behavior);
      return { delivered: true };
    },

    inspect(id: string): SessionDetail {
      const record = session(id);
      return {
        id: record.id,
        ...(record.title ? { name: record.title } : {}),
        status: statusOf(record),
        ...(record.entry.mode ? { mode: record.entry.mode } : {}),
        ...(record.entry.model ? { model: record.entry.model } : {}),
        ...(record.entry.thinking ? { thinking: record.entry.thinking } : {}),
        cost: record.costUsd,
        cwd: record.cwd,
        archived: record.status === 'archived',
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    },

    logs(id: string, tail: number, logOptions: LogsOptions = {}): SessionLogs {
      if (!Number.isInteger(tail) || tail < 0)
        refuse('invalid tail count for logs');
      if (logOptions.filter !== undefined && logOptions.filter !== 'text')
        refuse('invalid filter for logs');
      const record = session(id);
      const messages: LogMessage[] = [];
      for (const n of sessions.turnNumbers(record.id)) {
        for (const message of sessions.turnMessages(record.id, n))
          messages.push({
            id: message.id,
            type: 'user_message',
            text: message.text,
          });
        const reading = (
          adapters[record.entry.provider]?.readOutput ?? readClaudeOutput
        )(readText(join(sessions.turnPath(record.id, n), 'output.jsonl')));
        reading.texts.forEach((text, index) =>
          messages.push({
            id: `${n}-${index}`,
            type: 'assistant_message',
            text,
          }),
        );
      }
      const kept = tail === 0 ? [] : messages.slice(-tail);
      return {
        sessionId: record.id,
        messages: kept,
        raw: JSON.stringify(kept),
      };
    },

    archive(
      id: string,
      archiveOptions: { force?: boolean; keepWorkspace?: boolean } = {},
    ): void {
      const record = session(id);
      if (record.status !== 'archived') {
        if (record.turn) {
          if (!archiveOptions.force)
            refuse(
              `session ${id} is running turn ${record.turn.n}; archive it with force to stop the turn`,
            );
        }
      }
      // The supervisor stops a running turn of an archived session, so the
      // turn's CLI is checked and its tools tracked in one place. Archiving
      // again without keepWorkspace settles a workspace an earlier archive kept.
      const at = now().toISOString();
      sessions.update(id, (current) => {
        const next: SessionRecord = {
          ...current,
          status: 'archived',
          archivedAt: current.archivedAt ?? at,
        };
        if (archiveOptions.keepWorkspace) next.keepWorkspace = true;
        else delete next.keepWorkspace;
        return next;
      });
      if (record.status !== 'archived')
        sessions.log(
          id,
          `${record.turn ? 'archived; its turn is stopping' : 'archived'}${archiveOptions.keepWorkspace ? '; its workspace stays' : ''}`,
        );
      // With a turn still stopping, the supervisor settles the workspace when it ends.
      settleArchivedWorkspace(sessions, workspaces, id);
    },

    resume(id: string, prompt?: string): void {
      const record = live(id);
      if (prompt !== undefined && !prompt.trim())
        refuse('a resume prompt needs text');
      if (prompt !== undefined) sessions.enqueue(record.id, prompt, 'queue');
      else if (!record.turn && !sessions.inbox(record.id).length)
        sessions.enqueue(record.id, 'Continue where you left off.', 'queue');
      if (record.status === 'failed' || record.held)
        sessions.update(id, (current) => {
          const next: SessionRecord = {
            ...current,
            status: current.turn ? 'running' : 'idle',
          };
          delete next.reason;
          delete next.held;
          return next;
        });
      sessions.log(id, 'resumed');
    },

    workspace: {
      create(spec) {
        return workspaces.view(workspaces.create(spec));
      },
      list() {
        return workspaces.list().map(workspaces.view);
      },
      archive(id: string) {
        const user = sessionsIn(sessions, workspaces.read(id))[0]?.id;
        if (user)
          refuse(
            `workspace ${id} is used by session ${user}; archive the session instead`,
          );
        const outcome = workspaces.archive(id);
        if (outcome.reason)
          throw new RuntimeError(`workspace ${id} kept: ${outcome.reason}`, {
            reason: 'workspace-dirty',
          });
      },
    },

    usage() {
      throw new RuntimeError(
        'the standalone runtime does not read provider usage yet',
        { reason: 'not-implemented' },
      );
    },

    projects() {
      return [];
    },

    schedules() {
      return [];
    },
  };
}
