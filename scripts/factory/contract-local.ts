// `crewmill contract local [--project <id>] [--ref <factory ref>]`: a builder
// runs the installation's other projects' contract suites against a factory
// commit before asking for a review (README, "Working on the factory").
//
// It runs each suite as `crewmill contract-runs` does (runSuite), from fresh
// clones in a folder of its own in the scratch root: the factory at the
// commit, fetched from the checkout the command runs in, and each enabled
// project at its default branch, fetched from its installation checkout's
// origin (installationTargets). It posts no status and sends nothing.
// Each run leaves its logs and removes only its own clones.
//
// Each suite runs in the installation's contract turn (takeTurn), on the
// pulls lane's terms: never ahead of a queue draft's claim, so a builder's run
// cannot hold a queue draft back by more than the one suite in flight. Unlike
// the pulls lane it waits for the turn. The turn's lock, made and removed in
// the factory project's home, is the only thing it writes outside the scratch
// root.
import { randomUUID } from 'node:crypto';
import { processStart } from './lock.ts';
import {
  appendFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  lstatSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, join } from 'node:path';
import {
  pressureWait,
  suiteSteps,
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
export { LOCAL_RUN_PREFIX } from './contract-directory.ts';
import { LOCAL_RUN_PREFIX } from './contract-directory.ts';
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
  projectRef?: string;
  pace?: StartPace;
}

// Give libuv a poll between synchronous work and the next project so a
// signal delivered during a child process can reach the JS listener.
const drainSignals = () =>
  new Promise<void>((done) => setImmediate(() => setImmediate(done)));

/** Runs every target's suite; 0 when all passed, 1 when one failed, 2 for a bad ref. */
export async function contractLocal(deps: LocalRunDeps): Promise<number> {
  // Synchronous children defer signal callbacks until Node regains control.
  // Let the current step return before removing its working directory.
  let interrupted = 0;
  const stop = new AbortController();
  const cancel = (code: number) => {
    interrupted = code;
    stop.abort();
  };
  const interrupt = () => cancel(130);
  const terminate = () => cancel(143);
  const hangup = () => cancel(129);
  process.on('SIGHUP', hangup);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const code = await runLocal(deps, () => interrupted, stop.signal);
    return interrupted || code;
  } finally {
    process.off('SIGHUP', hangup);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function runLocal(
  deps: LocalRunDeps,
  interrupted: () => number,
  signal: AbortSignal,
) {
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
  const folder = mkdtempSync(join(deps.scratch, LOCAL_RUN_PREFIX));
  out(`contract local: factory ${sha} in ${folder}`);
  let failures = 0;
  for (const { id, target } of deps.targets) {
    const number = target.context.replace(/\D+/g, '');
    const dir = join(folder, `p${number}`);
    const log = join(folder, `p${number}.log`);
    const name = `${target.context} (${id})`;
    const poll = pressureWait(deps.scratch, (reason) =>
      out(
        'contract local: waiting up to two minutes for ' + reason + ' to clear',
      ),
    );
    const wait = async () => {
      const steps = poll();
      let tick = steps.next();
      while (!tick.done) {
        try {
          await delay(tick.value, undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (interrupted()) return 'interrupted';
        tick = steps.next();
      }
      await drainSignals();
      return interrupted() ? 'interrupted' : tick.value;
    };
    const blocked = await wait();
    if (interrupted()) return interrupted();
    if (blocked) {
      out(name + ': ' + blocked);
      failures++;
      continue;
    }
    const release = await waitForTurn(deps, interrupted);
    if (!release) {
      if (interrupted()) return interrupted();
      failures += 1;
      out(
        `${name}: not run, the installation's contract runs kept the turn for ${Math.round(deps.turn!.maxWaitMs / 60_000)} minutes; run it again later`,
      );
      continue;
    }
    const note = (line: string) =>
      appendFileSync(log, line + '\n', { mode: 0o600 });
    let outcome: SuiteOutcome;
    try {
      mkdirSync(dir, { mode: 0o700 });
      const marker = JSON.stringify({
        pid: process.pid,
        start: processStart(process.pid),
        run: basename(folder),
        part: basename(dir),
        token: randomUUID(),
      });
      writeFileSync(join(dir, 'owner'), marker + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      writeFileSync(log, marker + '\n', { mode: 0o600, flag: 'wx' });
      note(`${target.context} (${id}) at factory ${sha} from ${checkout}`);
      outcome = await runProject(
        deps,
        sha,
        target.url,
        dir,
        id,
        note,
        interrupted,
        wait,
      );
      note(
        `result: ${outcome.state}${outcome.state === 'failed' ? ', ' + outcome.reason : ''}`,
      );
    } finally {
      try {
        // Keep the matching owner record intact if the host kills us
        // while removing either of the two large directories.
        if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
          for (const child of ['factory', 'product'])
            rmSync(join(dir, child), {
              recursive: true,
              force: true,
              maxRetries: 3,
            });
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } finally {
        release();
      }
    }
    await drainSignals();
    if (interrupted()) return interrupted();
    if (outcome.state === 'passed') {
      out(`${name}: passed, log ${log}`);
      continue;
    }
    failures += 1;
    out(
      `${name}: failed, ${outcome.reason}${outcome.test ? `: ${outcome.test}` : ''}${outcome.starved ? ` (${outcome.starved}: run it again on a quieter host)` : ''}; log ${log}`,
    );
  }
  return failures ? 1 : 0;
}

/**
 * The turn's release once the installation's contract runs leave it free, a
 * no-op where there is no turn, or null when it stayed taken past maxWaitMs.
 */
async function waitForTurn(
  deps: LocalRunDeps,
  interrupted: () => number,
): Promise<(() => void) | null> {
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
    await drainSignals();
    if (interrupted()) return null;
  }
}

/** Clones the factory commit and the project into `dir` and runs the suite. */
async function runProject(
  deps: LocalRunDeps,
  sha: string,
  url: string,
  dir: string,
  id: string,
  note: (line: string) => void,
  interrupted: () => number,
  wait: () => Promise<string | null>,
): Promise<SuiteOutcome> {
  const step: SuiteStep = (name, command, args, options) => {
    note(`$ ${name}`);
    // Each step in a process group of its own, killed whole when it ends.
    const result = deps.run(command, args, { ...options, group: true });
    if (result.stdout) note(result.stdout.trimEnd());
    if (result.stderr) note(result.stderr.trimEnd());
    note(`(exit ${result.code}${result.signal ? `, ${result.signal}` : ''})`);
    return result;
  };
  const git = async (args: string[]) => {
    const result = step(
      `git ${args.map((arg) => (arg === url ? '<project origin>' : arg)).join(' ')}`,
      'git',
      args,
      {
        timeoutMs: FETCH_TIMEOUT_MS,
        env: deps.gitEnv,
      },
    );
    await drainSignals();
    return interrupted()
      ? { ...result, code: interrupted(), stdout: '' }
      : result;
  };
  const factory = join(dir, 'factory');
  const product = join(dir, 'product');
  if (
    (await git(['init', '--quiet', '--initial-branch=unborn', factory])).code ||
    (
      await git([
        '-C',
        factory,
        'fetch',
        '--quiet',
        '--no-tags',
        '--depth=1',
        deps.checkout,
        sha,
      ])
    ).code ||
    (
      await git([
        '-C',
        factory,
        'checkout',
        '--quiet',
        '--detach',
        'FETCH_HEAD',
      ])
    ).code
  )
    return { state: 'failed', reason: 'the factory commit cannot be cloned' };
  // A fresh clone has the default branch checked out and `origin/HEAD` set,
  // which is what the factory reads the project's settings from.
  if (
    (
      await git([
        'clone',
        '--quiet',
        '--depth=1',
        '--no-tags',
        '--',
        url,
        product,
      ])
    ).code
  )
    return { state: 'failed', reason: 'the project cannot be cloned' };
  if (
    deps.projectRef &&
    ((
      await git([
        '-C',
        product,
        'fetch',
        '--depth=1',
        'origin',
        deps.projectRef,
      ])
    ).code ||
      (await git(['-C', product, 'checkout', '--detach', deps.projectRef]))
        .code ||
      (
        await git([
          '-C',
          product,
          'update-ref',
          'refs/remotes/origin/HEAD',
          deps.projectRef,
        ])
      ).code)
  )
    return {
      state: 'failed',
      reason: 'the project commit cannot be checked out',
    };
  const head = (await git(['-C', product, 'rev-parse', 'HEAD'])).stdout.trim();
  if (!SHA.test(head))
    return { state: 'failed', reason: 'the project commit cannot be read' };
  note(`project at ${head}`);
  note(
    `rerun: crewmill contract local --project ${id} --ref ${sha} --project-ref ${head}`,
  );
  await drainSignals();
  if (interrupted()) return { state: 'failed', reason: 'interrupted' };
  const steps = suiteSteps({
    dir,
    factory,
    product,
    env: deps.buildEnv(dir),
    note,
    pace: deps.pace,
  });
  let next = steps.next();
  while (!next.done) {
    if (next.value === 'pressure') {
      const reason = await wait();
      if (reason) return { state: 'failed', reason };
      next = steps.next({ code: 0, stdout: '', stderr: '' });
      continue;
    }
    const result = step(...next.value);
    await drainSignals();
    if (interrupted()) {
      const failure: SuiteOutcome = { state: 'failed', reason: 'interrupted' };
      steps.return(failure);
      return failure;
    }
    next = steps.next(result);
  }
  return next.value;
}
