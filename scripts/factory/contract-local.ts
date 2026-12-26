// `crewmill contract local [--project <id>] [--ref <factory ref>]`: a builder
// runs the installation's other projects' contract suites against a factory
// commit before asking for a review (README, "Working on the factory").
//
// It runs each suite as `crewmill contract-runs` does (runSuite), from fresh
// clones in a folder of its own in the scratch root: the factory at the
// commit, fetched from the checkout the command runs in, and each enabled
// project at its default branch, fetched from its installation checkout's
// origin (installationTargets). It posts no status and sends nothing. A suite
// that passes leaves only its log; one that fails keeps its clones, whose path
// it prints, to look into and rerun, until a later run finds them unchanged
// for a day and removes them (the scratch sweep keeps a folder that holds a
// checkout).
//
// Each suite runs in the installation's contract turn (takeTurn), on the
// pulls lane's terms: never ahead of a queue draft's claim, so a builder's run
// cannot hold a queue draft back by more than the one suite in flight. Unlike
// the pulls lane it waits for the turn. The turn's lock, made and removed in
// the factory project's home, is the only thing it writes outside the scratch
// root.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  runSuite,
  type SuiteOutcome,
  type SuiteStep,
} from './contract-runs.ts';
import type { ProjectTarget } from './contract-targets.ts';
import type { StartPace } from './host-pace.ts';
import type { Runner } from './runner.ts';

/** How long one clone or fetch may take. */
const FETCH_TIMEOUT_MS = 5 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
/** The prefix of each run's folder in the scratch root. */
export const LOCAL_RUN_PREFIX = 'contract-local-';
/** An earlier run's folder unchanged for this long is removed by the next run. */
export const LOCAL_RUN_KEPT_MS = 24 * 60 * 60_000;

/** The installation's contract turn, for one suite at a time on the host. */
export interface LocalTurn {
  /** The turn's release, or null while another run has it or claimed it. */
  take: () => (() => void) | null;
  /** How long to wait between tries. */
  retryMs: number;
  /** How long to wait in all before the suite is reported not run. */
  maxWaitMs: number;
  sleep: (ms: number) => void;
}

export interface LocalRunDeps {
  run: Runner;
  /** The scratch root, already checked (ensureScratchRoot). */
  scratch: string;
  /** The factory checkout the command runs in: the commit comes from it. */
  checkout: string;
  /** The factory commit to test, as `git rev-parse` reads it in `checkout`. */
  ref: string;
  /** The projects to run, in the registry's order. */
  targets: readonly ProjectTarget[];
  out: (line: string) => void;
  /** Why the command cannot run. */
  err: (line: string) => void;
  /** The build and test steps' environment (contractBuildEnv). */
  buildEnv: (dir: string) => NodeJS.ProcessEnv;
  /** The clones' environment: the owner's own, which can read each project. */
  gitEnv: NodeJS.ProcessEnv;
  /** The installation's contract turn; none where no contract runs are. */
  turn?: LocalTurn;
  now: () => number;
  /** This user, whose earlier run folders alone are removed. */
  uid: number;
  pace?: StartPace;
}

/** Runs every target's suite; 0 when all passed, 1 when one failed, 2 for a bad ref. */
export function contractLocal(deps: LocalRunDeps): number {
  const { run, out, checkout } = deps;
  const resolved = run(
    'git',
    [
      '-C',
      checkout,
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${deps.ref}^{commit}`,
    ],
    { env: deps.gitEnv },
  );
  const sha = resolved.stdout.trim();
  if (resolved.code || !SHA.test(sha)) {
    deps.err(`contract local: ${deps.ref} is not a commit in ${checkout}`);
    return 2;
  }
  if (!deps.targets.length) {
    out(
      'contract local: this installation has no other enabled project, so no contract suite runs',
    );
    return 0;
  }
  const head = run('git', ['-C', checkout, 'rev-parse', '--verify', 'HEAD'], {
    env: deps.gitEnv,
  }).stdout.trim();
  // Only a run of the checkout's own commit leaves out its changes.
  if (head === sha) {
    const changes = run(
      'git',
      // Without optional locks, status leaves the checkout's index as it is.
      ['--no-optional-locks', '-C', checkout, 'status', '--porcelain'],
      { env: deps.gitEnv },
    );
    if (changes.code === 0 && changes.stdout.trim())
      out(
        `contract local: the uncommitted changes in ${checkout} are not in the run, which tests the commit`,
      );
  }
  mkdirSync(deps.scratch, { recursive: true });
  const removed = removeEarlierRuns(deps);
  if (removed)
    out(
      `contract local: removed ${removed} earlier run folder${removed === 1 ? '' : 's'} unchanged for a day`,
    );
  const folder = mkdtempSync(join(deps.scratch, LOCAL_RUN_PREFIX));
  out(`contract local: factory ${sha} in ${folder}`);
  let failures = 0;
  for (const { id, target } of deps.targets) {
    const number = target.context.replace(/\D+/g, '');
    const dir = join(folder, `p${number}`);
    const log = join(folder, `p${number}.log`);
    const name = `${target.context} (${id})`;
    const release = waitForTurn(deps);
    if (!release) {
      failures += 1;
      out(
        `${name}: not run, the installation's contract runs kept the turn for ${Math.round(deps.turn!.maxWaitMs / 60_000)} minutes; run it again later`,
      );
      continue;
    }
    const lines = [
      `${target.context} (${id}) at factory ${sha} from ${checkout}`,
    ];
    let outcome: SuiteOutcome;
    try {
      outcome = runProject(deps, sha, target.url, dir, (line) =>
        lines.push(line),
      );
    } finally {
      release();
    }
    lines.push(
      `result: ${outcome.state}${outcome.state === 'failed' ? `, ${outcome.reason}` : ''}`,
    );
    writeFileSync(log, lines.join('\n') + '\n', { mode: 0o600 });
    if (outcome.state === 'passed') {
      rmSync(dir, { recursive: true, force: true });
      out(`${name}: passed, log ${log}`);
      continue;
    }
    failures += 1;
    out(
      `${name}: failed, ${outcome.reason}${outcome.test ? `: ${outcome.test}` : ''}${outcome.starved ? ` (${outcome.starved}: run it again on a quieter host)` : ''}; clones kept in ${dir}, log ${log}`,
    );
  }
  return failures ? 1 : 0;
}

/**
 * The turn's release once the installation's contract runs leave it free, a
 * no-op where there is no turn, or null when it stayed taken past maxWaitMs.
 */
function waitForTurn(deps: LocalRunDeps): (() => void) | null {
  const { turn } = deps;
  if (!turn) return () => undefined;
  const start = deps.now();
  for (let tries = 0; ; tries++) {
    const release = turn.take();
    if (release) return release;
    if (!tries)
      deps.out(
        "contract local: waiting for the installation's contract run to end (one suite at a time on this host)",
      );
    if (deps.now() - start >= turn.maxWaitMs) return null;
    turn.sleep(turn.retryMs);
  }
}

/** The newest change in a folder and the two levels below it, not following links. */
function newestChange(path: string, depth: number): number {
  const found = lstatSync(path);
  let newest = found.mtimeMs;
  if (depth && found.isDirectory() && !found.isSymbolicLink())
    for (const name of readdirSync(path))
      newest = Math.max(newest, newestChange(join(path, name), depth - 1));
  return newest;
}

/**
 * Removes this user's earlier run folders that nothing changed for
 * LOCAL_RUN_KEPT_MS: a failed suite's clones, with their installed packages,
 * which the scratch sweep never removes since they hold a checkout. A folder
 * that cannot be read stays. Returns how many went.
 */
function removeEarlierRuns(deps: LocalRunDeps): number {
  let removed = 0;
  for (const name of readdirSync(deps.scratch)) {
    if (!name.startsWith(LOCAL_RUN_PREFIX)) continue;
    const path = join(deps.scratch, name);
    try {
      const found = lstatSync(path);
      if (
        !found.isDirectory() ||
        found.isSymbolicLink() ||
        found.uid !== deps.uid ||
        deps.now() - newestChange(path, 3) < LOCAL_RUN_KEPT_MS
      )
        continue;
      rmSync(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Unreadable or gone meanwhile: left as it is.
    }
  }
  return removed;
}

/** Clones the factory commit and the project into `dir` and runs the suite. */
function runProject(
  deps: LocalRunDeps,
  sha: string,
  url: string,
  dir: string,
  note: (line: string) => void,
): SuiteOutcome {
  mkdirSync(dir, { recursive: true });
  const step: SuiteStep = (name, command, args, options) => {
    note(`$ ${name}`);
    // Each step in a process group of its own, killed whole when it ends.
    const result = deps.run(command, args, { ...options, group: true });
    if (result.stdout) note(result.stdout.trimEnd());
    if (result.stderr) note(result.stderr.trimEnd());
    note(`(exit ${result.code}${result.signal ? `, ${result.signal}` : ''})`);
    return result;
  };
  const git = (args: string[]) =>
    step(`git ${args.join(' ')}`, 'git', args, {
      timeoutMs: FETCH_TIMEOUT_MS,
      env: deps.gitEnv,
    });
  const factory = join(dir, 'factory');
  const product = join(dir, 'product');
  if (
    git(['init', '--quiet', '--initial-branch=unborn', factory]).code ||
    git([
      '-C',
      factory,
      'fetch',
      '--quiet',
      '--no-tags',
      '--depth=1',
      deps.checkout,
      sha,
    ]).code ||
    git(['-C', factory, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']).code
  )
    return { state: 'failed', reason: 'the factory commit cannot be cloned' };
  // A fresh clone has the default branch checked out and `origin/HEAD` set,
  // which is what the factory reads the project's settings from.
  if (
    git(['clone', '--quiet', '--depth=1', '--no-tags', '--', url, product]).code
  )
    return { state: 'failed', reason: 'the project cannot be cloned' };
  const head = git(['-C', product, 'rev-parse', 'HEAD']).stdout.trim();
  note(`project at ${head}`);
  return runSuite(step, {
    dir,
    factory,
    product,
    env: deps.buildEnv(dir),
    note,
    pace: deps.pace,
  });
}
