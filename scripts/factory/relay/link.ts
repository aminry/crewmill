// Each remote host's SSH connection, which the relay owns
// (docs/plans/remote-runtime.md, "Commands, gh and git: the relay"): one
// master connection per host that forwards the runner's `relay.sock` on the
// host to the relay's socket for that host on the installation. The
// supervisor's calls to the runner share the master through its control
// socket (runtime/standalone/ssh.ts), so no gap between ticks can drop the
// forward under a running turn, and with the master down they fail and the
// host counts as unreachable.
//
// The host cannot open a connection to the installation: the forward exists
// only while the relay keeps the master up, and it reopens the master when
// it drops, when the host's pinned key changes (a new pin names a new
// control socket), and after a restart.
import { spawn } from 'node:child_process';
import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RemoteHost } from '../runtime/settings.ts';
import {
  checkedRunnerHome,
  masterUp,
  runnerCallCommand,
  runnerReply,
  sshTarget,
} from '../runtime/standalone/ssh.ts';

export interface HostLink {
  /** Settles when the connection has ended, for whatever reason. */
  readonly closed: Promise<void>;
  /** End the connection. */
  close(): void;
}

/** Open a host's connection with its forward to `local`, the relay's socket for it. */
export type OpenLink = (host: RemoteHost, local: string) => Promise<HostLink>;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run ssh to its end, without a shell, with standard input and a time limit. */
function ssh(
  args: readonly string[],
  cwd: string,
  input = '',
  timeoutMs = 15_000,
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn('ssh', [...args], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      if (stdout.length < 1 << 20) stdout += data;
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      if (stderr.length < 1 << 16) stderr += data;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: String(error) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const lastLine = (text: string) =>
  text
    .trim()
    .split('\n')
    .at(-1)
    ?.replace(/[^ -~]/g, '?')
    .slice(0, 200) ?? '';

export interface SshLinkOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
  /** How long the master may take to come up. */
  upMs?: number;
  /** How often a link checks whether the host's pin still names its master. */
  pinCheckMs?: number;
}

/** Hosts' connections over the system's ssh, with the installation's own pins. */
export function relayForward(home: string, path: unknown) {
  if (
    path !== join(home, 'relay.sock') &&
    path !== join(home, 'forward', 'relay.sock')
  )
    throw Error('invalid relay socket path');
  return path;
}

export function sshLink(options: SshLinkOptions): OpenLink {
  const { home } = options;
  const env = options.env ?? process.env;
  const upMs = options.upMs ?? 20_000;
  return async (host, local) => {
    if (local.includes(':')) throw Error('the relay socket path holds a colon');
    const { dir, control, options: base } = sshTarget(home, host, env);
    const socket = join(dir, control);
    // A master that a relay stopped without its drain left holds the control
    // socket: ask it to exit, then remove what is left, so this master's
    // forward is the only one.
    if (lstatSync(socket, { throwIfNoEntry: false })) {
      await ssh([...base, '-O', 'exit', '--', host.ssh], dir);
      rmSync(socket, { force: true });
    }
    const master = spawn(
      'ssh',
      [
        ...base,
        '-o',
        'ControlMaster=yes',
        '-o',
        'ControlPersist=no',
        '-o',
        'ExitOnForwardFailure=yes',
        // The only forward is the relay's own (-O forward below): none the
        // operator's ssh configuration names for the host goes to it.
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=3',
        '-N',
        '--',
        host.ssh,
      ],
      { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    master.stderr.setEncoding('utf8').on('data', (data: string) => {
      stderr = (stderr + data).slice(-4096);
    });
    let ended = false;
    const closed = new Promise<void>((resolve) => {
      const done = () => {
        ended = true;
        clearInterval(pinCheck);
        // A master stopped by SIGKILL leaves its control socket, which
        // masterUp would read as a connection.
        rmSync(socket, { force: true });
        resolve();
      };
      master.once('exit', done);
      master.once('error', done);
    });
    const close = () => {
      if (ended) return;
      master.kill('SIGTERM');
      setTimeout(() => {
        if (!ended) master.kill('SIGKILL');
      }, 5000).unref();
    };
    // A new pin (crewmill hosts trust) names a new control socket: this
    // master's connection was to a key no longer trusted.
    const pinCheck = setInterval(() => {
      try {
        if (sshTarget(home, host, env).control !== control) close();
      } catch {
        close();
      }
    }, options.pinCheckMs ?? 15_000);
    pinCheck.unref();
    try {
      const deadline = Date.now() + upMs;
      while (!masterUp(dir, control)) {
        if (ended)
          throw Error(`the master connection ended: ${lastLine(stderr)}`);
        if (Date.now() > deadline)
          throw Error('the master connection did not come up');
        await sleep(100);
      }
      const call = async (request: object) => {
        const { args } = runnerCallCommand(home, host, env);
        const ran = await ssh(args, dir, JSON.stringify(request) + '\n');
        if (ran.code !== 0)
          throw Error(`runner connection failed: ${lastLine(ran.stderr)}`);
        return runnerReply(ran.stdout);
      };
      const remoteHome = checkedRunnerHome(
        await call({ version: 1, op: 'hello' }),
      );
      // The runner removes a socket an earlier connection left, which the
      // host's sshd would otherwise refuse to bind again.
      const reset = (await call({ version: 1, op: 'relay-reset' })) as {
        path?: unknown;
      };
      const remote = relayForward(remoteHome, reset?.path);
      const forward = await ssh(
        [...base, '-O', 'forward', '-R', `${remote}:${local}`, '--', host.ssh],
        dir,
      );
      if (forward.code !== 0)
        throw Error(`the forward was refused: ${lastLine(forward.stderr)}`);
    } catch (error) {
      close();
      await closed;
      throw error;
    }
    return { closed, close };
  };
}

/**
 * Keeps each host's link open while the relay serves the host: it reopens a
 * link that ends, waiting longer after each failure, up to a minute.
 */
export class HostLinks {
  private readonly loops = new Map<
    string,
    { host: string; stop: () => void; done: Promise<void> }
  >();

  private readonly open: OpenLink;
  private readonly say: (line: string) => void;

  constructor(open: OpenLink, say: (line: string) => void) {
    this.open = open;
    this.say = say;
  }

  /** Keep a host's link open, to `local`. */
  keep(host: RemoteHost, local: string): void {
    // A host whose settings changed (its ssh destination) is reopened with
    // them, once its old link has closed.
    const kept = JSON.stringify([host, local]);
    const before = this.loops.get(host.name);
    if (before?.host === kept) return;
    before?.stop();
    const previous = before?.done ?? Promise.resolve();
    let stopped = false;
    let wake = () => {};
    let link: HostLink | undefined;
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    const done = (async () => {
      // A link that was up reopens after a second; one that fails waits
      // twice as long each time, up to a minute.
      let backoff = 1000;
      await previous;
      while (!stopped) {
        let wait = 1000;
        try {
          link = await this.open(host, local);
          if (stopped) {
            link.close();
            await link.closed;
            break;
          }
          this.say(`host ${host.name}: connected, relay forward open`);
          backoff = 1000;
          await link.closed;
          link = undefined;
          if (!stopped)
            this.say(`host ${host.name}: connection ended, reopening`);
        } catch (error) {
          link = undefined;
          wait = backoff;
          backoff = Math.min(backoff * 2, 60_000);
          this.say(
            `host ${host.name}: ${(error as Error).message}, retry in ${wait / 1000}s`,
          );
        }
        if (stopped) break;
        await pause(wait);
      }
    })();
    this.loops.set(host.name, {
      host: kept,
      done,
      stop: () => {
        stopped = true;
        wake();
        link?.close();
      },
    });
  }

  /** The hosts whose links are kept. */
  names(): string[] {
    return [...this.loops.keys()];
  }

  /** Close a host's link and stop reopening it. */
  async drop(name: string): Promise<void> {
    const loop = this.loops.get(name);
    if (!loop) return;
    this.loops.delete(name);
    loop.stop();
    await loop.done;
  }

  /** Close every link. */
  async stop(): Promise<void> {
    await Promise.all(this.names().map((name) => this.drop(name)));
  }
}
