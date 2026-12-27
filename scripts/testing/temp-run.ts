// The per-run guard. A test run gets one folder as its TMPDIR, which its
// workers and child processes inherit, and the whole folder is removed when the
// run ends: what a test, a tool or a killed worker left goes with it. It is set
// inside the test process, so heavy.sh and pr-check keep their machine-wide
// slot locks in the temp folder they started with.
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { contractDue } from '../factory/contract-priority.ts';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { makeStandInShim } from './stand-in.ts';
import { removeTree } from './temp-dir.ts';

const prefix = 'factory-run-';

// The run home's Git settings, for every Git that inherits its HOME. A commit
// or a push otherwise starts `git maintenance run --auto`, which detaches and
// repacks the repository after the command returns: past about 256 loose
// objects it packs them and deletes their folders while a test copies the
// repository, and Node's native recursive `cpSync` then aborts the whole test
// worker (issue 461). Older Git starts `gc --auto` instead.
const RUN_GIT_CONFIG = `[maintenance]
\tauto = false
[gc]
\tauto = 0
`;

type RunRecord = {
  path: string;
  parent: string;
  dev: number;
  ino: number;
};

/** Removes a run folder only if it is still the one that was recorded. */
export function removeRunTemp({ path, parent, dev, ino }: RunRecord): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (
    dirname(path) !== parent ||
    !basename(path).startsWith(prefix) ||
    !stat.isDirectory() ||
    stat.dev !== dev ||
    stat.ino !== ino
  )
    throw new Error(
      `Not removing ${path}: it is not the folder this run created`,
    );
  removeTree(path);
}

export function createRunTemp() {
  const previous = process.env.TMPDIR;
  const parent = join(tmpdir()); // join drops a trailing slash
  const path = mkdtempSync(join(parent, prefix));
  const { dev, ino } = lstatSync(path);
  const record: RunRecord = { path, parent, dev, ino };
  process.env.TMPDIR = path;
  return {
    record,
    remove() {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      removeRunTemp(record);
    },
  };
}

/**
 * Removes Vitest's own folder, if it is still a folder directly in `parent`.
 * The path comes from a field of Vitest's, so it is not removed on trust.
 */
export function removeVitestTemp(path: string, parent: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (dirname(path) === parent && stat?.isDirectory()) removeTree(path);
}

type VitestProject = { tmpDir?: string };

// The same hour as contract local. Yield the event loop so the runner
// can shut down while waiting and clean up the project temp directories.
export async function waitForContract(env: NodeJS.ProcessEnv) {
  const scratch = env.FACTORY_SCRATCH;
  if (!scratch || env.FACTORY_CONTRACT === '1' || !contractDue(scratch)) return;
  process.stderr.write(
    'Vitest: waiting for installation contract runs before starting workers (up to one hour).\n',
  );
  const deadline = performance.now() + 60 * 60_000;
  do {
    const left = deadline - performance.now();
    if (left <= 0)
      throw new Error(
        'Vitest: installation contract runs kept priority for an hour. Retry after the run ends.',
      );
    await new Promise((done) => setTimeout(done, Math.min(left, 2000)));
  } while (contractDue(scratch));
}

/**
 * Vitest `globalSetup`, declared on the root so it runs once for the whole run.
 * Vitest keeps a folder per project (`project.tmpDir`), made before this runs,
 * and leaves them behind when a run is interrupted.
 */
export default async function setup(
  project?: VitestProject & { vitest?: { projects: VitestProject[] } },
) {
  const own = [project, ...(project?.vitest?.projects ?? [])].flatMap(
    (each) => each?.tmpDir ?? [],
  );
  // Read before the run folder becomes TMPDIR.
  const parent = join(tmpdir());
  process.once('exit', () => {
    for (const path of own) removeVitestTemp(path, parent);
  });
  await waitForContract(process.env);
  const run = createRunTemp();
  // A fresh home for the run, with only RUN_GIT_CONFIG. `crewmill status` and the collectors read
  // the session records under the home folder, so with the real one a test's
  // cost grew with this machine's history, and its result could depend on it.
  // A test which builds a child's environment from nothing
  // passes this HOME on, or the child finds the real one.
  const previousHome = process.env.HOME;
  const home = join(run.record.path, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gitconfig'), RUN_GIT_CONFIG);
  process.env.HOME = home;
  const restoreShim = makeStandInShim(run.record.path);
  const remove = () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    restoreShim();
    run.remove();
  };
  // A run that is cut short may exit without calling the teardown.
  process.once('exit', remove);
  return () => {
    process.off('exit', remove);
    remove();
  };
}

/**
 * For a Playwright config, which the runner loads first and every worker loads
 * again: the runner makes the folder, and the workers inherit it. A Vitest
 * test that imports a config is already inside its own run's folder.
 */
export function guardProcessTemp(): void {
  if (process.env.FACTORY_RUN_TEMP || process.env.VITEST) return;
  const run = createRunTemp();
  process.env.FACTORY_RUN_TEMP = run.record.path;
  process.once('exit', () => run.remove());
}
