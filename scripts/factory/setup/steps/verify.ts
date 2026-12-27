// The `verify` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 13): the task runner's first dry pass, then the task runner on
// once the owner says yes. The `jobs` step installs the task runner (`recycle`)
// `dry`, and the scheduler runs its first pass as it loads it, so this step
// reads that pass rather than making one: the scheduler's run count and last
// exit status for the job (platform/scheduler.ts), and what its log says since
// the job's definition was written. A pass that gives up (`DOUBT: ... nothing is done this
// tick`) exits 0, so its last line is judged too. While the first pass still
// runs, a setup run that makes changes waits for it, up to a few minutes; the
// doctor, --dry-run and --plan --json do not wait.
//
// Switching the task runner on starts paid builder sessions, so it is an
// approval: the `taskRunner` question has no yes suggestion and is asked on
// every run (`remember: false`), and only a yes in this run, at the prompt or
// in the answers file, plans `recycle/install.sh on`.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  performAll,
  type Change,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';
import {
  createJobsStep,
  failedJobs,
  jobsStep,
  setupScheduler,
  type JobsStepOptions,
} from './jobs.ts';
import { parseLaunchctlPrint as parseLaunchd } from '../../platform/launchd.ts';
import type { SchedulerKind } from '../../platform/index.ts';

export const TASK_RUNNER_QUESTION = 'taskRunner';
/** How long detect waits for the first dry pass to finish. */
const WAIT_MS = 5 * 60_000;
const POLL_MS = 5_000;
const LOG_TAIL_LINES = 20;
const LOG_TAIL_BYTES = 64 * 1024;

export interface RunnerPass {
  /** The scheduler's count of the passes it started. */
  runs: number | null;
  /** The last pass's exit status; null before one exits. */
  lastExit: number | null;
  /** Whether a pass runs now. */
  running: boolean;
}

export interface VerifyFacts {
  failures: Check[];
  signalled: boolean;
  label: string;
  scheduler: SchedulerKind;
  /** The job's definition: its property list or its systemd unit. */
  definition: string;
  defined: boolean;
  loaded: boolean;
  /** FACTORY_RECYCLE in the job's definition: off, dry or on. */
  mode: string | null;
  pass: RunnerPass | null;
  /** Why the scheduler gave no record of a loaded job, or null. */
  readError: string | null;
  /** The command that shows the scheduler's record of the job. */
  inspect: string;
  log: string;
  /** When the job's definition was written: the passes since then are this install's. */
  since: string | null;
  /** The last lines the task runner logged since then. */
  logTail: string[];
  scriptsDir: string;
  appPresent: boolean;
  /** Whether detect stopped waiting for a first pass that had not finished. */
  waited: boolean;
}

export interface VerifyStepOptions {
  jobs?: JobsStepOptions;
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** launchd's record of an agent's passes, from `launchctl print`. */
export function parseLaunchctlPrint(text: string): RunnerPass {
  const { runs, lastExit, running } = parseLaunchd(text);
  return { runs, lastExit, running };
}

/** A pass that did nothing says so on its last line, and still exits 0. */
const GAVE_UP = /\bDOUBT: .*(?:nothing is done this tick|must be initialized)/;

/**
 * The last lines of the log written at or after `since`: each pass's lines
 * start with their time, and a line without one goes with the line before.
 */
export function logSince(text: string, since: number): string[] {
  const kept: string[] = [];
  let keep = false;
  for (const line of text
    .slice(Math.max(0, text.length - LOG_TAIL_BYTES))
    .split('\n')) {
    if (line.trim() === '') continue;
    const at = Date.parse(line.split(' ', 1)[0]!);
    if (!Number.isNaN(at)) keep = at >= since;
    if (keep) kept.push(line);
  }
  return kept.slice(-LOG_TAIL_LINES);
}

function modifiedAt(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function readSince(path: string, since: number | null): string[] {
  if (since === null) return [];
  try {
    if (!statSync(path).isFile()) return [];
    // A second's slack for the file system's clock granularity.
    return logSince(readFileSync(path, 'utf8'), since - 1_000);
  } catch {
    return [];
  }
}

/** Whether the first dry pass finished, and how. */
function passState(facts: VerifyFacts): 'passed' | 'failed' | 'pending' {
  const pass = facts.pass;
  if (facts.signalled) return 'failed';
  if (!pass || !pass.runs || pass.lastExit === null) return 'pending';
  if (pass.lastExit !== 0) return 'failed';
  return GAVE_UP.test(facts.logTail.at(-1) ?? '') ? 'failed' : 'passed';
}

async function inspect(
  context: SetupContext,
  options: VerifyStepOptions,
  wait: boolean,
): Promise<VerifyFacts> {
  const jobs = options.jobs ? createJobsStep(options.jobs) : jobsStep;
  const scheduler = setupScheduler(context);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = Date.now() + (options.waitMs ?? WAIT_MS);
  let waited = false;
  for (;;) {
    const { facts } = await jobs.detect(context);
    const agent = facts.jobs.recycle.agents[0]!;
    let pass: RunnerPass | null = null;
    let readError: string | null = null;
    let signalled = false;
    if (agent.loaded) {
      const read = scheduler.read(agent.label);
      if (read.ok) {
        const { runs, lastExit, running } = read.state;
        signalled = read.state.signal;
        pass = { runs, lastExit, running };
      } else readError = read.error;
    }
    const log = join(context.home, 'recycle.log');
    const since = agent.defined ? modifiedAt(agent.definition) : null;
    const found: VerifyFacts = {
      failures: [],
      signalled,
      label: agent.label,
      scheduler: scheduler.kind,
      definition: agent.definition,
      defined: agent.defined,
      loaded: agent.loaded,
      mode: agent.mode,
      pass,
      readError,
      inspect: scheduler.inspectCommand(agent.label),
      log,
      since: since === null ? null : new Date(since).toISOString(),
      logTail: context.home ? readSince(log, since) : [],
      scriptsDir: facts.scriptsDir,
      appPresent: facts.appPresent,
      waited,
    };
    // An unreadable record is reported, not waited for.
    const pending =
      found.loaded &&
      found.mode === 'dry' &&
      found.pass !== null &&
      passState(found) === 'pending';
    if (!wait || !pending || Date.now() >= deadline) {
      found.waited = waited && pending;
      // The dry pass has its own check, including the exit-0 refusal.
      found.failures = failedJobs(
        facts,
        scheduler,
        context.home,
        found.mode === 'dry' ? agent.label : undefined,
      );
      return found;
    }
    waited = true;
    await sleep(options.pollMs ?? POLL_MS);
  }
}

function passLine(facts: VerifyFacts): string {
  const pass = facts.pass;
  if (!pass)
    return `passes: unknown (${facts.scheduler} did not answer${facts.readError ? `: ${facts.readError}` : ''})`;
  const runs = pass.runs ?? 0;
  const exit = facts.signalled
    ? 'terminated by signal'
    : pass.lastExit === null
      ? 'none finished yet'
      : `last exit ${pass.lastExit}`;
  return `passes: ${runs} started, ${exit}${pass.running ? ', one running now' : ''}`;
}

function detectionLines(facts: VerifyFacts): string[] {
  if (!facts.defined && !facts.loaded)
    return [`task runner (${facts.label}): not installed`];
  const lines = [
    `task runner (${facts.label}): ${facts.loaded ? 'loaded' : 'not loaded'}, FACTORY_RECYCLE=${facts.mode ?? 'unknown'}`,
  ];
  if (facts.loaded) lines.push(passLine(facts));
  if (facts.mode === 'dry' && facts.logTail.length) {
    lines.push(`${facts.log} since ${facts.since}:`);
    lines.push(...facts.logTail.map((line) => `  ${line}`));
  } else if (facts.mode === 'dry' && passState(facts) === 'passed')
    lines.push(
      `${facts.log}: nothing since ${facts.since} (the dry pass found nothing to start: no open task issue a builder seat can take)`,
    );
  return lines;
}

const recycleInstaller = (facts: VerifyFacts) =>
  join(facts.scriptsDir, 'recycle', 'install.sh');

function questionsFor(facts: VerifyFacts): Question[] {
  if (
    facts.failures.length ||
    !facts.loaded ||
    facts.mode !== 'dry' ||
    passState(facts) !== 'passed'
  )
    return [];
  return [
    {
      id: TASK_RUNNER_QUESTION,
      prompt:
        'Switch the task runner on? It starts a builder session for each open task issue a seat can take, and the review job, on the accounts above (paid sessions)',
      kind: 'boolean',
      suggestion: false,
      reason: 'Enter keeps it dry; only a yes switches it on',
      remember: false,
    },
  ];
}

function planFor(
  facts: VerifyFacts,
  answers: Readonly<Record<string, unknown>>,
): Change[] {
  if (questionsFor(facts).length === 0) return [];
  if (answers[TASK_RUNNER_QUESTION] !== true) return [];
  return [
    {
      kind: 'command',
      summary: 'switch the task runner on, with the review job',
      command: 'bash',
      args: [recycleInstaller(facts), 'on'],
      detail: [
        `label: ${facts.label}`,
        `${facts.scheduler === 'launchd' ? 'plist' : 'unit file'}: ${facts.definition}`,
        'switch: FACTORY_RECYCLE=on (every 10 minutes it starts the builder sessions the dry pass would start), and the review job every 20 seconds',
      ],
    },
  ];
}

function verifyFor(facts: VerifyFacts): Check[] {
  const installer = recycleInstaller(facts);
  if (!facts.defined || !facts.loaded || !facts.mode)
    return [
      {
        name: 'task runner',
        ok: false,
        lines: detectionLines(facts),
        fix: 'run crewmill setup --only jobs, which installs the task runner dry',
      },
    ];
  if (facts.mode === 'on')
    return [
      {
        name: 'task runner',
        ok: true,
        result: { runner: 'on' },
        lines: [`task runner (${facts.label}): on`],
      },
    ];
  if (facts.mode !== 'dry')
    return [
      {
        name: 'task runner',
        ok: false,
        lines: detectionLines(facts),
        fix: `run ${installer} dry, then crewmill setup --only verify`,
      },
    ];
  if (!facts.pass)
    return [
      {
        name: 'dry pass',
        ok: false,
        lines: [passLine(facts)],
        fix: `check the job with ${facts.inspect}, then run crewmill setup --only verify`,
      },
    ];
  const state = passState(facts);
  if (state === 'pending')
    return [
      {
        name: 'dry pass',
        ok: false,
        lines: [
          `task runner (${facts.label}): dry, ${facts.pass ? passLine(facts).replace(/^passes: /, '') : 'its passes unknown'}${facts.waited ? ', after waiting for it' : ''}`,
        ],
        fix: `wait for its first pass (${facts.scheduler} starts one at load and every 10 minutes), then run crewmill setup --only verify; ${facts.log} shows it`,
      },
    ];
  if (state === 'failed')
    return [
      {
        name: 'dry pass',
        ok: false,
        lines: detectionLines(facts),
        fix: `read ${facts.log}, fix what its last pass reports, then run crewmill setup --only verify`,
      },
    ];
  return [
    {
      name: 'dry pass',
      ok: true,
      result: { runner: 'dry' },
      lines: [
        `task runner (${facts.label}): dry, its first pass finished with exit 0; crewmill setup --only verify asks again to switch it on`,
      ],
    },
  ];
}

export function createVerifyStep(
  options: VerifyStepOptions = {},
): SetupStep<VerifyFacts> {
  return {
    id: 'verify',
    title:
      "the task runner's first dry pass, then the task runner on once you say yes",
    approval: 'switches the task runner on, which starts paid builder sessions',

    async detect(context): Promise<Detected<VerifyFacts>> {
      // Only a run that makes changes waits: the doctor, --dry-run and
      // --plan --json report what is there now.
      const facts = await inspect(context, options, !context.checking);
      return { lines: detectionLines(facts), facts };
    },

    questions: ({ facts }) => questionsFor(facts),

    plan: ({ facts }, answers) => planFor(facts, answers),

    apply: performAll,

    async verify(context) {
      const facts = await inspect(context, options, false);
      return [...verifyFor(facts), ...facts.failures];
    },
  };
}

export const verifyStep = createVerifyStep();
