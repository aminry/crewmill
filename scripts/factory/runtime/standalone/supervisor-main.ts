// The `agents` launchd agent (agents/install.sh): runs the standalone
// runtime's supervisor for the installation home until launchd stops it.
// Turns run in their own process groups, so stopping the supervisor leaves
// them running, and the next supervisor picks them up from the records.
//
// Under launchd it runs from a published factory app release; when `app`
// points at another release, it exits so launchd (KeepAlive) starts the new code.
import { keepRelease } from '../../release-lock.ts';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installationRoot } from '../../projects.ts';
import { Supervisor } from './supervisor.ts';

const home = installationRoot(process.env);
const here = realpathSync(dirname(fileURLToPath(import.meta.url)));
// scripts/factory/runtime/standalone -> the app checkout
const release = resolve(here, '../../../..');
keepRelease(release);

function releaseMoved(): boolean {
  if (!basename(release).startsWith('app-release.')) return false;
  try {
    return realpathSync(join(home, 'app')) !== release;
  } catch {
    // A moment while `app` is being replaced: ask again next tick.
    return false;
  }
}

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => controller.abort());

const stamp = () => new Date().toISOString();
console.log(`${stamp()} supervisor started for ${home} (pid ${process.pid})`);
await new Supervisor({
  home,
  say: (line) => console.log(`${stamp()} ${line}`),
}).run({
  signal: controller.signal,
  stopWhen: () => {
    if (!releaseMoved()) return false;
    console.log(
      `${stamp()} the factory app release moved; exiting so launchd starts the new code`,
    );
    return true;
  },
});
console.log(`${stamp()} supervisor stopped`);
