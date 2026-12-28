/**
 * Apply on the setup page: the owner's passkey yes to one step's exact plan,
 * then `crewmill setup <repo> --only <step> --yes --approve <step>=<digest>
 * --owner-passkey -` in the project's environment.
 *
 * Mounted on the tailnet listener only, like owner answers. The challenge
 * signs the project, the step and the digest of the plan the page showed
 * (`setup/passkey-approval.ts`); a digest that is not the latest plan's is
 * refused with a prompt to reload, and the assertion is verified here before
 * anything runs. The setup run checks it again against its own fresh plan
 * under the setup lock, records the yes in the setup state and applies that
 * step only, so a plan that changed in between is refused there (exit 3).
 * One apply runs at a time; its outcome and output stay on the page.
 */
import { stepData } from './setup-render.ts';
import { spawn } from 'node:child_process';
import { readingOf, type PlanRun, type StepDraft } from './setup-plan.ts';
import { DIGEST, STALE_PLAN, STEP_ID } from '../../setup/approval.ts';
import {
  challengeTime,
  checkSetupPasskey,
  setupApplyChallenge,
  setupApplyPayload,
  type SetupApplyPayload,
  type SetupPasskeyProof,
} from '../../setup/passkey-approval.ts';
import {
  encodeBase64Url,
  loadOwnerKeysFromGit,
  parseHttpsOrigin,
  randomNonce,
  readAssertion,
  type LoadedOwnerKeys,
} from '../../passkey.ts';
import {
  CHALLENGE_TTL_MS,
  MAX_CHALLENGES,
  refusalLogger,
  type AnswerRoutes,
  type ApiResult,
} from './answers.ts';
import { KILL_AFTER_MS, planCommand, SetupPlans } from './setup-plan.ts';

/** The exit status of a setup run that refused its arguments or the yes. */
export const REFUSED_EXIT = 2;

/** The longest an apply may take before the run is stopped (ms). */
export const APPLY_TIMEOUT_MS = 20 * 60_000;
/** The most output an apply keeps for the page (characters, the end kept). */
export const APPLY_OUTPUT_LIMIT = 64 * 1024;

/** The steps of the plan the page shows: each with the digest of its changes. */
export interface ShownPlan {
  steps: readonly { id: string; digest: string | null }[];
}

/** How one apply run ended. */
export interface ApplyRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why the run did not finish by itself: it could not start or took too long. */
  failure?: string;
}

export interface ApplyRequest {
  step: string;
  digest: string;
  proof: SetupPasskeyProof;
  answers?: StepDraft['answers'];
}

export type ApplyRun = (request: ApplyRequest) => Promise<ApplyRunResult>;

/** What happened to an apply, as the page shows it. */
export interface ApplyOutcome {
  step: string;
  digest: string;
  /** applied; stale: the plan changed, reload; refused: the run refused the yes; failed: a change or check failed. */
  outcome: 'applied' | 'stale' | 'refused' | 'failed';
  /** The device whose passkey said yes. */
  device: string;
  /** The run's output (standard output, then standard error), its end kept. */
  output: string;
  started: number;
  ended: number;
}

export interface ApplyStatus {
  /** The apply going now, if any. */
  running: {
    step: string;
    digest: string;
    device: string;
    started: number;
  } | null;
  /** The latest outcome per step. */
  results: Record<string, ApplyOutcome>;
}

export interface SetupApplyOptions {
  /** The dashboard's configured tailnet HTTPS origin. */
  origin: string;
  /** The project's `owner/repo`. */
  repository: string;
  /** The latest plan read, or null when none is shown. */
  plan: () => ShownPlan | null;
  run: ApplyRun;
  preview?: PlanRun;
  /** Called once an apply ends, to read the plan again and update the page. */
  ended?: (outcome: ApplyOutcome) => void;
  loadKeys?: () => LoadedOwnerKeys;
  logRefusal?: (line: string) => void;
  now?: () => number;
  challengeTtlMs?: number;
}

interface Pending {
  payload: SetupApplyPayload;
  expiresAtMs: number;
}

const RELOAD =
  'The setup plan changed since this page showed it. Reload the plan and check the new preview.';

export class SetupApply {
  readonly origin: string;
  readonly rpId: string;
  readonly recordRefusal: AnswerRoutes['recordRefusal'];
  private readonly options: SetupApplyOptions;
  private readonly loadKeys: () => LoadedOwnerKeys;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly challenges = new Map<string, Pending>();
  // Each page sends only the digest it saw. Keep the corresponding answers
  // here, never in the shared plan or the outcome returned by status().
  private readonly drafts = new Map<string, StepDraft>();
  private previewing = false;
  private applyEpoch = 0;

  async preview(raw: unknown): Promise<ApiResult> {
    const run = this.options.preview;
    if (!run) return { status: 404, body: { error: 'Preview unavailable.' } };
    if (this.previewing || this.running)
      return {
        status: 409,
        body: { error: 'Setup is busy. Refresh the step.' },
      };
    const { step, answers, repository } = (raw ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof repository !== 'string' ||
      repository.toLowerCase() !== this.options.repository.toLowerCase() ||
      typeof step !== 'string' ||
      !STEP_ID.test(step) ||
      !answers ||
      typeof answers !== 'object' ||
      Array.isArray(answers) ||
      Object.hasOwn(answers, 'repo')
    )
      return {
        status: 400,
        body: { error: 'Expected a project repository, step and answers.' },
      };
    const draft = { step, answers: answers as StepDraft['answers'] };
    const epoch = this.applyEpoch;
    this.previewing = true;
    try {
      const result = await run(draft);
      // An apply may have started and finished during the child process.
      if (epoch !== this.applyEpoch || result.code === STALE_PLAN)
        return { status: 409, body: { error: RELOAD, reload: true } };
      if (result.code === 2) {
        const field =
          /setup: question ([A-Za-z][A-Za-z0-9_.-]*)(?: \([a-z][a-z0-9-]*\))?:/.exec(
            result.stderr,
          )?.[1];
        return {
          status: 422,
          body: {
            error:
              'Check the answers for this step. Use the terminal for secrets.',
            field,
          },
        };
      }
      const reading = readingOf(result, this.now());
      if (!reading.ok)
        return { status: 503, body: { error: 'Could not read this step.' } };
      const shown = reading.plan.steps[0];
      if (!shown || shown.id !== step || reading.plan.steps.length !== 1)
        return { status: 409, body: { error: RELOAD } };
      if (shown.digest) {
        while (this.drafts.size >= MAX_CHALLENGES)
          this.drafts.delete(this.drafts.keys().next().value!);
        this.drafts.set(shown.digest, draft);
      }
      return {
        status: 200,
        body: {
          repository: this.options.repository,
          plan: reading.plan,
          step: stepData(shown, reading.plan, {
            interactive: true,
            status: this.status(),
          }),
        },
      };
    } finally {
      this.previewing = false;
    }
  }

  private running: ApplyStatus['running'] = null;
  private readonly results: Record<string, ApplyOutcome> = {};
  private done: Promise<void> = Promise.resolve();

  constructor(options: SetupApplyOptions) {
    const parsed = parseHttpsOrigin(options.origin);
    if (!parsed)
      throw new Error(
        `Invalid dashboard tailnet origin: ${JSON.stringify(options.origin)}`,
      );
    this.origin = parsed.origin;
    this.rpId = parsed.hostname;
    this.options = options;
    this.loadKeys = options.loadKeys ?? (() => loadOwnerKeysFromGit());
    this.now = options.now ?? Date.now;
    this.ttlMs = options.challengeTtlMs ?? CHALLENGE_TTL_MS;
    this.recordRefusal = refusalLogger(
      this.now,
      options.logRefusal ?? ((line) => console.error(line)),
    );
  }

  status(): ApplyStatus {
    return {
      running: this.running ? { ...this.running } : null,
      results: { ...this.results },
    };
  }

  /** Resolves once the apply going now (if any) has ended; for tests. */
  settled(): Promise<void> {
    return this.done;
  }

  /** The step and digest in a request body, or why they are refused. */
  private target(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return 'Expected a JSON object.';
    const body = raw as Record<string, unknown>;
    if (body.answers !== undefined) return 'Preview the answers first.';
    const { step, digest } = body;
    if (typeof step !== 'string' || !STEP_ID.test(step)) return 'Invalid step.';
    if (typeof digest !== 'string' || !DIGEST.test(digest))
      return 'Invalid plan digest.';
    return { body, step, digest };
  }

  /** Why the latest plan does not show this step with this digest, or undefined. */
  private stale(step: string, digest: string) {
    if (this.drafts.get(digest)?.step === step) return;
    const shown = this.options.plan()?.steps.find((one) => one.id === step);
    return shown?.digest === digest ? undefined : RELOAD;
  }

  /** POST /api/setup/apply/challenge: a one-use challenge for this step's shown plan. */
  issueChallenge(raw: unknown): ApiResult {
    const route = '/api/setup/apply/challenge';
    const fail = (status: number, reason: string, extra = {}): ApiResult => {
      this.recordRefusal(route, status, reason);
      return { status, body: { error: reason, ...extra } };
    };
    const target = this.target(raw);
    if (typeof target === 'string') return fail(400, target);
    const { step, digest } = target;
    if (this.running)
      return fail(
        409,
        `Step ${this.running.step} is being applied. Wait for it to end.`,
      );
    const stale = this.stale(step, digest);
    if (stale) return fail(409, stale, { reload: true });
    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error)
      return fail(503, 'Owner passkey list could not be loaded.');
    if (loaded.keys.length === 0)
      return fail(503, 'No owner passkeys are registered on origin/main.');

    const nowMs = this.now();
    const expiresAtMs = nowMs + this.ttlMs;
    const nonce = randomNonce();
    const payload = setupApplyPayload({
      repository: this.options.repository,
      step,
      digest,
      origin: this.origin,
      nonce,
      expires_at: challengeTime(expiresAtMs),
    });
    for (const [key, item] of this.challenges)
      if (item.expiresAtMs <= nowMs) this.challenges.delete(key);
    while (this.challenges.size >= MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    this.challenges.set(nonce, { payload, expiresAtMs });
    return {
      status: 200,
      body: {
        nonce,
        challenge: encodeBase64Url(setupApplyChallenge(payload)),
        rpId: this.rpId,
        timeoutMs: this.ttlMs,
        expiresAt: payload.expires_at,
        allowCredentials: loaded.keys.map((key) => key.credential_id),
      },
    };
  }

  /**
   * POST /api/setup/apply: verify the assertion over the signed challenge,
   * then start the setup run; 202 while it runs, its outcome in `status()`.
   */
  submit(raw: unknown): ApiResult {
    const route = '/api/setup/apply';
    const fail = (status: number, reason: string, extra = {}): ApiResult => {
      this.recordRefusal(route, status, reason);
      return { status, body: { error: reason, ...extra } };
    };
    const target = this.target(raw);
    if (typeof target === 'string') return fail(400, target);
    const { body, step, digest } = target;
    const nonce = typeof body.nonce === 'string' ? body.nonce : '';
    if (!nonce) return fail(400, 'Challenge nonce is required.');
    const assertion = readAssertion(body.assertion);
    if (!assertion) return fail(400, 'Passkey assertion is required.');
    const pending = this.challenges.get(nonce);
    if (!pending) return fail(400, 'Challenge is unknown or already used.');
    // One use: removed before any check, so a replay always fails.
    this.challenges.delete(nonce);
    const nowMs = this.now();
    if (nowMs > pending.expiresAtMs) return fail(410, 'Challenge expired.');
    if (step !== pending.payload.step || digest !== pending.payload.digest)
      return fail(400, 'The step or plan does not match the signed challenge.');
    if (this.running)
      return fail(
        409,
        `Step ${this.running.step} is being applied. Wait for it to end.`,
      );
    const stale = this.stale(step, digest);
    if (stale) return fail(409, stale, { reload: true });

    // A fresh read of origin/main's owner keys (G6 V2).
    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error || loaded.keys.length === 0)
      return fail(
        503,
        'Owner passkeys could not be verified from origin/main.',
      );
    const proof: SetupPasskeyProof = {
      origin: this.origin,
      nonce,
      expires_at: pending.payload.expires_at,
      assertion,
    };
    const checked = checkSetupPasskey({
      proof,
      repository: this.options.repository,
      step,
      digest,
      keys: loaded.keys,
      origin: this.origin,
      now: new Date(nowMs),
    });
    if (!checked.ok) return fail(403, checked.reason);

    const device = checked.key.device;
    const running = { step, digest, device, started: nowMs };
    this.running = running;
    const draft = this.drafts.get(digest);
    this.applyEpoch++;
    this.drafts.clear();
    this.done = this.options
      .run({
        step,
        digest,
        proof,
        ...(draft?.step === step ? { answers: draft.answers } : {}),
      })
      .then(
        (result) => outcomeOf(result),
        (error: unknown) => ({
          outcome: 'failed' as const,
          output: `it could not run (${(error as Error)?.message ?? String(error)})`,
        }),
      )
      .then(({ outcome, output }) => {
        const ended: ApplyOutcome = {
          step,
          digest,
          outcome,
          device,
          output,
          started: running.started,
          ended: this.now(),
        };
        this.results[step] = ended;
        this.running = null;
        try {
          this.options.ended?.(ended);
        } catch {
          // The outcome is kept; the page reads it on its next update.
        }
      });
    return { status: 202, body: { ok: true, step, digest, device } };
  }
}

/** A time limit as the page says it. */
const duration = (ms: number) =>
  ms >= 60_000
    ? `${Math.round(ms / 60_000)} minutes`
    : `${Math.round(ms / 1000)} s`;

/** The kept end of a run's output. */
function tail(text: string, limit = APPLY_OUTPUT_LIMIT) {
  return text.length > limit ? `...${text.slice(-limit)}` : text;
}

/** What a setup run's exit status means for the page. */
export function outcomeOf(result: ApplyRunResult): {
  outcome: ApplyOutcome['outcome'];
  output: string;
} {
  const output = tail(
    [result.stdout.trimEnd(), result.stderr.trimEnd(), result.failure ?? '']
      .filter(Boolean)
      .join('\n'),
  );
  if (result.failure) return { outcome: 'failed', output };
  if (result.code === 0) return { outcome: 'applied', output };
  if (result.code === STALE_PLAN) return { outcome: 'stale', output };
  if (result.code === REFUSED_EXIT) return { outcome: 'refused', output };
  return { outcome: 'failed', output };
}

/** The setup command line an apply runs, after the factory's command script. */
export function applyArgs(repo: string, step: string, digest: string) {
  return [
    'setup',
    repo,
    '--only',
    step,
    '--yes',
    '--approve',
    `${step}=${digest}`,
    '--owner-passkey',
    '-',
  ];
}

export interface ApplyCommandOptions {
  /** The factory's command script, `scripts/factory/factory.ts`. */
  script: string;
  /** The project's `owner/repo`. */
  repo: string;
  /** The project's environment, as its other commands run with it. */
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

/** Runs the setup apply in the project's environment, the passkey yes on standard input. */
export function applyCommand(options: ApplyCommandOptions): ApplyRun {
  const timeoutMs = options.timeoutMs ?? APPLY_TIMEOUT_MS;
  return ({ step, digest, proof, answers }) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          options.script,
          ...applyArgs(options.repo, step, digest),
          ...(answers ? ['--answers', '-'] : []),
        ],
        {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      let failure: string | undefined;
      // Keep twice the page's share, so the end survives a chatty run.
      const keep = (text: string) =>
        text.length > 2 * APPLY_OUTPUT_LIMIT
          ? text.slice(-APPLY_OUTPUT_LIMIT)
          : text;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on(
        'data',
        (chunk: string) => (stdout = keep(stdout + chunk)),
      );
      child.stderr.on(
        'data',
        (chunk: string) => (stderr = keep(stderr + chunk)),
      );
      let killer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        failure ??= `it took longer than ${duration(timeoutMs)} and was stopped`;
        child.kill('SIGTERM');
        // A run that does not stop when asked is stopped outright, so the
        // page can apply again.
        killer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
      }, timeoutMs);
      let finished = false;
      const finish = (code: number | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killer);
        resolve({ code, stdout, stderr, ...(failure ? { failure } : {}) });
      };
      child.once('error', (error) => {
        failure ??= `it could not start (${error.message})`;
        finish(null);
      });
      child.once('close', (code) => finish(code));
      child.stdin.on('error', () => {
        // A run that exits before reading its input says why on stderr.
      });
      child.stdin.end(JSON.stringify(answers ? { proof, answers } : proof));
    });
}

export interface ProjectSetupOptions {
  /** The factory's command script, `scripts/factory/factory.ts`. */
  script: string;
  /** The project's `owner/repo`. */
  repo: string;
  /** The project's environment, as its other commands run with it. */
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** The dashboard's configured tailnet origin; without one there is no Apply. */
  origin?: string;
  now?: () => number;
  loadKeys?: () => LoadedOwnerKeys;
}

/**
 * One project's setup page: its plan, read with the setup command, and Apply
 * on the tailnet, whose outcome reads the plan again.
 */
export function projectSetup(options: ProjectSetupOptions): {
  setup: SetupPlans;
  setupApply?: SetupApply;
} {
  const { script, repo, env, cwd, now } = options;
  const setup = new SetupPlans({
    repo,
    now,
    run: planCommand({ script, repo, env, cwd }),
  });
  if (!options.origin) return { setup };
  const setupApply = new SetupApply({
    origin: options.origin,
    repository: repo,
    plan: () => {
      const last = setup.status().last;
      return last?.ok ? last.plan : null;
    },
    preview: planCommand({ script, repo, env, cwd }),
    run: applyCommand({ script, repo, env, cwd }),
    ended: () => void setup.refresh(),
    now,
    ...(options.loadKeys ? { loadKeys: options.loadKeys } : {}),
  });
  return { setup, setupApply };
}
