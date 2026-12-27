// One child per pending remote update. No sync ssh or release packaging on
// the relay's event loop, which serves the commands of every running turn.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  buildId,
  releaseId,
  sendRelease,
  recordInstall,
  receipt,
  lastFailedUpdate,
} from '../host-install.ts';
import { isEntryPoint } from '../entry-point.ts';
import { installationRoot } from '../projects.ts';
import {
  readInstallationSettings,
  type RemoteHost,
} from '../runtime/settings.ts';
import { sshCall, type Call } from '../runtime/standalone/ssh.ts';

const pending = new Map<string, ChildProcess>();
let stopping = false;
let releaseSha: string | undefined;

export function updateDue(home: string, host: RemoteHost, sha: string) {
  const path = receipt(home, host);
  if (!existsSync(path)) return false;
  const build = buildId(host, sha);
  return (
    readFileSync(path, 'utf8') !== build &&
    lastFailedUpdate(home, host)?.build !== build
  );
}

// Stop taking new updates before draining. Let SSH finish the remote
// handoff before another published release can open the same destination.
export async function drainUpgrades() {
  stopping = true;
  await Promise.all(
    [...pending.values()].map(
      (child) =>
        new Promise<void>((done) => {
          child.once('close', () => done());
        }),
    ),
  );
}

export function upgradeMessage(name: string, code: number | null) {
  if (code === 0) return 'host ' + name + ': runner updated';
  if (code === 75) return 'host ' + name + ': upgrade deferred until idle';
  return 'host ' + name + ': runner update failed; run crewmill doctor';
}

export function refreshRunners(
  home: string,
  hosts: RemoteHost[],
  say: (line: string) => void,
) {
  if (stopping || !hosts.length) return;
  releaseSha ??= releaseId();
  for (const host of hosts) {
    if (pending.has(host.name) || !updateDue(home, host, releaseSha)) continue;
    const child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), host.name],
      { stdio: 'ignore' },
    );
    pending.set(host.name, child);
    const complete = (code: number | null) => {
      if (pending.get(host.name) !== child) return;
      pending.delete(host.name);
      say(upgradeMessage(host.name, code));
    };
    child.once('error', () => complete(null));
    child.once('close', complete);
  }
}

export function updateRunner(home: string, host: RemoteHost, call: Call) {
  const sha = releaseId();
  // Settings may have changed between the relay's scan and this process.
  if (!updateDue(home, host, sha)) return false;

  const hello = call({ version: 1, op: 'hello' }) as {
    build?: string;
    published?: boolean;
  };
  if (hello?.build !== buildId(host, sha) || hello?.published !== true) {
    // A read-only preflight avoids repeatedly transferring an archive to a
    // busy host. The installer still fences launches just before restarting.
    if (call({ version: 1, op: 'upgrade-ready' }) !== true) return false;
    if (!sendRelease(home, host, process.env, sha)) return false;
  }
  recordInstall(home, host, buildId(host, sha));
  return true;
}

export function updateExitCode(home: string, host: RemoteHost, call: Call) {
  return updateRunner(home, host, call) ? 0 : 75;
}

if (isEntryPoint(import.meta.url)) {
  const home = installationRoot(process.env);
  const host = readInstallationSettings(home).hosts.find(
    (one) => one.name === process.argv[2],
  );
  if (!host) throw Error('host removed');
  process.exitCode = updateExitCode(home, host, sshCall(home, host));
}

export async function drainRunners(
  relay: { drain: () => Promise<void> },
  finish = drainUpgrades,
) {
  // Refuse new session commands immediately, including during an SSH transfer.
  await Promise.all([relay.drain(), finish()]);
}
