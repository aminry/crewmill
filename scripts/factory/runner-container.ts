import { SESSION_MARKER } from './scratch-root.ts';
import { withLock } from './lock.ts';
import {
  requireReleased,
  verifySave,
  durable,
  bindScratch,
  provision,
  verifyStopped,
  verifyScratch,
  saveStopped,
} from './container-recovery.ts';
import {
  commitEnvironment,
  hookDirectory,
  turnIdentity,
} from './commit-identity.ts';
import { randomUUID, createHash, verify, createPublicKey } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readlinkSync,
  existsSync,
  readFileSync,
  mkdirSync,
  rmSync,
  rmdirSync,
  realpathSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { realRunner, type Runner } from './runner.ts';
import { readCopy } from './runtime/standalone/shared-files.ts';
import { writeWhole } from './runtime/standalone/store.ts';
import {
  groupLeadersNaming,
  REMOTE_SESSION_VARIABLES,
  type TurnLaunch,
} from './runtime/standalone/turn-host.ts';

export interface ContainerPolicy {
  image: string;
  release?: { publicKey: string; build: string };
  /** Only the isolated API proxy fixture can opt into the legacy adapter. */
  apiRehearsal?: true;
  trustedTurn?: {
    session: string;
    base: string;
    project: string;
    visibility: 'public' | 'private';
  };
}

// Rehearsals use an independent release key and a disposable runner.
// Production selection stays fenced until the provider canary.
export function verifiedContainerPolicy(
  home: string,
  publicKey: string,
  build: string,
  run: Runner = realRunner,
): ContainerPolicy {
  const key = createPublicKey(publicKey);
  const bytes = readFileSync(join(home, 'containers.json'));
  const signature = readFileSync(join(home, 'containers.sig'));
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, bytes, key, signature)
  )
    throw Error('invalid container release signature');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (
    !build ||
    manifest.build !== build ||
    manifest.proxy !== 'claude-subscription-v1' ||
    typeof manifest.trustedTurn?.session !== 'string' ||
    !manifest.trustedTurn.session ||
    typeof manifest.trustedTurn?.project !== 'string' ||
    !manifest.trustedTurn.project ||
    typeof manifest.trustedTurn?.base !== 'string' ||
    !manifest.trustedTurn.base ||
    !['private', 'public'].includes(manifest.trustedTurn.visibility) ||
    typeof manifest.image !== 'string' ||
    !(Date.parse(manifest.expires) > Date.now())
  )
    throw Error('incompatible or expired container release');
  const policy = {
    trustedTurn: manifest.trustedTurn,
    image: manifest.image,
    release: { publicKey, build },
  };
  requireRootless(policy, run);
  verifyLocalImage(policy, run);
  return policy;
}

export function containerPolicy(home: string): ContainerPolicy | undefined {
  if (
    lstatSync(join(home, 'private'), { throwIfNoEntry: false }) ||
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
  if (result.code !== 0 || result.signal)
    throw Error('podman ' + args[0] + ' failed');
  return result.stdout.trim();
}

function privateDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return (
    info?.isDirectory() &&
    info.uid === process.getuid!() &&
    !(info.mode & 0o077)
  );
}

function claudeLogin(home: string) {
  const directory = join(home, 'secrets');
  const file = join(directory, 'claude-token');
  if (
    privateDirectory(directory) &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile()
  ) {
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      if (
        info.isFile() &&
        !(info.mode & 0o077) &&
        info.uid === process.getuid!() &&
        info.nlink === 1 &&
        info.size < 8192
      ) {
        const value = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
        if (value && !/\s|\0/.test(value)) return value;
      }
    } finally {
      closeSync(fd);
    }
  }
  throw Error(
    'Run claude setup-token and install the result in secrets/claude-token with mode 600',
  );
}

interface RecordData {
  generation: string;
  subscription?: boolean;
  identityHooks?: boolean;
  session: string;
  branch: string;
  base: string;
  name: string;
  image: string;
  cwd: string;
  id: string;
  active: number | null;
  files: string[];
}

function recordPath(home: string, session: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(session))
    throw Error('invalid container session');
  return join(home, 'sessions', session, 'container.json');
}

function sessions(home: string) {
  const path = join(home, 'sessions');
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((one) => one.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(one.name))
    .map((one) => one.name);
}

function record(home: string, session: string) {
  const path = recordPath(home, session);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const data: RecordData = JSON.parse(readFileSync(path, 'utf8'));
  if (
    data.name !== identity(home, session) ||
    data.session !== session ||
    typeof data.generation !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(data.generation) ||
    !/^[a-f0-9]{64}$/.test(data.id)
  )
    throw Error('invalid container identity');
  return data;
}

// No linked checkout's shared common directory crosses the boundary.
// Also fence direct worker calls and interrupted daemon handoffs. The
// daemon queue already awaits Git jobs, but separate workers share disk.
export function withContainerFence<T>(
  home: string,
  cwd: string,
  work: () => T,
) {
  const key = createHash('sha256').update(cwd).digest('hex');
  return withLock(join(home, 'container-' + key + '.lock'), work, {
    timeoutMs: 100,
  });
}

export function prepareContainer(
  home: string,
  policy: ContainerPolicy,
  launch: TurnLaunch,
  run: Runner = realRunner,
) {
  return withContainerFence(home, launch.cwd, () =>
    prepareLocked(home, policy, launch, run),
  );
}

function prepareLocked(
  home: string,
  policy: ContainerPolicy,
  launch: TurnLaunch,
  run: Runner,
) {
  if (
    pendingRemoval(home, launch.cwd) ||
    existsSync(journal(home, launch.session))
  )
    throw Error('container retirement pending');
  const author = turnIdentity(launch.variables);
  if (author && /[:,]/.test(hookDirectory))
    throw Error('invalid hook mount path');
  const path = recordPath(home, launch.session);
  const name = identity(home, launch.session);
  const root = dirname(path);
  const exchange = join(root, 'exchange');
  const relay = join(home, 'forward');
  const scratch = join(home, 'scratch');
  const token = launch.variables.CREWMILL_RELAY_TOKEN;
  if (
    launch.command !== launch.provider ||
    !token ||
    launch.variables.CREWMILL_SESSION_ID !== launch.session
  )
    throw Error('container requires a matching session and relay token');
  const trusted = policy.trustedTurn;
  if (trusted && !policy.release)
    throw Error('missing signed container release');

  if (policy.release && (!trusted || policy.apiRehearsal))
    throw Error('missing signed factory session');
  if (!policy.apiRehearsal && launch.provider === 'codex')
    throw Error(
      trusted?.visibility === 'private'
        ? 'Codex subscription containers for private repositories are not built yet'
        : 'OpenAI excludes public or open-source repositories from Codex subscription automation',
    );
  if (
    trusted
      ? launch.provider !== 'claude'
      : !policy.apiRehearsal || launch.provider !== 'codex'
  )
    throw Error(
      'container requires a Codex API rehearsal or signed Claude session',
    );
  if (policy.release) {
    const { publicKey, build } = policy.release;
    const current = verifiedContainerPolicy(home, publicKey, build, run);
    if (
      current.image !== policy.image ||
      JSON.stringify(current.trustedTurn) !== JSON.stringify(trusted)
    )
      throw Error('container release changed');
  } else {
    requireRootless(policy, run);
  }
  if (
    dirname(launch.cwd) !== join(home, 'worktrees') ||
    /[:,]/.test(home + launch.cwd)
  )
    throw Error('container requires a private worktree');
  for (const other of sessions(home)) {
    if (other !== launch.session && record(home, other)?.cwd === launch.cwd)
      throw Error('container workspace already assigned');
  }
  const workspace = registration(home, launch.cwd);
  if (
    !workspace ||
    workspace.cwd !== launch.cwd ||
    !lstatSync(launch.cwd).isDirectory()
  )
    throw Error('missing private checkout');
  if (
    trusted &&
    (trusted.session !== launch.session ||
      trusted.project !== workspace.project ||
      trusted.base !== workspace.base)
  )
    throw Error('factory approval required for this session and checkout');
  const credential = trusted ? claudeLogin(home) : undefined;
  const egress = join(home, 'claude-egress');
  if (
    trusted &&
    (!privateDirectory(egress) ||
      readdirSync(egress).length !== 1 ||
      !lstatSync(join(egress, 'connect.sock'), {
        throwIfNoEntry: false,
      })?.isSocket())
  )
    throw Error(
      'require a private directory with only the Claude egress socket',
    );
  let data = record(home, launch.session);
  if (
    data &&
    (Boolean(data.subscription) !== Boolean(trusted) ||
      data.cwd !== launch.cwd ||
      data.image !== policy.image ||
      data.branch !== workspace.branch ||
      data.base !== workspace.base)
  )
    throw Error('container workspace or image changed');
  if (data && (data.identityHooks ?? false) !== Boolean(author))
    throw Error('container identity mounts changed');
  if (data?.active != null) throw Error('container turn still active');
  const engine = (...args: string[]) => podman(args, run);
  const files = (launch.shared ?? []).map(({ path }) => {
    exchangePath(home, exchange, path);
    return path;
  });
  const generation = data?.generation ?? randomUUID();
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
      '--label',
      'crewmill.generation=' + generation,
      '--volume',
      durable(home, name, generation) +
        ':' +
        scratch +
        ':nosuid,nodev,noexec,rw',
      '--init',
      '--workdir',
      launch.cwd,
      ...(trusted
        ? [
            ...mount(egress, '/run/provider', true),
            '--tmpfs',
            '/opt/worker:rw,size=256m,mode=1777',
          ]
        : []),
      ...mount(launch.cwd),
      ...(author
        ? [
            ...mount(hookDirectory, '/opt/identity/ci/git-hooks', true),
            ...mount(
              join(hookDirectory, '../check-commit-identities.ts'),
              '/opt/identity/ci/check-commit-identities.ts',
              true,
            ),
            ...mount(
              join(import.meta.dirname, 'entry-point.ts'),
              '/opt/identity/factory/entry-point.ts',
              true,
            ),
          ]
        : []),
      ...mount(relay, relay, true),
      ...mount(exchange, join(home, 'shared')),
      '--entrypoint=/bin/sleep',
      policy.image,
      'infinity',
    ];
    const existing = run('podman', ['container', 'exists', name], {
      timeoutMs: 30000,
    });
    if (existing.signal) throw Error('cannot reconcile container');
    if (existing.code === 0) {
      // An incomplete create has no recorded generation and ID to compare.
      // Leave it stopped for reconciliation.
      const owner = engine(
        'container',
        'inspect',
        '--format',
        '{{index .Config.Labels "crewmill.session"}}',
        name,
      );
      if (owner !== name) throw Error('foreign container name');
      throw Error('unregistered container retained for recovery');
    } else if (existing.code !== 1) throw Error('cannot reconcile container');
    provision(home, name, generation);
    engine(...args);
    const [id, image, cwd] = engine(
      'container',
      'inspect',
      '--format',
      '{{.Id}}\n{{.Image}}\n{{.Config.WorkingDir}}',
      name,
    ).split('\n');
    if (
      !id ||
      !/^[a-f0-9]{64}$/.test(id) ||
      'sha256:' + image !== policy.image ||
      cwd !== launch.cwd
    )
      throw Error('unexpected container');
    data = {
      generation,
      id,
      name,
      subscription: Boolean(trusted),
      session: launch.session,
      branch: workspace.branch,
      base: workspace.base,
      cwd: launch.cwd,
      image: policy.image,
      identityHooks: Boolean(author),
      active: null,
      files: [],
    };
    bindScratch({ ...data, home });
    writeWhole(path, JSON.stringify(data));
  }
  requireReleased({ ...data, home });
  verifyStopped({ ...data, home }, run);
  // Only the declared copies enter the session. Clear the previous set while stopped.
  removeGuestDirectory(exchange);
  mkdirSync(exchange, { mode: 0o700 });
  for (const file of files) {
    const guest = exchangePath(home, exchange, file);
    mkdirSync(dirname(guest), { recursive: true, mode: 0o700 });
    const copy = readCopy(file);
    if (copy.kind === 'file') writeWhole(guest, copy.data);
    else if (copy.kind !== 'absent') throw Error('invalid exchange input');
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
    HOME: '/opt/worker',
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
  Object.assign(
    variables,
    commitEnvironment(author, '/opt/identity/ci/git-hooks'),
  );
  // Pass the token by name only. Neither the command line nor the
  // long-lived container configuration can contain the turn's secret.
  const args = ['exec', '-i', '--env', 'CREWMILL_RELAY_TOKEN'];
  if (credential) {
    env.CLAUDE_CODE_OAUTH_TOKEN = credential;
    args.push('--env', 'CLAUDE_CODE_OAUTH_TOKEN');
  }
  const output = join(launch.folder, 'last-message.txt');
  const cli = launch.args.map((word) =>
    word === output ? '/tmp/last-message.txt' : word,
  );
  // Include the original marker for adoption by the runner after restart.
  args.push(
    data.id,
    'sh',
    '-ec',
    trusted
      ? 'exec /usr/bin/env -i CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" CREWMILL_RELAY_TOKEN="$CREWMILL_RELAY_TOKEN" /usr/local/bin/node /usr/local/lib/container-claude.ts "$@"'
      : 'exec env -i CREWMILL_RELAY_TOKEN="$CREWMILL_RELAY_TOKEN" "$@"',
    output,
    ...Object.entries(variables).map(([key, value]) => key + '=' + value),
    ...(trusted
      ? ['--']
      : ['node', '/usr/local/lib/container-codex.ts', String(launch.n)]),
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
  // A malformed guest copy must not poison settlement or unrelated cleanups.
  // Leave the installation copy intact and retain the exchange for inspection.
  for (const path of data.files) {
    try {
      const source = exchangePath(home, exchange, path);
      let at = exchange;
      for (const part of source.slice(exchange.length + 1).split('/')) {
        at = join(at, part);
        if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
          throw Error('linked exchange');
      }
      const copy = readCopy(source);
      if (copy.kind === 'absent') rmSync(path, { force: true });
      else if (copy.kind === 'file') writeWhole(path, copy.data);
      else throw Error('invalid copy');
    } catch {
      console.error('runner retained a refused container exchange file');
    }
  }
  data.active = null;
  writeWhole(recordPath(home, session), JSON.stringify(data));
}

export function checkIdle(home: string, cwd: string) {
  for (const session of sessions(home)) {
    const data = record(home, session);
    if (data?.cwd === cwd && data.active !== null)
      throw Error('container in use');
  }
}

export function stopForInspection(home: string, cwd: string, run: Runner) {
  checkIdle(home, cwd);
  for (const one of sessions(home)) {
    const data = record(home, one);
    if (data?.cwd === cwd) {
      requireReleased({ ...data, home });
      podman(['stop', '--time', '10', data.id], run);
    }
  }
}

export function saveForInspection(home: string, cwd: string, run: Runner) {
  for (const one of sessions(home)) {
    const data = record(home, one);
    if (data?.cwd === cwd) {
      if (data.active !== null) throw Error('container in use');
      requireRootless(data, run);
      verifyLocalImage(data, run);
      return saveStopped({ ...data, home }, run);
    }
  }
}

interface Retirement {
  data: RecordData;
  saved: string;
  checkout: string;
  registration?: ReturnType<typeof registration>;
  removed: boolean;
  emptied: boolean;
  scratchId: string;
}

function journal(home: string, session: string) {
  return join(dirname(recordPath(home, session)), 'retirement.json');
}

function pending(home: string, session: string): Retirement | undefined {
  const path = journal(home, session);
  if (!existsSync(path)) return;
  const job: Retirement = JSON.parse(readFileSync(path, 'utf8'));
  const { data } = job;
  if (
    data.session !== session ||
    data.name !== identity(home, session) ||
    !/^[a-zA-Z0-9_-]+$/.test(data.generation) ||
    !/^[a-f0-9]{64}$/.test(data.id) ||
    data.active !== null ||
    !onlyChild(home, data.cwd) ||
    ['.', '..'].includes(basename(data.cwd)) ||
    join(home, 'worktrees', basename(data.cwd)) !== data.cwd
  )
    throw Error('invalid retirement identity');
  return job;
}

export function pendingRemoval(home: string, cwd: string) {
  for (const session of sessions(home)) {
    const job = pending(home, session);
    if (job?.data.cwd === cwd) return job;
  }
}

function directoryId(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || realpathSync(path) !== path)
    throw Error('unsafe retirement directory');
  return info.dev + ':' + info.ino;
}

function present(id: string, run: Runner) {
  const result = run('podman', ['container', 'exists', id], {
    timeoutMs: 30000,
  });
  if (
    result.signal ||
    (result.code !== 0 && result.code !== 1) ||
    (result.code === 1 && result.stderr.trim())
  )
    throw Error('cannot confirm container absence');
  return result.code === 0;
}

// A committed receipt authorizes replay even when rm succeeded but the
// runner died before it could acknowledge the engine response.
function finishRemoval(home: string, job: Retirement, run: Runner) {
  const { data, saved } = job;
  const { session, cwd } = data;
  const owner = { ...data, home };
  const path = journal(home, session);
  const commit = () => writeWhole(path, JSON.stringify(job));
  const current = record(home, session);
  if (
    sessions(home).some(
      (other) => other !== session && record(home, other)?.cwd === cwd,
    )
  )
    throw Error('ambiguous container workspace');
  const checkout = directoryId(cwd);
  const registered = registration(home, cwd);
  if (
    (current && JSON.stringify(current) !== JSON.stringify(data)) ||
    (!current && !job.removed) ||
    (checkout && checkout !== job.checkout) ||
    (registered &&
      JSON.stringify(registered) !== JSON.stringify(job.registration)) ||
    (checkout && job.registration && !registered)
  )
    throw Error('retirement ownership changed');
  verifySave(owner, saved);
  const scratch = dirname(durable(home, data.name, data.generation));
  const scratchId = directoryId(scratch);
  if (
    (scratchId && scratchId !== job.scratchId) ||
    (!scratchId && !job.emptied)
  )
    throw Error('scratch identity changed');
  if (!job.removed) {
    verifyScratch(owner);
    if (present(data.id, run)) {
      verifyStopped(owner, run);
      podman(['rm', '--ignore', data.id], run);
    }
  }
  if (present(data.id, run) || present(data.name, run))
    throw Error('container still present');
  if (!job.removed) {
    job.removed = true;
    commit();
  }
  if (!job.emptied) {
    const files = verifyScratch(owner, true);
    removeGuestDirectory(join(dirname(recordPath(home, session)), 'exchange'));
    removeGuestDirectory(files);
    job.emptied = true;
    commit();
  }
  if (directoryId(scratch)) {
    for (const file of [SESSION_MARKER, 'ownership.json'])
      rmSync(join(scratch, file), { force: true });
    rmdirSync(scratch);
  }
  rmSync(recordPath(home, session), { force: true });
  if (job.registration) {
    removeGuestDirectory(cwd);
    rmSync(registrationPath(home, cwd), { force: true });
  }
  rmSync(path);
}

// Inventory is advisory. An engine name alone never authorizes deletion.
export function reconcileRetirements(home: string, run: Runner = realRunner) {
  const known = new Set<string>();
  for (const session of sessions(home)) {
    let id: string | undefined;
    try {
      const data = record(home, session);
      id = data?.id;
      const job = pending(home, session);
      id ??= job?.data.id;
      const owner = data ?? job?.data;
      if (owner) known.add(owner.id + ' ' + owner.name);
      if (job)
        withContainerFence(home, job.data.cwd, () => {
          const latest = pending(home, session);
          if (!latest || latest.data.cwd !== job.data.cwd) return;
          checkIdle(home, job.data.cwd);
          finishRemoval(home, latest, run);
          known.delete(latest.data.id + ' ' + latest.data.name);
        });
    } catch {
      console.error(
        'runner retained an unresolved container session',
        session,
        id ?? 'unknown',
      );
    }
  }
  let inventory: string;
  try {
    inventory = podman(
      ['ps', '--all', '--no-trunc', '--format', '{{.ID}} {{.Names}}'],
      run,
    );
  } catch {
    console.error('runner cannot read container inventory');
    return;
  }
  for (const line of inventory.split('\n')) {
    if (known.delete(line)) continue;
    if (/^[a-f0-9]{64} cm-/.test(line))
      console.error(
        'runner found an unregistered container',
        line.slice(0, 64),
      );
  }
  for (const key of known)
    console.error('runner cannot match registered container', key.slice(0, 64));
}

export function retireContainers(
  home: string,
  cwd: string,
  run: Runner = realRunner,
  saved?: string,
) {
  checkIdle(home, cwd);
  const retry = pendingRemoval(home, cwd);
  if (retry) return finishRemoval(home, retry, run);
  const owners = sessions(home)
    .map((session) => record(home, session))
    .filter((data) => data?.cwd === cwd);
  if (owners.length > 1) throw Error('ambiguous container workspace');
  const data = owners[0];
  if (!data) return;
  verifyScratch({ ...data, home });
  if (!saved) {
    requireRootless(data, run);
    verifyLocalImage(data, run);
    saved = saveStopped({ ...data, home }, run);
  }
  verifySave({ ...data, home }, saved);
  verifyStopped({ ...data, home }, run);
  const job: Retirement = {
    data,
    saved,
    checkout: directoryId(cwd)!,
    scratchId: directoryId(dirname(durable(home, data.name, data.generation)))!,
    registration: registration(home, cwd),
    removed: false,
    emptied: false,
  };
  writeWhole(journal(home, data.session), JSON.stringify(job));
  finishRemoval(home, job, run);
}

// The guest can replace every file under cwd. Registration is host-only.
export function registrationPath(home: string, cwd: string) {
  const parent = join(home, 'private');
  const path = join(parent, basename(cwd) + '.json');
  for (const one of [parent, path])
    if (lstatSync(one, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('linked private checkout');
  return path;
}

export function registration(home: string, cwd: string) {
  const path = registrationPath(home, cwd);
  if (!existsSync(path)) return;
  const data: { project: string; branch: string; base: string; cwd: string } =
    JSON.parse(readFileSync(path, 'utf8'));
  if (
    data.cwd !== cwd ||
    !onlyChild(home, cwd) ||
    !/^[a-zA-Z0-9_-]+$/.test(data.project) ||
    !/^refs\/heads\/[a-zA-Z0-9_./-]+$/.test(data.branch) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.base)
  )
    throw Error('invalid private registration');
  return data;
}

function onlyChild(home: string, cwd: string) {
  return dirname(cwd) === join(home, 'worktrees') && !/[,:\r\n]/.test(cwd);
}

// No host Git reads a checkout once its configuration or hooks have been
// writable by a guest, including during the installation's sweeps.
function verifyLocalImage(policy: ContainerPolicy, run: Runner) {
  if (
    podman(['image', 'inspect', '--format', '{{.Id}}', policy.image], run) !==
    policy.image.slice(7)
  )
    throw Error('unverified local container image');
}

export function inspectGit(
  policy: ContainerPolicy,
  cwd: string,
  words: string[],
  run: Runner,
) {
  requireRootless(policy, run);
  verifyLocalImage(policy, run);
  return run(
    'podman',
    [
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--cap-drop=all',
      '--security-opt=no-new-privileges',
      '--userns=keep-id',
      '--user',
      process.getuid!() + ':' + process.getgid!(),
      '--pids-limit=64',
      '--memory=512m',
      '--cpus=1',
      '--http-proxy=false',
      '--read-only',
      '--volume',
      cwd + ':' + cwd + ':ro',
      '--entrypoint=/usr/bin/git',
      policy.image,
      '-C',
      cwd,
      ...words,
    ],
    { timeoutMs: 30000 },
  );
}

function requireRootless(policy: ContainerPolicy, run: Runner) {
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
}

// Only stopped checkouts and exchange trees qualify. A build can leave
// directories without search or write permission. Never chmod a link target.
export function removeGuestDirectory(path: string) {
  const pending = [path];
  while (pending.length) {
    const dir = pending.pop()!;
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory()) continue;
    if (info.uid !== process.getuid?.()) throw Error('foreign guest directory');
    if ((info.mode & 0o700) !== 0o700) chmodSync(dir, 0o700);
    for (const child of readdirSync(dir, { withFileTypes: true }))
      if (child.isDirectory()) pending.push(join(dir, child.name));
  }
  rmSync(path, { recursive: true, force: true });
}

// Host ps can also see leaders created by a guest inside its PID namespace.
export function hostLeaders(
  marker: string,
  list = groupLeadersNaming,
  namespace = (pid: string) => readlinkSync('/proc/' + pid + '/ns/pid'),
) {
  const owner = namespace('self');
  return list(marker).filter((pid) => {
    try {
      return namespace(String(pid)) === owner;
    } catch {
      return false;
    }
  });
}
