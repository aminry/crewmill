// The command relay on the installation (docs/plans/remote-runtime.md,
// "Commands, gh and git: the relay"): a turn on a remote host has no GitHub
// login and no installation home, so its `crewmill`, `crewmill-task` and `gh`
// are relay clients (client.ts) that send each request through the host's
// forwarded socket to this relay, which runs it on the installation for the
// session whose turn holds the request's token, and answers its output and
// exit code.
//
// - A request is served only when its token is the one the supervisor gave a
//   turn running now on the host whose socket it came in on (the record holds
//   the token's hash), so it can never act for an ended turn or for a session
//   placed elsewhere.
// - It runs as that session and role, from the record: the relay sets
//   `CREWMILL_SESSION_ID`, `CREWMILL_RUNTIME`, `FACTORY_AGENT_ROLE` and the
//   spec's `FACTORY_PROJECT_ID`, and drops every other session's and
//   project's variables, so the owner's path (no session, no role) is never
//   reached through it. `FACTORY_HOME` and `FACTORY_PRODUCT_DIR` are the
//   installation's, as the installed command wrappers set them for a local
//   session, and the command picks the project from `FACTORY_PROJECT_ID`.
// - It takes no environment, working folder or path from the request: the
//   command runs without a shell, in the checkout of the session's project,
//   and a file argument comes as its content into a private temporary file.
// - What it may run is policy.ts's allow-list.
// - A request it has taken runs to its end whatever its client does: the
//   command's output goes to files, not to the connection, and it runs in a
//   process group of its own, so neither a client that went away nor a relay
//   that stopped ends it.
// - Before it stops (a new release) it drains: it answers each new request
//   with `draining`, which its client reads as nothing sent, lets the running
//   ones finish within their time limit, and only then closes the hosts'
//   connections.
// - Every request writes one line to `relay.log` in the home, without its output.
import { responses, type ResponsesPolicy } from './responses.ts';
import { timingSafeEqual } from 'node:crypto';
import { relayBusy, trackRequest } from './in-flight.ts';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printable } from '../printable.ts';
import { ID, projectCheckout, readRegistry } from '../projects.ts';
import { hostOf, SESSION_ID_VARIABLES } from '../runtime/runtime.ts';
import type { RemoteHost } from '../runtime/settings.ts';
import {
  createSessionStore,
  type SessionRecord,
} from '../runtime/standalone/store.ts';
import { advertiseHead, permitsFetch, permitsHead } from './git-probe.ts';
import { HostLinks, sshLink, type OpenLink } from './link.ts';
import {
  EXIT_UNKNOWN,
  EXIT_TIMED_OUT,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_OUTPUT_BYTES,
  MAX_REQUEST_BYTES,
  RELAY_PROTOCOL,
  relayTokenHash,
  type RelayAnswer,
} from './protocol.ts';
import {
  decide,
  fileArguments,
  isRelayCommand,
  type FileArgument,
  type RelayCommand,
  type RelaySession,
} from './policy.ts';

export {
  EXIT_REFUSED,
  EXIT_TIMED_OUT,
  EXIT_UNAVAILABLE,
  EXIT_UNKNOWN,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_OUTPUT_BYTES,
  MAX_REQUEST_BYTES,
  RELAY_PROTOCOL,
  type RelayAnswer,
  relayTokenHash,
  type RelayRequest,
} from './protocol.ts';

/** The relay's socket for a host, which the host's forward reaches. */
export const relaySocket = (home: string, host: string): string =>
  join(home, 'relay', `${host}.sock`);

/** The factory app this relay runs from: its commands are the ones it runs. */
const APP = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

/**
 * Variables the relay's own environment may hold that would make a command
 * act for another session, role, project or scratch root: they are removed,
 * and the session's own are set from its record.
 */
const DROPPED = [
  ...SESSION_ID_VARIABLES,
  'CREWMILL_RUNTIME',
  'CREWMILL_RELAY_TOKEN',
  'CREWMILL_RELAY_SOCKET',
  'PASEO_AGENT_CWD',
  'PASEO_WORKSPACE_ID',
  'FACTORY_AGENT_ROLE',
  'FACTORY_PROJECT_ID',
  'FACTORY_INSTALLATION_HOME',
  'FACTORY_PROJECT_MAX_SESSIONS',
  'FACTORY_INSTALLATION_MAX_SESSIONS',
  'FACTORY_SIBLING_BUILDERS',
  'FACTORY_SCRATCH',
  'FACTORY_PROGRAM_DIR',
];

/** What gh keeps of the relay's environment: its login and its folders, nothing else for `--jq` to read. */
const GH_KEPT = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'GH_CONFIG_DIR',
  'GH_HOST',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'SSL_CERT_FILE',
];

/** The option values `relay.log` never shows, and the file arguments it shows by size. */
const CUT = new Set(['-f', '--field', '-F', '--raw-field', '-b', '--body']);

/** A request's arguments as `relay.log` shows them: no field or body value, a file by its size. */
export function loggedArgs(
  args: readonly string[],
  files: readonly FileArgument[] = [],
  sizes: ReadonlyMap<number, number> = new Map(),
): string[] {
  const file = new Map(files.map((one) => [one.index, one]));
  return args.map((arg, i) => {
    const one = file.get(i);
    if (one && one.path !== '-') {
      const size = `<file ${sizes.get(i) ?? 0} bytes>`;
      return one.inline ? `--${one.option}=${size}` : size;
    }
    if (i > 0 && CUT.has(args[i - 1]!)) return '<cut>';
    const equals = arg.indexOf('=');
    if (arg.startsWith('--') && equals > 0 && CUT.has(arg.slice(0, equals)))
      return `${arg.slice(0, equals)}=<cut>`;
    return arg.length > 200 ? `${arg.slice(0, 200)}...` : arg;
  });
}

export interface RelayOptions {
  responses?: ResponsesPolicy;
  /** The installation's home: its session records, its checkouts, `relay.log`. */
  home: string;
  /** The relay's own environment, which commands start from. */
  env?: NodeJS.ProcessEnv;
  /** The command line each relayed command runs as, before its arguments (tests run stand-ins). */
  programs?: Partial<Record<RelayCommand, readonly string[]>>;
  /** How long one request may run. */
  timeoutMs?: number;
  /** How long after SIGTERM a command's process group gets SIGKILL. */
  graceMs?: number;
  /** How many requests one session may run at once. */
  perSession?: number;
  /** How many requests the relay runs at once. */
  total?: number;
  /** Opens a host's connection and forward; the system's ssh by default. */
  open?: OpenLink;
  now?: () => Date;
  say?: (line: string) => void;
}

const base64 = (value: unknown, limit: number): Buffer | undefined => {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4)
    return undefined;
  const data = Buffer.from(value, 'base64');
  return data.length <= limit && data.toString('base64') === value
    ? data
    : undefined;
};

/** A request as the relay takes it, checked; a string says why not. */
function readRequest(raw: unknown):
  | {
      token: string;
      command: RelayCommand;
      args: string[];
      stdin: Buffer;
      files: Map<number, Buffer>;
    }
  | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return 'not a request';
  const request = raw as Record<string, unknown>;
  if (request.version !== RELAY_PROTOCOL)
    return `the relay speaks protocol ${RELAY_PROTOCOL}`;
  if (
    typeof request.token !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(request.token)
  )
    return 'the request holds no relay token';
  if (!isRelayCommand(request.command))
    return 'the relay runs only crewmill, crewmill-task and gh';
  if (
    !Array.isArray(request.args) ||
    !request.args.every((arg) => typeof arg === 'string')
  )
    return 'the arguments are not a list of strings';
  if (request.args.some((arg) => (arg as string).includes('\0')))
    return 'an argument holds a NUL byte';
  const stdin =
    request.stdin === undefined
      ? Buffer.alloc(0)
      : base64(request.stdin, MAX_FILE_BYTES);
  if (!stdin)
    return `standard input is over ${MAX_FILE_BYTES} bytes or not base64`;
  const files = new Map<number, Buffer>();
  if (request.files !== undefined) {
    if (!Array.isArray(request.files) || request.files.length > MAX_FILES)
      return `a request carries at most ${MAX_FILES} files`;
    for (const file of request.files as unknown[]) {
      const { arg, data } = (file ?? {}) as Record<string, unknown>;
      const content = base64(data, MAX_FILE_BYTES);
      if (!Number.isSafeInteger(arg) || files.has(arg as number) || !content)
        return `a file argument is over ${MAX_FILE_BYTES} bytes or unreadable`;
      files.set(arg as number, content);
    }
  }
  return {
    token: request.token,
    command: request.command,
    args: request.args as string[],
    stdin,
    files,
  };
}

/** The start of a file, at most `limit` bytes, and whether there was more. */
function head(path: string, limit: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const size = Math.min(statSync(path).size, limit);
    const data = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, data, read, size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return data.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function unknownOutcome() {
  return {
    exit: EXIT_UNKNOWN,
    stdout: '',
    stderr: Buffer.from(
      'relay: outcome unknown. Verify the result before retrying.\n',
    ).toString('base64'),
  };
}

export class Relay {
  private readonly responses?: ResponsesPolicy;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly programs: Record<RelayCommand, readonly string[]>;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly perSession: number;
  private readonly total: number;
  private readonly now: () => Date;
  private readonly say: (line: string) => void;
  private readonly links: HostLinks;
  private readonly servers = new Map<string, Server>();
  private readonly running = new Map<string, number>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private draining = false;
  private serving: Promise<void> = Promise.resolve();

  constructor(options: RelayOptions) {
    this.home = options.home;
    this.responses = options.responses;
    this.env = options.env ?? process.env;
    const node = [
      process.execPath,
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
    ];
    this.programs = {
      crewmill: [...node, join(APP, 'scripts/factory/factory.ts')],
      'crewmill-task': [...node, join(APP, 'scripts/factory/task.ts')],
      gh: ['gh'],
      ...options.programs,
    };
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    this.graceMs = options.graceMs ?? 10_000;
    this.perSession = options.perSession ?? 4;
    this.total = options.total ?? 32;
    this.now = options.now ?? (() => new Date());
    this.say = options.say ?? ((line) => console.log(line));
    this.links = new HostLinks(
      options.open ?? sshLink({ home: this.home, env: this.env }),
      this.say,
    );
  }

  /** Whether the relay is draining: it takes no new request. */
  get isDraining(): boolean {
    return this.draining;
  }

  /**
   * Serve these hosts and no others: a socket for each and its connection
   * with the forward, kept open. A host no longer listed is closed.
   */
  async serve(hosts: readonly RemoteHost[]): Promise<void> {
    // One at a time, and none once the relay drains, so a refresh that
    // races a drain opens no socket or connection after it.
    const next = this.serving.then(() => this.serveNow(hosts));
    this.serving = next.catch(() => {});
    return next;
  }

  private async serveNow(hosts: readonly RemoteHost[]): Promise<void> {
    if (this.draining) return;
    const names = new Set(hosts.map((host) => host.name));
    for (const name of [...this.servers.keys()])
      if (!names.has(name)) {
        await this.unserve(name);
        if (this.draining) return;
      }
    for (const host of hosts) {
      if (!this.servers.has(host.name)) await this.listen(host.name);
      if (this.draining) return;
      this.links.keep(host, relaySocket(this.home, host.name));
    }
  }

  private async unserve(name: string) {
    await this.links.drop(name);
    const server = this.servers.get(name);
    this.servers.delete(name);
    if (server) await new Promise<void>((done) => server.close(() => done()));
    rmSync(relaySocket(this.home, name), { force: true });
  }

  private async listen(name: string) {
    const dir = join(this.home, 'relay');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    relayBusy(this.home);
    const path = relaySocket(this.home, name);
    if (Buffer.byteLength(path) > 103)
      throw Error(
        `the relay socket ${path} is longer than a Unix socket's name may be: use a shorter installation home or host name`,
      );
    // Only one relay runs per home (relay-main.ts holds its lock), so a
    // socket here is one a relay that did not stop cleanly left.
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket())
      rmSync(path, { force: true });
    const server = createServer({ allowHalfOpen: true }, (socket) =>
      this.connection(name, socket),
    );
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(path, () => {
        server.off('error', fail);
        done();
      });
    });
    server.on('error', (error) => this.say(`relay ${name}: ${String(error)}`));
    chmodSync(path, 0o600);
    this.servers.set(name, server);
  }

  /**
   * Stop taking requests, let the running ones finish (each within its time
   * limit), then close every host's connection and socket.
   */
  async drain(): Promise<void> {
    this.draining = true;
    await this.serving;
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
    await this.links.stop();
    for (const name of [...this.servers.keys()]) await this.unserve(name);
  }

  private connection(host: string, socket: Socket) {
    socket.on('error', () => {});
    const send = (answer: object) => {
      if (!socket.destroyed) socket.end(JSON.stringify(answer) + '\n');
    };
    if (this.draining) {
      send({ draining: true });
      return;
    }
    socket.write(JSON.stringify({ relay: RELAY_PROTOCOL, ready: true }) + '\n');
    const chunks: Buffer[] = [];
    let size = 0;
    let taken = false;
    socket.on('end', () => {
      if (!taken) socket.end();
    });
    socket.setTimeout(30_000, () => {
      if (!taken) socket.destroy();
    });
    socket.on('data', (data: Buffer) => {
      if (taken) return;
      const end = data.indexOf(0x0a);
      chunks.push(end < 0 ? data : data.subarray(0, end));
      size += end < 0 ? data.length : end;
      if (size > MAX_REQUEST_BYTES) {
        taken = true;
        send({ refused: `a request is at most ${MAX_REQUEST_BYTES} bytes` });
        return;
      }
      if (end < 0) return;
      taken = true;
      socket.setTimeout(0);
      if (this.draining) {
        send({ draining: true });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        raw = undefined;
      }
      if (raw && typeof raw === 'object' && 'responses' in raw) {
        const started = Date.now();
        let session: string | undefined;
        let held: string | undefined;
        let status = 502;
        const task = responses(
          createSessionStore({ home: this.home, env: this.env }).folder,
          this.responses,
          raw as Record<string, unknown>,
          socket,
          (token) => {
            const record = this.sessionOf(host, token);
            if (record) session = record.id;
            return record;
          },
          (id) => {
            const running = this.running.get(id) ?? 0;
            const total = [...this.running.values()].reduce((a, b) => a + b, 0);
            if (running >= this.perSession || total >= this.total) return false;
            this.running.set(id, running + 1);
            held = id;
            return true;
          },
          (code) => {
            status = code;
          },
        ).finally(() => {
          if (held) this.finished(held);
          this.log({
            host,
            session,
            command: 'responses',
            outcome: 'status=' + status,
            started,
          });
        });
        this.inFlight.add(task);
        void task
          .catch(() => socket.destroy())
          .finally(() => this.inFlight.delete(task));
        return;
      }
      if (raw && typeof raw === 'object' && 'service' in raw) {
        // The helper waits for connected before sending a single pack
        // byte. Keep reading through EOF for refusals and HEAD probes too.
        const task = this.git(host, raw, socket);
        this.inFlight.add(task);
        void task
          .catch(() => socket.destroy())
          .finally(() => this.inFlight.delete(task));
        return;
      }
      const task = this.handle(host, raw);
      this.inFlight.add(task);
      void task
        .then(send, (error: unknown) =>
          send({ refused: `the relay failed: ${String(error)}` }),
        )
        .finally(() => this.inFlight.delete(task));
    });
  }

  /** Authenticate the JSON header before switching this socket to git's wire protocol. */
  private async git(host: string, raw: object, socket: Socket) {
    const started = Date.now();
    const { version, token, service, project } = raw as Record<string, unknown>;
    const valid =
      version === RELAY_PROTOCOL &&
      typeof token === 'string' &&
      /^[A-Za-z0-9_-]{16,128}$/.test(token) &&
      typeof project === 'string' &&
      ID.test(project);
    const record = valid ? this.sessionOf(host, token) : null;
    const refuse = (refused: string) => {
      this.log({
        host,
        session: record?.id,
        command: 'git',
        outcome: 'refused=' + JSON.stringify(refused),
        started,
      });
      socket.end(JSON.stringify({ refused }) + '\n', () => socket.destroy());
    };
    if (!valid)
      return refuse('expected a git request naming a project and token');
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack')
      return refuse('unknown git service');
    const session = record?.id ?? 'probe:' + host;
    const running = this.running.get(session) ?? 0;
    const all = [...this.running.values()].reduce((a, b) => a + b, 0);
    if (running >= this.perSession || all >= this.total)
      return refuse('too many concurrent relay requests');
    const fetchOnly =
      !record &&
      service === 'git-upload-pack' &&
      permitsFetch(this.home, host, project, token);
    if (!record && !fetchOnly) {
      if (!permitsHead(this.home, host, project, token))
        return refuse('git needs a running turn on this host');
      if (service !== 'git-upload-pack')
        return refuse('git probe can only read HEAD');
      const checkout = this.projectCheckout(
        project === 'factory' && !readRegistry(this.home) ? undefined : project,
      );
      if (typeof checkout !== 'string') return refuse(checkout.refused);
      try {
        this.running.set(session, running + 1);
        const head = await advertiseHead(checkout, this.env);
        socket.end('{"connected":true}\n' + head);
        this.log({
          host,
          command: 'git',
          args: ['probe', project],
          outcome: 'exit=0',
          started,
        });
      } catch {
        refuse('git probe could not read upstream HEAD');
      } finally {
        this.finished(session);
      }
      return;
    }
    const id = record ? (record.env.FACTORY_PROJECT_ID ?? 'factory') : project;
    if (project !== id)
      return refuse('git remote must name the session project');
    const checkout = record
      ? this.checkoutOf(record)
      : this.projectCheckout(
          project === 'factory' && !readRegistry(this.home)
            ? undefined
            : project,
        );
    if (typeof checkout !== 'string') return refuse(checkout.refused);
    const env = record
      ? this.environment(
          'crewmill',
          record,
          record.env.FACTORY_AGENT_ROLE ?? record.role,
        )
      : this.environment('crewmill');
    env.FACTORY_INSTALLATION_HOME = this.home;
    env.FACTORY_HOME = dirname(checkout);
    env.FACTORY_PRODUCT_DIR = checkout;
    env.CREWMILL_GIT_HOME = this.home;
    env.CREWMILL_GIT_HOST = host;
    env.CREWMILL_GIT_WORKSPACE = record?.workspaceId ?? '';
    env.CREWMILL_GIT_TURN = record?.turn?.relayTokenHash ?? '';
    env.CREWMILL_BRANCH = record ? (this.branchOf(record) ?? '') : '';
    env.CREWMILL_REVIEW = record?.labels.review ? '1' : '0';
    const dir = join(this.home, 'relay', host, id + '.git');
    socket.pause();
    this.running.set(session, running + 1);
    try {
      const child = spawn(
        process.execPath,
        [
          '--experimental-strip-types',
          fileURLToPath(new URL('./git-service.ts', import.meta.url)),
          service,
          dir,
        ],
        {
          cwd: checkout,
          env,
          detached: true,
          stdio: 'pipe',
        },
      );
      if (record && child.pid) {
        try {
          this.track(child, record.id);
        } catch {
          this.log({
            host,
            session,
            command: 'git',
            args: [service, id],
            outcome: 'outcome unknown: request tracking failed',
            started,
          });
          socket.destroy();
          return;
        }
      }
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => socket.destroy());
      // Git advertises before the client's pre-push tests and can go quiet
      // again during an upstream push. Both use the original request deadline,
      // including when draining. No shorter socket timeout is safe here.
      const stop = (signal: NodeJS.Signals) => {
        if (child.pid)
          try {
            process.kill(-child.pid, signal);
          } catch {
            // The process group has already exited.
          }
      };
      let sent = false;
      let updating = false;
      let reason = '';
      let killer: NodeJS.Timeout | undefined;
      child.stderr.on('data', (chunk: Buffer) => {
        // Only our fixed categories may cross to the host or relay log.
        // Git and Node diagnostics can contain origin credentials and paths.
        const category = chunk.toString().trim();
        if (
          [
            'repository busy',
            'preparation failed',
            'upstream refresh failed',
            'previous refresh failed',
            'policy setup failed',
            'pack service failed',
            'push refused',
            'upstream rejected the push',
            'push outcome unknown',
            'policy failed',
          ].includes(category)
        )
          reason = category;
      });
      const timer = setTimeout(() => {
        reason = 'git timed out';
        stop('SIGTERM');
        killer = setTimeout(() => stop('SIGKILL'), this.graceMs);
      }, this.timeoutMs);
      const exit = await new Promise<number>((done) => {
        child.once('error', () => done(127));
        child.once('close', (code) => done(code ?? 1));
        child.once('spawn', () => {
          // The service answers connected only after a successful refresh.
          socket.once('data', () => {
            updating = service === 'git-receive-pack';
          });
          socket.pipe(child.stdin);
          if (socket.readableEnded || socket.destroyed) child.stdin.end();
          socket.once('close', () => {
            child.stdin.end();
            // Drain the pack even when the host leaves before the service ends.
            child.stdout.unpipe(socket);
            child.stdout.resume();
          });
          child.stdout.once('data', () => {
            sent = true;
          });
          child.stdout.pipe(socket, { end: false });
        });
      });
      clearTimeout(timer);
      // Once the deadline has fired, let the grace timer reach the whole
      // group even if the receiver exits before the upstream hook.
      const forced = record && this.archivedDuring(record.id);
      if (forced) reason = 'outcome unknown: forced stop';
      if ((killer || forced) && sent && updating && !socket.destroyed) {
        // Fatal side-band packet to send-pack. The hook may have delivered
        // the update before its process group reached the time limit.
        reason = 'push outcome unknown';
        const message =
          '\x03Push outcome unknown: read the remote ref before pushing again.\n';
        socket.write(
          (message.length + 4).toString(16).padStart(4, '0') + message + '0000',
        );
      }
      if (forced && !sent) socket.destroy();
      if (!sent && !socket.destroyed)
        socket.write(
          JSON.stringify({ refused: reason || 'git service failed' }) + '\n',
        );
      this.log({
        host,
        session,
        command: 'git',
        args: [service, id],
        outcome: forced
          ? 'outcome unknown: forced stop'
          : 'exit=' +
            exit +
            (reason ? ' reason=' + JSON.stringify(reason) : ''),
        started,
      });
      socket.resume();
      socket.end(() => socket.destroy());
    } finally {
      this.finished(session);
    }
  }

  private archivedDuring(session: string) {
    try {
      return (
        createSessionStore({ home: this.home, env: this.env }).read(session)
          .status === 'archived'
      );
    } catch {
      // An unreadable record is not evidence of a forced stop. In particular
      // the receive hook already told Git it refused an unreadable owner. A
      // second side-band packet would corrupt that finished response.
      return false;
    }
  }

  private track(child: ReturnType<typeof spawn>, session: string) {
    try {
      const end = trackRequest(this.home, session, child.pid!);
      // The archive can race admission between the token check and the
      // ledger write. Once listed, either this check or the archive stops it.
      if (this.archivedDuring(session)) throw Error('session archived');
      child.once('exit', () => {
        try {
          end();
        } catch {
          // The next reader reaps the exited child.
        }
      });
    } catch {
      child.once('error', () => {});
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // It may already have exited. A reply must not promise no effect.
      }
      throw new Error('outcome unknown: cannot record relay request');
    }
  }

  private finished(id: string) {
    const left = (this.running.get(id) ?? 1) - 1;
    if (left > 0) this.running.set(id, left);
    else this.running.delete(id);
  }

  /** The record of the turn on `host` whose token this is, or null. */
  private sessionOf(host: string, token: string): SessionRecord | null {
    const store = createSessionStore({ home: this.home, env: this.env });
    const wanted = Buffer.from(relayTokenHash(token), 'hex');
    for (const id of store.ids()) {
      let record: SessionRecord;
      try {
        record = store.read(id);
      } catch {
        continue;
      }
      if (record.status === 'archived') continue;
      const hash = record.turn?.relayTokenHash;
      // A turn whose CLI has ended (only its output is still to come) or
      // that was sent SIGKILL acts no more: a process of it that outlived
      // either is refused, as once the supervisor stops waiting for it.
      if (record.turn?.exitedAt || record.turn?.stopping?.killedAt) continue;
      if (
        hostOf(record) === host &&
        typeof hash === 'string' &&
        /^[0-9a-f]{64}$/.test(hash) &&
        timingSafeEqual(Buffer.from(hash, 'hex'), wanted)
      )
        return record;
    }
    return null;
  }

  /** The branch a session's workspace record names, when it names one. */
  private branchOf(record: SessionRecord): string | undefined {
    const id = record.workspaceId;
    if (!id || !/^ws-[0-9a-f]{12}$/.test(id)) return undefined;
    try {
      const workspace = JSON.parse(
        readFileSync(join(this.home, 'workspaces', `${id}.json`), 'utf8'),
      ) as { branch?: unknown };
      return typeof workspace.branch === 'string' &&
        /^[A-Za-z0-9][\w./-]{0,199}$/.test(workspace.branch) &&
        !workspace.branch.includes('..')
        ? workspace.branch
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** The checkout a session's commands run in: its project's, by the spec's project ID. */
  private checkoutOf(record: SessionRecord): string | { refused: string } {
    return this.projectCheckout(record.env.FACTORY_PROJECT_ID);
  }

  private projectCheckout(
    project: string | undefined,
  ): string | { refused: string } {
    let checkout = join(this.home, 'product');
    const registry = readRegistry(this.home);
    if (project) {
      const entry = registry?.projects.find((one) => one.id === project);
      if (!entry)
        return {
          refused: `the session's project ${project} is not registered here`,
        };
      checkout = projectCheckout(this.home, entry);
    }
    return existsSync(checkout) && statSync(checkout).isDirectory()
      ? checkout
      : {
          refused: "the session's project has no checkout on the installation",
        };
  }

  /** The environment a command runs with: the relay's own, as the session. */
  private environment(
    command: RelayCommand,
    record?: SessionRecord,
    role?: string,
  ): NodeJS.ProcessEnv {
    if (command === 'gh') {
      const env: NodeJS.ProcessEnv = {};
      for (const name of GH_KEPT)
        if (this.env[name] !== undefined) env[name] = this.env[name];
      return {
        ...env,
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_SPINNER_DISABLED: '1',
        NO_COLOR: '1',
      };
    }
    const env: NodeJS.ProcessEnv = { ...this.env };
    for (const name of DROPPED) delete env[name];
    for (const name of Object.keys(env))
      if (name.startsWith('PASEO_') || name.startsWith('CREWMILL_'))
        delete env[name];
    return {
      ...env,
      FACTORY_HOME: this.home,
      FACTORY_PRODUCT_DIR: join(this.home, 'product'),
      CREWMILL_SESSION_ID: record?.id,
      CREWMILL_RUNTIME: 'standalone',
      FACTORY_AGENT_ROLE: role,
      ...(record?.env.FACTORY_PROJECT_ID
        ? { FACTORY_PROJECT_ID: record.env.FACTORY_PROJECT_ID }
        : {}),
    };
  }

  private log(fields: {
    host: string;
    session?: string;
    command?: string;
    args?: string[];
    outcome: string;
    started: number;
  }) {
    const line = [
      this.now().toISOString(),
      `host=${fields.host}`,
      `session=${fields.session ?? '-'}`,
      `command=${fields.command ?? '-'}`,
      `args=${JSON.stringify(fields.args ?? [])}`,
      fields.outcome,
      `ms=${Date.now() - fields.started}`,
    ]
      .map((part) => printable(part))
      .join(' ');
    try {
      appendFileSync(join(this.home, 'relay.log'), line + '\n', {
        mode: 0o600,
      });
    } catch (error) {
      this.say(`relay.log: ${String(error)}`);
    }
  }

  /** Decide a request and run it; its answer. Every request writes one line to relay.log. */
  async handle(host: string, raw: unknown): Promise<RelayAnswer> {
    const started = Date.now();
    const request = readRequest(raw);
    if (typeof request === 'string') {
      this.log({
        host,
        outcome: `refused=${JSON.stringify(request)}`,
        started,
      });
      return { refused: request };
    }
    const { command, args } = request;
    const record = this.sessionOf(host, request.token);
    const sizes = new Map(
      [...request.files].map(([index, data]) => [index, data.length]),
    );
    const named = fileArguments(command, args);
    const refuse = (
      reason: string,
      session?: string,
      shown = loggedArgs(args, typeof named === 'string' ? [] : named, sizes),
    ): RelayAnswer => {
      this.log({
        host,
        session,
        command,
        args: shown,
        outcome: `refused=${JSON.stringify(reason)}`,
        started,
      });
      return { refused: reason };
    };
    if (!record)
      return refuse(
        `no turn running on host ${host} holds this token: run commands only from within a running turn`,
      );
    const role = record.env.FACTORY_AGENT_ROLE ?? record.role;
    const session: RelaySession = {
      kind: record.labels.review ? 'review' : 'builder',
      role,
      ...(this.branchOf(record) ? { branch: this.branchOf(record)! } : {}),
    };
    const contents = (file: FileArgument) =>
      file.path === '-' ? request.stdin : request.files.get(file.index);
    const decision = decide(command, args, session, contents);
    if (!decision.ok) return refuse(decision.reason, record.id);
    const shown = loggedArgs(decision.args, decision.files, sizes);
    const wanted = decision.files
      .filter((file) => file.path !== '-')
      .map((file) => file.index);
    if (
      wanted.length !== request.files.size ||
      !wanted.every((index) => request.files.has(index))
    )
      return refuse(
        'the request did not carry exactly the content of its file arguments',
        record.id,
        shown,
      );
    const running = this.running.get(record.id) ?? 0;
    const all = [...this.running.values()].reduce((a, b) => a + b, 0);
    if (running >= this.perSession)
      return refuse(
        `the session already runs ${running} relayed commands at once`,
        record.id,
        shown,
      );
    if (all >= this.total)
      return refuse(
        `the relay already runs ${all} commands at once`,
        record.id,
        shown,
      );
    const checkout = this.checkoutOf(record);
    if (typeof checkout !== 'string')
      return refuse(checkout.refused, record.id, shown);
    this.running.set(record.id, running + 1);
    const dir = mkdtempSync(join(tmpdir(), 'crewmill-relay-'));
    try {
      chmodSync(dir, 0o700);
      const argv = [...decision.args];
      for (const file of decision.files) {
        if (file.path === '-') continue;
        const path = join(dir, `file-${file.index}`);
        writeFileSync(path, request.files.get(file.index)!, { mode: 0o600 });
        argv[file.index] = file.inline ? `--${file.option}=${path}` : path;
      }
      const program = this.programs[command];
      const result = await this.execute(
        record.id,
        [...program, ...argv],
        this.environment(command, record, role),
        checkout,
        request.stdin,
        dir,
      );
      if (result.exit === EXIT_UNKNOWN || this.archivedDuring(record.id)) {
        this.log({
          host,
          session: record.id,
          command,
          args: shown,
          outcome: 'outcome unknown',
          started,
        });
        return unknownOutcome();
      }
      this.log({
        host,
        session: record.id,
        command,
        args: shown,
        outcome: `exit=${result.exit}${result.timedOut ? ' timed-out' : ''}`,
        started,
      });
      return result;
    } catch (error) {
      this.log({
        host,
        session: record.id,
        command,
        args: shown,
        outcome: `failed=${JSON.stringify(String(error))}`,
        started,
      });
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
      this.finished(record.id);
    }
  }

  /**
   * Run a command without a shell, in its own process group, with its
   * standard input, output and error in files in `dir`, so it runs to its
   * end whether or not the relay or its client is still there.
   */
  private execute(
    session: string,
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
    stdin: Buffer,
    dir: string,
  ): Promise<Exclude<RelayAnswer, { draining: true } | { refused: string }>> {
    const input = join(dir, 'stdin');
    const output = join(dir, 'stdout');
    const errors = join(dir, 'stderr');
    writeFileSync(input, stdin, { mode: 0o600 });
    const fds: number[] = [];
    const closeAll = () => {
      for (const fd of fds.splice(0))
        try {
          closeSync(fd);
        } catch {
          // Closed already.
        }
    };
    try {
      fds.push(openSync(input, 'r'));
      fds.push(openSync(output, 'w', 0o600));
      fds.push(openSync(errors, 'w', 0o600));
    } catch (error) {
      closeAll();
      throw error;
    }
    return new Promise((done, fail) => {
      let timedOut = false;
      let settled = false;
      let killer: NodeJS.Timeout | undefined;
      const finish = (exit: number, note = '') => {
        // 'error' and 'exit' can both come: the first one answers.
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Past the time limit the group's other processes still get SIGKILL
        // after the grace, though its leader ended at SIGTERM.
        if (!timedOut) clearTimeout(killer);
        closeAll();
        const stdout = head(output, MAX_OUTPUT_BYTES);
        const stderr = Buffer.concat([
          head(errors, MAX_OUTPUT_BYTES),
          Buffer.from(note),
        ]);
        done({
          exit: timedOut ? EXIT_TIMED_OUT : exit,
          stdout: stdout.toString('base64'),
          stderr: stderr.toString('base64'),
          ...(timedOut ? { timedOut: true as const } : {}),
        });
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(argv[0]!, argv.slice(1), {
          cwd,
          env,
          shell: false,
          detached: true,
          stdio: [fds[0]!, fds[1]!, fds[2]!],
        });
        if (child.pid) {
          try {
            this.track(child, session);
          } catch {
            settled = true;
            closeAll();
            done(unknownOutcome());
            return;
          }
        }
      } catch (error) {
        settled = true;
        closeAll();
        fail(error);
        return;
      }
      const group = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          // The group has ended.
        }
      };
      // finish runs only on the child's events, which come after this.
      const timer = setTimeout(() => {
        timedOut = true;
        group('SIGTERM');
        killer = setTimeout(() => group('SIGKILL'), this.graceMs);
      }, this.timeoutMs);
      child.once('error', (error) =>
        finish(127, `relay: could not run ${argv[0]}: ${error.message}\n`),
      );
      child.once('exit', (code, signal) =>
        finish(
          code ?? 128 + (signal ? signalNumber(signal) : 0),
          timedOut
            ? 'relay: the command passed its time limit and was stopped\n'
            : '',
        ),
      );
    });
  }
}

const SIGNALS: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGKILL: 9,
  SIGTERM: 15,
  SIGPIPE: 13,
};
const signalNumber = (signal: NodeJS.Signals) => SIGNALS[signal] ?? 1;
