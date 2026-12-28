// Apply on the setup page: a passkey yes to the shown plan of one step runs
// the setup command's approve path for that step only.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_CHALLENGES } from '../src/answers.ts';
import { SETUP_PLAN } from './fixtures/setup-plan.ts';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import type { LoadedOwnerKeys } from '../../passkey.ts';
import { parseSetupArgs } from '../../setup/cli.ts';
import { checkSetupPasskey } from '../../setup/passkey-approval.ts';
import {
  applyArgs,
  applyCommand,
  outcomeOf,
  SetupApply,
  type ApplyOutcome,
  type SetupApplyOptions,
  type ApplyRequest,
  type ApplyRunResult,
  type ShownPlan,
} from '../src/setup-apply.ts';
import { makeAssertion, makeKey, ORIGIN, RP_ID } from './passkey-fixture.ts';

const REPO = 'acme/shop';
const DIGEST = '0123456789abcdef';
const OTHER = 'fedcba9876543210';
const T0 = Date.parse('2026-12-25T10:00:00Z');

const key = makeKey('iphone', 'cred-apply-1');
const loaded = (keys = [key.ownerKey]): LoadedOwnerKeys => ({
  keys,
  fetched: true,
});

function harness(
  options: {
    preview?: NonNullable<SetupApplyOptions['preview']>;
    plan?: ShownPlan | null;
    result?: ApplyRunResult | (() => Promise<ApplyRunResult>);
  } = {},
) {
  let now = T0;
  let plan: ShownPlan | null =
    options.plan === undefined
      ? {
          steps: [
            { id: 'settings', digest: DIGEST },
            { id: 'files', digest: null },
          ],
        }
      : options.plan;
  const runs: ApplyRequest[] = [];
  const ended: ApplyOutcome[] = [];
  const refusals: string[] = [];
  const apply = new SetupApply({
    origin: ORIGIN,
    repository: REPO,
    plan: () => plan,
    ...(options.preview ? { preview: options.preview } : {}),
    run: async (request) => {
      runs.push(request);
      const result = options.result ?? {
        code: 0,
        stdout: '[1/1] settings: repository settings\n  settings: done\n',
        stderr: '',
      };
      return typeof result === 'function' ? result() : result;
    },
    ended: (outcome) => ended.push(outcome),
    loadKeys: () => loaded(),
    logRefusal: (line) => refusals.push(line),
    now: () => now,
  });
  return {
    apply,
    runs,
    ended,
    refusals,
    setPlan: (next: ShownPlan | null) => (plan = next),
    tick: (ms: number) => (now += ms),
  };
}

/** The owner's passkey answer to a challenge the page was given. */
function answer(
  challenge: Record<string, unknown>,
  body: Record<string, unknown> = {},
  signer = key,
) {
  return {
    step: 'settings',
    digest: DIGEST,
    nonce: challenge.nonce,
    assertion: makeAssertion(signer, String(challenge.challenge)),
    ...body,
  };
}

const draft = { repository: REPO, step: 'github-settings', answers: {} };
function previewResult(digest: string) {
  const step = SETUP_PLAN.steps.find((item) => item.id === draft.step)!;
  return {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({ ...SETUP_PLAN, steps: [{ ...step, digest }] }),
  };
}

describe('preview and signed answers', () => {
  test('the challenge and submit take answers only through a preview', () => {
    const { apply, runs } = harness();
    const body = { step: 'settings', digest: DIGEST };
    expect(apply.issueChallenge({ ...body, answers: {} })).toMatchObject({
      status: 400,
      body: { error: 'Preview the answers first.' },
    });
    const challenge = apply.issueChallenge(body);
    expect(apply.submit(answer(challenge.body, { answers: {} }))).toMatchObject(
      { status: 400, body: { error: 'Preview the answers first.' } },
    );
    expect(runs).toHaveLength(0);
  });

  test('a preview spanning a whole apply is dropped and cannot issue a challenge', async () => {
    let release!: (value: ReturnType<typeof previewResult>) => void;
    const gate = new Promise<ReturnType<typeof previewResult>>((resolve) => {
      release = resolve;
    });
    const { apply } = harness({ preview: () => gate });
    const pending = apply.preview(draft);
    expect((await apply.preview(draft)).status).toBe(409);
    const challenge = apply.issueChallenge({
      step: 'settings',
      digest: DIGEST,
    });
    expect(apply.submit(answer(challenge.body)).status).toBe(202);
    expect((await apply.preview(draft)).status).toBe(409);
    await apply.settled();
    release(previewResult(OTHER));
    expect((await pending).status).toBe(409);
    expect(
      apply.issueChallenge({ step: draft.step, digest: OTHER }).status,
    ).toBe(409);
  });

  test('the oldest draft expires at capacity and applying clears all drafts', async () => {
    const id = (n: number) => n.toString(16).padStart(16, '0');
    const target = (n: number) => ({ step: draft.step, digest: id(n) });
    let count = 0;
    const { apply } = harness({
      preview: async () => previewResult(id(++count)),
    });
    for (let i = 0; i <= MAX_CHALLENGES; i++)
      expect((await apply.preview(draft)).status).toBe(200);
    expect(apply.issueChallenge(target(1)).status).toBe(409);
    expect(apply.issueChallenge(target(2)).status).toBe(200);
    const latest = target(MAX_CHALLENGES + 1);
    const challenge = apply.issueChallenge(latest);
    expect(apply.submit(answer(challenge.body, latest)).status).toBe(202);
    await apply.settled();
    expect(apply.issueChallenge(target(2)).status).toBe(409);
    expect(apply.issueChallenge(latest).status).toBe(409);
  });

  test('a validation error with a step names the field', async () => {
    const { apply } = harness({
      preview: async () => ({
        code: 2,
        stdout: '',
        stderr: 'setup: question runtime.kind (runtime): invalid',
      }),
    });
    expect(await apply.preview(draft)).toMatchObject({
      status: 422,
      body: { field: 'runtime.kind' },
    });
  });
});

describe('Apply with the owner passkey', () => {
  test('a valid passkey on the current digest runs the approve path for that step only', async () => {
    const h = harness();
    const challenge = h.apply.issueChallenge({
      step: 'settings',
      digest: DIGEST,
    });
    expect(challenge.status).toBe(200);
    expect(challenge.body).toMatchObject({
      rpId: RP_ID,
      allowCredentials: [key.ownerKey.credential_id],
      expiresAt: '2026-12-25T10:02:00Z',
    });
    const submitted = h.apply.submit(answer(challenge.body));
    expect(submitted).toEqual({
      status: 202,
      body: { ok: true, step: 'settings', digest: DIGEST, device: 'iphone' },
    });
    expect(h.apply.status().running).toEqual({
      step: 'settings',
      digest: DIGEST,
      device: 'iphone',
      started: T0,
    });
    await h.apply.settled();
    expect(h.runs).toHaveLength(1);
    const [run] = h.runs;
    expect(run).toMatchObject({ step: 'settings', digest: DIGEST });
    // The run gets the very proof the setup command checks again.
    expect(
      checkSetupPasskey({
        proof: run!.proof,
        repository: REPO,
        step: 'settings',
        digest: DIGEST,
        keys: [key.ownerKey],
        origin: ORIGIN,
        now: new Date(T0),
      }),
    ).toMatchObject({ ok: true });
    const status = h.apply.status();
    expect(status.running).toBeNull();
    expect(status.results.settings).toMatchObject({
      outcome: 'applied',
      device: 'iphone',
      output: '[1/1] settings: repository settings\n  settings: done',
    });
    expect(h.ended).toEqual([status.results.settings]);
    expect(h.refusals).toEqual([]);
  });

  test('the command line it runs is the setup approve path for one step', () => {
    expect(
      parseSetupArgs(applyArgs(REPO, 'settings', DIGEST).slice(1)),
    ).toEqual({
      dryRun: false,
      yes: true,
      planJson: false,
      repo: REPO,
      only: 'settings',
      approvals: [{ step: 'settings', digest: DIGEST }],
      ownerPasskeyFile: '-',
    });
  });

  test('a stale digest is refused with a prompt to reload, and nothing runs', async () => {
    const h = harness();
    const stale = h.apply.issueChallenge({ step: 'settings', digest: OTHER });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({
      error:
        'The setup plan changed since this page showed it. Reload the plan and check the new preview.',
      reload: true,
    });
    // A step with nothing to apply has no digest to sign.
    expect(
      h.apply.issueChallenge({ step: 'files', digest: DIGEST }).status,
    ).toBe(409);
    expect(
      h.apply.issueChallenge({ step: 'missing', digest: DIGEST }).status,
    ).toBe(409);

    // The plan read again between the challenge and the passkey.
    const challenge = h.apply.issueChallenge({
      step: 'settings',
      digest: DIGEST,
    });
    h.setPlan({ steps: [{ id: 'settings', digest: OTHER }] });
    const late = h.apply.submit(answer(challenge.body));
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ reload: true });

    // No plan shown (it failed to load) is no plan to apply.
    h.setPlan(null);
    expect(
      h.apply.issueChallenge({ step: 'settings', digest: DIGEST }).status,
    ).toBe(409);
    await h.apply.settled();
    expect(h.runs).toEqual([]);
    expect(h.apply.status()).toEqual({ running: null, results: {} });
  });

  test('a missing or wrong passkey is refused, and nothing runs', async () => {
    const h = harness();
    const fresh = () =>
      h.apply.issueChallenge({ step: 'settings', digest: DIGEST }).body;
    const stranger = makeKey('laptop', 'cred-apply-stranger');
    const cases: [Record<string, unknown>, number, string][] = [
      [
        { ...answer(fresh()), assertion: undefined },
        400,
        'Passkey assertion is required.',
      ],
      [
        { ...answer(fresh()), nonce: undefined },
        400,
        'Challenge nonce is required.',
      ],
      [
        answer(fresh(), {}, stranger),
        403,
        'passkey credential is not registered',
      ],
      [
        {
          ...answer(fresh()),
          assertion: makeAssertion(key, String(fresh().challenge)),
        },
        403,
        'clientDataJSON challenge mismatch',
      ],
      [
        answer(fresh(), { digest: OTHER }),
        400,
        'The step or plan does not match the signed challenge.',
      ],
      [
        { ...answer(fresh()), nonce: 'bm8tc3VjaC1ub25jZQ' },
        400,
        'Challenge is unknown or already used.',
      ],
    ];
    const tampered = fresh();
    cases.push([
      answer(tampered, {
        assertion: makeAssertion(key, String(tampered.challenge), {
          corruptSig: true,
        }),
      }),
      403,
      'passkey ES256 signature verification failed',
    ]);
    const unverified = fresh();
    cases.push([
      answer(unverified, {
        assertion: makeAssertion(key, String(unverified.challenge), {
          flags: 0x01,
        }),
      }),
      403,
      'authenticatorData UV flag is not set',
    ]);
    for (const [body, status, error] of cases) {
      const result = h.apply.submit(body);
      expect({ status: result.status, error: result.body.error }).toEqual({
        status,
        error,
      });
    }

    // Replayed, and expired.
    const once = fresh();
    expect(h.apply.submit(answer(once)).status).toBe(202);
    await h.apply.settled();
    expect(h.apply.submit(answer(once)).status).toBe(400);
    const slow = fresh();
    h.tick(2 * 60_000 + 1);
    expect(h.apply.submit(answer(slow))).toMatchObject({
      status: 410,
      body: { error: 'Challenge expired.' },
    });
    expect(h.runs).toHaveLength(1);
  });

  test('a failed apply shows its output, and a refused or stale run says so', async () => {
    const results: [ApplyRunResult, ApplyOutcome['outcome'], string][] = [
      [
        {
          code: 1,
          stdout: '[1/1] settings: repository settings\n',
          stderr:
            'setup: stopped at settings: label failed; fix it and run crewmill setup again\n',
        },
        'failed',
        '[1/1] settings: repository settings\nsetup: stopped at settings: label failed; fix it and run crewmill setup again',
      ],
      [
        {
          code: 3,
          stdout: '',
          stderr:
            'setup: step settings now plans fedcba9876543210, not the 0123456789abcdef the owner approved: reload the setup page and approve the new preview\n',
        },
        'stale',
        'setup: step settings now plans fedcba9876543210, not the 0123456789abcdef the owner approved: reload the setup page and approve the new preview',
      ],
      [
        {
          code: 2,
          stdout: '',
          stderr:
            'setup: this passkey yes was used already: ask the owner on the setup page again\n',
        },
        'refused',
        'setup: this passkey yes was used already: ask the owner on the setup page again',
      ],
      [
        {
          code: null,
          stdout: 'partial\n',
          stderr: '',
          failure: 'it took longer than 20 minutes and was stopped',
        },
        'failed',
        'partial\nit took longer than 20 minutes and was stopped',
      ],
    ];
    for (const [result, outcome, output] of results) {
      const h = harness({ result });
      const challenge = h.apply.issueChallenge({
        step: 'settings',
        digest: DIGEST,
      });
      expect(h.apply.submit(answer(challenge.body)).status).toBe(202);
      await h.apply.settled();
      expect(h.apply.status().results.settings).toMatchObject({
        outcome,
        output,
      });
    }
  });

  test('one apply runs at a time', async () => {
    let finish!: (result: ApplyRunResult) => void;
    const h = harness({
      result: () => new Promise((resolve) => (finish = resolve)),
    });
    const first = h.apply.issueChallenge({ step: 'settings', digest: DIGEST });
    const second = h.apply.issueChallenge({ step: 'settings', digest: DIGEST });
    expect(h.apply.submit(answer(first.body)).status).toBe(202);
    expect(
      h.apply.issueChallenge({ step: 'settings', digest: DIGEST }),
    ).toMatchObject({
      status: 409,
      body: { error: 'Step settings is being applied. Wait for it to end.' },
    });
    expect(h.apply.submit(answer(second.body)).status).toBe(409);
    finish({ code: 0, stdout: '', stderr: '' });
    await h.apply.settled();
    expect(h.runs).toHaveLength(1);
    expect(
      h.apply.issueChallenge({ step: 'settings', digest: DIGEST }).status,
    ).toBe(200);
  });

  test('owner keys that cannot be read refuse the challenge', () => {
    const apply = new SetupApply({
      origin: ORIGIN,
      repository: REPO,
      plan: () => ({ steps: [{ id: 'settings', digest: DIGEST }] }),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      loadKeys: () => ({ keys: [], fetched: false, error: 'offline' }),
      logRefusal: () => {},
    });
    expect(apply.issueChallenge({ step: 'settings', digest: DIGEST })).toEqual({
      status: 503,
      body: { error: 'Owner passkey list could not be loaded.' },
    });
  });
});

describe('the apply command', () => {
  test('runs the factory command with the passkey yes on standard input', async () => {
    const dir = testTempDir('setup-apply-command-');
    const script = join(dir, 'factory.ts');
    writeFileSync(
      script,
      `const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk);
console.log(JSON.stringify({ args: process.argv.slice(2), stdin: JSON.parse(Buffer.concat(chunks).toString()), cwd: process.cwd(), project: process.env.FACTORY_PROJECT_ID }));
console.error('setup: step settings now plans fedcba9876543210');
process.exit(3);
`,
    );
    const proof = {
      origin: ORIGIN,
      nonce: 'bm9uY2U',
      expires_at: '2026-12-25T10:02:00Z',
      assertion: makeAssertion(key, 'Y2hhbGxlbmdl'),
    };
    const run = applyCommand({
      script,
      repo: REPO,
      env: { ...process.env, FACTORY_PROJECT_ID: 'shop' },
      cwd: dir,
    });
    const result = await run({ step: 'settings', digest: DIGEST, proof });
    expect(result.code).toBe(3);
    expect(result.stderr).toBe(
      'setup: step settings now plans fedcba9876543210\n',
    );
    expect(JSON.parse(result.stdout)).toEqual({
      args: applyArgs(REPO, 'settings', DIGEST),
      stdin: proof,
      cwd: expect.stringContaining('setup-apply-command-'),
      project: 'shop',
    });
  });

  test('stops a run that takes too long and says so', async () => {
    const dir = testTempDir('setup-apply-slow-');
    const script = join(dir, 'factory.ts');
    writeFileSync(
      script,
      'console.log("working"); setInterval(() => {}, 1000);\n',
    );
    const result = await applyCommand({
      script,
      repo: REPO,
      env: process.env,
      timeoutMs: 1_000,
    })({
      step: 'settings',
      digest: DIGEST,
      proof: {
        origin: ORIGIN,
        nonce: 'bm9uY2U',
        expires_at: '2026-12-25T10:02:00Z',
        assertion: makeAssertion(key, 'Y2hhbGxlbmdl'),
      },
    });
    expect(result).toMatchObject({
      code: null,
      stdout: 'working\n',
      failure: 'it took longer than 1 s and was stopped',
    });
  });
});

describe('Apply through the real setup command', () => {
  const factory = join(import.meta.dirname, '..', '..', 'factory.ts');
  const proof = {
    origin: ORIGIN,
    nonce: 'dXNlZC1ub25jZQ',
    expires_at: '2026-12-25T10:02:00Z',
    assertion: makeAssertion(key, 'Y2hhbGxlbmdl'),
  };
  const run = (home: string) =>
    applyCommand({
      script: factory,
      repo: REPO,
      env: {
        ...process.env,
        HOME: home,
        FACTORY_HOME: home,
        FACTORY_SCRATCH: join(home, 'scratch'),
        FACTORY_DASHBOARD_CONFIG: join(home, 'dashboard.json'),
      },
      timeoutMs: 60_000,
    })({ step: 'lead', digest: DIGEST, proof });

  test('reads the passkey yes from standard input and refuses one already used', async () => {
    const home = testTempDir('setup-apply-cli-');
    writeFileSync(
      join(home, 'setup-state.json'),
      JSON.stringify({
        version: 1,
        answers: {},
        completed: [],
        approvals: [
          {
            step: 'lead',
            digest: DIGEST,
            at: '2026-12-25T09:00:00.000Z',
            by: 'owner:iphone',
            passkey: {
              device: 'iphone',
              fingerprint: key.ownerKey.fingerprint,
              repository: REPO,
              origin: ORIGIN,
              nonce: proof.nonce,
              expires_at: proof.expires_at,
              ...proof.assertion,
            },
          },
        ],
      }),
    );
    const result = await run(home);
    expect(outcomeOf(result)).toEqual({
      outcome: 'refused',
      output:
        'setup: this passkey yes was used already: ask the owner on the setup page again',
    });
  });

  test('stops before any step when the dashboard has no origin to check the passkey against', async () => {
    const result = await run(testTempDir('setup-apply-cli-'));
    expect(outcomeOf(result)).toEqual({
      outcome: 'failed',
      output:
        'setup: the owner passkey cannot be checked: the dashboard has no tailnet origin (tailnet_host in its settings)',
    });
  });
});
