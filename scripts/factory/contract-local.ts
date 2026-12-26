// `crewmill contract local [--project <id>] [--ref <factory ref>]`: a builder
// runs the installation's other projects' contract suites against a factory
// commit before asking for a review (README, "Working on the factory").
//
// It runs each suite as `crewmill contract-runs` does (runSuite), from fresh
// clones in a folder of its own in the scratch root: the factory at the
// commit, fetched from the checkout the command runs in, and each enabled
// project at its default branch, fetched from its installation checkout's
// origin (installationTargets). It writes nothing outside that folder, posts
// no status and sends nothing. A suite that passes leaves only its log; one
// that fails keeps its clones, whose path it prints, to look into and rerun.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const changes = run(
    'git',
    // Without optional locks, status leaves the checkout's index as it is.
    [
      '--no-optional-locks',
      '-C',
      checkout,
      'status',
      '--porcelain',
      '--untracked-files=no',
    ],
    { env: deps.gitEnv },
  );
  if (changes.code === 0 && changes.stdout.trim())
    out(
      `contract local: the uncommitted changes in ${checkout} are not in the run, which tests the commit`,
    );
  mkdirSync(deps.scratch, { recursive: true });
  const folder = mkdtempSync(join(deps.scratch, LOCAL_RUN_PREFIX));
  out(`contract local: factory ${sha} in ${folder}`);
  let failures = 0;
  for (const { id, target } of deps.targets) {
    const number = target.context.replace(/\D+/g, '');
    const dir = join(folder, `p${number}`);
    const log = join(folder, `p${number}.log`);
    const lines = [
      `${target.context} (${id}) at factory ${sha} from ${checkout}`,
    ];
    const outcome = runProject(deps, sha, target.url, dir, (line) =>
      lines.push(line),
    );
    lines.push(
      `result: ${outcome.state}${outcome.state === 'failed' ? `, ${outcome.reason}` : ''}`,
    );
    writeFileSync(log, lines.join('\n') + '\n', { mode: 0o600 });
    const name = `${target.context} (${id})`;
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
    git([
      'clone',
      '--quiet',
      '--depth=1',
      '--no-tags',
      '--',
      url,
      product,
    ]).code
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
