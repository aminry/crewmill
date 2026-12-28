// The owner's passkey yes to one setup step's plan, as the dashboard's setup
// page hands it to `crewmill setup --owner-passkey`: checked against the
// owner keys and the dashboard's origin, held to the digest the owner saw,
// recorded in the setup state, and used for that step only.
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  makeAssertion,
  makeKey,
  ORIGIN,
  type KeyPair,
} from '../dashboard/test/passkey-fixture.ts';
import { encodeBase64Url, type OwnerKey } from '../passkey.ts';
import type { Runner } from '../runner.ts';
import {
  isOwnerApproval,
  planDigest,
  type SetupCaller,
} from '../setup/approval.ts';
import { loadOwnerPasskey, parseSetupArgs } from '../setup/cli.ts';
import {
  runSetup,
  STALE_PLAN,
  type EngineDeps,
  type SetupOptions,
} from '../setup/engine.ts';
import {
  setupApplyChallenge,
  setupApplyPayload,
  type SetupPasskeyProof,
} from '../setup/passkey-approval.ts';
import { loadSetupState } from '../setup/state-file.ts';
import { performAll, type Change, type SetupStep } from '../setup/step.ts';
import { expectPlanSchema } from './setup-plan-schema.ts';

const NOW = new Date('2026-12-25T10:00:00Z');
const EXPIRES = '2026-12-25T10:02:00Z';
const REPO = 'Acme/Shop';
const OWNER: SetupCaller = { kind: 'owner' };
const BUILDER: SetupCaller = {
  kind: 'session',
  role: 'platform-a',
  session: 'builder-session-1',
};

const LABEL: Change = {
  kind: 'github',
  summary: 'create the role label',
  method: 'POST',
  path: 'repos/acme/shop/labels',
  body: { name: 'role:platform', color: 'F9D0C4' },
};
const DIGEST = planDigest([LABEL]);

/** An approval step: one GitHub call until `made.label` says it is in place. */
function settingsStep(made: { label: boolean }): SetupStep {
  return {
    id: 'settings',
    title: 'repository settings',
    approval: 'changes GitHub repository settings',
    detect: async () => ({ facts: made.label, lines: [] }),
    questions: () => [],
    plan: () => (made.label ? [] : [LABEL]),
    apply: async (changes, context) => {
      const applied = await performAll(changes, context);
      made.label = true;
      return applied;
    },
    verify: async () => [{ name: 'label', ok: made.label, lines: [] }],
  };
}

/** A step that needs no approval: it writes one file. */
function fileStep(path: string): SetupStep {
  const change = (): Change => ({
    kind: 'file',
    summary: 'write the local file',
    path,
    content: 'on\n',
    mode: 0o600,
  });
  return {
    id: 'files',
    title: 'a local file',
    detect: async () => ({ facts: existsSync(path), lines: [] }),
    questions: () => [],
    plan: (detected) => (detected.facts ? [] : [change()]),
    apply: (changes, context) => performAll(changes, context),
    verify: async () => [{ name: 'file', ok: existsSync(path), lines: [] }],
  };
}

interface Harness {
  deps: EngineDeps;
  home: string;
  err: string[];
  out: string[];
  gh: string[][];
  keyReads: number;
}

function harness(
  steps: readonly SetupStep[],
  keys: readonly OwnerKey[],
  caller: SetupCaller = OWNER,
  ownerPasskeys?: EngineDeps['ownerPasskeys'],
): Harness {
  const home = testTempDir('setup-passkey-');
  const out: string[] = [];
  const err: string[] = [];
  const gh: string[][] = [];
  const run: Runner = (command, args) => {
    if (command === 'gh') gh.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  const h: Harness = {
    home,
    out,
    err,
    gh,
    keyReads: 0,
    deps: {
      steps,
      home,
      userHome: home,
      uid: 501,
      env: { FACTORY_HOME: home, FACTORY_PRODUCT_DIR: join(home, 'product') },
      run,
      caller,
      io: {
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        interactive: false,
        ask: async () => {
          throw new Error('no person at the prompt');
        },
        confirm: async () => false,
        waitForPerson: async () => {},
        now: () => NOW,
      },
      ownerPasskeys:
        ownerPasskeys ??
        (async () => {
          h.keyReads += 1;
          return { keys, origin: ORIGIN };
        }),
    },
  };
  return h;
}

let nonces = 0;

/** The owner's passkey yes, as the dashboard hands it to a setup run. */
function proof(
  key: KeyPair,
  signed: { step: string; digest: string; repository?: string },
  overrides: { origin?: string; expires?: string; nonce?: string } = {},
): SetupPasskeyProof {
  const nonce =
    overrides.nonce ?? encodeBase64Url(Buffer.from(`nonce-${++nonces}`));
  const expires_at = overrides.expires ?? EXPIRES;
  const origin = overrides.origin ?? ORIGIN;
  const challenge = setupApplyChallenge(
    setupApplyPayload({
      repository: signed.repository ?? REPO,
      step: signed.step,
      digest: signed.digest,
      origin,
      nonce,
      expires_at,
    }),
  );
  return {
    origin,
    nonce,
    expires_at,
    assertion: makeAssertion(key, encodeBase64Url(challenge), { origin }),
  };
}

const apply = (
  step: string,
  digest: string,
  ownerPasskey: SetupPasskeyProof,
  overrides: Partial<SetupOptions> = {},
): SetupOptions => ({
  dryRun: false,
  yes: true,
  planJson: false,
  only: step,
  answers: { repo: REPO },
  approvals: [{ step, digest }],
  ownerPasskey,
  ...overrides,
});

describe('a passkey yes from the dashboard', () => {
  const key = makeKey('iphone', 'cred-setup-1');

  const previewOptions: SetupOptions = {
    only: 'settings',
    dryRun: false,
    planJson: true,
    yes: false,
    answers: { repo: REPO },
    draft: {},
  };

  test('each answer refreshes dependent validators and hidden questions stay out of detection', async () => {
    const probes: unknown[] = [];
    const step: SetupStep = {
      ...settingsStep({ label: true }),
      detect: async (context) => {
        probes.push(context.answers);
        return { facts: true, lines: [] };
      },
      questions: (_, answers) => [
        { id: 'mode', kind: 'text', prompt: 'Route' },
        ...(answers.mode === 'custom'
          ? []
          : [{ id: 'old', kind: 'text' as const, prompt: 'Old' }]),
        { id: 'lead', kind: 'text', prompt: 'Lead' },
        {
          id: 'reviewers',
          kind: 'list',
          prompt: 'Reviewers',
          validate: () => (answers.lead === 'a' ? undefined : 'choose a lead'),
        },
      ],
    };
    const h = harness([step], [key.ownerKey]);
    const draft = { reviewers: ['b'], lead: 'a', mode: 'custom' };
    expect(await runSetup(h.deps, { ...previewOptions, draft })).toBe(0);
    expect(JSON.parse(h.out.join('\n')).answers).toMatchObject(draft);
    expect(
      await runSetup(h.deps, {
        ...previewOptions,
        draft: { ...draft, old: 'hidden' },
      }),
    ).toBe(2);
    for (const answers of probes) expect(answers).not.toHaveProperty('old');
  });

  test('a draft requires one repository and one preview or signed apply', async () => {
    const h = harness([settingsStep({ label: true })], [key.ownerKey]);
    for (const options of [
      { only: '' },
      { answers: {} },
      { planJson: false },
      { planJson: false, dryRun: true },
    ])
      expect(await runSetup(h.deps, { ...previewOptions, ...options })).toBe(2);
    expect(existsSync(join(h.home, 'setup-state.json'))).toBe(false);
  });

  test('an unreadable or different checkout refuses a draft without touching stored state', async () => {
    const h = harness([settingsStep({ label: true })], [key.ownerKey]);
    const path = join(h.home, 'setup-state.json');
    const original = JSON.stringify({
      version: 1,
      answers: { repo: REPO },
      completed: [],
      approvals: [],
    });
    writeFileSync(path, original);
    const product = join(h.home, 'product');
    mkdirSync(product);
    expect(await runSetup(h.deps, previewOptions)).toBe(STALE_PLAN);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const { projectFixture } = await import('./project-fixture.ts');
    projectFixture(product);
    const { checkoutRepo } = await import('../setup/product-checkout.ts');
    const repository = checkoutRepo(product).repo;
    expect(repository).toBeTruthy();
    const other =
      repository?.toLowerCase() === REPO.toLowerCase() ? 'Other/Shop' : REPO;
    expect(
      await runSetup(h.deps, { ...previewOptions, answers: { repo: other } }),
    ).toBe(STALE_PLAN);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  test('signed answer-only steps recheck inherited and typed answers before writing', async () => {
    const step: SetupStep = {
      ...settingsStep({ label: true }),
      id: 'jobs',
      questions: () => [
        { id: 'jobs', kind: 'list', prompt: 'Jobs' },
        { id: 'once', kind: 'boolean', prompt: 'Start?', remember: false },
      ],
    };
    const h = harness([step], [key.ownerKey]);
    const path = join(h.home, 'setup-state.json');
    const seed = (model: string, jobs: string[] = []) =>
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          answers: { repo: REPO, model, jobs },
          completed: [],
          approvals: [],
        }),
      );
    seed('first');
    const draft = { jobs: [], once: false };
    const original = readFileSync(path, 'utf8');
    expect(
      await runSetup(h.deps, {
        only: 'jobs',
        dryRun: false,
        planJson: true,
        yes: false,
        answers: { repo: REPO },
        draft,
      }),
    ).toBe(0);
    const preview = JSON.parse(h.out.join('\n'));
    const digest = preview.steps[0].digest;
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(preview.steps[0].changes).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const signed = apply('jobs', digest, proof(key, { step: 'jobs', digest }), {
      draft,
    });
    expect(
      await runSetup(h.deps, { ...signed, draft: { ...draft, once: true } }),
    ).toBe(STALE_PLAN);
    expect(readFileSync(path, 'utf8')).toBe(original);
    seed('first', ['another-job']);
    const masked = readFileSync(path, 'utf8');
    expect(await runSetup(h.deps, signed)).toBe(STALE_PLAN);
    expect(readFileSync(path, 'utf8')).toBe(masked);
    seed('concurrent');
    const concurrent = readFileSync(path, 'utf8');
    expect(await runSetup(h.deps, signed)).toBe(STALE_PLAN);
    expect(readFileSync(path, 'utf8')).toBe(concurrent);
    seed('first');
    expect(await runSetup(h.deps, signed)).toBe(0);
    const state = loadSetupState(h.home);
    expect(state.answers).toEqual({ repo: REPO, model: 'first', jobs: [] });
    expect(state.approvals).toHaveLength(1);
    expect(await runSetup(h.deps, signed)).toBe(2);
  });

  test('a repository switch keeps installation jobs and rejects secrets before detection sees them', async () => {
    const probes: unknown[] = [];
    const step: SetupStep = {
      ...settingsStep({ label: true }),
      detect: async (context) => {
        probes.push(context.answers);
        return { facts: true, lines: [] };
      },
      questions: () => [
        { id: 'token', kind: 'text', secret: true, prompt: 'Hidden' },
      ],
    };
    const h = harness([step], [key.ownerKey]);
    const path = join(h.home, 'setup-state.json');
    const original = JSON.stringify({
      version: 1,
      answers: { repo: 'Other/Shop', jobs: [], model: 'private' },
      completed: [],
      approvals: [],
    });
    writeFileSync(path, original);
    const options = {
      only: 'settings',
      dryRun: false,
      planJson: true,
      yes: false,
      answers: { repo: REPO },
      draft: {},
    };
    expect(await runSetup(h.deps, options)).toBe(0);
    const preview = JSON.parse(h.out.join('\n'));
    expect(preview.answers).toEqual({ repo: REPO, jobs: [] });
    expect(preview.steps[0].digest).toBeNull();
    expect(
      await runSetup(h.deps, { ...options, draft: { token: 'hidden-value' } }),
    ).toBe(2);
    expect(probes.length).toBeGreaterThan(0);
    for (const answers of probes) expect(answers).not.toHaveProperty('token');
    expect([...h.out, ...h.err].join('')).not.toContain('hidden-value');
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  test('applies the step it signed and records the yes with its passkey, from any caller', async () => {
    for (const caller of [OWNER, BUILDER]) {
      const made = { label: false };
      const h = harness([settingsStep(made)], [key.ownerKey], caller);
      const given = proof(key, { step: 'settings', digest: DIGEST });
      expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(0);
      expect(h.err).toEqual([]);
      expect(h.gh).toEqual([
        ['api', '--method', 'POST', 'repos/acme/shop/labels', '--input', '-'],
      ]);
      expect(h.keyReads).toBe(1);
      const state = loadSetupState(h.home);
      expect(state.completed).toEqual(['settings']);
      expect(state.approvals).toEqual([
        {
          step: 'settings',
          digest: DIGEST,
          passkey: {
            device: 'iphone',
            fingerprint: key.ownerKey.fingerprint,
            repository: 'acme/shop',
            origin: ORIGIN,
            nonce: given.nonce,
            expires_at: EXPIRES,
            ...given.assertion,
          },
          at: NOW.toISOString(),
          by: 'owner:iphone',
          appliedAt: NOW.toISOString(),
        },
      ]);
      expect(isOwnerApproval(state.approvals[0])).toBe(true);
    }
  });

  test('applies a step that needs no approval, held to its digest the same way', async () => {
    const dir = testTempDir('setup-passkey-file-');
    const file = join(dir, 'local.txt');
    const step = fileStep(file);
    const digest = planDigest(step.plan({ facts: false, lines: [] }, {}));
    const h = harness([step], [key.ownerKey]);
    const given = proof(key, { step: 'files', digest });
    expect(await runSetup(h.deps, apply('files', digest, given))).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('on\n');
    expect(loadSetupState(h.home).approvals).toEqual([
      expect.objectContaining({ step: 'files', digest, by: 'owner:iphone' }),
    ]);
  });

  test('a plan that changed since the page showed it is refused as stale, before any change', async () => {
    const h = harness([settingsStep({ label: false })], [key.ownerKey]);
    const old = planDigest([{ ...LABEL, body: { name: 'role:backend' } }]);
    const given = proof(key, { step: 'settings', digest: old });
    expect(await runSetup(h.deps, apply('settings', old, given))).toBe(
      STALE_PLAN,
    );
    expect(h.gh).toEqual([]);
    expect(h.err).toEqual([
      `setup: step settings now plans ${DIGEST}, not the ${old} the owner approved: reload the setup page and approve the new preview`,
    ]);
    expect(loadSetupState(h.home).approvals).toEqual([]);

    // Nothing left to change is a new plan too.
    const done = harness([settingsStep({ label: true })], [key.ownerKey]);
    const late = proof(key, { step: 'settings', digest: DIGEST });
    expect(await runSetup(done.deps, apply('settings', DIGEST, late))).toBe(
      STALE_PLAN,
    );
    expect(done.err[0]).toContain('now plans no changes');
    expect(loadSetupState(done.home).approvals).toEqual([]);
  });

  test('a wrong or missing passkey is refused and runs nothing', async () => {
    const stranger = makeKey('laptop', 'cred-setup-stranger');
    const signedFor = { step: 'settings', digest: DIGEST };
    const bad: [string, SetupPasskeyProof][] = [
      ['passkey credential is not registered', proof(stranger, signedFor)],
      [
        'clientDataJSON challenge mismatch',
        proof(key, { step: 'settings', digest: 'f'.repeat(16) }),
      ],
      [
        'clientDataJSON challenge mismatch',
        proof(key, { ...signedFor, repository: 'acme/other' }),
      ],
      [
        "the passkey was made on https://evil.example.ts.net, not the dashboard's https://mac.example.ts.net:8445",
        proof(key, signedFor, { origin: 'https://evil.example.ts.net' }),
      ],
      [
        'the passkey challenge expired',
        proof(key, signedFor, { expires: '2026-12-25T09:59:59Z' }),
      ],
    ];
    const tampered = proof(key, signedFor);
    const signature = Buffer.from(tampered.assertion.signature, 'base64url');
    signature[signature.length - 1]! ^= 1;
    tampered.assertion.signature = encodeBase64Url(signature);
    bad.push(['passkey ES256 signature verification failed', tampered]);
    for (const [reason, given] of bad) {
      const made = { label: false };
      const h = harness([settingsStep(made)], [key.ownerKey]);
      expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(2);
      expect(h.err).toEqual([`setup: the owner passkey is refused: ${reason}`]);
      expect(h.gh).toEqual([]);
      expect(made.label).toBe(false);
      expect(loadSetupState(h.home).approvals).toEqual([]);
    }

    // Without a passkey a session is refused the approval step as before.
    const h = harness(
      [settingsStep({ label: false })],
      [key.ownerKey],
      BUILDER,
    );
    expect(
      await runSetup(h.deps, {
        ...apply('settings', DIGEST, proof(key, signedFor)),
        ownerPasskey: undefined,
        approvals: undefined,
      }),
    ).toBe(2);
    expect(h.gh).toEqual([]);
  });

  test('a passkey yes is used once', async () => {
    const made = { label: false };
    const h = harness([settingsStep(made)], [key.ownerKey]);
    const given = proof(key, { step: 'settings', digest: DIGEST });
    expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(0);
    made.label = false;
    h.gh.length = 0;
    expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(2);
    expect(h.err).toEqual([
      'setup: this passkey yes was used already: ask the owner on the setup page again',
    ]);
    expect(h.gh).toEqual([]);
    expect(loadSetupState(h.home).approvals).toHaveLength(1);
  });

  test('a run that stops before the changes keeps the passkey yes unused', async () => {
    const made = { label: false };
    const h = harness([settingsStep(made)], [key.ownerKey]);
    const given = proof(key, { step: 'settings', digest: DIGEST });
    const unconfirmed = apply('settings', DIGEST, given, { yes: false });
    // Not in a terminal, then declined in one: both stop with no change.
    expect(await runSetup(h.deps, unconfirmed)).toBe(2);
    h.deps.io.interactive = true;
    expect(await runSetup(h.deps, unconfirmed)).toBe(1);
    expect(h.err).toEqual([
      'setup: step settings has changes to make: run again with --yes to make them, or in a terminal to confirm',
      "setup: stopped before settings's changes",
    ]);
    expect(h.gh).toEqual([]);
    expect(loadSetupState(h.home).approvals).toEqual([]);
    expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(0);
    expect(made.label).toBe(true);
    expect(loadSetupState(h.home).approvals).toEqual([
      expect.objectContaining({
        step: 'settings',
        passkey: expect.objectContaining({ nonce: given.nonce }),
        appliedAt: NOW.toISOString(),
      }),
    ]);
  });

  test('owner keys that cannot be read stop the run before any step', async () => {
    const h = harness([settingsStep({ label: false })], [], OWNER, async () => {
      throw new Error(
        'could not read origin/main:scripts/factory/owner-keys.json',
      );
    });
    const given = proof(key, { step: 'settings', digest: DIGEST });
    expect(await runSetup(h.deps, apply('settings', DIGEST, given))).toBe(1);
    expect(h.err).toEqual([
      'setup: the owner passkey cannot be checked: could not read origin/main:scripts/factory/owner-keys.json',
    ]);
    expect(h.gh).toEqual([]);
  });

  test('a passkey yes covers one step: the run must name it alone, with its project', async () => {
    const h = harness(
      [settingsStep({ label: false }), fileStep(join(testTempDir('f-'), 'f'))],
      [key.ownerKey],
    );
    const given = proof(key, { step: 'settings', digest: DIGEST });
    const refused = [
      [
        { only: undefined },
        'setup: --owner-passkey approves one step: give one --approve <step>=<digest> and --only <step>',
      ],
      [
        { ownerWords: 'yes' },
        'setup: --owner-passkey and --owner-words are two answers to one question: give one',
      ],
      [
        { answers: {} },
        'setup: --owner-passkey needs the project it signed: give its owner/repo',
      ],
    ] as const;
    for (const [overrides, message] of refused) {
      h.err.length = 0;
      expect(
        await runSetup(h.deps, apply('settings', DIGEST, given, overrides)),
      ).toBe(2);
      expect(h.err).toEqual([message]);
    }
    expect(h.gh).toEqual([]);
    expect(h.keyReads).toBe(0);
  });
});

describe('the plan the page shows', () => {
  test('gives each step the digest of its changes, the one a passkey yes signs', async () => {
    const dir = testTempDir('setup-passkey-plan-');
    const steps = [
      settingsStep({ label: false }),
      fileStep(join(dir, 'local.txt')),
      { ...settingsStep({ label: true }), id: 'done' },
    ];
    const h = harness(steps, []);
    expect(
      await runSetup(h.deps, {
        dryRun: false,
        yes: false,
        planJson: true,
        answers: {},
      }),
    ).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expectPlanSchema(plan);
    expect(plan.steps.map((step: { digest: unknown }) => step.digest)).toEqual([
      DIGEST,
      planDigest(plan.steps[1].changes),
      null,
    ]);
    expect(plan.steps[0].approval.digest).toBe(DIGEST);
    expect(plan.steps[1].approval).toBeNull();
  });
});

test('setup rejects malformed dashboard input on stdin before starting a step', () => {
  const home = testTempDir('setup-stdin-');
  const plan = ['--plan', '--json'];
  const signed = [
    '--yes',
    '--approve',
    'settings=' + DIGEST,
    '--owner-passkey',
    '-',
  ];
  const cases: [string[], string][] = [
    [[], '{"answers":{}}'],
    [plan, '{"answers":{"repo":"Other/Shop"}}'],
    [plan, '{"answers":{"bad id":true}}'],
    [plan, '{"answers":{"bad":1e999}}'],
    [signed, '{"answers":{},"proof":{}}'],
  ];
  for (const [flags, input] of cases) {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        join(import.meta.dirname, '../factory.ts'),
        'setup',
        REPO,
        '--only',
        'settings',
        '--answers',
        '-',
        ...flags,
      ],
      {
        input,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: join(home, 'product'),
          FACTORY_INSTALLATION_HOME: home,
        },
      },
    );
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toMatch(/invalid dashboard input|owner passkey/);
  }
  expect(existsSync(join(home, 'setup-state.json'))).toBe(false);
});

describe('crewmill setup --owner-passkey', () => {
  test('takes one --approve, --only that step and the project', () => {
    const base = [
      REPO,
      '--only',
      'settings',
      '--approve',
      `settings=${DIGEST}`,
    ];
    expect(parseSetupArgs([...base, '--owner-passkey', '-'])).toEqual(
      expect.objectContaining({
        repo: REPO,
        only: 'settings',
        approvals: [{ step: 'settings', digest: DIGEST }],
        ownerPasskeyFile: '-',
      }),
    );
    expect(
      parseSetupArgs([
        REPO,
        '--approve',
        `settings=${DIGEST}`,
        '--owner-passkey',
        '-',
      ]),
    ).toBe('--owner-passkey applies one step: add --only settings');
    expect(parseSetupArgs([...base.slice(1), '--owner-passkey', '-'])).toBe(
      '--owner-passkey needs the project it signed: give its owner/repo',
    );
    expect(
      parseSetupArgs([...base, '--owner-passkey', '-', '--owner-words', 'y']),
    ).toBe(
      '--owner-passkey and --owner-words are two answers to one question: give one',
    );
    expect(
      parseSetupArgs([REPO, '--only', 'settings', '--owner-passkey', '-']),
    ).toBe(
      '--owner-passkey goes with one --approve <step>=<digest>, the plan it signed',
    );
    expect(parseSetupArgs([...base, '--owner-passkey'])).toBe(
      '--owner-passkey needs a value',
    );
  });

  test('reads the proof from a file and refuses one with unknown fields', async () => {
    const dir = testTempDir('setup-passkey-cli-');
    const given = proof(makeKey(), { step: 'settings', digest: DIGEST });
    const file = join(dir, 'proof.json');
    writeFileSync(file, JSON.stringify(given));
    expect(await loadOwnerPasskey(file)).toEqual(given);
    writeFileSync(file, JSON.stringify({ ...given, device: 'iphone' }));
    await expect(loadOwnerPasskey(file)).rejects.toThrow(
      'setup: the owner passkey has an unknown field "device"',
    );
    writeFileSync(
      file,
      JSON.stringify({ ...given, origin: 'http://mac.example.ts.net' }),
    );
    await expect(loadOwnerPasskey(file)).rejects.toThrow(
      'setup: the owner passkey needs the https origin it signed on',
    );
  });
});

describe('the setup state', () => {
  const record = {
    step: 'settings',
    digest: DIGEST,
    at: NOW.toISOString(),
    by: 'owner:iphone',
    passkey: {
      device: 'iphone',
      fingerprint: 'a'.repeat(64),
      repository: 'acme/shop',
      origin: ORIGIN,
      nonce: 'bm9uY2U',
      expires_at: EXPIRES,
      credential_id: 'Y3JlZA',
      authenticator_data: 'YXV0aA',
      client_data_json: 'Y2xpZW50',
      signature: 'c2ln',
    },
  };

  test('keeps a passkey yes in place of words, never both', () => {
    expect(isOwnerApproval(record)).toBe(true);
    expect(isOwnerApproval({ ...record, words: 'yes' })).toBe(false);
    expect(isOwnerApproval({ ...record, by: 'owner:laptop' })).toBe(false);
    expect(isOwnerApproval({ ...record, passkey: undefined })).toBe(false);
    expect(
      isOwnerApproval({
        ...record,
        passkey: { ...record.passkey, extra: 'x' },
      }),
    ).toBe(false);
  });
});
