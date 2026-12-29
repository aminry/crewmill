// The standalone implementation of AgentRuntime (docs/plans/easy-setup-and-runtimes.md,
// section "The standalone runtime"). It runs provider CLIs directly: this
// side writes session records, workspaces and inbox messages in the
// installation home, and the supervisor (supervisor.ts, the `agents` launchd
// agent) runs the turns, with one adapter per provider CLI (adapters.ts).
import { builderRelease } from './builder-release.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { lockHolder } from '../../lock.ts';
import type { Runner } from '../../runner.ts';
import {
  REVIEW_FOLDER,
  hostOf,
  LOCAL_HOST,
  RuntimeError,
  type AgentRuntime,
  type DescribedOperation,
  type Delivery,
  type NewLocalWorkspace,
  type ListScope,
  type LogMessage,
  type LogsOptions,
  type HostPaths,
  LOCAL_PATHS,
  type ProviderInfo,
  type RuntimeSession,
  type SendBehavior,
  type SessionDetail,
  type SessionLogs,
  type SessionSpec,
  type StartedSession,
} from '../runtime.ts';
import {
  INSTALLATION_SETTINGS_FILE,
  listedHost,
  readInstallationSettings,
  type RemoteHost,
} from '../settings.ts';
import { settleArchivedWorkspace, workspaceUsers } from './archive.ts';
import type { ProviderAdapter } from './adapter.ts';
import { STANDALONE_ADAPTERS } from './adapters.ts';
import { readClaudeOutput } from './claude.ts';
import { readRolesFile, roleConfig } from './roles.ts';
import { sharedFilesRefusal } from './shared-files.ts';
import { BUILDER_RESUME_WAIT_MS } from './remote-limits.ts';
import { terminateRequests, relayBusy } from '../../relay/in-flight.ts';
import { RunnerOffline, sshCall, sshHost, type Call } from './ssh.ts';
import { createSessionStore, SESSION_ID, type SessionRecord } from './store.ts';
import { quotaReadings } from './usage.ts';
import { createWorkspaceStore } from './workspaces.ts';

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
  /** How `paths` reaches a host's runner; omitted, over SSH (ssh.ts). */
  remoteCall?: (host: RemoteHost) => Call;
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
 * `running` while a turn runs or a message waits for one (in the inbox, or
 * claimed for a turn not yet recorded), `error` once a turn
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
    cost: record.costUsd,
    ...(record.contact?.unreachable &&
    status === 'idle' &&
    record.contact.turns === record.turns
      ? { unreachable: true }
      : {}),
    ...(record.released ? { released: record.released } : {}),
    status,
    cwd: record.cwd,
    workspaceId: record.workspaceId ?? null,
    labels: { ...record.labels },
    createdAt: record.createdAt,
    updatedAt: record.lastActivityAt,
    archivedAt: record.archivedAt ?? null,
    ...(record.held
      ? { held: record.held, heldAt: record.lastTurn?.endedAt }
      : {}),
    ...(record.host ? { host: record.host } : {}),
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
  function reviewHost(name: string) {
    const config = listedHost(readInstallationSettings(options.home), name);
    if (!config) return undefined;
    return sshHost(
      name,
      sessions,
      options.remoteCall?.(config) ?? sshCall(options.home, config, env),
    );
  }
  const workspaces = createWorkspaceStore({
    home: options.home,
    run: options.run,
    remote: reviewHost,
    env,
    now,
  });
  const adapters = options.adapters ?? STANDALONE_ADAPTERS;

  const session = (id: string): SessionRecord => {
    if (!SESSION_ID.test(id))
      refuse(`no standalone session ${JSON.stringify(id)}`);
    if (!sessions.exists(id)) {
      // A record the store does not hold is gone (the sweep removes old
      // ones), which a reader may act on; one it cannot read is not.
      if (sessions.gone(id))
        throw new RuntimeError(`no standalone session ${JSON.stringify(id)}`, {
          reason: 'not-found',
        });
      refuse(`standalone session ${JSON.stringify(id)} cannot be read`);
    }
    return sessions.read(id);
  };

  const statusOf = (record: SessionRecord) => {
    let waiting: boolean;
    try {
      waiting = sessions.pending(record);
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
    workspace: string | NewLocalWorkspace,
    target: string,
  ): { cwd: string; workspaceId?: string } => {
    if (typeof workspace !== 'string') {
      // A new local workspace on the folder, opened with the session.
      const record = workspaces.create({
        isolation: 'local',
        path: workspace.folder,
      });
      return { cwd: record.cwd, workspaceId: record.id };
    }
    if (/^ws-[0-9a-f]{12}$/.test(workspace)) {
      const record = workspaces.read(workspace);
      if (hostOf(record) !== target)
        refuse('workspace belongs to another host');
      if (record.archivedAt) refuse(`workspace ${workspace} is archived`);
      return { cwd: record.cwd, workspaceId: record.id };
    }
    if (!isAbsolute(workspace))
      refuse('a session needs a standalone workspace ID or an absolute folder');
    if (target !== LOCAL_HOST) return { cwd: workspace };
    if (!existsSync(workspace) || !statSync(workspace).isDirectory())
      refuse(`${workspace} is not a folder`);
    // The real path, as workspace folders are kept, so a session in one is found by its folder.
    return { cwd: realpathSync(workspace) };
  };

  /**
   * Check placement before touching a folder. A runner can add a linked
   * worktree or create a private review folder at first launch.
   */
  const checkHost = (
    spec: { host?: string; isolation?: string; path?: string },
    what: 'sessions' | 'workspaces',
  ) => {
    const host = hostOf(spec);
    if (host === LOCAL_HOST) return;
    let listed: boolean;
    try {
      listed = !!listedHost(readInstallationSettings(options.home), host);
    } catch (error) {
      return refuse(`host ${host}: ${(error as Error).message}`);
    }
    if (!listed)
      refuse(
        `no host ${JSON.stringify(host)} is listed in ${INSTALLATION_SETTINGS_FILE}`,
      );
    if (
      what === 'sessions' ||
      spec.isolation === 'worktree' ||
      (spec.isolation === 'local' &&
        workspaces
          .list()
          .some(
            (one) =>
              hostOf(one) === host &&
              one.isolation === 'worktree' &&
              one.cwd === spec.path,
          )) ||
      (spec.isolation === 'local' &&
        REVIEW_FOLDER.test(basename(spec.path ?? '')))
    )
      return;
    throw new RuntimeError(
      `the standalone runtime cannot run ${what} on host ${host} yet: it runs them only on this installation's host (${LOCAL_HOST})`,
      { reason: 'not-implemented' },
    );
  };

  /** Everything `start` refuses, checked before it writes anything (a dry run's `describe` too). */
  const checkStart = (spec: SessionSpec) => {
    checkHost(spec, 'sessions');
    const adapter = adapters[spec.entry.provider];
    if (!adapter)
      throw new RuntimeError(
        `the standalone runtime has no ${spec.entry.provider} adapter`,
        { reason: 'not-implemented' },
      );
    const refusal = adapter.entryRefusal(spec.entry);
    if (refusal) refuse(refusal);
    if (!spec.role) refuse('a session needs a role');
    // What the CLI loads is decided by its turns' environment, the session's
    // own variables (`HOME` included) over the runtime's.
    const hostRefusal =
      hostOf(spec) === LOCAL_HOST &&
      adapter.hostRefusal({ ...env, ...spec.env });
    if (hostRefusal) refuse(hostRefusal);
    // A role this CLI cannot give its servers or tools would hold at its first
    // turn; a roles file that does not parse holds every turn, so it is the
    // supervisor's to report.
    let roles: ReturnType<typeof readRolesFile> | undefined;
    try {
      roles = readRolesFile(options.home);
    } catch {
      roles = undefined;
    }
    const roleRefusal =
      roles && adapter.roleRefusal(roleConfig(roles, spec.role));
    if (roleRefusal) refuse(`role ${spec.role}: ${roleRefusal}`);
    if (!spec.prompt.trim()) refuse('a session needs a first prompt');
    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(spec.labels ?? {})) {
      if (!LABEL_KEY.test(key)) refuse(`invalid label ${JSON.stringify(key)}`);
      labels[key] = singleLine(value, `label ${key}`);
    }
    const sessionEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(spec.env ?? {})) {
      if (value === undefined) continue;
      if (!ENV_NAME.test(name))
        refuse(`invalid environment variable ${JSON.stringify(name)}`);
      if (name === 'GEMINI_API_KEY')
        refuse('store the Gemini API key on the turn host');
      sessionEnv[name] = value;
    }
    if (
      spec.waitSeconds !== undefined &&
      (!Number.isInteger(spec.waitSeconds) || spec.waitSeconds <= 0)
    )
      refuse('invalid waitSeconds');
    const filesRefusal = sharedFilesRefusal(spec.files);
    if (filesRefusal) refuse(filesRefusal);
    if (hostOf(spec) !== LOCAL_HOST) {
      if (
        typeof spec.workspace === 'string' &&
        /^ws-[0-9a-f]{12}$/.test(spec.workspace)
      ) {
        const workspace = workspaces.read(spec.workspace);
        if (workspace.archivedAt || hostOf(workspace) !== hostOf(spec))
          refuse('workspace unavailable on this host');
      } else if (
        typeof spec.workspace !== 'string' ||
        !isAbsolute(spec.workspace)
      )
        refuse('remote session requires an absolute runner folder');
    } else if (typeof spec.workspace !== 'string') {
      const { folder } = spec.workspace;
      if (
        !isAbsolute(folder) ||
        !existsSync(folder) ||
        !statSync(folder).isDirectory()
      )
        refuse(`a new local workspace needs an absolute folder: ${folder}`);
    } else if (/^ws-[0-9a-f]{12}$/.test(spec.workspace)) {
      const workspace = workspaces.read(spec.workspace);
      if (hostOf(workspace) !== LOCAL_HOST)
        refuse('workspace belongs to another host');
      if (workspace.archivedAt)
        refuse(`workspace ${spec.workspace} is archived`);
    } else if (!isAbsolute(spec.workspace))
      refuse('a session needs a standalone workspace ID or an absolute folder');
    else if (
      !existsSync(spec.workspace) ||
      !statSync(spec.workspace).isDirectory()
    )
      refuse(`${spec.workspace} is not a folder`);
    return { labels, sessionEnv };
  };

  /** Wait for the session's turns to end; a RuntimeError when they have not by the timeout. */
  const waitFor = (id: string, timeoutSeconds: number) => {
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0)
      refuse('invalid timeout for wait');
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      if (sessions.settled(session(id))) return;
      if (Date.now() >= deadline)
        throw new RuntimeError(
          `session ${id} still has a turn running or waiting after ${timeoutSeconds} s`,
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  };

  const remoteWork: NonNullable<AgentRuntime['remoteWork']> = (id) => {
    const record = session(id);
    const host = hostOf(record);
    if (host === LOCAL_HOST) return 'free';
    // The builder may have started another turn after the recycle listing.
    if (sessions.activeTurn(record) !== undefined) return 'busy';
    try {
      if (relayBusy(options.home, id)) return 'busy';
      const config = listedHost(readInstallationSettings(options.home), host);
      if (!config) return 'offline';
      const call =
        options.remoteCall?.(config) ?? sshCall(options.home, config, env);
      let answer: unknown;
      try {
        answer = call({ version: 1, op: 'work', session: id });
      } catch (error) {
        if (!(error instanceof RunnerOffline)) return 'unread';
        return relayBusy(options.home, id) ? 'busy' : 'offline';
      }
      if (!answer || typeof answer !== 'object' || !('work' in answer))
        return 'unread';
      if (answer.work === null)
        return relayBusy(options.home, id) ? 'busy' : 'free';
      return answer.work === 'unread' ? 'unread' : 'busy';
    } catch {
      return 'unread';
    }
  };
  return {
    kind: 'standalone',
    pendingRequests: () => [],
    denyRequest() {
      refuse('Standalone sessions have no permission dialogs');
    },

    ...builderRelease({
      sessions,
      workspaces,
      statusOf,
      now,
      home: options.home,
      remoteCall: options.remoteCall,
      env,
    }),
    remoteWork,
    reviewHost,
    paths(host: string): HostPaths {
      if (host === LOCAL_HOST) return LOCAL_PATHS;
      let config: RemoteHost | undefined;
      try {
        config = listedHost(readInstallationSettings(options.home), host);
      } catch (error) {
        return refuse(`host ${host}: ${(error as Error).message}`);
      }
      if (!config)
        refuse(
          `no host ${JSON.stringify(host)} is listed in ${INSTALLATION_SETTINGS_FILE}`,
        );
      const call = (
        options.remoteCall ??
        ((one: RemoteHost) => sshCall(options.home, one, env))
      )(config!);
      try {
        return sshHost(host, sessions, call).paths();
      } catch (error) {
        throw new RuntimeError(
          `host ${host}: its runner did not say where its files are: ${(error as Error).message}`,
        );
      }
    },

    providers(): ProviderInfo[] {
      return Object.values(adapters).map((adapter): ProviderInfo => {
        const availability = adapter.available(options.run, env);
        return {
          provider: adapter.provider,
          available: availability.available,
          ...(availability.reason ? { reason: availability.reason } : {}),
        };
      });
    },

    start(spec: SessionSpec): StartedSession {
      const { labels, sessionEnv } = checkStart(spec);
      const place = placeWorkspace(spec.workspace, hostOf(spec));
      const at = now().toISOString();
      const record: SessionRecord = {
        version: 1,
        id: randomUUID(),
        role: singleLine(spec.role, 'role'),
        ...(spec.title ? { title: singleLine(spec.title, 'title') } : {}),
        labels,
        entry: { ...spec.entry },
        cwd: place.cwd,
        ...(hostOf(spec) !== LOCAL_HOST ? { host: hostOf(spec) } : {}),
        ...(place.workspaceId ? { workspaceId: place.workspaceId } : {}),
        env: sessionEnv,
        ...(spec.files?.length
          ? {
              files: spec.files.map(({ path, direction }) => ({
                path,
                direction,
              })),
            }
          : {}),
        ...(spec.interactive ? { interactive: true as const } : {}),
        // A CLI that takes no session ID up front names it in its first turn.
        provider: {
          sessionId: adapters[spec.entry.provider]!.fixesSessionId
            ? randomUUID()
            : '',
          started: false,
        },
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
      if (spec.waitSeconds !== undefined) waitFor(record.id, spec.waitSeconds);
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
        } catch (error) {
          if (scope.requireReadable) throw error;
          return [];
        }
        if (record.status === 'archived' && !scope.includeArchived) return [];
        if (label && record.labels[label[0]] !== label[1]) return [];
        return [sessionView(record, statusOf(record))];
      });
    },

    send(
      id: string,
      message: string,
      behavior: SendBehavior = 'queue',
    ): Delivery {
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
        // Its last activity, as the listing says: a record write (an archive,
        // a hold) is not the session doing anything.
        updatedAt: record.lastActivityAt,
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
        )(
          readText(join(sessions.turnPath(record.id, n), 'output.jsonl')),
          record.entry,
          // Only the texts are read here, so the day, which prices the
          // turn's cost, does not change them.
          now().toISOString().slice(0, 10),
        );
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
      if (record.released) return;
      // Guard task sessions as well as a replacement carrying a team
      // label while its claim is being transferred. The workspace sweeper
      // archives its own bookkeeping records without a builder turn.
      const forceStop =
        archiveOptions.force &&
        sessions.activeTurn(record) !== undefined &&
        hostOf(record) !== LOCAL_HOST &&
        record.status !== 'archived';
      if (
        !forceStop &&
        hostOf(record) !== LOCAL_HOST &&
        record.status !== 'archived' &&
        (record.labels.task || (record.labels.team && !record.labels.review))
      ) {
        const work = remoteWork(id);
        // Only a turn the supervisor already gave up on may leave its runner behind.
        const expired =
          record.held === 'host-unreachable' &&
          record.lastTurn &&
          now().getTime() - Date.parse(record.lastTurn.endedAt) >=
            BUILDER_RESUME_WAIT_MS;
        if (work !== 'free' && !(work === 'offline' && expired))
          refuse(
            'the runner or relay has not confirmed that the builder is free',
          );
      }
      let firstArchive = false;
      let stopping = false;
      // The supervisor stops a running turn of an archived session, so the
      // turn's CLI is checked and its tools tracked in one place. Archiving
      // again without keepWorkspace settles a workspace an earlier archive kept.
      const at = now().toISOString();
      sessions.update(id, (current) => {
        firstArchive = current.status !== 'archived';
        const n = sessions.activeTurn(current);
        stopping = n !== undefined;
        if (firstArchive && stopping && !archiveOptions.force)
          refuse(
            `session ${id} is running turn ${n}; archive it with force to stop the turn`,
          );
        const next: SessionRecord = {
          ...current,
          status: 'archived',
          archivedAt: current.archivedAt ?? at,
        };
        if (archiveOptions.keepWorkspace) next.keepWorkspace = true;
        else delete next.keepWorkspace;
        return next;
      });
      if (archiveOptions.force && hostOf(record) !== LOCAL_HOST) {
        try {
          terminateRequests(options.home, id);
        } catch (error) {
          refuse('cannot cancel relay requests: ' + (error as Error).message);
        }
      }
      if (firstArchive)
        sessions.log(
          id,
          `${stopping ? 'archived; its turn is stopping' : 'archived'}${archiveOptions.keepWorkspace ? '; its workspace stays' : ''}`,
        );
      // With a turn still stopping, the supervisor settles the workspace when it ends.
      settleArchivedWorkspace(sessions, workspaces, id);
    },

    delete(id: string): void {
      // `session` answers `not-found` for a record that is gone.
      session(id);
      sessions.remove(id);
    },

    resume(id: string, prompt: string): Delivery {
      if (!prompt.trim()) refuse('a resume prompt needs text');
      let record: SessionRecord;
      try {
        record = live(id);
      } catch (error) {
        return { delivered: false, error: (error as Error).message };
      }
      // Queued behind any running turn, as a message after a usage limit is.
      sessions.enqueue(record.id, prompt, 'queue');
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
      return { delivered: true };
    },

    wait(id: string, timeoutSeconds: number): void {
      waitFor(id, timeoutSeconds);
    },

    describe(operation: DescribedOperation): string {
      switch (operation.kind) {
        case 'start': {
          const { spec } = operation;
          checkStart(spec);
          const where =
            typeof spec.workspace === 'string'
              ? spec.workspace
              : `a new local workspace on ${spec.workspace.folder}`;
          const provider =
            spec.entry.model === undefined
              ? spec.entry.provider
              : `${spec.entry.provider}/${spec.entry.model}`;
          // The prompt is long and fixed: a dry run names it.
          return `standalone start: role ${spec.role}, ${provider}, in ${where}, <fixed prompt>`;
        }
        case 'workspace.create': {
          const { spec } = operation;
          checkHost(spec, 'workspaces');
          return spec.isolation === 'local'
            ? `standalone workspace: ${hostOf(spec)} on ${spec.path}`
            : `git worktree add -b ${spec.branch} -- <home>/worktrees/${spec.slug} ${spec.base} (in the repository of ${spec.path})`;
        }
        case 'workspace.archive':
          return `standalone workspace archive ${operation.id} (git worktree remove when clean)`;
      }
    },

    workspace: {
      create(spec) {
        checkHost(spec, 'workspaces');
        return workspaces.view(workspaces.create(spec));
      },
      list() {
        return workspaces.list().map(workspaces.view);
      },
      archive(id: string) {
        const record = workspaces.read(id);
        const { holders, heirs } = workspaceUsers(sessions, workspaces, record);
        const user = holders[0]?.id;
        if (user)
          refuse(
            `workspace ${id} is used by session ${user}; archive the session instead`,
          );
        // A worktree a live session works in from a local workspace of its
        // own (a replacement's) is left to it: the last such session to be
        // archived settles it (archive.ts), as Paseo keeps a worktree while
        // a workspace on it remains.
        if (heirs.length) return;
        const outcome = workspaces.archive(id);
        if (outcome.reason)
          throw new RuntimeError(`workspace ${id} kept: ${outcome.reason}`, {
            reason: 'workspace-dirty',
          });
      },
    },

    usage() {
      // What the sessions' turns last read of each account's quota (usage.ts).
      return quotaReadings(sessions, now());
    },

    projects() {
      return [];
    },

    schedules() {
      return [];
    },

    supervisor() {
      // The supervisor holds its lock for as long as it runs (supervisor.ts
      // `run`), so the lock's holder is the one running, if any.
      const holder = lockHolder(sessions.supervisorLock);
      const lock = 'sessions/.supervisor.lock';
      switch (holder.state) {
        case 'held':
          return {
            alive: true,
            detail: `pid ${holder.owner.pid} holds ${lock}`,
          };
        case 'stale':
          return {
            alive: false,
            detail: `pid ${holder.owner.pid}, which took ${lock}, no longer runs`,
          };
        case 'unreadable':
          return {
            alive: false,
            detail: `${lock} names no holder, so no supervisor can take it`,
          };
        default:
          return { alive: false, detail: `no process holds ${lock}` };
      }
    },

    startedAt() {
      // The running supervisor's lock records its start as `ps` printed it
      // when it took the lock (lock.ts), to the second, in local time. A
      // restart closes no session here (closed is archived), so nothing the
      // factory revives for it depends on this; it answers for the interface.
      const holder = lockHolder(sessions.supervisorLock);
      const at = holder.state === 'held' ? Date.parse(holder.owner.start) : NaN;
      if (!Number.isFinite(at) || at > now().getTime())
        throw new RuntimeError(
          holder.state === 'held'
            ? 'the supervisor lock names no start time that can be read'
            : 'no supervisor runs',
          { reason: 'invalid-shape' },
        );
      return new Date(at);
    },
  };
}
