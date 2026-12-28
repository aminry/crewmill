import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { realRunner, type Runner } from './runner.ts';
import { writeWhole } from './runtime/standalone/store.ts';
import {
  REMOTE_SESSION_VARIABLES,
  type TurnLaunch,
} from './runtime/standalone/turn-host.ts';

export interface ContainerPolicy {
  image: string;
}

export function containerPolicy(home: string): ContainerPolicy | undefined {
  if (
    lstatSync(join(home, 'containers.json'), { throwIfNoEntry: false }) ||
    process.env.RUNNER_CONTAINERS !== undefined
  )
    throw Error(
      'Container runner requires a verified image digest and a working session proxy. This backend is not yet proven with a real provider.',
    );
  return undefined;
}

function identity(home: string, session: string) {
  return (
    'cm-' +
    createHash('sha256')
      .update(JSON.stringify([home, session]))
      .digest('hex')
  );
}

function podman(args: string[], run: Runner = realRunner) {
  const result = run('podman', args, { timeoutMs: 30000 });
  if (result.code !== 0) throw Error('podman ' + args[0] + ' failed');
  return result.stdout.trim();
}

interface RecordData {
  name: string;
  image: string;
  cwd: string;
  id: string;
  active: number | null;
  files: string[];
}

function recordPath(home: string, session: string) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(session) || session === '.' || session === '..')
    throw Error('invalid container session');
  return join(home, 'sessions', session, 'container.json');
}

function record(home: string, session: string) {
  const path = recordPath(home, session);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const data: RecordData = JSON.parse(readFileSync(path, 'utf8'));
  if (data.name !== identity(home, session) || !/^[a-f0-9]{64}$/.test(data.id))
    throw Error('invalid container identity');
  return data;
}

// No linked checkout's shared common directory crosses the boundary.
export function prepareContainer(
  home: string,
  policy: ContainerPolicy,
  launch: TurnLaunch,
  run: Runner = realRunner,
) {
  const path = recordPath(home, launch.session);
  const name = identity(home, launch.session);
  const root = dirname(path);
  const exchange = join(root, 'exchange');
  const relay = join(home, 'forward');
  const scratch = join(home, 'scratch');
  const token = launch.variables.CREWMILL_RELAY_TOKEN;
  if (
    launch.provider !== 'codex' ||
    launch.command !== 'codex' ||
    !token ||
    launch.variables.CREWMILL_SESSION_ID !== launch.session
  )
    throw Error('container requires a Codex session and relay token');
  if (
    !process.getuid?.() ||
    podman(
      ['info', '--format', '{{.Host.OS}} {{.Host.Security.Rootless}}'],
      run,
    ) !== 'linux true'
  )
    throw Error('rootless Podman required');
  if (!/^sha256:[a-f0-9]{64}$/.test(policy.image))
    throw Error('invalid container image digest');
  if (
    dirname(launch.cwd) !== join(home, 'worktrees') ||
    /[:,]/.test(home + launch.cwd)
  )
    throw Error('container requires a private worktree');
  const owners = join(home, 'sessions');
  for (const other of readdirSync(owners)) {
    if (other !== launch.session && record(home, other)?.cwd === launch.cwd)
      throw Error('container workspace already assigned');
  }
  const repo = join(home, 'private', basename(launch.cwd), 'checkout');
  const gitdir = join(repo, '.git');
  if (
    !lstatSync(join(launch.cwd, '.git')).isFile() ||
    readFileSync(join(launch.cwd, '.git'), 'utf8').trim() !==
      'gitdir: ' + join(gitdir, 'worktrees', basename(launch.cwd)) ||
    !lstatSync(gitdir).isDirectory()
  )
    throw Error('missing private git metadata');
  let data = record(home, launch.session);
  if (data && (data.cwd !== launch.cwd || data.image !== policy.image))
    throw Error('container workspace or image changed');
  if (data?.active != null) throw Error('container turn still active');
  const engine = (...args: string[]) => podman(args, run);
  if (!data) {
    // The runner serializes starts. Only an unacknowledged create can have
    // this name without an ID on disk. Never adopt a different image.
    for (const dir of [relay, exchange])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mount = (source: string, target = source, ro = false) => [
      '--volume',
      source + ':' + target + (ro ? ':ro' : ':rw'),
    ];
    const args = [
      'create',
      '--name',
      name,
      '--label',
      'crewmill.session=' + name,
      '--pull=never',
      '--network=none',
      '--userns=keep-id',
      '--user',
      process.getuid!() + ':' + process.getgid!(),
      '--cap-drop=all',
      '--security-opt=no-new-privileges',
      '--pids-limit=256',
      '--memory=2g',
      '--memory-swap=2g',
      '--cpus=2',
      '--http-proxy=false',
      '--tmpfs',
      scratch + ':rw,size=256m,mode=1777',
      '--init',
      '--workdir',
      launch.cwd,
      ...mount(launch.cwd),
      ...mount(gitdir),
      ...mount(relay, relay, true),
      ...mount(exchange, join(home, 'shared')),
      '--entrypoint=/bin/sleep',
      policy.image,
      'infinity',
    ];
    const existing = run('podman', ['container', 'exists', name]);
    if (existing.code === 0) {
      // A crash between create and the record write can leave a stopped
      // object. Require our ownership label before reclaiming its name.
      const owner = engine(
        'container',
        'inspect',
        '--format',
        '{{index .Config.Labels "crewmill.session"}}',
        name,
      );
      if (owner !== name) throw Error('foreign container name');
      engine('rm', name);
    } else if (existing.code !== 1) throw Error('cannot reconcile container');
    engine(...args);
    const [id, image, cwd] = engine(
      'container',
      'inspect',
      '--format',
      '{{.Id}} {{.Image}} {{.Config.WorkingDir}}',
      name,
    ).split(' ');
    if (
      !id ||
      !/^[a-f0-9]{64}$/.test(id) ||
      'sha256:' + image !== policy.image ||
      cwd !== launch.cwd
    )
      throw Error('unexpected container');
    data = {
      id,
      name,
      cwd: launch.cwd,
      image: policy.image,
      active: null,
      files: [],
    };
  }
  const files = (launch.shared ?? []).map((f) => f.path);
  // Only the declared copies enter the session. Clear the previous set while stopped.
  rmSync(exchange, { recursive: true, force: true });
  mkdirSync(exchange, { mode: 0o700 });
  for (const file of files) {
    const guest = exchangePath(home, exchange, file);
    mkdirSync(dirname(guest), { recursive: true, mode: 0o700 });
    if (existsSync(file)) writeWhole(guest, readFileSync(file));
  }
  data.files = files;
  data.active = launch.n;
  writeWhole(path, JSON.stringify(data));
  engine('start', data.id);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CREWMILL_RELAY_TOKEN: token,
  };
  const variables: Record<string, string> = {
    HOME: '/home/worker',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    CREWMILL_RELAY_SOCKET: join(relay, 'relay.sock'),
    FACTORY_SCRATCH: scratch,
  };
  for (const key of REMOTE_SESSION_VARIABLES) {
    if (
      key !== 'CREWMILL_RELAY_TOKEN' &&
      key !== 'FACTORY_SCRATCH' &&
      launch.variables[key] !== undefined
    )
      variables[key] = launch.variables[key]!;
  }
  // Pass the token by name only. Neither the command line nor the
  // long-lived container configuration can contain the turn's secret.
  const args = ['exec', '-i', '--env', 'CREWMILL_RELAY_TOKEN'];
  const output = join(launch.folder, 'last-message.txt');
  const cli = launch.args.map((word) =>
    word === output ? '/tmp/last-message.txt' : word,
  );
  // Include the original marker for adoption by the runner after restart.
  args.push(
    data.id,
    'sh',
    '-ec',
    'exec env -i CREWMILL_RELAY_TOKEN="$CREWMILL_RELAY_TOKEN" "$@"',
    output,
    ...Object.entries(variables).map(([key, value]) => key + '=' + value),
    'codex',
    ...cli,
  );
  return { command: 'podman', args, env };
}

function exchangePath(home: string, exchange: string, path: string) {
  const base = join(home, 'shared') + '/';
  if (!path.startsWith(base) || path.split('/').includes('..'))
    throw Error('invalid exchange path');
  return join(exchange, path.slice(base.length));
}

export function stopContainer(
  home: string,
  session: string,
  n: number,
  run: Runner = realRunner,
) {
  const data = record(home, session);
  if (!data || data.active !== n) return;
  podman(['stop', '--time', '1', data.id], run);
  const exchange = join(dirname(recordPath(home, session)), 'exchange');
  for (const path of data.files) {
    const source = exchangePath(home, exchange, path);
    let at = exchange;
    for (const part of source.slice(exchange.length + 1).split('/')) {
      at = join(at, part);
      if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
        throw Error('linked exchange path');
    }
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (!info) rmSync(path, { force: true });
    else if (info.isFile()) writeWhole(path, readFileSync(source));
    else throw Error('invalid exchange file');
  }
  data.active = null;
  writeWhole(recordPath(home, session), JSON.stringify(data));
}

export function retireContainers(
  home: string,
  cwd: string,
  run: Runner = realRunner,
) {
  const sessions = join(home, 'sessions');
  if (!existsSync(sessions)) return;
  for (const session of readdirSync(sessions)) {
    const data = record(home, session);
    if (data?.cwd !== cwd) continue;
    if (data.active !== null) throw Error('container in use');
    podman(['rm', '--ignore', data.id], run);
    rmSync(recordPath(home, session));
  }
}
