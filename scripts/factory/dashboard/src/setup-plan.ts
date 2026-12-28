/**
 * The setup page's data: what `crewmill setup <owner/repo> --plan --json`
 * prints for one project, read on demand. The command changes nothing, the
 * setup state included, so reading it needs no approval; it does read GitHub
 * with the owner's login, so it runs only when the owner asks for it, and a
 * request while one run is going joins that run.
 *
 * The plan's strings are repository-controlled (names, file contents,
 * commands), so the renderer (`setup-render.ts`) shows every one as text.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { ValidateFunction } from 'ajv';

/** The plan version this page reads (`setup/plan.schema.json`). */
export const PLAN_VERSION = 1;

/** The longest a plan may take before the run is stopped (ms). */
export const PLAN_TIMEOUT_MS = 180_000;

/** How long a stopped run has to end before it is killed (ms). */
export const KILL_AFTER_MS = 5_000;

/** The most output a plan may print before the run is stopped (bytes). */
export const PLAN_OUTPUT_LIMIT = 32 * 1024 * 1024;

export type PlanAnswer = unknown;

export interface PlanQuestion {
  id: string;
  prompt: string;
  kind: 'choice' | 'text' | 'boolean' | 'list';
  options?: { value: string; label: string }[];
  listChoices?: string[];
  suggestion?: PlanAnswer;
  reason?: string;
  secret?: true;
  remember?: false;
  open: boolean;
}

export interface PlanPreview {
  heading: string;
  detail: string[];
}

export interface PlanApproval {
  reason: string;
  digest: string | null;
  required: boolean;
  /** Why only the owner's passkey or their own shell applies the plan, or null. */
  passkey: string | null;
}

export interface PlanStep {
  id: string;
  title: string;
  detected: { lines: string[]; facts?: unknown };
  questions: PlanQuestion[];
  changes: unknown[] | null;
  previews: PlanPreview[] | null;
  /** The digest of the step's changes, which Apply signs; null when there is nothing to apply. */
  digest: string | null;
  approval: PlanApproval | null;
}

export interface SetupPlan {
  version: 1;
  caller: 'owner' | 'lead' | 'session';
  steps: PlanStep[];
  answers: Record<string, PlanAnswer>;
}

const require = createRequire(import.meta.url);
const schema = JSON.parse(
  readFileSync(
    new URL('../../setup/plan.schema.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;
let validator: ValidateFunction<SetupPlan> | undefined;
function validatePlan(): ValidateFunction<SetupPlan> {
  if (!validator) {
    const { default: Ajv2020 } =
      require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    validator = new Ajv2020({
      strict: true,
      allErrors: true,
    }).compile<SetupPlan>(schema);
  }
  return validator;
}

/**
 * The plan in a run's standard output, or why it is not one this page reads:
 * not JSON, another version, or not the schema's shape. A plan that does not
 * follow the schema is refused whole, so the page never shows half of one.
 */
export function readSetupPlan(stdout: string): SetupPlan {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `it printed no plan (${(error as Error).message.split('\n')[0]})`,
      { cause: error },
    );
  }
  const version =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as { version?: unknown }).version
      : undefined;
  if (version !== PLAN_VERSION)
    throw new Error(
      `it printed a plan of version ${JSON.stringify(version) ?? 'none'}, and this page reads version ${PLAN_VERSION}`,
    );
  const validate = validatePlan();
  if (!validate(value)) {
    const errors = validate.errors ?? [];
    const shown = errors
      .slice(0, 3)
      .map((error) => `${error.instancePath || '/'} ${error.message ?? ''}`)
      .join('; ');
    throw new Error(
      `its plan does not follow plan.schema.json: ${shown}${errors.length > 3 ? `; and ${errors.length - 3} more` : ''}`,
    );
  }
  // A step's facts are its own shape and the page never shows them.
  for (const step of value.steps) delete step.detected.facts;
  return value;
}

/** How one run of the plan command ended. */
export interface PlanRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why the run did not finish by itself: it could not start, took too long or printed too much. */
  failure?: string;
}

export interface StepDraft {
  step: string;
  answers: Record<string, unknown>;
}
export type PlanRun = (draft?: StepDraft) => Promise<PlanRunResult>;

export interface PlanCommandOptions {
  /** The factory's command script, `scripts/factory/factory.ts`. */
  script: string;
  /** The project's `owner/repo`. */
  repo: string;
  /** The project's environment, as its other commands run with it. */
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  outputLimit?: number;
}

const MIB = 1024 * 1024;
/** A size as the page says it: whole MiB, or KiB below one. */
const sizeOf = (bytes: number) =>
  bytes >= MIB
    ? `${Math.round(bytes / MIB)} MiB`
    : `${Math.round(bytes / 1024)} KiB`;

/** Runs `crewmill setup <repo> --plan --json` in the project's environment. */
export function planCommand(options: PlanCommandOptions): PlanRun {
  const timeoutMs = options.timeoutMs ?? PLAN_TIMEOUT_MS;
  const limit = options.outputLimit ?? PLAN_OUTPUT_LIMIT;
  return (draft) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          options.script,
          'setup',
          options.repo,
          '--plan',
          '--json',
          ...(draft ? ['--only', draft.step, '--answers', '-'] : []),
        ],
        {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      child.stdin.on('error', () => {
        /* Early command exit is handled on close. */
      });
      child.stdin.end(
        draft ? JSON.stringify({ answers: draft.answers }) : undefined,
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let failure: string | undefined;
      let killer: NodeJS.Timeout | undefined;
      const stop = (why: string) => {
        if (failure) return;
        failure = why;
        child.kill('SIGTERM');
        // A run that does not stop when asked is stopped outright, so the
        // page never waits on it.
        killer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
      };
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          stop(`it printed more than ${sizeOf(limit)}`);
          return;
        }
        into.push(chunk);
      };
      child.stdout.on('data', collect(out));
      child.stderr.on('data', collect(err));
      const timer = setTimeout(
        () => stop(`it took longer than ${Math.round(timeoutMs / 1000)} s`),
        timeoutMs,
      );
      let done = false;
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(killer);
        resolve({
          code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          ...(failure ? { failure } : {}),
        });
      };
      child.once('error', (error) => {
        failure ??= `it could not start (${error.message})`;
        finish(null);
      });
      child.once('close', (code) => finish(code));
    });
}

/** The latest plan read, or why the latest read failed, with when it ended. */
export type PlanReading =
  | { ok: true; plan: SetupPlan; at: number }
  | { ok: false; error: string; at: number };

export interface SetupStatus {
  /** The project's `owner/repo`, which the command is run for. */
  repo: string;
  /** When the run going now started; null when none is. */
  running: number | null;
  /** The latest run's outcome; null before the first ends. */
  last: PlanReading | null;
}

/** The last lines of a failed run's standard error, which say why. */
function reasonOf(stderr: string) {
  const lines = stderr
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '');
  const tail = lines.slice(-6).join('\n');
  return tail.length > 2000 ? `...${tail.slice(-2000)}` : tail;
}

/** The outcome of one run: the plan, or why there is none. */
export function readingOf(result: PlanRunResult, at: number): PlanReading {
  const why = (text: string) => ({ ok: false as const, error: text, at });
  const reason = reasonOf(result.stderr);
  if (result.failure)
    return why(`${result.failure}${reason ? `\n${reason}` : ''}`);
  if (result.code !== 0)
    return why(
      `it exited with status ${result.code ?? 'none'}${reason ? `:\n${reason}` : ''}`,
    );
  try {
    return { ok: true, plan: readSetupPlan(result.stdout), at };
  } catch (error) {
    return why((error as Error).message);
  }
}

export interface SetupPlansOptions {
  repo: string;
  run: PlanRun;
  now?: () => number;
}

/** One project's setup plan: read on demand, one run at a time. */
export class SetupPlans {
  private readonly options: SetupPlansOptions;
  private running: { started: number; done: Promise<void> } | null = null;
  private last: PlanReading | null = null;

  constructor(options: SetupPlansOptions) {
    this.options = options;
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  status(): SetupStatus {
    return {
      repo: this.options.repo,
      running: this.running?.started ?? null,
      last: this.last,
    };
  }

  /**
   * Reads the plan again, unless a read is going already, which this joins.
   * Resolves once that read has ended.
   */
  refresh(): Promise<void> {
    if (this.running) return this.running.done;
    const started = this.now();
    const done = this.options
      .run()
      .then(
        (result) => readingOf(result, this.now()),
        (error: unknown) => ({
          ok: false as const,
          error: `it could not run (${(error as Error)?.message ?? String(error)})`,
          at: this.now(),
        }),
      )
      .then((reading) => {
        this.last = reading;
        this.running = null;
      });
    this.running = { started, done };
    return done;
  }
}
