import * as ledger from '../relay/in-flight.ts';
import {
  terminateRequests,
  relayBusy,
  trackRequest,
} from '../relay/in-flight.ts';
import { drainRunners, upgradeMessage } from '../relay/upgrade.ts';
import { readProbeHead } from '../runner-health.ts';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { commitOperations, operationsPath } from '../project-operations.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { standIn } from '../../testing/stand-in.ts';
import {
  issueFetchGrant,
  permitsFetch,
  issueGitProbe,
  permitsHead,
} from '../relay/git-probe.ts';
import { relayClients } from '../runner-daemon.ts';
import { runClient } from '../relay/client.ts';
import { HostLinks, sshLink, type OpenLink } from '../relay/link.ts';
import {
  EXIT_REFUSED,
  EXIT_TIMED_OUT,
  EXIT_UNAVAILABLE,
  EXIT_UNKNOWN,
  RELAY_PROTOCOL,
  relayTokenHash,
} from '../relay/protocol.ts';
import { Relay, relaySocket } from '../relay/server.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { realRunner } from '../runner.ts';
import type { RemoteHost } from '../runtime/settings.ts';
import { masterUp, sshCall, sshTarget } from '../runtime/standalone/ssh.ts';
import {
  createSessionStore,
  type SessionRecord,
} from '../runtime/standalone/store.ts';

const hostConfig = (name: string): RemoteHost => ({
  name,
  ssh: name,
  maxTurns: 2,
  roles: ['builder', 'review'],
  providers: ['claude'],
});

/**
 * A stand-in for every relayed program: it prints what it was run with (its
 * arguments, folder, environment, standard input and each temporary file it
 * was handed), waits for `wait:<path>` to exist, and writes `mark:<path>` as
 * it ends.
 */
const STAND_IN = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const files = {};
for (const arg of args) {
  const path = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
  if (path.includes('crewmill-relay-') && fs.existsSync(path)) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    files[path] = {
      text: fs.readFileSync(path, 'utf8'),
      mode: fs.statSync(path).mode & 0o777,
      dirMode: fs.statSync(dir).mode & 0o777,
    };
  }
}
const words = args.flatMap((arg) => arg.split(' '));
const start = words.find((arg) => arg.startsWith('start:'));
if (start) fs.writeFileSync(start.slice(6), '');
const wait = words.find((arg) => arg.startsWith('wait:'));
const mark = words.find((arg) => arg.startsWith('mark:'));
const finish = () => {
  if (mark) fs.writeFileSync(mark.slice(5), 'ran');
  process.stdout.write(JSON.stringify({
    args,
    cwd: process.cwd(),
    env: process.env,
    stdin: fs.readFileSync(0, 'utf8'),
    files,
  }));
  process.stderr.write('stand-in stderr\\n');
  process.exitCode = Number(process.env.STAND_IN_EXIT ?? 0);
};
if (wait) {
  const timer = setInterval(() => {
    if (fs.existsSync(wait.slice(5))) { clearInterval(timer); finish(); }
  }, 20);
} else finish();
`;

const relays: Relay[] = [];
afterEach(async () => {
  await Promise.all(relays.splice(0).map((relay) => relay.drain()));
});

function setup(
  options: Partial<
    Pick<
      ConstructorParameters<typeof Relay>[0],
      | 'responses'
      | 'timeoutMs'
      | 'graceMs'
      | 'perSession'
      | 'total'
      | 'programs'
    >
  > = {},
) {
  // A short home: the relay's sockets are in it, and a Unix socket's name
  // is at most 103 bytes.
  const root = realpathSync(testTempDir('r-'));
  const home = root;
  mkdirSync(join(home, 'product'), { recursive: true });
  const standIn = join(root, 'stand-in.cjs');
  writeFileSync(standIn, STAND_IN);
  const program = [process.execPath, standIn];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    // The relay job's own variables, which no relayed command may act on.
    PASEO_AGENT_ID: 'relay-paseo-agent',
    CREWMILL_SESSION_ID: 'relay-session',
    FACTORY_AGENT_ROLE: 'lead',
    FACTORY_PROJECT_ID: 'relay-project',
    FACTORY_INSTALLATION_HOME: '/elsewhere',
    FACTORY_HOME: '/elsewhere/home',
    GH_TOKEN: 'relay-gh-token',
    RELAY_JOB_SECRET: 'relay-job-secret',
  };
  const store = createSessionStore({ home, env });
  const opens: string[] = [];
  const closes: string[] = [];
  const open: OpenLink = async (host) => {
    opens.push(host.name);
    let end = () => {};
    const closed = new Promise<void>((done) => (end = done));
    return {
      closed,
      close: () => {
        closes.push(host.name);
        end();
      },
    };
  };
  const says: string[] = [];
  const make = () => {
    const relay = new Relay({
      home,
      env,
      open,
      programs: { crewmill: program, 'crewmill-task': program, gh: program },
      say: (line) => says.push(line),
      ...options,
    });
    relays.push(relay);
    return relay;
  };
  /** A session placed on `host` with a running turn whose token is returned. */
  const session = (
    host: string,
    fields: Partial<SessionRecord> = {},
  ): { id: string; token: string } => {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const at = new Date().toISOString();
    store.create({
      version: 1,
      id,
      role: 'backend-a',
      labels: { team: 'example', role: 'backend-a' },
      entry: { provider: 'claude' },
      cwd: '/srv/runner/worktrees/x',
      env: { FACTORY_AGENT_ROLE: 'backend-a' },
      provider: { sessionId: '', started: false },
      status: 'running',
      costUsd: 0,
      turns: 1,
      turn: {
        n: 1,
        pid: 4242,
        startedAt: at,
        deadline: new Date(Date.now() + 3600_000).toISOString(),
        relayTokenHash: relayTokenHash(token),
      },
      host,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
      ...fields,
    });
    return { id, token };
  };
  const client = async (
    host: string,
    token: string,
    command: string,
    args: string[],
    extra: {
      stdin?: string;
      waitMs?: number;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) => {
    let out = '';
    let err = '';
    const code = await runClient({
      command,
      args,
      env: {
        ...extra.env,
        CREWMILL_RELAY_TOKEN: token,
        CREWMILL_RELAY_SOCKET: relaySocket(home, host),
      },
      stdin: () => Buffer.from(extra.stdin ?? ''),
      out: (data) => (out += data.toString('utf8')),
      err: (text) => (err += text),
      waitMs: extra.waitMs ?? 2000,
      git: (gitArgs) =>
        gitArgs[0] === 'status' ? '' : 'c0ffee'.padEnd(40, '0') + '\n',
    });
    let ran: {
      args: string[];
      cwd: string;
      env: Record<string, string>;
      stdin: string;
      files: Record<string, { text: string; mode: number; dirMode: number }>;
    } | null;
    try {
      ran = JSON.parse(out);
    } catch {
      ran = null;
    }
    return { code, out, err, ran };
  };
  const log = () =>
    existsSync(join(home, 'relay.log'))
      ? readFileSync(join(home, 'relay.log'), 'utf8').trim().split('\n')
      : [];
  return {
    root,
    home,
    env,
    store,
    make,
    session,
    client,
    log,
    opens,
    closes,
    says,
  };
}

async function gitFixture(timeoutMs = 20_000) {
  const t = setup({ timeoutMs, graceMs: 300 });
  const trace = join(t.home, 'git-events');
  t.env.GIT_TRACE2_EVENT = trace;
  const relay = t.make();
  await relay.serve([hostConfig('b1')]);
  const runner = join(t.root, 'runner');
  relayClients(runner, 'default');
  symlinkSync(relaySocket(t.home, 'b1'), join(runner, 'relay.sock'));
  const checkout = exampleProjectCheckout(join(t.home, 'product'));
  const upstream = join(t.root, 'origin.git');
  const local = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  local(t.root, 'clone', '--quiet', '--bare', checkout, upstream);
  local(checkout, 'remote', 'add', 'origin', upstream);
  local(checkout, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
  const remote = join(runner, 'checkout');
  const git = async (who: string, ...args: string[]) =>
    (
      await promisify(execFile)('git', args, {
        cwd: runner,
        env: {
          ...t.env,
          PATH: join(runner, 'bin') + ':' + process.env.PATH,
          CREWMILL_RELAY_TOKEN: who,
        },
        timeout: 20000,
      })
    ).stdout.trim();
  return { t, checkout, upstream, local, remote, git, trace, runner, relay };
}

test('the helper retries an explicit drain after its header and stops on refusal', async () => {
  const home = realpathSync(testTempDir('g-'));
  relayClients(home, 'default');
  let count = 0;
  const sock = join(home, 'relay.sock');
  const server = createServer((client) => {
    client.write(JSON.stringify({ relay: RELAY_PROTOCOL, ready: true }) + '\n');
    client.once('data', () =>
      client.end(
        JSON.stringify(
          ++count === 1 ? { draining: true } : { refused: 'wrong host' },
        ) + '\n',
      ),
    );
  });
  await new Promise<void>((done) => server.listen(sock, done));
  try {
    await expect(
      promisify(execFile)('git', ['ls-remote', 'crewmill::factory', 'HEAD'], {
        cwd: home,
        env: {
          HOME: home,
          PATH: join(home, 'bin') + ':' + process.env.PATH,
          CREWMILL_RELAY_TOKEN: randomBytes(32).toString('base64url'),
        },
        timeout: 10000,
      }),
    ).rejects.toThrow('wrong host');
    expect(count).toBe(2);
  } finally {
    server.close();
  }
});

test('a returning runner cannot push or run tasks for a released builder while the successor can', async () => {
  const { t, git, remote, upstream, local } = await gitFixture();
  const workspaceId = 'ws-123456789abc';
  const cwd = '/srv/runner/worktrees/x';
  mkdirSync(join(t.home, 'workspaces'));
  writeFileSync(
    join(t.home, 'workspaces', workspaceId + '.json'),
    JSON.stringify({
      version: 1,
      id: workspaceId,
      isolation: 'worktree',
      cwd,
      branch: 'topic',
      host: 'b1',
      createdAt: new Date().toISOString(),
    }),
  );
  const old = t.session('b1', { workspaceId });
  await git(old.token, 'clone', 'crewmill::factory', remote);
  t.store.update(old.id, (one) => {
    const idle = { ...one };
    delete idle.turn;
    return { ...idle, status: 'idle' };
  });
  const runtime = createStandaloneRuntime({
    home: t.home,
    env: t.env,
    run: realRunner,
  });
  runtime.checkBuilder!(old.id, '1', () => true);
  runtime.releaseBuilder!(
    old.id,
    'removed',
    true,
    'main',
    () => undefined,
    () => {},
  );
  expect(() => runtime.workspace.archive(workspaceId)).toThrow(old.id);
  const task = (token: string) =>
    t.client('b1', token, 'crewmill-task', ['show', 'pr:4']);
  expect((await task(old.token)).code).toBe(EXIT_REFUSED);
  const push = (token: string) =>
    git(token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic');
  await expect(push(old.token)).rejects.toThrow();
  expect(local(upstream, 'branch', '--list', 'topic')).toBe('');
  const fresh = t.session('b1', { workspaceId });
  expect((await task(fresh.token)).code).toBe(0);
  await push(fresh.token);
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
});

test.each(['ended', 'archived'])(
  'a turn %s between receive-pack advertisement and the update revokes the push',
  async (state) => {
    const { t, git, remote, upstream, local } = await gitFixture();
    const workspaceId = 'ws-123456789abc';
    mkdirSync(join(t.home, 'workspaces'));
    writeFileSync(
      join(t.home, 'workspaces', workspaceId + '.json'),
      JSON.stringify({ branch: 'topic', host: 'b1' }),
    );
    const { id, token } = t.session('b1', { workspaceId });
    await git(token, 'clone', 'crewmill::factory', remote);
    // pre-push runs after receive-pack advertises its refs.
    standIn(
      join(remote, '.git/hooks/pre-push'),
      '#!/bin/sh\ntouch advertised\nwhile test ! -f proceed; do sleep 0.05; done\n',
    );
    const pushing = expect(
      git(token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic'),
    ).rejects.toThrow('turn no longer active');
    try {
      await vi.waitFor(
        () => expect(existsSync(join(remote, 'advertised'))).toBe(true),
        { timeout: 10000 },
      );
      t.store.update(id, (record) => {
        if (state === 'archived')
          return {
            ...record,
            status: 'archived',
            archivedAt: new Date().toISOString(),
          };
        const ended = { ...record };
        delete ended.turn;
        return { ...ended, status: 'idle' };
      });
    } finally {
      writeFileSync(join(remote, 'proceed'), '');
      await pushing;
    }
    expect(local(upstream, 'branch', '--list', 'topic')).toBe('');
  },
);

test('a stalled receiver leaves other readers free and EOF and draining end the service', async () => {
  const { t, runner, relay, git } = await gitFixture(6500);
  const { token } = t.session('b1');
  const open = async () => {
    const client = spawn(
      join(runner, 'bin', 'git-remote-crewmill'),
      ['origin', 'factory'],
      {
        cwd: runner,
        env: { ...t.env, CREWMILL_RELAY_TOKEN: token },
      },
    );
    const exit = new Promise<void>((resolve) =>
      client.once('close', () => resolve()),
    );
    client.stdin.on('error', () => {});
    client.stdin.write('connect git-receive-pack\n');
    let answer = '';
    for await (const chunk of client.stdout.iterator({
      destroyOnReturn: false,
    })) {
      answer += chunk.toString();
      if (answer.endsWith('0000')) break;
    }
    expect(answer).toContain('refs/heads/main');
    client.stdout.resume();
    return { client, exit };
  };
  const one = await open();
  try {
    // The relay cannot clear a ref lock while this reader is still live.
    const stale = join(t.home, 'relay/b1/factory.git/refs/heads/main.lock');
    writeFileSync(stale, '');
    const other = t.session('b1');
    expect(
      await git(other.token, 'ls-remote', 'crewmill::factory', 'HEAD'),
    ).toContain('HEAD');
    expect(existsSync(stale)).toBe(true);
    one.client.stdin.end();
    await one.exit;
  } finally {
    one.client.kill();
  }
  const idle = await open();
  expect(
    existsSync(join(t.home, 'relay/b1/factory.git/refs/heads/main.lock')),
  ).toBe(false);
  try {
    await relay.drain();
    await idle.exit;
  } finally {
    idle.client.kill();
  }
});

test('a refresh prunes an old name before creating a nested branch in either direction', async () => {
  const { t, git, local, checkout } = await gitFixture();
  const { token } = t.session('b1');
  const create = (branch: string) =>
    local(checkout, 'push', '--quiet', 'origin', 'HEAD:refs/heads/' + branch);
  const refs = () =>
    git(token, 'ls-remote', 'crewmill::factory', 'refs/heads/feature*');
  create('feature');
  expect(await refs()).toContain('refs/heads/feature');
  let old = 'feature';
  for (const branch of ['feature/child', 'feature']) {
    local(checkout, 'push', '--quiet', 'origin', ':refs/heads/' + old);
    create(branch);
    utimesSync(
      join(t.home, 'relay/b1/factory.git/last-fetch'),
      new Date(0),
      new Date(0),
    );
    expect(await refs()).toBe(
      local(checkout, 'rev-parse', 'HEAD') + '\trefs/heads/' + branch,
    );
    old = branch;
  }
});

test('relay rejects private identities even with local hooks bypassed', async () => {
  const { remote, upstream, local, git, token, t, checkout } =
    await pushingFixture(20000);
  const bare = join(t.home, 'relay/b1/factory.git');
  const absent = (id: string) => {
    for (const repo of [bare, upstream])
      expect(() => local(repo, 'cat-file', '-e', id)).toThrow();
  };
  const bad = 'private@example.org';
  const good = 'builder@users.noreply.github.com';
  const commit = (email: string, author: string) => {
    local(
      remote,
      '-c',
      'user.name=Builder',
      '-c',
      'user.email=' + email,
      'commit',
      '--allow-empty',
      '--author=Builder <' + author + '>',
      '-m',
      'work',
    );
    return local(remote, 'rev-parse', 'HEAD');
  };
  const push = (...args: string[]) =>
    git(
      token,
      '-C',
      remote,
      'push',
      '--no-verify',
      ...args,
      'origin',
      'HEAD:refs/heads/topic',
    );
  for (const field of ['author', 'committer']) {
    const sha = field === 'author' ? commit(good, bad) : commit(bad, good);
    const tip = commit(good, good);
    const error = await push().then(
      () => '',
      (e) => String(e.stderr),
    );
    expect(error).toContain(sha + ': ' + field);
    expect(error).toContain('--reset-author');
    expect(error).not.toContain(bad);
    for (const id of [sha, tip]) absent(id);
    local(remote, 'reset', '--hard', 'HEAD~2');
  }
  const base = local(remote, 'rev-parse', 'HEAD');
  local(remote, 'config', 'user.name', 'Builder');
  local(remote, 'config', 'user.email', good);
  local(remote, 'tag', '-a', 'probe', '-m', 'probe');
  const tag = local(remote, 'rev-parse', 'refs/tags/probe');
  await expect(
    git(
      token,
      '-C',
      remote,
      'push',
      '--no-verify',
      'origin',
      'refs/tags/probe:refs/heads/topic',
    ),
  ).rejects.toThrow('push a commit');
  absent(tag);

  const topic = commit(good, good);
  local(bare, 'update-ref', '-d', 'refs/heads/main');
  await expect(push()).rejects.toThrow('cannot read commit identities');
  absent(topic);
  local(bare, 'fetch', 'origin', 'main:refs/heads/main');
  await push();
  expect(local(upstream, 'rev-parse', 'topic')).toBe(topic);

  local(
    checkout,
    '-c',
    'user.name=Legacy',
    '-c',
    'user.email=' + bad,
    'commit',
    '--allow-empty',
    '-m',
    'legacy',
  );
  local(checkout, 'push', 'origin', 'HEAD:refs/heads/main');
  utimesSync(join(bare, 'last-fetch'), new Date(0), new Date(0));
  await git(token, '-C', remote, 'fetch', 'origin');
  expect(local(remote, 'rev-parse', 'origin/main')).toBe(
    local(upstream, 'rev-parse', 'main'),
  );
  local(remote, 'merge', '--no-ff', '-m', 'merge', 'origin/main');
  await push();
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
  local(remote, 'reset', '--hard', base);
  local(remote, 'commit', '--allow-empty', '-m', 'rewritten');
  await push('--force');
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
});

async function pushingFixture(deadline: number) {
  const setup = await gitFixture(deadline);
  const { t, git, remote } = setup;
  const workspaceId = 'ws-123456789abc';
  mkdirSync(join(t.home, 'workspaces'));
  writeFileSync(
    join(t.home, 'workspaces', workspaceId + '.json'),
    JSON.stringify({ branch: 'topic', host: 'b1' }),
  );
  const { id, token } = t.session('b1', { workspaceId });
  await git(token, 'clone', 'crewmill::factory', remote);
  const push = () =>
    git(token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic');
  return { ...setup, id, push, token };
}

test('drain lets a quiet upstream receive finish after slow client tests', async () => {
  const { push, local, remote, upstream, relay } = await pushingFixture(12000);
  standIn(join(remote, '.git/hooks/pre-push'), '#!/bin/sh\nsleep 1\n');
  standIn(
    join(upstream, 'hooks/pre-receive'),
    '#!/bin/sh\ntouch receiving\nsleep 4\n',
  );
  const pending = push();
  await vi.waitFor(
    () => expect(existsSync(join(upstream, 'receiving'))).toBe(true),
    { timeout: 10000 },
  );
  await Promise.all([relay.drain(), pending]);
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
});

test('a slow pre-push hook can run until the same overall deadline as a pack', async () => {
  const { push, local, remote, upstream } = await pushingFixture(9000);
  standIn(join(remote, '.git/hooks/pre-push'), '#!/bin/sh\nsleep 3.5\n');
  await push();
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
});

test('a forced stop during the upstream receive reports an unknown push outcome', async () => {
  const { push, upstream, t, id } = await pushingFixture(20000);
  standIn(
    join(upstream, 'hooks/pre-receive'),
    '#!/bin/sh\ntouch receiving\nsleep 20\n',
  );
  const pending = expect(push()).rejects.toThrow(
    'read the remote ref before pushing again',
  );
  await vi.waitFor(
    () => expect(existsSync(join(upstream, 'receiving'))).toBe(true),
    { timeout: 10000 },
  );
  t.store.update(id, (current) => ({
    ...current,
    status: 'archived',
    archivedAt: new Date().toISOString(),
  }));
  terminateRequests(t.home, id);
  await pending;
  expect(t.log().join('\n')).toContain('outcome unknown: forced stop');
});

test('overall timeout during the upstream push reports the uncertainty and the safe next read', async () => {
  const { push, upstream } = await pushingFixture(6500);
  standIn(
    join(upstream, 'hooks/pre-receive'),
    "#!/bin/sh\ntrap '' TERM\necho $$ > receiving\nsleep 12\n",
  );
  await expect(push()).rejects.toThrow(
    'read the remote ref before pushing again',
  );
  const hook = Number(readFileSync(join(upstream, 'receiving'), 'utf8'));
  expect(hook).toBeGreaterThan(1);
  await vi.waitFor(() => expect(() => process.kill(hook, 0)).toThrow(/ESRCH/), {
    timeout: 3000,
  });
});

test('an unreadable session at the hook refuses the push without installation paths or a stack', async () => {
  const { push, local, t, id, remote, upstream } = await pushingFixture(12000);
  standIn(
    join(remote, '.git/hooks/pre-push'),
    '#!/bin/sh\ntouch advertised\nwhile test ! -f proceed; do sleep 0.05; done\n',
  );
  const pushing = push().catch((error: { stderr: string }) => error.stderr);
  try {
    await vi.waitFor(
      () => expect(existsSync(join(remote, 'advertised'))).toBe(true),
      { timeout: 10000 },
    );
    writeFileSync(join(t.home, 'sessions', id + '.json'), '{');
  } finally {
    writeFileSync(join(remote, 'proceed'), '');
  }
  const error = await pushing;
  expect(error).toContain('policy failed');
  expect(error).not.toContain(t.home);
  expect(error).not.toMatch(/at .*\.ts:|Error:|node:internal/);
  expect(local(upstream, 'branch', '--list', 'topic')).toBe('');
});

test('a service PID reused by another user cannot block the next fetch', async () => {
  const { t, git } = await gitFixture();
  const { token } = t.session('b1');
  const users = join(t.home, 'relay/b1/factory.git/services');
  mkdirSync(users, { recursive: true });
  const stale = join(users, '2000000000');
  writeFileSync(stale, '');
  // Simulate the kernel response without probing another user's processes.
  const preload = join(t.home, 'group.mjs');
  writeFileSync(
    preload,
    `const signal=process.kill;
 process.kill=(pid,sig)=>{
   if(pid===-2000000000 && sig===0) throw Object.assign(Error('permission denied'),{code:'EPERM'});
   return signal(pid,sig);
 };`,
  );
  t.env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
  expect(await git(token, 'ls-remote', 'crewmill::factory', 'HEAD')).toContain(
    'HEAD',
  );
  expect(existsSync(stale)).toBe(false);
});

test('a registered project applies seats added at the installation root to Git pushes', async () => {
  const { t, local, git, remote, upstream } = await gitFixture();
  const project = 'projects/alpha';
  local(t.home, 'clone', '--quiet', upstream, join(t.home, project, 'product'));
  writeFileSync(
    join(t.home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'alpha', home: project, repo: 'acme/shop', enabled: true },
      ],
    }),
  );
  commitOperations(operationsPath(t.home, 'acme/shop'), {
    addBuilderSeats: [
      { role: 'builder-c', key: 'builderC', row: 'Builder C', label: 'web' },
    ],
  });
  const workspaceId = 'ws-123456789abc';
  mkdirSync(join(t.home, 'workspaces'));
  writeFileSync(
    join(t.home, 'workspaces', workspaceId + '.json'),
    JSON.stringify({ branch: 'topic', host: 'b1' }),
  );
  const { token } = t.session('b1', {
    workspaceId,
    role: 'builder-c',
    env: { FACTORY_PROJECT_ID: 'alpha', FACTORY_AGENT_ROLE: 'builder-c' },
  });
  await git(token, 'clone', 'crewmill::alpha', remote);
  await git(token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic');
  expect(local(upstream, 'rev-parse', 'topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
});

test('the product can prune a parent after a relay refresh without breaking pack traversal', async () => {
  const { t, git, checkout, local, remote } = await gitFixture();
  const { token } = t.session('b1');
  const commit = (parent: string) =>
    local(
      checkout,
      '-c',
      'user.name=Builder',
      '-c',
      'user.email=builder@users.noreply.github.com',
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      parent,
      '-m',
      'pull',
    );
  const parent = commit('HEAD');
  const publish = (hash: string) =>
    local(checkout, 'push', '--quiet', 'origin', hash + ':refs/pull/7/head');
  publish(parent);
  await git(token, 'ls-remote', 'crewmill::factory', 'HEAD');
  const child = commit(parent);
  publish(child);
  utimesSync(
    join(t.home, 'relay/b1/factory.git/last-fetch'),
    new Date(0),
    new Date(0),
  );
  await git(token, 'ls-remote', 'crewmill::factory', 'HEAD');
  local(checkout, 'gc', '--prune=now');
  expect(() => local(checkout, 'cat-file', '-e', parent)).toThrow();
  local(t.root, 'init', '--quiet', remote);
  await git(
    token,
    '-C',
    remote,
    'fetch',
    'crewmill::factory',
    'refs/pull/7/head',
  );
  expect(local(remote, 'rev-parse', 'FETCH_HEAD^')).toBe(parent);
});

test('reports an upstream refresh error without disclosing the installation path', async () => {
  const { t, git, local, checkout } = await gitFixture();
  const { token } = t.session('b1');
  local(
    checkout,
    'remote',
    'set-url',
    'origin',
    join(t.root, 'inaccessible.git'),
  );
  await expect(
    git(token, 'ls-remote', 'crewmill::factory', 'HEAD'),
  ).rejects.toThrow('upstream refresh failed');
  expect(t.log().join('\n')).toContain('upstream refresh failed');
  expect(t.log().join('\n')).not.toContain('inaccessible.git');
});

test('a workspace grant can fetch only its own project before the first turn and ends after the fetch', async () => {
  const { t, checkout, local, git, remote } = await gitFixture();
  const grant = issueFetchGrant(t.home, 'b1', 'factory');
  expect(permitsFetch(t.home, 'b2', 'factory', grant.token)).toBe(false);
  expect(permitsFetch(t.home, 'b1', 'factory', grant.token)).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120001);
  try {
    expect(permitsFetch(t.home, 'b1', 'factory', grant.token)).toBe(false);
  } finally {
    clock.mockRestore();
  }
  try {
    await git(grant.token, 'clone', 'crewmill::factory', remote);
    expect(local(remote, 'rev-parse', 'HEAD')).toBe(
      local(checkout, 'rev-parse', 'HEAD'),
    );
    await expect(
      git(grant.token, 'ls-remote', 'crewmill::another'),
    ).rejects.toThrow('running turn');
    await expect(
      git(grant.token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/other'),
    ).rejects.toThrow('running turn');
  } finally {
    grant.revoke();
  }
  await expect(
    git(grant.token, '-C', remote, 'fetch', 'origin'),
  ).rejects.toThrow('running turn');
});

test('a missing checkout proves the relay answered through the installed Git helper', async () => {
  const { t, runner } = await gitFixture();
  const project = 'missing';
  const token = issueGitProbe(t.home, 'b1', project);
  expect(await readProbeHead(runner, { project, token })).toEqual({
    relay: true,
    gitProbe: false,
  });
  expect(t.log().join('\n')).toContain('not registered');
});

test('a timed out check stops the waiting Git helper', async () => {
  const { t, runner } = await gitFixture();
  unlinkSync(join(runner, 'relay.sock'));
  const pid = join(runner, 'helper.pid');
  const helper = join(runner, 'bin', 'git-remote-crewmill');
  const script = readFileSync(helper, 'utf8');
  writeFileSync(
    helper,
    script.replace('#!/bin/sh', () => `#!/bin/sh\necho $$ > "${pid}"`),
  );
  const token = issueGitProbe(t.home, 'b1', 'factory');
  expect(
    await readProbeHead(runner, { project: 'factory', token }, 1500),
  ).toEqual({
    relay: false,
    gitProbe: false,
  });
  expect(() => process.kill(Number(readFileSync(pid, 'utf8')), 0)).toThrow(
    /ESRCH/,
  );
});

test('overlapping checks retain both grants for the same destination', () => {
  const t = setup();
  const first = issueGitProbe(t.home, 'b1', 'factory');
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 30000);
  try {
    const second = issueGitProbe(t.home, 'b1', 'factory');
    for (const token of [first, second])
      expect(permitsHead(t.home, 'b1', 'factory', token)).toBe(true);
    clock.mockReturnValue(start + 60001);
    expect(permitsHead(t.home, 'b1', 'factory', first)).toBe(false);
    expect(permitsHead(t.home, 'b1', 'factory', second)).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test('hosts check through the installed helper returns only relay and HEAD status, and a real fetch cannot obtain objects', async () => {
  const { t, runner, git } = await gitFixture();
  const token = issueGitProbe(t.home, 'b1', 'factory');
  expect(await readProbeHead(runner, { project: 'factory', token })).toEqual({
    relay: true,
    gitProbe: true,
  });
  expect(t.log().join('\n')).not.toContain(token);
  const dest = join(runner, 'work');
  execFileSync('git', ['init', '--quiet', dest]);
  await expect(
    git(token, '-C', dest, 'fetch', 'crewmill::factory', 'HEAD'),
  ).rejects.toThrow();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60001);
  try {
    await expect(
      git(token, 'ls-remote', 'crewmill::factory', 'HEAD'),
    ).rejects.toThrow(/running turn/);
  } finally {
    clock.mockRestore();
  }
});

test('a host probe reads only HEAD through the installed helper without a running turn', async () => {
  const { t, checkout, local, git, remote } = await gitFixture();
  const token = issueGitProbe(t.home, 'b1', 'factory');
  expect(await git(token, 'ls-remote', 'crewmill::factory', 'HEAD')).toBe(
    local(checkout, 'rev-parse', 'HEAD') + '\tHEAD',
  );
  expect(await git(token, 'ls-remote', 'crewmill::factory')).toBe(
    local(checkout, 'rev-parse', 'HEAD') + '\tHEAD',
  );
  await expect(
    git(token, 'clone', 'crewmill::factory', remote),
  ).rejects.toThrow();
  await expect(
    git(
      token,
      '-C',
      checkout,
      'push',
      'crewmill::factory',
      'HEAD:refs/heads/probe',
    ),
  ).rejects.toThrow('only read HEAD');
  await expect(
    git(token, 'ls-remote', 'crewmill::another', 'HEAD'),
  ).rejects.toThrow('running turn');
  expect(permitsHead(t.home, 'b2', 'factory', token)).toBe(false);
  expect(await t.client('b1', token, 'gh', ['pr', 'view', '4'])).toMatchObject({
    code: EXIT_REFUSED,
  });
  expect(permitsHead(t.home, 'b1', 'factory', token)).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60001);
  try {
    expect(permitsHead(t.home, 'b1', 'factory', token)).toBe(false);
  } finally {
    clock.mockRestore();
  }
  expect(existsSync(join(t.home, 'relay', 'b1', 'factory.git'))).toBe(false);
  expect(t.log().join('\n')).not.toContain(token);
});

test('git refreshes once under concurrent reads and caches the advertisement for 30 seconds', async () => {
  const { t, git, trace } = await gitFixture();
  const { token } = t.session('b1');
  const run = (...args: string[]) => git(token, ...args);
  await run('ls-remote', 'crewmill::factory', 'HEAD');
  const stamp = join(t.home, 'relay/b1/factory.git/last-fetch');
  const first = statSync(stamp).mtimeMs;
  await run('ls-remote', 'crewmill::factory', 'HEAD');
  expect(statSync(stamp).mtimeMs).toBe(first);
  utimesSync(stamp, new Date(0), new Date(0));
  await Promise.all([
    run('ls-remote', 'crewmill::factory', 'HEAD'),
    run('ls-remote', 'crewmill::factory', 'HEAD'),
  ]);
  expect(statSync(stamp).mtimeMs).toBeGreaterThan(first);
  const fetches = readFileSync(trace, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === 'cmd_name' && event.name === 'fetch');
  expect(fetches).toHaveLength(2);
});

test('real git clients clone, fetch pull heads and push through the host socket under branch and upstream policy', async () => {
  const { t, checkout, upstream, local, remote, git } = await gitFixture();
  const adopted = 'refs/heads/backend-b/adopted';
  local(checkout, 'push', '--quiet', 'origin', 'HEAD:' + adopted);
  const workspaceId = 'ws-123456789abc';
  mkdirSync(join(t.home, 'workspaces'));
  writeFileSync(
    join(t.home, 'workspaces', workspaceId + '.json'),
    JSON.stringify({ branch: 'topic', host: 'b1', isolation: 'worktree' }),
  );
  const { token, id } = t.session('b1', { workspaceId });
  const review = t.session('b1', { workspaceId, labels: { review: 'g5' } });
  await expect(
    git(token, 'ls-remote', 'crewmill::other', 'HEAD'),
  ).rejects.toThrow('session project');
  await git(token, 'clone', 'crewmill::factory', remote);
  expect(local(remote, 'remote', 'get-url', 'origin')).toBe(
    'crewmill::factory',
  );
  const run = (...args: string[]) => git(token, '-C', remote, ...args);
  await run('fetch', 'origin', 'refs/pull/7/head');
  expect(local(remote, 'rev-parse', 'FETCH_HEAD')).toBe(
    local(checkout, 'rev-parse', 'HEAD'),
  );
  await run('switch', '-c', 'topic');
  await run(
    '-c',
    'user.name=Builder',
    '-c',
    'user.email=builder@users.noreply.github.com',
    'commit',
    '--allow-empty',
    '-m',
    'work',
  );
  await expect(
    git(review.token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic'),
  ).rejects.toThrow('only builders');
  const lead = t.session('b1', {
    workspaceId,
    role: 'lead',
    env: { FACTORY_AGENT_ROLE: 'lead' },
  });
  await expect(
    git(lead.token, '-C', remote, 'push', 'origin', 'HEAD:refs/heads/topic'),
  ).rejects.toThrow('only builders');
  await expect(run('push', 'origin', 'HEAD:refs/tags/new')).rejects.toThrow(
    'only branches',
  );
  await expect(run('push', 'origin', 'HEAD:refs/heads/other')).rejects.toThrow(
    'workspace branch',
  );
  const path = join(t.home, 'workspaces', workspaceId + '.json');
  const original = readFileSync(path, 'utf8');
  writeFileSync(
    path,
    JSON.stringify({ ...JSON.parse(original), branch: 'main' }),
  );
  await expect(run('push', 'origin', 'HEAD:refs/heads/main')).rejects.toThrow(
    'base branch',
  );
  writeFileSync(path, original);
  await run('push', 'origin', 'HEAD:refs/heads/topic');
  expect(local(upstream, 'rev-parse', 'refs/heads/topic')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
  await expect(run('push', 'origin', ':refs/heads/topic')).rejects.toThrow(
    'deletion',
  );
  // A session inherits only its own active claims in this project's event log.
  const by = 'backend-a:' + id.slice(0, 8);
  const utc = (at: number) => new Date(at).toISOString().slice(0, 19) + 'Z';
  const now = utc(Date.now());
  const event = (
    by: string,
    subject: string,
    fields: Record<string, unknown>,
    state?: string,
  ) => JSON.stringify({ v: 1, ts: now, by, subject, op: 'set', fields, state });
  const pull = (
    n: number,
    branch: string,
    fork: boolean,
    owner?: string,
    owner_role?: string,
  ) =>
    event(
      'collector:github',
      'pr:' + n,
      { branch, foreign_head: fork, refs: ['issue:7'], owner, owner_role },
      'draft',
    );
  writeFileSync(
    join(t.home, 'events.jsonl'),
    [
      event('collector:backlog', 'issue:7', {}, 'open'),
      event(by, 'issue:7', {
        claimed_by: by,
        claimed_at: now,
        claim_until: utc(Date.now() + 3600000),
      }),
      pull(1, 'backend-b/fork', true),
      pull(2, 'backend-b/adopted', false, undefined, 'backend-a'),
      pull(4, 'backend-b/other-role', false, undefined, 'backend-b'),
      pull(3, 'backend-b/owned', false, review.id),
      '',
    ].join('\n'),
  );
  await expect(
    run('push', 'origin', 'HEAD:refs/heads/backend-b/fork'),
  ).rejects.toThrow('claimed same-repository');
  await expect(
    git(
      t.session('b1').token,
      '-C',
      remote,
      'push',
      'origin',
      'HEAD:refs/heads/backend-b/adopted',
    ),
  ).rejects.toThrow('claimed same-repository');
  await expect(
    run('push', 'origin', 'HEAD:refs/heads/backend-b/owned'),
  ).rejects.toThrow('claimed same-repository');
  await expect(
    run('push', 'origin', 'HEAD:refs/heads/backend-b/other-role'),
  ).rejects.toThrow('claimed same-repository');
  await expect(
    git(
      review.token,
      '-C',
      remote,
      'push',
      'origin',
      'HEAD:refs/heads/backend-b/adopted',
    ),
  ).rejects.toThrow('only builders');
  await run('push', 'origin', 'HEAD:refs/heads/backend-b/adopted');
  expect(local(upstream, 'rev-parse', 'backend-b/adopted')).toBe(
    local(remote, 'rev-parse', 'HEAD'),
  );
  await run(
    '-c',
    'user.name=Builder',
    '-c',
    'user.email=builder@users.noreply.github.com',
    'commit',
    '--allow-empty',
    '-m',
    'again',
  );
  local(
    checkout,
    'push',
    '--quiet',
    '--force',
    'origin',
    'HEAD:refs/heads/backend-b/adopted',
  );
  for (const flag of [[], ['--force']]) {
    await expect(
      run('push', ...flag, 'origin', 'HEAD:refs/heads/backend-b/adopted'),
    ).rejects.toThrow('stale info');
  }
  expect(local(upstream, 'rev-parse', 'backend-b/adopted')).toBe(
    local(checkout, 'rev-parse', 'HEAD'),
  );
  standIn(
    join(upstream, 'hooks/pre-receive'),
    '#!/bin/sh\necho upstream-denial >&2\nexit 1\n',
  );
  await expect(run('push', 'origin', 'HEAD:refs/heads/topic')).rejects.toThrow(
    'upstream-denial',
  );
  expect(
    local(
      join(t.home, 'relay/b1/factory.git'),
      'rev-parse',
      'refs/heads/topic',
    ),
  ).toBe(local(upstream, 'rev-parse', 'refs/heads/topic'));
}, 90000);

describe('the command relay', () => {
  test('serves a socket per host and runs a request only for a turn running on that host, by its token', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1'), hostConfig('b2')]);
    expect(t.opens.sort()).toEqual(['b1', 'b2']);
    for (const host of ['b1', 'b2'])
      expect(statSync(relaySocket(t.home, host)).mode & 0o777).toBe(0o600);
    expect(statSync(join(t.home, 'relay')).mode & 0o777).toBe(0o700);

    const one = t.session('b1');
    const ran = await t.client('b1', one.token, 'crewmill-task', [
      'show',
      'pr:4',
    ]);
    expect(ran.code).toBe(0);
    expect(ran.ran?.args).toEqual(['show', 'pr:4']);
    expect(ran.err).toBe('stand-in stderr\n');
    expect(ran.ran?.env.CREWMILL_SESSION_ID).toBe(one.id);

    // The same token on another host's socket.
    const other = await t.client('b2', one.token, 'crewmill-task', [
      'show',
      'pr:4',
    ]);
    expect(other.code).toBe(EXIT_REFUSED);
    expect(other.err).toMatch(/no turn running on host b2 holds this token/);
    // A token no turn holds.
    const unknown = await t.client(
      'b1',
      randomBytes(32).toString('base64url'),
      'crewmill-task',
      ['show', 'pr:4'],
    );
    expect(unknown.code).toBe(EXIT_REFUSED);
    // The turn ends: its token is refused from then on.
    t.store.update(one.id, (record) => {
      const rest = { ...record };
      delete rest.turn;
      return { ...rest, status: 'idle' };
    });
    const ended = await t.client('b1', one.token, 'crewmill-task', [
      'show',
      'pr:4',
    ]);
    expect(ended.code).toBe(EXIT_REFUSED);
    expect(ended.err).toMatch(/no turn running on host b1/);
    expect(t.log()).toHaveLength(4);

    // A turn whose CLI ended on its host with output still to hand over, and
    // one sent SIGKILL that the supervisor still waits for: neither acts.
    const at = new Date().toISOString();
    for (const turn of [
      { exitedAt: at },
      { stopping: { at, why: 'timed-out' as const, killedAt: at } },
    ]) {
      const { id, token } = t.session('b1');
      const live = await t.client('b1', token, 'crewmill-task', [
        'show',
        'pr:4',
      ]);
      expect(live.code).toBe(0);
      t.store.update(id, (record) => ({
        ...record,
        turn: { ...record.turn!, ...turn },
      }));
      const after = await t.client('b1', token, 'crewmill-task', [
        'show',
        'pr:4',
      ]);
      expect(after.code, JSON.stringify(turn)).toBe(EXIT_REFUSED);
      expect(after.err).toMatch(/no turn running on host b1/);
    }
    // One stopping at SIGTERM still finishes its commands.
    const { id, token } = t.session('b1');
    t.store.update(id, (record) => ({
      ...record,
      turn: { ...record.turn!, stopping: { at, why: 'interrupted' } },
    }));
    expect(
      (await t.client('b1', token, 'crewmill-task', ['show', 'pr:4'])).code,
    ).toBe(0);
  });

  test("runs as the session's record says, with no environment, folder or shell from the request", async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const marker = join(t.root, 'shell-ran');
    const { id, token } = t.session('b1', {
      env: { FACTORY_AGENT_ROLE: 'backend-c', FACTORY_PROJECT_ID: 'alpha' },
    });
    // A registry naming the session's project and its checkout.
    mkdirSync(join(t.home, 'projects', 'alpha', 'product'), {
      recursive: true,
    });
    writeFileSync(
      join(t.home, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          {
            id: 'alpha',
            repo: 'owner/alpha',
            home: 'projects/alpha',
            enabled: true,
          },
        ],
      }),
    );
    // A request that names an environment and a folder of its own, and an
    // argument a shell would run.
    const socket = relaySocket(t.home, 'b1');
    const answer = await rawRequest(socket, {
      version: RELAY_PROTOCOL,
      token,
      command: 'crewmill-task',
      args: ['note', 'pr:4', `$(touch ${marker}); touch ${marker}`],
      env: { FACTORY_AGENT_ROLE: 'lead', PATH: '/evil' },
      cwd: '/',
    });
    expect(answer.exit).toBe(0);
    const ran = JSON.parse(
      Buffer.from(answer.stdout ?? '', 'base64').toString(),
    );
    expect(ran.args).toEqual([
      'note',
      'pr:4',
      `$(touch ${marker}); touch ${marker}`,
    ]);
    expect(existsSync(marker)).toBe(false);
    expect(ran.cwd).toBe(join(t.home, 'projects', 'alpha', 'product'));
    expect(ran.env).toMatchObject({
      CREWMILL_SESSION_ID: id,
      CREWMILL_RUNTIME: 'standalone',
      FACTORY_AGENT_ROLE: 'backend-c',
      FACTORY_PROJECT_ID: 'alpha',
      FACTORY_HOME: t.home,
      FACTORY_PRODUCT_DIR: join(t.home, 'product'),
      PATH: t.env.PATH,
    });
    for (const name of ['PASEO_AGENT_ID', 'FACTORY_INSTALLATION_HOME'])
      expect(ran.env[name]).toBeUndefined();

    // gh gets the login's variables and none of the job's others, so --jq
    // or a template has nothing else to read.
    const gh = await t.client('b1', token, 'gh', ['issue', 'view', '4']);
    expect(gh.code).toBe(0);
    expect(gh.ran?.env.GH_TOKEN).toBe('relay-gh-token');
    expect(gh.ran?.env.GH_PROMPT_DISABLED).toBe('1');
    for (const name of [
      'RELAY_JOB_SECRET',
      'CREWMILL_SESSION_ID',
      'FACTORY_HOME',
    ])
      expect(gh.ran?.env[name]).toBeUndefined();

    // A project the registry does not name.
    const stray = t.session('b1', {
      env: { FACTORY_AGENT_ROLE: 'backend-c', FACTORY_PROJECT_ID: 'beta' },
    });
    const refused = await t.client('b1', stray.token, 'crewmill', ['status']);
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(refused.err).toMatch(/project beta is not registered here/);
  });

  test('refuses what the allow-list does not name, by session kind, before anything runs', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const marker = join(t.root, 'ran');
    const builder = t.session('b1');
    const review = t.session('b1', {
      role: 'review-g5',
      labels: { team: 'example', role: 'review-g5', review: 'rv-1' },
      env: { FACTORY_AGENT_ROLE: 'g5' },
    });
    const body = join(t.root, 'verdict.md');
    writeFileSync(body, 'Looks fine.');
    const verdict = (as: string) => [
      'verdict',
      'o/r#1',
      '--as',
      as,
      'APPROVE',
      '--body-file',
      body,
      '--head',
      `mark:${marker}`,
    ];
    for (const [token, command, args, reason] of [
      [
        builder.token,
        'crewmill',
        ['fork-release', 'o/r#1', '--head', `mark:${marker}`],
        /the lead's/,
      ],
      [builder.token, 'crewmill', verdict('g6'), /not for a builder session/],
      [builder.token, 'crewmill', ['factory-merge', '--write'], /merge job/],
      [builder.token, 'crewmill', ['landed', '--write'], /merge job/],
      [
        builder.token,
        'gh',
        ['pr', 'merge', '4', '--body', `mark:${marker}`],
        /merge job/,
      ],
      [builder.token, 'gh', ['auth', 'token'], /reads the login/],
      [
        builder.token,
        'gh',
        ['pr', 'create', '--title', `mark:${marker}`],
        /pr-open/,
      ],
      [builder.token, 'gh', ['pr', 'status'], /gh pr view/],
      [review.token, 'crewmill', verdict('g6'), /only --as g5/],
      [
        review.token,
        'crewmill-task',
        ['claim', `mark:${marker}`],
        /not for a review session/,
      ],
    ] as const) {
      const ran = await t.client('b1', token, command, [...args]);
      expect(ran.code, `${command} ${args.join(' ')}`).toBe(EXIT_REFUSED);
      expect(ran.err).toMatch(reason);
    }
    // The relay refuses them itself, whatever a client on the host sends.
    for (const args of [
      ['auth', 'token'],
      ['pr', 'merge', '4'],
      ['api', '-X', 'POST', 'repos/o/r/keys', '-f', `title=mark:${marker}`],
    ]) {
      const answer = await rawRequest(relaySocket(t.home, 'b1'), {
        version: RELAY_PROTOCOL,
        token: builder.token,
        command: 'gh',
        args,
      });
      expect(answer.refused, args.join(' ')).toMatch(
        /reads the login|merge job/,
      );
    }
    expect(existsSync(marker)).toBe(false);
    const allowed = await t.client(
      'b1',
      review.token,
      'crewmill',
      verdict('g5'),
    );
    expect(allowed.code).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  test('file arguments travel as content into a private temporary file, removed after the command', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { token } = t.session('b1');
    const body = join(t.root, 'body.md');
    writeFileSync(body, 'The pull request body.\n');
    const ran = await t.client('b1', token, 'crewmill-task', [
      'pr-open',
      'backend-a/issue-7',
      '--title',
      'A title',
      '--body-file',
      body,
    ]);
    expect(ran.code).toBe(0);
    const path = ran.ran!.args[5]!;
    // Not the host's path: a file of the relay's own, private to it.
    expect(path).not.toBe(body);
    expect(ran.ran!.files[path]).toEqual({
      text: 'The pull request body.\n',
      mode: 0o600,
      dirMode: 0o700,
    });
    expect(existsSync(path)).toBe(false);

    // Standard input goes only where an argument reads it.
    const piped = await t.client(
      'b1',
      token,
      'gh',
      ['pr', 'comment', '4', '--body-file=-'],
      { stdin: 'from standard input' },
    );
    expect(piped.code).toBe(0);
    expect(piped.ran!.args).toEqual(['pr', 'comment', '4', '--body-file=-']);
    expect(piped.ran!.stdin).toBe('from standard input');
    const none = await t.client('b1', token, 'gh', ['issue', 'view', '4'], {
      stdin: 'never read',
    });
    expect(none.ran!.stdin).toBe('');

    // A request whose file content does not match its file arguments.
    const socket = relaySocket(t.home, 'b1');
    const forged = await rawRequest(socket, {
      version: RELAY_PROTOCOL,
      token,
      command: 'crewmill-task',
      args: ['pr-edit', 'pr:4', '--body-file', '/etc/hosts'],
    });
    expect(forged.refused).toMatch(/exactly the content of its file arguments/);

    // pr-open and pr-edit with no --body-file read the session's own file in
    // its scratch root on the host, which the client sends as any file.
    const scratch = join(t.root, 'host-scratch', 'session-current');
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    writeFileSync(join(scratch, '.factory-session'), 'session-current');
    const session = randomUUID();
    writeFileSync(join(scratch, `pr-body-${session}.md`), 'From scratch.\n');
    const hostEnv = { FACTORY_SCRATCH: scratch, CREWMILL_SESSION_ID: session };
    const edit = await t.client(
      'b1',
      token,
      'crewmill-task',
      ['pr-edit', 'pr:4'],
      {
        env: hostEnv,
      },
    );
    expect(edit.code, edit.err).toBe(0);
    expect(edit.ran!.args.slice(0, 3)).toEqual([
      'pr-edit',
      'pr:4',
      '--body-file',
    ]);
    expect(edit.ran!.files[edit.ran!.args[3]!]?.text).toBe('From scratch.\n');
    // A word after --title is the title, so the default is still added.
    const open = await t.client(
      'b1',
      token,
      'crewmill-task',
      ['pr-open', 'backend-a/issue-7', '--title', '--body-file'],
      { env: hostEnv },
    );
    expect(open.code, open.err).toBe(0);
    expect(open.ran!.args.slice(0, 5)).toEqual([
      'pr-open',
      'backend-a/issue-7',
      '--title',
      '--body-file',
      '--body-file',
    ]);
    expect(open.ran!.files[open.ran!.args[5]!]?.text).toBe('From scratch.\n');
    // With no scratch root to find it in, nothing is sent.
    const lost = await t.client('b1', token, 'crewmill-task', [
      'pr-edit',
      'pr:4',
    ]);
    expect(lost.code).toBe(EXIT_REFUSED);
    expect(lost.err).toMatch(/needs --body-file, or FACTORY_SCRATCH/);
    // A raw request without one never reads the installation's scratch root.
    const bare = await rawRequest(socket, {
      version: RELAY_PROTOCOL,
      token,
      command: 'crewmill-task',
      args: ['pr-edit', 'pr:4'],
    });
    expect(bare.refused).toMatch(/pr-edit needs --body-file/);
    // Only gh reads - as standard input.
    const dash = await t.client(
      'b1',
      token,
      'crewmill-task',
      ['pr-edit', 'pr:4', '--body-file', '-'],
      { stdin: 'piped' },
    );
    expect(dash.code).toBe(EXIT_REFUSED);
    expect(dash.err).toMatch(/not standard input/);
    // An option off the list and a field read from a path.
    expect(
      (
        await t.client('b1', token, 'crewmill-task', [
          'pr-edit',
          'pr:4',
          '--body',
          'x',
        ])
      ).err,
    ).toMatch(/--body is not on the allow-list/);
    expect(
      (
        await t.client('b1', token, 'gh', [
          'api',
          'repos/o/r/issues/4/comments',
          '-F',
          'body=@/etc/hosts',
        ])
      ).err,
    ).toMatch(/reads no field from a file/);
  });

  test('every request writes one line to relay.log, with no output, field or body value', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { id, token } = t.session('b1');
    const body = join(t.root, 'b.md');
    writeFileSync(body, 'twelve bytes');
    await t.client('b1', token, 'gh', [
      'api',
      'repos/o/r/issues/4/comments',
      '-f',
      'body=private words',
    ]);
    await t.client('b1', token, 'gh', [
      'pr',
      'comment',
      '4',
      '--body',
      'secret body',
    ]);
    await t.client('b1', token, 'crewmill-task', [
      'pr-edit',
      'pr:4',
      '--body-file',
      body,
    ]);
    // Refused by the relay: a builder's verdict, whose file shows by size.
    await t.client('b1', token, 'crewmill', [
      'verdict',
      'o/r#1',
      '--as',
      'g6',
      'APPROVE',
      '--body-file',
      body,
    ]);
    const lines = t.log();
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(line).toContain(`host=b1 session=${id}`);
      expect(line).not.toMatch(
        /private words|secret body|stand-in|relay-gh-token/,
      );
    }
    expect(lines[0]).toContain(
      'args=["api","repos/o/r/issues/4/comments","-f","<cut>"] exit=0',
    );
    expect(lines[1]).toContain('"--body","<cut>"');
    expect(lines[2]).toContain('"--body-file","<file 12 bytes>"');
    expect(lines[3]).toContain(
      'command=crewmill args=["verdict","o/r#1","--as","g6","APPROVE","--body-file","<file 12 bytes>"] refused="crewmill verdict is not for a builder session"',
    );
  });

  test('refuses an argument with a NUL byte, and logs a command it could not start', async () => {
    const t = setup({
      programs: { crewmill: [''], 'crewmill-task': [''], gh: [''] },
    });
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { id, token } = t.session('b1');
    const socket = relaySocket(t.home, 'b1');
    const nul = await rawRequest(socket, {
      version: RELAY_PROTOCOL,
      token,
      command: 'gh',
      args: ['issue', 'view', '4\0'],
    });
    expect(nul.refused).toBe('an argument holds a NUL byte');
    // spawn throws for a program it cannot take: the answer and the log say so.
    const failed = await rawRequest(socket, {
      version: RELAY_PROTOCOL,
      token,
      command: 'gh',
      args: ['issue', 'view', '4'],
    });
    expect(failed.refused).toMatch(/^the relay failed: /);
    const lines = t.log();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('refused="an argument holds a NUL byte"');
    expect(lines[1]).toContain(
      `host=b1 session=${id} command=gh args=["issue","view","4"] failed=`,
    );
  });

  test("branch-inferring gh forms get the session's branch from its workspace record", async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const workspace = 'ws-0123456789ab';
    mkdirSync(join(t.home, 'workspaces'), { recursive: true });
    writeFileSync(
      join(t.home, 'workspaces', `${workspace}.json`),
      JSON.stringify({
        version: 1,
        id: workspace,
        isolation: 'worktree',
        cwd: '/srv/runner/worktrees/x',
        branch: 'backend-a/issue-7-20261226',
        host: 'b1',
        createdAt: new Date().toISOString(),
      }),
    );
    const { token } = t.session('b1', { workspaceId: workspace });
    for (const form of [
      ['pr', 'view'],
      ['pr', 'checks'],
      ['pr', 'diff'],
    ]) {
      const ran = await t.client('b1', token, 'gh', form);
      expect(ran.code).toBe(0);
      expect(ran.ran!.args).toEqual([...form, 'backend-a/issue-7-20261226']);
    }
    const status = await t.client('b1', token, 'gh', ['pr', 'status']);
    expect(status.code).toBe(EXIT_REFUSED);
    const create = await t.client('b1', token, 'gh', [
      'pr',
      'create',
      '--fill',
    ]);
    expect(create.code).toBe(EXIT_REFUSED);
    expect(create.err).toMatch(/crewmill-task pr-open/);
  });

  test('request-checks carries the worktree head the client read on the host', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { token } = t.session('b1');
    const ran = await t.client('b1', token, 'crewmill-task', [
      'request-checks',
      'pr:4',
    ]);
    expect(ran.code).toBe(0);
    expect(ran.ran!.args).toEqual([
      'request-checks',
      'pr:4',
      '--worktree-head',
      'c0ffee'.padEnd(40, '0'),
    ]);
    const forged = await t.client('b1', token, 'crewmill-task', [
      'request-checks',
      'pr:4',
      '--worktree-head',
      'a'.repeat(40),
    ]);
    expect(forged.code).toBe(EXIT_REFUSED);
  });

  test('archiving after token validation but before registration stops the admitted child', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { id, token } = t.session('b1');
    const kill = vi.spyOn(process, 'kill');
    const trackRequestOriginal = ledger.trackRequest;
    const register = vi
      .spyOn(ledger, 'trackRequest')
      .mockImplementationOnce((home, session, pid) => {
        t.store.update(id, (record) => ({
          ...record,
          status: 'archived',
          archivedAt: new Date().toISOString(),
        }));
        return trackRequestOriginal(home, session, pid);
      });
    try {
      const result = await t.client('b1', token, 'crewmill-task', [
        'note',
        'pr:4',
        'racing archive',
      ]);
      expect(register).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledWith(-register.mock.calls[0]![2], 'SIGKILL');
      expect(result.code).toBe(EXIT_UNKNOWN);
      await vi.waitFor(() => expect(relayBusy(t.home, id)).toBe(false));
    } finally {
      register.mockRestore();
      kill.mockRestore();
    }
  });

  test('a forced stop cancels an in-flight command and logs an unknown outcome', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { id, token } = t.session('b1');
    const started = join(t.root, 'started');
    const released = join(t.root, 'release');
    const running = t.client('b1', token, 'crewmill-task', [
      'note',
      'pr:4',
      `wait:${released} start:${started}`,
    ]);
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), {
        timeout: 10000,
      });
      t.store.update(id, (current) => ({
        ...current,
        status: 'archived',
        archivedAt: new Date().toISOString(),
      }));
      const late = await t.client('b1', token, 'crewmill-task', [
        'note',
        'pr:4',
        'too late',
      ]);
      expect(late.code).toBe(EXIT_REFUSED);
      terminateRequests(t.home, id);
      expect((await running).code).toBe(EXIT_UNKNOWN);
      expect(
        t
          .log()
          .some(
            (line) => line.includes(id) && line.includes('outcome unknown'),
          ),
      ).toBe(true);
      expect(
        t
          .log()
          .some((line) => line.includes(id) && /exit=|refused=/.test(line)),
      ).toBe(false);
    } finally {
      writeFileSync(released, '');
      await running;
    }
  });

  test('an unreadable ledger reports outcome unknown', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { token } = t.session('b1');
    const file = join(t.home, 'relay', 'in-flight.json');
    writeFileSync(file, 'broken');
    expect(() => relayBusy(t.home, 'abc')).toThrow('Restore a valid copy');
    const answer = await t.client('b1', token, 'crewmill-task', ['claim', '1']);
    expect(answer.code).toBe(EXIT_UNKNOWN);
    expect(t.log().at(-1)).toContain('outcome unknown');
    writeFileSync(file, '{}');
  });

  test('a restarted relay reaps a dead request and observes a surviving request until exit', async () => {
    const t = setup();
    const { id } = t.session('b1');
    mkdirSync(join(t.home, 'relay'), { recursive: true });
    // This relay died before removing either entry. Neither the restart nor
    // the recycle pass can rely on the original exit callbacks.
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    try {
      trackRequest(t.home, id, child.pid!);
      const ledger = join(t.home, 'relay', 'in-flight.json');
      const contents = JSON.parse(readFileSync(ledger, 'utf8'));
      contents.dead = { session: 'dead', pid: 2147483647, start: 'dead child' };
      contents.reused = {
        session: 'reused',
        pid: process.pid,
        start: 'different start',
      };
      writeFileSync(ledger, JSON.stringify(contents));
      const next = t.make();
      await next.serve([hostConfig('b1')]);
      expect(relayBusy(t.home, 'dead')).toBe(false);
      expect(relayBusy(t.home, 'reused')).toBe(false);
      expect(relayBusy(t.home, id)).toBe(true);
      child.stdin.end();
      await exited;
      expect(relayBusy(t.home, id)).toBe(false);
    } finally {
      child.stdin.end();
      await exited;
    }
  });

  test('drains before it restarts: running requests finish, new ones are refused, then the next relay reopens every host', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1'), hostConfig('b2')]);
    const { id, token } = t.session('b1');

    const release = join(t.root, 'release');
    const done = join(t.root, 'done');
    const started = join(t.root, 'started');
    const running = t.client('b1', token, 'crewmill-task', [
      'note',
      'pr:4',
      `wait:${release} start:${started} mark:${done}`,
    ]);
    // Wait until the relay runs it.
    while (!existsSync(started)) await pause(20);
    expect(relayBusy(t.home, id)).toBe(true);
    expect(relayBusy(t.home, 'another')).toBe(false);
    const order: string[] = [];
    let finishJob!: () => void;
    const pendingUpdate = new Promise<void>((resolve) => {
      finishJob = resolve;
    });
    const drained = drainRunners(relay, () => pendingUpdate).then(() =>
      order.push('drained'),
    );
    await pause(100);
    // A new request is not taken: its client reads nothing as sent.
    const refused = await t.client(
      'b1',
      token,
      'crewmill-task',
      ['show', 'pr:4'],
      {
        waitMs: 300,
      },
    );
    expect(refused.code).toBe(EXIT_UNAVAILABLE);
    expect(refused.err).toMatch(
      /relay unavailable: the relay is draining: nothing was sent/,
    );
    // The hosts' connections stay up while a request runs.
    expect(t.closes).toEqual([]);
    expect(order).toEqual([]);
    writeFileSync(release, '');
    const finished = await running;
    order.push('request');
    expect(order).toEqual(['request']);
    finishJob();
    await drained;
    expect(relayBusy(t.home, id)).toBe(false);
    expect(finished.code).toBe(0);
    expect(existsSync(done)).toBe(true);
    expect(order).toEqual(['request', 'drained']);
    expect(t.closes.sort()).toEqual(['b1', 'b2']);
    expect(existsSync(relaySocket(t.home, 'b1'))).toBe(false);
    // Only the request that ran wrote a line: the refused one was never taken.
    expect(t.log()).toHaveLength(1);

    // The next relay opens every host's connection and forward again.
    const next = t.make();
    await next.serve([hostConfig('b1'), hostConfig('b2')]);
    expect(t.opens.sort()).toEqual(['b1', 'b1', 'b2', 'b2']);
    const again = await t.client('b1', token, 'crewmill-task', [
      'show',
      'pr:4',
    ]);
    expect(again.code).toBe(0);
  });

  test('a serve that races a drain opens nothing after it', async () => {
    const t = setup();
    const relay = t.make();
    const serving = relay.serve([hostConfig('b1'), hostConfig('b2')]);
    await relay.drain();
    await serving;
    await relay.serve([hostConfig('b1')]);
    for (const host of ['b1', 'b2'])
      expect(existsSync(relaySocket(t.home, host)), host).toBe(false);
    expect([...t.closes].sort()).toEqual([...t.opens].sort());
  });

  test('caps the requests one session and the whole relay run at once', async () => {
    const release = join(testTempDir('r-'), 'go');
    // Each request waits until the test lets it end.
    const waits = [
      '/bin/sh',
      '-c',
      `while [ ! -e '${release}' ]; do sleep 0.05; done`,
      'sh',
    ];
    const t = setup({
      perSession: 1,
      total: 2,
      programs: { crewmill: waits, 'crewmill-task': waits, gh: waits },
    });
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const socket = relaySocket(t.home, 'b1');
    const [a, b, c] = [t.session('b1'), t.session('b1'), t.session('b1')];
    const ask = (token: string) =>
      rawRequest(socket, {
        version: RELAY_PROTOCOL,
        token,
        command: 'gh',
        args: ['issue', 'view', '4'],
      });
    const first = ask(a.token);
    await pause(300);
    expect((await ask(a.token)).refused).toBe(
      'the session already runs 1 relayed commands at once',
    );
    const second = ask(b.token);
    await pause(300);
    expect((await ask(c.token)).refused).toBe(
      'the relay already runs 2 commands at once',
    );
    writeFileSync(release, '');
    expect((await first).exit).toBe(0);
    expect((await second).exit).toBe(0);
    // Once they end, the session may run another.
    expect((await ask(a.token)).exit).toBe(0);
  }, 20_000);

  test('stops a request past its time limit: 124, SIGTERM to its group, then SIGKILL to what is left', async () => {
    const dir = testTempDir('r-');
    const pidFile = join(dir, 'pid');
    // The leader ends at SIGTERM; a process below it ignores SIGTERM.
    const stubborn = [
      '/bin/sh',
      '-c',
      `${JSON.stringify(process.execPath)} -e "process.on('SIGTERM',()=>{});require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)" '${pidFile}' & wait`,
      'sh',
    ];
    const t = setup({
      timeoutMs: 500,
      graceMs: 300,
      programs: { crewmill: stubborn, 'crewmill-task': stubborn, gh: stubborn },
    });
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { token } = t.session('b1');
    const answer = await rawRequest(relaySocket(t.home, 'b1'), {
      version: RELAY_PROTOCOL,
      token,
      command: 'gh',
      args: ['issue', 'view', '4'],
    });
    expect(answer.exit).toBe(EXIT_TIMED_OUT);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 5000;
    while (alive() && Date.now() < deadline) await pause(50);
    expect(alive()).toBe(false);
    expect(t.log()[0]).toContain('exit=124 timed-out');
  }, 20_000);

  test('a request whose client went away runs to its end', async () => {
    const t = setup();
    const relay = t.make();
    await relay.serve([hostConfig('b1')]);
    const { token } = t.session('b1');
    const release = join(t.root, 'release');
    const done = join(t.root, 'done');
    const socket = createConnection(relaySocket(t.home, 'b1'));
    await new Promise<void>((ready) =>
      socket.once('data', () => {
        socket.write(
          JSON.stringify({
            version: RELAY_PROTOCOL,
            token,
            command: 'crewmill-task',
            args: ['note', 'pr:4', `wait:${release} mark:${done}`],
          }) + '\n',
        );
        ready();
      }),
    );
    await pause(200);
    socket.destroy();
    await pause(100);
    writeFileSync(release, '');
    while (!existsSync(done)) await pause(20);
    while (!t.log().length) await pause(20);
    expect(t.log()[0]).toMatch(/exit=0/);
  });
});

describe('the relay client', () => {
  test('with no relay it waits, then exits 75 having sent nothing', async () => {
    const t = setup();
    const { token } = t.session('b1');
    // No socket at all.
    const absent = await t.client('b1', token, 'crewmill', ['status'], {
      waitMs: 200,
    });
    expect(absent.code).toBe(EXIT_UNAVAILABLE);
    expect(absent.err).toMatch(/relay unavailable: .*nothing was sent/);
    // A socket whose far side never greets (the forward is up, the relay is not).
    const received: Buffer[] = [];
    const server = await listen(join(t.root, 's.sock'), (socket) =>
      socket.on('data', (data) => received.push(data)),
    );
    let err = '';
    const code = await runClient({
      command: 'crewmill',
      args: ['status'],
      env: {
        CREWMILL_RELAY_TOKEN: token,
        CREWMILL_RELAY_SOCKET: join(t.root, 's.sock'),
      },
      stdin: () => Buffer.alloc(0),
      out: () => {},
      err: (text) => (err += text),
      waitMs: 300,
    });
    server.close();
    expect(code).toBe(EXIT_UNAVAILABLE);
    expect(err).toMatch(/nothing was sent/);
    expect(Buffer.concat(received).length).toBe(0);
    // And with no token in the shell.
    const noToken = await runClient({
      command: 'gh',
      args: ['pr', 'view', '1'],
      env: {},
      stdin: () => Buffer.alloc(0),
      out: () => {},
      err: () => {},
    });
    expect(noToken).toBe(EXIT_UNAVAILABLE);
  });

  test('a lost answer exits 76 and is never sent again', async () => {
    const t = setup();
    const path = join(t.root, 'lost.sock');
    let connections = 0;
    const requests: string[] = [];
    const server = await listen(path, (socket) => {
      connections++;
      socket.write(
        JSON.stringify({ relay: RELAY_PROTOCOL, ready: true }) + '\n',
      );
      socket.on('data', (data) => {
        requests.push(data.toString());
        socket.destroy();
      });
    });
    let err = '';
    const code = await runClient({
      command: 'gh',
      args: ['pr', 'comment', '4', '--body', 'once'],
      env: {
        CREWMILL_RELAY_TOKEN: 'x'.repeat(43),
        CREWMILL_RELAY_SOCKET: path,
      },
      stdin: () => Buffer.alloc(0),
      out: () => {},
      err: (text) => (err += text),
      waitMs: 2000,
    });
    await pause(300);
    server.close();
    expect(code).toBe(EXIT_UNKNOWN);
    expect(err).toBe('outcome unknown: check before running it again\n');
    expect(connections).toBe(1);
    expect(requests).toHaveLength(1);
  });
});

describe('host links', () => {
  test('reopen a connection that ends, and close every one on stop', async () => {
    const ends: (() => void)[] = [];
    let opens = 0;
    const open: OpenLink = async () => {
      opens++;
      if (opens === 2) throw Error('host unreachable');
      let end = () => {};
      const closed = new Promise<void>((done) => (end = done));
      ends.push(end);
      return { closed, close: end };
    };
    const says: string[] = [];
    const links = new HostLinks(open, (line) => says.push(line));
    links.keep(hostConfig('b1'), '/x.sock');
    while (opens < 1) await pause(10);
    ends[0]!();
    // A failed reopen waits, then tries again.
    while (opens < 3) await pause(50);
    expect(says).toEqual([
      'host b1: connected, relay forward open',
      'host b1: connection ended, reopening',
      'host b1: host unreachable, retry in 1s',
      'host b1: connected, relay forward open',
    ]);
    await links.stop();
    expect(links.names()).toEqual([]);
  }, 15_000);

  test("reopen a host's link when its settings change, and keep it when they do not", async () => {
    const opened: string[] = [];
    const closed: string[] = [];
    const open: OpenLink = async (host) => {
      opened.push(host.ssh);
      let end = () => {};
      const ended = new Promise<void>((done) => (end = done));
      return {
        closed: ended,
        close: () => {
          closed.push(host.ssh);
          end();
        },
      };
    };
    const links = new HostLinks(open, () => {});
    links.keep({ ...hostConfig('b1'), ssh: 'runner@old' }, '/x.sock');
    while (opened.length < 1) await pause(10);
    links.keep({ ...hostConfig('b1'), ssh: 'runner@old' }, '/x.sock');
    links.keep({ ...hostConfig('b1'), ssh: 'runner@new' }, '/x.sock');
    while (opened.length < 2) await pause(10);
    await pause(50);
    expect(opened).toEqual(['runner@old', 'runner@new']);
    expect(closed).toEqual(['runner@old']);
    await links.stop();
    expect(closed).toEqual(['runner@old', 'runner@new']);
  });
});

/** Send one request on a relay socket as a client would, with whatever fields; the answer. */
function rawRequest(
  path: string,
  request: object,
): Promise<{
  exit?: number;
  stdout?: string;
  refused?: string;
  draining?: boolean;
}> {
  return new Promise((done, fail) => {
    const socket = createConnection(path);
    let buffer = '';
    let greeted = false;
    socket.setEncoding('utf8');
    socket.on('error', fail);
    socket.on('data', (data: string) => {
      buffer += data;
      if (!greeted && buffer.includes('\n')) {
        greeted = true;
        buffer = buffer.slice(buffer.indexOf('\n') + 1);
        socket.write(JSON.stringify(request) + '\n');
      }
      if (greeted && buffer.includes('\n')) {
        socket.destroy();
        done(JSON.parse(buffer.slice(0, buffer.indexOf('\n'))));
      }
    });
  });
}

function listen(path: string, onConnection: (socket: Socket) => void) {
  const server = createServer(onConnection);
  return new Promise<typeof server>((done) =>
    server.listen(path, () => done(server)),
  );
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('the SSH link', () => {
  /** An ssh stand-in: a master listens on its control path until SIGTERM, `-O` answers, and a call answers the runner's hello and relay-reset. */
  const FAKE_SSH = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + '\\n');
const option = (name) =>
  args.find((arg, i) => args[i - 1] === '-o' && arg.startsWith(name + '='))?.slice(name.length + 1);
if (args.includes('-N')) {
  fs.writeFileSync(process.env.FAKE_SSH_LOG + '.master', String(process.pid));
  const server = net.createServer().listen(option('ControlPath'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
} else if (args.includes('-O')) {
  const op = args[args.indexOf('-O') + 1];
  process.exit(op === 'forward' && process.env.FAKE_SSH_REFUSE ? 1 : 0);
} else {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const result =
    request.op === 'hello'
      ? { home: '/srv/runner/i1', version: 1 }
      : request.op === 'relay-reset'
        ? { path: '/srv/runner/i1/relay.sock' }
        : null;
  process.stdout.write(JSON.stringify({ result }));
}
`;

  function sshSetup() {
    const root = realpathSync(testTempDir('ssh-link-'));
    mkdirSync(join(root, 'hosts'), { mode: 0o700 });
    writeFileSync(join(root, 'hosts', 'known_hosts'), 'b1 ssh-ed25519 AAAA');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh'), FAKE_SSH, { mode: 0o700 });
    const log = join(root, 'ssh.log');
    writeFileSync(log, '');
    const before = {
      PATH: process.env.PATH,
      FAKE_SSH_LOG: process.env.FAKE_SSH_LOG,
    };
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.FAKE_SSH_LOG = log;
    const calls = () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    const restore = () => {
      process.env.PATH = before.PATH;
      if (before.FAKE_SSH_LOG === undefined) delete process.env.FAKE_SSH_LOG;
      else process.env.FAKE_SSH_LOG = before.FAKE_SSH_LOG;
      delete process.env.FAKE_SSH_REFUSE;
    };
    return { root, calls, restore };
  }

  test("owns the master and its forward, shares it with the supervisor's calls, and closes it when the pin changes", async () => {
    const t = sshSetup();
    try {
      const host = hostConfig('b1');
      const open = sshLink({ home: t.root, env: process.env, pinCheckMs: 50 });
      // With no master, the supervisor's calls fail before reaching ssh.
      expect(() => sshCall(t.root, host)({ version: 1, op: 'hello' })).toThrow(
        /the relay holds no connection/,
      );
      const link = await open(host, '/srv/inst/relay/b1.sock');
      const [master, hello, reset, forward] = t.calls();
      expect(master).toEqual(
        expect.arrayContaining([
          '-N',
          'ControlMaster=yes',
          'ControlPersist=no',
          'ExitOnForwardFailure=yes',
          'StrictHostKeyChecking=yes',
          'ForwardAgent=no',
          'b1',
        ]),
      );
      // No forward the operator's ssh configuration names goes to the host.
      expect(master).toContain('ClearAllForwardings=yes');
      for (const call of [hello, reset])
        expect(call).toEqual(
          expect.arrayContaining([
            'ControlMaster=no',
            'ProxyCommand=false',
            'crewmill-runner call default',
          ]),
        );
      expect(forward!.slice(-6)).toEqual([
        '-O',
        'forward',
        '-R',
        '/srv/runner/i1/relay.sock:/srv/inst/relay/b1.sock',
        '--',
        'b1',
      ]);
      // The supervisor's calls go over the relay's master.
      expect(sshCall(t.root, host)({ version: 1, op: 'hello' })).toEqual({
        home: '/srv/runner/i1',
        version: 1,
      });
      // A new pin: the master was for a key no longer trusted.
      writeFileSync(
        join(t.root, 'hosts', 'known_hosts'),
        'b1 ssh-ed25519 BBBB',
      );
      await link.closed;
      const { dir, control } = sshTarget(t.root, host);
      expect(masterUp(dir, control)).toBe(false);
    } finally {
      t.restore();
    }
  });

  test('a master killed with SIGKILL leaves no control socket for the supervisor to take as a connection', async () => {
    const t = sshSetup();
    try {
      const host = hostConfig('b1');
      const link = await sshLink({ home: t.root, env: process.env })(
        host,
        '/srv/inst/relay/b1.sock',
      );
      const { dir, control } = sshTarget(t.root, host);
      expect(masterUp(dir, control)).toBe(true);
      process.kill(
        Number(readFileSync(process.env.FAKE_SSH_LOG + '.master', 'utf8')),
        'SIGKILL',
      );
      await link.closed;
      expect(masterUp(dir, control)).toBe(false);
      expect(() => sshCall(t.root, host)({ version: 1, op: 'hello' })).toThrow(
        /the relay holds no connection/,
      );
    } finally {
      t.restore();
    }
  });

  test('a refused forward closes the master, and a stale master is asked to exit first', async () => {
    const t = sshSetup();
    try {
      const host = hostConfig('b1');
      const { dir, control } = sshTarget(t.root, host);
      writeFileSync(join(dir, control), 'left by a relay that was killed');
      process.env.FAKE_SSH_REFUSE = '1';
      await expect(
        sshLink({ home: t.root, env: process.env })(
          host,
          '/srv/inst/relay/b1.sock',
        ),
      ).rejects.toThrow(/the forward was refused/);
      expect(t.calls()[0]!.slice(-4)).toEqual(['-O', 'exit', '--', 'b1']);
      expect(masterUp(dir, control)).toBe(false);
    } finally {
      t.restore();
    }
  });
});

test('only a busy upgrade gets the deferred notice', () => {
  expect(upgradeMessage('build', 75)).toMatch(/deferred/);
  expect(upgradeMessage('build', 0)).toMatch(/updated/);
  for (const code of [1, 69, 255, null]) {
    expect(upgradeMessage('build', code)).toMatch(/failed.*crewmill doctor/);
  }
});

test('only a live Codex turn may spend its durable Responses quota on the assigned model', async () => {
  const calls: string[] = [];
  const t = setup({
    responses: {
      key: 'fixture',
      requestsPerTurn: 1,
      transport: async (url, options) => {
        expect(url).toBe('https://api.openai.com/v1/responses');
        expect(options?.redirect).toBe('error');
        expect(options?.headers).toMatchObject({
          authorization: 'Bearer fixture',
        });
        calls.push(String(options?.body));
        return new Response('data: ok\n\n');
      },
    },
  });
  const { id, token } = t.session('b1', {
    entry: { provider: 'codex', model: 'example' },
  });
  const other = t.session('b1');
  const relay = t.make();
  await relay.serve([hostConfig('b1'), hostConfig('b2')]);
  const body = { model: 'example', input: [], stream: true };
  const grant = {
    responses: 1,
    token,
    session: id,
    turn: 1,
    path: '/v1/responses',
    body,
  };
  const send = (fields: object = {}, host = 'b1') =>
    rawRequest(relaySocket(t.home, host), { ...grant, ...fields });
  for (const item of [
    { type: 'item_reference', id: 'external' },
    {
      type: 'message',
      content: [{ type: 'input_image', image_url: 'https://example.org' }],
    },
    {
      type: 'function_call_output',
      output: [{ type: 'input_file', file_url: 'https://example.org' }],
    },
    {
      type: 'function_call_output',
      output: [{ type: 'input_image', image_url: 'https://example.org' }],
    },
  ]) {
    expect(await send({ body: { ...body, input: [item] } })).toEqual({
      status: 403,
    });
  }
  expect(await send({ body: { ...body, stream: false } })).toEqual({
    status: 403,
  });
  const initial = t.store.read(id);
  for (const turn of [
    { deadline: '2000-01-01T00:00:00Z' },
    { stopping: { at: new Date().toISOString(), why: 'interrupted' as const } },
  ]) {
    t.store.update(id, () => ({
      ...initial,
      turn: { ...initial.turn!, ...turn },
    }));
    expect(await send()).toEqual({ status: 403 });
  }
  t.store.update(id, () => initial);
  expect(await send({ token: other.token, session: other.id })).toEqual({
    status: 403,
  });
  expect(await send({}, 'b2')).toEqual({ status: 403 });
  expect(await send({ session: other.id })).toEqual({ status: 403 });
  expect(await send({ turn: 2 })).toEqual({ status: 403 });
  expect(await send({ path: 'https://example.org/v1/responses' })).toEqual({
    status: 403,
  });
  expect(await send({ body: { ...body, model: 'other' } })).toEqual({
    status: 403,
  });
  expect(await send({ body: { ...body, tools: [{ type: 'mcp' }] } })).toEqual({
    status: 403,
  });
  expect(await send({ path: 'probe', body: undefined })).toEqual({
    status: 204,
  });
  expect(
    await send({
      body: {
        ...body,
        background: true,
        previous_response_id: 'private',
        unknown: 'do not log',
      },
    }),
  ).toEqual({ status: 200 });
  expect(JSON.parse(calls[0]!)).toEqual({ ...body, store: false });
  expect(t.log().join('\n')).toContain('command=responses args=[] status=200');
  expect(t.log().join('\n')).not.toContain(token);
  expect(t.log().join('\n')).not.toContain('do not log');
  await relay.drain();
  const restarted = t.make();
  await restarted.serve([hostConfig('b1')]);
  expect(await send()).toEqual({ status: 429 });
  const record = t.store.read(id);
  record.turn!.exitedAt = new Date().toISOString();
  t.store.update(id, () => record);
  expect(await send({ path: 'probe', body: undefined })).toEqual({
    status: 403,
  });
  const ledger = join(
    t.store.folder(id),
    'response-grant-' + relayTokenHash(token),
  );
  expect(existsSync(join(ledger, '0'))).toBe(true);
  t.store.update(id, (current) => {
    const archived = { ...current };
    delete archived.turn;
    return { ...archived, status: 'archived' };
  });
  t.store.remove(id);
  expect(existsSync(ledger)).toBe(false);
  expect(calls).toHaveLength(1);
});

test('the guest bridge probes the relay before exec and streams a split event to the scripted CLI', async () => {
  const t = setup({
    responses: {
      key: 'synthetic',
      requestsPerTurn: 1,
      transport: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from('data: fi'));
              controller.enqueue(Buffer.from('xture\n\n'));
              controller.close();
            },
          }),
        ),
    },
  });
  const { id, token } = t.session('b1', {
    entry: { provider: 'codex', model: 'example' },
  });
  const relay = t.make();
  await relay.serve([hostConfig('b1')]);
  const script = join(t.root, 'codex');
  writeFileSync(
    script,
    `#!/usr/bin/env node
const {OPENAI_API_KEY,OPENAI_BASE_URL,CREWMILL_RELAY_TOKEN}=process.env;
if(OPENAI_API_KEY!==CREWMILL_RELAY_TOKEN)process.exit(2);
fetch(OPENAI_BASE_URL+'/responses',{method:'POST',headers:{authorization:'Bearer '+OPENAI_API_KEY},body:JSON.stringify({model:'example',input:[],stream:true})}).then(async response=>console.log(response.status,await response.text()));
`,
    { mode: 0o700 },
  );
  const invoke = (turn: string) =>
    promisify(execFile)(
      process.execPath,
      [join(process.cwd(), 'scripts/factory/container-codex.ts'), turn, 'exec'],
      {
        timeout: 10000,
        env: {
          PATH: t.root + ':' + process.env.PATH,
          CREWMILL_RELAY_SOCKET: relaySocket(t.home, 'b1'),
          CREWMILL_SESSION_ID: id,
          CREWMILL_RELAY_TOKEN: token,
        },
      },
    );
  await expect(invoke('2')).rejects.toMatchObject({ code: 1 });
  expect((await invoke('1')).stdout).toContain('200 data: fixture');
});

test('an unconfigured relay refuses a valid grant', async () => {
  const t = setup();
  const relay = t.make();
  await relay.serve([hostConfig('b1')]);
  const { id, token } = t.session('b1', {
    entry: { provider: 'codex', model: 'example' },
  });
  expect(
    await rawRequest(relaySocket(t.home, 'b1'), {
      responses: 1,
      token,
      session: id,
      turn: 1,
      path: 'probe',
    }),
  ).toEqual({ status: 403 });
});

test('Responses streams share session and global capacity until the upstream finishes', async () => {
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  let sends = 0;
  const t = setup({
    perSession: 1,
    total: 2,
    responses: {
      key: 'fixture',
      requestsPerTurn: 2,
      transport: async () => {
        sends++;
        await hold;
        return new Response('private upstream refusal', { status: 401 });
      },
    },
  });
  const relay = t.make();
  await relay.serve([hostConfig('b1')]);
  const session = () =>
    t.session('b1', { entry: { provider: 'codex', model: 'example' } });
  const a = session(),
    b = session(),
    c = session();
  const send = ({ id, token }: typeof a) =>
    rawRequest(relaySocket(t.home, 'b1'), {
      responses: 1,
      token,
      session: id,
      turn: 1,
      path: '/v1/responses',
      body: { model: 'example', stream: true, input: [] },
    });
  const first = send(a);
  try {
    await vi.waitFor(() => expect(sends).toBe(1));
    expect(await send(a)).toEqual({ status: 429 });
    const second = send(b);
    await vi.waitFor(() => expect(sends).toBe(2));
    expect(await send(c)).toEqual({ status: 429 });
    release();
    expect(await first).toEqual({ status: 502 });
    expect(await second).toEqual({ status: 502 });
    expect(await send(a)).toEqual({ status: 502 });
    expect(sends).toBe(3);
  } finally {
    release();
  }
});
