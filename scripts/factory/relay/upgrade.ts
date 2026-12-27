// One child per pending remote update. No sync ssh or release packaging on
// the relay's event loop, which serves the commands of every running turn.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  buildId,
  releaseId,
  sendRelease,
  recordInstall,
  receipt,
} from '../host-install.ts';
import { installationRoot } from '../projects.ts';
import {
  readInstallationSettings,
  type RemoteHost,
} from '../runtime/settings.ts';
import { sshCall } from '../runtime/standalone/ssh.ts';

const pending = new Set<string>();
export function refreshRunners(
  home: string,
  hosts: RemoteHost[],
  say: (line: string) => void,
) {
  if (!hosts.length) return;
  const sha = releaseId();
  for (const host of hosts) {
    const path = receipt(home, host);
    if (
      pending.has(host.name) ||
      !existsSync(path) ||
      readFileSync(path, 'utf8') === buildId(host, sha)
    )
      continue;
    pending.add(host.name);
    const child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), host.name],
      { stdio: 'ignore' },
    );
    child.on('error', () => say('cannot start runner update for ' + host.name));
    child.once('close', (code) => {
      pending.delete(host.name);
      say(
        'host ' +
          host.name +
          (code === 0
            ? ': runner updated'
            : ': runner update deferred until idle and reachable'),
      );
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = installationRoot(process.env);
  const host = readInstallationSettings(home).hosts.find(
    (one) => one.name === process.argv[2],
  );
  if (!host) throw Error('host removed');
  const call = sshCall(home, host);
  const hello = call({ version: 1, op: 'hello' }) as {
    build?: string;
  };
  const sha = releaseId();
  if (hello?.build !== buildId(host, sha)) {
    // A read-only preflight avoids repeatedly transferring an archive to a
    // busy host. The installer still fences launches just before restarting.
    if (call({ version: 1, op: 'upgrade-ready' }) !== true) process.exit(75);
    sendRelease(home, host, process.env, sha);
  }
  recordInstall(home, host, buildId(host, sha));
}
