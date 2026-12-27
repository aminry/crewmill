import { issueGitProbe } from './relay/git-probe.ts';
import { readRegistry } from './projects.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { commandNames, installationName } from './installation.ts';
import type { RemoteHost } from './runtime/settings.ts';
import { sshTarget } from './runtime/standalone/ssh.ts';
import { RELEASE_ROOT } from './runtime/standalone/shared-files.ts';
import { withLock } from './lock.ts';

export function limitsOf({
  diskBudgetGb,
  diskStopPct,
  cpuQuotaPct,
  nice,
  memoryMaxGb,
}: RemoteHost) {
  return JSON.stringify({
    diskBudgetGb,
    diskStopPct,
    cpuQuotaPct,
    nice,
    memoryMaxGb,
  });
}

export function releaseId(root = RELEASE_ROOT) {
  const sha = spawnSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
    timeout: 5000,
    encoding: 'utf8',
  }).stdout?.trim();
  if (!sha || !/^[0-9a-f]{40,64}$/.test(sha))
    throw Error('use a published factory checkout');
  return sha;
}
export function buildId(host: RemoteHost, sha = releaseId()) {
  return createHash('sha256').update(sha).update(limitsOf(host)).digest('hex');
}

function destination(host: RemoteHost) {
  const config = spawnSync('ssh', ['-G', '--', host.ssh], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 65536,
  });
  const field = (name: string) =>
    config.stdout?.match(new RegExp('^' + name + ' (.+)$', 'm'))?.[1] ?? '';
  const hostname = field('hostname'),
    port = field('port'),
    user = field('user');
  if (
    config.status !== 0 ||
    !/^[A-Za-z0-9][\w.:-]*$/.test(hostname) ||
    !/^\d+$/.test(port) ||
    !/^[a-zA-Z0-9_][\w.-]*$/.test(user) ||
    field('hostkeyalias')
  )
    throw Error(
      'check ssh -G for the destination, dedicated runner user and port; remove HostKeyAlias',
    );
  return {
    hostname,
    port,
    user,
    key: port === '22' ? hostname : '[' + hostname + ']:' + port,
  };
}

/** A scan only proposes a key. The operator verifies its fingerprint independently. */
export function scan(host: RemoteHost) {
  const { hostname, port, key } = destination(host);
  const result = spawnSync(
    'ssh-keyscan',
    ['-T', '4', '-p', port, '-t', 'ed25519', hostname],
    { encoding: 'utf8', timeout: 7000, maxBuffer: 16384 },
  );
  const encoded = result.stdout?.match(
    /^\S+ ssh-ed25519 ([a-zA-Z0-9+/]{68})$/m,
  )?.[1];
  if (!encoded) throw Error('cannot read SSH ed25519 key');
  const fingerprint =
    'SHA256:' +
    createHash('sha256')
      .update(Buffer.from(encoded, 'base64'))
      .digest('base64')
      .replace(/=+$/, '');
  return { key, line: key + ' ssh-ed25519 ' + encoded, fingerprint };
}

export function trust(home: string, host: RemoteHost, fingerprint: string) {
  const candidate = scan(host);
  if (candidate.fingerprint !== fingerprint)
    throw Error('SSH fingerprint mismatch');
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'known_hosts');
  withLock(join(dir, 'pins.lock'), () => {
    const lines = existsSync(path)
      ? readFileSync(path, 'utf8').split('\n')
      : [];
    const kept = lines.filter(
      (line) => line && line.split(' ')[0] !== candidate.key,
    );
    const tmp = path + '.' + process.pid;
    writeFileSync(tmp, [...kept, candidate.line, ''].join('\n'), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(tmp, path);
  });
}

function remote(
  home: string,
  host: RemoteHost,
  command: string,
  env: NodeJS.ProcessEnv,
  input?: Buffer,
) {
  const { dir, options } = sshTarget(home, host, env);
  // Check the current key even if a master is still connected.
  return spawnSync(
    'ssh',
    [
      ...options,
      '-S',
      'none',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'HostKeyAlgorithms=ssh-ed25519',
      '--',
      host.ssh,
      command,
    ],
    {
      cwd: dir,
      input,
      timeout: command.startsWith('crewmill-runner check ')
        ? 90000
        : input
          ? 360000
          : 60000,
      maxBuffer: 32768,
      killSignal: 'SIGKILL',
    },
  );
}

function info(data: Buffer) {
  const obj = JSON.parse(data.toString());
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw Error('invalid status');
  return obj;
}

function inspectHost(home: string, host: RemoteHost, env: NodeJS.ProcessEnv) {
  const id = installationName(env) ?? 'default';
  const cli = commandNames(installationName(env)).cli;
  const command = cli + ' hosts install ' + host.name;
  const lines: string[] = [];
  const fail = (why: string, install = false) => ({
    ok: false,
    install,
    lines: [...lines, host.name + ': ' + why],
  });
  const { user, key } = destination(host);
  const pin = join(home, 'hosts/known_hosts');
  if (
    !existsSync(pin) ||
    spawnSync('ssh-keygen', ['-F', key, '-f', pin]).status !== 0
  ) {
    const candidate = scan(host);
    return fail(
      'verify ' +
        candidate.fingerprint +
        ' on the host console, then run ' +
        cli +
        ' hosts trust ' +
        host.name +
        ' ' +
        candidate.fingerprint,
    );
  }
  const probe = remote(home, host, 'false', env);
  if (probe.status !== 0 || !probe.stdout?.length) {
    if (
      /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key .* has changed/i.test(
        probe.stderr?.toString() ?? '',
      )
    )
      return fail(
        'host key changed or rejected; verify before using ' +
          cli +
          ' hosts trust ' +
          host.name +
          ' <SHA256:fingerprint>',
      );
    return fail(
      'SSH or forced command unavailable. Create a dedicated non-root account for ' +
        user +
        ' with Node 24, pnpm, Git and lsof. Copy ' +
        join(RELEASE_ROOT, 'scripts/factory/runner-ssh.mjs') +
        ' to ~/.ssh/runner-ssh.mjs. Add restrict,port-forwarding,command="node .ssh/runner-ssh.mjs ' +
        id +
        '" <installation public key> to ~/.ssh/authorized_keys and configure IdentityFile for ' +
        host.ssh,
    );
  }
  const facts = info(probe.stdout);
  if (facts.forced !== id || facts.user !== user || user === 'root')
    return fail('check dedicated SSH user and forced command');
  lines.push(host.name + ': SSH and forced command OK as ' + user);
  if (
    !['linux', 'darwin'].includes(facts.platform) ||
    !facts.scheduler ||
    !facts.git ||
    facts.lsof !== true ||
    !facts.pnpm ||
    !/^2[4-9]\./.test(facts.node)
  )
    return fail(
      'check Linux systemd --user or macOS launchd, Node 24, Git, pnpm and lsof on the SSH PATH',
    );
  lines.push(
    host.name +
      ': ' +
      facts.platform +
      ' scheduler, Node, Git, pnpm and lsof OK',
  );
  if (!facts.installed) return fail('runner missing; run ' + command, true);
  const registry = readRegistry(home);
  const project = registry
    ? registry.projects.find((one) => one.enabled)?.id
    : 'factory';
  // An empty probe still lets the operator diagnose and repair the runner.
  // Keep the grant off both command lines, the forced command and logs.
  const headProbe = project
    ? { project, token: issueGitProbe(home, host.name, project) }
    : {};
  const checked = remote(
    home,
    host,
    'crewmill-runner check ' + id + ' ' + host.providers.join(','),
    env,
    Buffer.from(JSON.stringify(headProbe)),
  );
  if (checked.status !== 0)
    return fail(
      'runner check unavailable; check runner.log and run ' + command,
      true,
    );
  const report = info(checked.stdout);
  const outdated =
    report.build !== buildId(host) ||
    report.protocol !== 1 ||
    report.daemon !== true ||
    report.clients !== true;
  if (outdated)
    lines.push(
      host.name +
        ': runner release, protocol 1, daemon or clients need ' +
        command,
    );
  else
    lines.push(host.name + ': runner release, protocol 1, job and clients OK');
  let ok = !outdated;
  host.providers.forEach((provider, index) => {
    const signed =
      Array.isArray(report.checks) && report.checks[index] === true;
    const login: Record<string, string> = {
      claude: 'claude auth login',
      codex: 'codex login',
      antigravity: 'agy',
      gemini: 'gemini',
    };
    lines.push(
      host.name +
        ' ' +
        provider +
        ': ' +
        (signed
          ? 'signed in'
          : 'on the runner as ' + user + ' run ' + login[provider]),
    );
    if (!signed) ok = false;
  });
  if (!project) {
    ok = false;
    lines.push(host.name + ': enable a project to check Git through the relay');
  } else if (report.relay !== true || report.gitProbe !== true) {
    ok = false;
    lines.push(
      host.name +
        ': ' +
        (report.relay === true
          ? 'git ls-remote HEAD failed; check the enabled project and Git login'
          : 'relay round trip failed; check relay/install.sh on and the streamlocal forward'),
    );
  } else lines.push(host.name + ': relay round trip and git ls-remote HEAD OK');
  const { gb, usedPct } = report;
  const budget = host.diskBudgetGb ?? 50,
    stop = host.diskStopPct ?? 95;
  if (
    !Number.isFinite(gb) ||
    gb < 0 ||
    !Number.isFinite(usedPct) ||
    usedPct < 0 ||
    usedPct > 100
  )
    return fail('invalid disk reading');
  lines.push(
    host.name +
      ': ' +
      gb.toFixed(2) +
      ' GB / ' +
      budget +
      ' GB, filesystem ' +
      usedPct +
      '% (stop at ' +
      stop +
      '%)',
  );
  if (gb > budget || usedPct >= stop) {
    lines.push(
      host.name +
        ': free space in the runner account before starting new turns',
    );
    ok = false;
  }
  return {
    ok,
    install: outdated,
    relayMissing: !!project && report.relay !== true,
    lines,
  };
}

export function checkHost(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv,
) {
  let state;
  try {
    state = inspectHost(home, host, env);
  } catch {
    state = {
      ok: false,
      install: false,
      lines: [
        host.name +
          ': cannot check SSH, runner response or local release; check the destination and key',
      ],
    };
  }
  const failed = lastFailedUpdate(home, host);
  if (failed) {
    state.lines.push(
      host.name +
        ': update failed for build ' +
        failed.build +
        ': ' +
        failed.reason +
        '; check runner.log and retry manually with crewmill hosts install ' +
        host.name,
    );
    state.ok = false;
    // Retrying a rejected build cannot bypass the SSH preflight even if
    // the installation has a receipt for this host from an earlier scan.
    if ('relayMissing' in state) state.install = true;
  }
  return state;
}

const failedJobs: Record<number, string> = {
  70: 'scheduler rejected job',
  71: 'new daemon did not answer',
  72: 'release link could not be published',
  73: 'previous job could not be restored',
};

// The same atomic receipt encodes either success or a rejected build. Only
// explicit errors returned by the scheduler handoff count as build failures.
// Network loss, missing trust, a busy job and an unreadable idle state never do.
export function lastFailedUpdate(home: string, host: RemoteHost) {
  const file = receipt(home, host);
  if (!existsSync(file)) return;
  const failure = /^failed ([0-9a-f]{64}) (7[0-3])$/.exec(
    readFileSync(file, 'utf8'),
  );
  if (failure)
    return { build: failure[1]!, reason: failedJobs[Number(failure[2])]! };
}

export function receipt(home: string, host: RemoteHost) {
  const endpoint = createHash('sha256').update(host.ssh).digest('hex');
  return join(home, 'hosts', host.name + '-' + endpoint + '.installed');
}

export function recordInstall(home: string, host: RemoteHost, build: string) {
  const file = receipt(home, host);
  withLock(file + '.lock', () => {
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, build, { mode: 0o600 });
    renameSync(tmp, file);
  });
}

export function installHost(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv,
) {
  const state = checkHost(home, host, env);
  if (!state.install) {
    if (state.ok) recordInstall(home, host, buildId(host));
    return state;
  }
  const sha = releaseId();
  sendRelease(home, host, env, sha, true);

  recordInstall(home, host, buildId(host, sha));
  return checkHost(home, host, env);
}
export function sendRelease(
  home: string,
  host: RemoteHost,
  env: NodeJS.ProcessEnv,
  sha: string,
  operator = false,
) {
  // A tracked release only. Never copy the checkout's .git, local settings,
  // dependency tree or any untracked file.
  const archive = spawnSync(
    'git',
    [
      '-C',
      RELEASE_ROOT,
      'archive',
      '--format=tar.gz',
      sha,
      'scripts',
      'bin',
      'docs/notes',
      '.nvmrc',
      'package.json',
      'pnpm-lock.yaml',
    ],
    { maxBuffer: 128 * 1024 * 1024, timeout: 30000 },
  );
  if (archive.status !== 0) throw Error('cannot pack factory release');
  const command = [
    'crewmill-runner',
    operator ? 'repair' : 'install',
    installationName(env) ?? 'default',
    buildId(host, sha),
    Buffer.from(limitsOf(host)).toString('base64url'),
  ].join(' ');
  const sent = remote(home, host, command, env, archive.stdout);
  // A turn may have won the race since the read-only preflight. Keep
  // the automatic path on the child's deferred exit and leave receipts alone.
  if (sent.status === 75 && !operator) return false;
  if (sent.status === 75)
    throw Error(
      'upgrade deferred: a turn or installer is busy; retry when idle',
    );
  if (sent.status !== null && failedJobs[sent.status]) {
    if (!operator || existsSync(receipt(home, host)))
      recordInstall(
        home,
        host,
        'failed ' + buildId(host, sha) + ' ' + sent.status,
      );
    throw Error(
      'runner update failed: ' +
        failedJobs[sent.status] +
        '; check runner.log and crewmill doctor',
    );
  }
  if (sent.status === 69) {
    const reason = sent.stdout?.toString().trim() ?? '';
    if (/^pid [1-9]\d{0,14}$/.test(reason))
      throw Error(
        'runner unavailable: check ' +
          reason +
          ' and its process group; the recorded pid may have been reused',
      );
    if (reason === 'records')
      throw Error(
        'runner unavailable: check the sessions folder and the pending, last and pid turn records for missing or invalid values',
      );
    if (reason === 'scan')
      throw Error(
        'runner unavailable: check process group visibility for the runner account',
      );
    if (reason === 'scheduler')
      throw Error(
        'runner unavailable: verify the user scheduler twice. If Linux shows activating/auto-restart, first confirm all turns have ended, then as the runner user run systemctl --user stop crewmill.runner.' +
          (installationName(env) ?? 'default') +
          '.service and repeat ' +
          commandNames(installationName(env)).cli +
          ' hosts install ' +
          host.name,
      );
    throw Error(
      'runner unavailable: verify the user job and that all turns have ended, then run crewmill hosts install ' +
        host.name,
    );
  }
  if (sent.status !== 0 || sent.stdout.toString().trim() !== 'installed')
    throw Error(
      'runner install failed; check user scheduler, pnpm, Node and runner.log',
    );
  return true;
}
