// The `relay` job (relay/install.sh): runs the command relay for the
// installation home until the scheduler stops it (server.ts). It serves each
// remote host installation-settings.json lists, with that host's SSH master
// connection and forward, and reads the list again every 30 seconds.
//
// Under the scheduler it runs from a published factory app release; when
// `app` points at another release, it drains (answers new requests with
// `draining`, lets running ones finish, closes the hosts' connections) and
// exits, so the scheduler (KeepAlive) starts the new code, which reopens
// every host's master and forward. SIGTERM drains the same way.
import { keepRelease } from '../release-lock.ts';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeLock } from '../lock.ts';
import { installationRoot } from '../projects.ts';
import { readInstallationSettings } from '../runtime/settings.ts';
import { refreshRunners, drainRunners } from './upgrade.ts';
import { Relay } from './server.ts';

const home = installationRoot(process.env);
const here = realpathSync(dirname(fileURLToPath(import.meta.url)));

// scripts/factory/relay -> the app checkout
const release = resolve(here, '../../..');
keepRelease(release);

function releaseMoved(): boolean {
  if (!basename(release).startsWith('app-release.')) return false;
  try {
    return realpathSync(join(home, 'app')) !== release;
  } catch {
    // A moment while `app` is being replaced: ask again later.
    return false;
  }
}

const stamp = () => new Date().toISOString();
const say = (line: string) => console.log(`${stamp()} ${line}`);
mkdirSync(join(home, 'relay'), { recursive: true, mode: 0o700 });
const unlock = takeLock(join(home, 'relay', 'relay.lock'), {
  timeoutMs: 15_000,
});
const relay = new Relay({ home, say });
say(`relay started for ${home} (pid ${process.pid})`);

async function refresh() {
  try {
    const settings = readInstallationSettings(home);
    await relay.serve(settings.runtime === 'standalone' ? settings.hosts : []);
    if (settings.runtime === 'standalone')
      refreshRunners(home, settings.hosts, say);
  } catch (error) {
    // The hosts served stay as they were until the settings read again.
    say(`installation settings: ${(error as Error).message}`);
  }
}

let stopping: Promise<void> | undefined;
function stop(why: string) {
  stopping ??= (async () => {
    clearInterval(timer);
    say(`${why}: draining`);
    await drainRunners(relay);
    say('relay stopped');
    unlock();
    process.exit(0);
  })();
}

await refresh();
const timer = setInterval(() => {
  if (releaseMoved()) stop('the factory app release moved');
  else void refresh();
}, 30_000);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => stop(signal));
