// Lead-led setup: the `--plan --json` schema and the approval steps
// (docs/plans/easy-setup-and-runtimes.md, "Lead-led setup").
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Runner } from '../runner.ts';
import {
  approvalReason,
  callerFrom,
  isOwnerApproval,
  passkeyReason,
  planDigest,
  planPasskeyReason,
  setupPageUrl,
  type SetupCaller,
} from '../setup/approval.ts';
import {
  ORIGIN,
  ownerProof,
  passkeyApply,
  withDashboard,
} from './setup-passkey.ts';
import { parseSetupArgs, setupPageProject } from '../setup/cli.ts';
import type { Registry } from '../projects.ts';
import {
  runDoctorSteps,
  runSetup,
  STALE_PLAN,
  type EngineDeps,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, setupStatePath } from '../setup/state-file.ts';
import {
  performAll,
  type Change,
  type Question,
  type SetupStep,
} from '../setup/step.ts';
import { SETUP_STEPS } from '../setup/steps.ts';
import {
  expectPlanSchema,
  PLAN_SCHEMA,
  planValidator,
} from './setup-plan-schema.ts';

const LEAD: SetupCaller = { kind: 'lead', session: 'lead-session-1' };
const OWNER: SetupCaller = { kind: 'owner' };
const BUILDER: SetupCaller = {
  kind: 'session',
  role: 'platform-a',
  session: 'builder-session-1',
};
const NOW = new Date('2026-12-25T10:00:00Z');

interface Harness {
  deps: EngineDeps;
  home: string;
  out: string[];
  err: string[];
  gh: string[][];
}

function harness(
  steps: readonly SetupStep[],
  caller: SetupCaller,
  home = testTempDir('setup-approval-'),
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const gh: string[][] = [];
  const run: Runner = (command, args) => {
    if (command === 'gh') gh.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  return {
    deps: {
      steps,
      home,
      userHome: home,
      uid: 501,
      env: { FACTORY_HOME: home },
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
    },
    home,
    out,
    err,
    gh,
  };
}

const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: false,
  planJson: false,
  answers: {},
  ...overrides,
});

const LABEL: Change = {
  kind: 'github',
  summary: 'create the role label',
  method: 'POST',
  path: 'repos/acme/shop/labels',
  body: { name: 'role:platform', color: 'F9D0C4' },
};

/** An approval step: one GitHub settings call until `made.label` says it is in place. */
function settingsStep(made: { label: boolean }, change = LABEL): SetupStep {
  return {
    id: 'settings',
    title: 'repository settings',
    approval: 'changes GitHub repository settings',
    detect: async () => ({
      facts: made.label,
      lines: [`label: ${made.label}`],
    }),
    questions: () => [],
    plan: () => (made.label ? [] : [change]),
    apply: async (changes, context) => {
      const applied = await performAll(changes, context);
      made.label = true;
      return applied;
    },
    verify: async () => [{ name: 'label', ok: made.label, lines: [] }],
  };
}

/** A step that needs no approval: it writes one file under the home. */
function fileStep(path: string): SetupStep {
  return {
    id: 'files',
    title: 'a local file',
    detect: async () => ({
      facts: existsSync(path),
      lines: [`file: ${existsSync(path) ? 'present' : 'missing'}`],
    }),
    questions: () => [],
    plan: (detected) =>
      detected.facts
        ? []
        : [{ kind: 'file', summary: 'the file', path, content: 'on\n' }],
    apply: performAll,
    verify: async () => [{ name: 'file', ok: existsSync(path), lines: [] }],
  };
}

/** A read-only step: it detects and verifies and never plans a change. */
const readOnlyStep: SetupStep = {
  id: 'report',
  title: 'a report',
  approval: 'changes GitHub repository settings',
  detect: async () => ({ facts: null, lines: ['all in place'] }),
  questions: () => [],
  plan: () => [],
  apply: performAll,
  verify: async () => [{ name: 'report', ok: true, lines: ['checked'] }],
};

const DIGEST = planDigest([LABEL]);

describe('the --plan --json schema', () => {
  // One record of each change kind: a kind added to `Change` fails to compile
  // here until it has a sample, and the schema test below until it is listed.
  const samples = {
    github: LABEL,
    file: {
      kind: 'file',
      summary: 'a file',
      path: '/tmp/x',
      content: 'x\n',
      mode: 0o644,
    },
    'repo-file': {
      kind: 'repo-file',
      summary: 'the project file',
      repo: 'acme/shop',
      branch: 'factory/onboard',
      path: '.factory/project.yml',
      content: 'version: 1\n',
      message: 'Add the project file',
      previous: { sha: 'abc', content: 'old\n' },
    },
    launchd: {
      kind: 'launchd',
      summary: 'load the job',
      label: 'io.example.job',
      plist: '<plist/>',
    },
    command: {
      kind: 'command',
      summary: 'install',
      command: 'brew',
      args: ['install', 'gh'],
      requireYes: true,
      detail: ['the GitHub CLI'],
    },
    manual: {
      kind: 'manual',
      summary: 'install the app',
      url: 'https://github.com/apps/example',
      instructions: ['Choose the repository.'],
    },
  } satisfies { [Kind in Change['kind']]: Extract<Change, { kind: Kind }> };

  const allQuestions: Question[] = [
    {
      id: 'queue',
      prompt: 'Which merge queue?',
      kind: 'choice',
      options: [
        { value: 'none', label: 'land on green' },
        { value: 'github', label: "GitHub's merge queue" },
      ],
      suggestion: 'none',
      reason: 'few pull requests a day',
    },
    { id: 'name', prompt: 'A name?', kind: 'text', suggestion: 'shop' },
    { id: 'dashboard', prompt: 'The dashboard?', kind: 'boolean' },
    { id: 'jobs', prompt: 'Which jobs?', kind: 'list', suggestion: ['cost'] },
    { id: 'token', prompt: 'The token', kind: 'text', secret: true },
  ];

  const everyKindStep: SetupStep = {
    id: 'every-kind',
    title: 'every change kind',
    detect: async () => ({
      facts: { nested: [1, 'two', null] },
      lines: ['\u001b[31mred\u001b[0m'],
    }),
    questions: () => allQuestions,
    plan: () => Object.values(samples),
    apply: performAll,
    verify: async () => [],
  };

  test('the schema lists exactly the change kinds', () => {
    expect(
      PLAN_SCHEMA.$defs.change.oneOf.map(
        (entry) => entry.properties.kind.const,
      ),
    ).toEqual(Object.keys(samples));
  });

  test('a plan with every change kind, every question kind and an approval step follows the schema', async () => {
    const h = harness(
      [everyKindStep, settingsStep({ label: false }), readOnlyStep],
      LEAD,
    );
    // The secret stays open: --plan never reads one.
    expect(
      await runSetup(
        h.deps,
        options({
          planJson: true,
          answers: { queue: 'github', dashboard: true },
        }),
      ),
    ).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expectPlanSchema(plan);
    expect(plan).toMatchObject({ version: 1, caller: 'lead' });
    expect(plan.steps.map((step: { id: string }) => step.id)).toEqual([
      'every-kind',
      'settings',
      'report',
    ]);
    // Open questions leave no plan. The output escapes what a terminal acts
    // on, and the JSON reads back as the step detected it.
    expect(plan.steps[0].changes).toBeNull();
    expect(plan.steps[0].approval).toBeNull();
    expect(h.out.join('\n')).not.toContain('\u001b');
    expect(plan.steps[0].detected.lines).toEqual(['\u001b[31mred\u001b[0m']);
    expect(plan.steps[1].approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: DIGEST,
      required: true,
      passkey: null,
    });
    // An approval step with nothing to change needs no yes.
    expect(plan.steps[2].approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: null,
      required: false,
      passkey: null,
    });
    expect(h.gh).toEqual([]);
    expect(existsSync(setupStatePath(h.home))).toBe(false);
  });

  test('with every question answered, the planned changes of every kind follow the schema', async () => {
    const h = harness([everyKindStep], OWNER);
    // `--plan` answers no secret, so the step's questions here are the plain ones.
    const plain: SetupStep = {
      ...everyKindStep,
      questions: () => allQuestions.filter((question) => !question.secret),
    };
    h.deps.steps = [plain];
    expect(
      await runSetup(
        h.deps,
        options({
          planJson: true,
          answers: {
            queue: 'none',
            name: 'shop',
            dashboard: false,
            jobs: ['cost'],
          },
        }),
      ),
    ).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expectPlanSchema(plan);
    expect(plan.caller).toBe('owner');
    expect(plan.steps[0].changes).toEqual(Object.values(samples));
    expect(plan.steps[0].previews).toHaveLength(6);
    // A launchd agent needs approval even from a step that declares none.
    expect(plan.steps[0].approval).toEqual({
      reason: 'installs or switches launchd jobs',
      digest: planDigest(Object.values(samples)),
      required: false,
      passkey: null,
    });
  });

  test('the schema refuses what the output never holds', () => {
    const validate = planValidator();
    const plan = {
      version: 1,
      caller: 'owner',
      steps: [],
      answers: {},
    };
    expect(validate(plan)).toBe(true);
    expect(validate({ ...plan, version: 2 })).toBe(false);
    expect(validate({ ...plan, caller: 'builder' })).toBe(false);
    expect(validate({ ...plan, extra: true })).toBe(false);
    expect(
      validate({
        ...plan,
        steps: [
          {
            id: 'x',
            title: 'x',
            detected: { lines: [], facts: null },
            questions: [],
            changes: [{ kind: 'shell', summary: 'x', command: 'rm' }],
            previews: [],
            approval: null,
          },
        ],
      }),
    ).toBe(false);
  });
});

describe('approval steps', () => {
  test('the registered steps that change GitHub settings, launchd jobs or paid sessions are approval steps', () => {
    const approvals = Object.fromEntries(
      SETUP_STEPS.map((step) => [step.id, approvalReason(step, null) ?? null]),
    );
    expect(approvals).toEqual({
      prerequisites: null,
      runtime: null,
      hosts: 'installs remote runner jobs and the relay',
      accounts: null,
      project: null,
      'project-file': null,
      installation: 'installs the factory and its collect job',
      'github-settings': 'changes GitHub repository settings',
      'merge-queue':
        'changes the default branch ruleset and repository variables for the merge queue',
      jobs: "installs or switches the installation's jobs",
      lead: 'starts a paid lead session and seats it',
      'first-work': null,
      state: null,
      verify: 'switches the task runner on, which starts paid builder sessions',
    });
  });

  test('from the lead session, an approval step without the owner yes stops before any change, after the steps before it', async () => {
    const home = testTempDir('setup-approval-');
    const file = join(home, 'local.txt');
    const made = { label: false };
    const h = harness([fileStep(file), settingsStep(made)], LEAD, home);
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe('on\n');
    expect(h.gh).toEqual([]);
    expect(made.label).toBe(false);
    expect(h.out).toContain(
      `  approval: this step changes GitHub repository settings; plan digest ${DIGEST}`,
    );
    expect(h.err).toEqual([
      `setup: step settings changes GitHub repository settings, so from a session it needs the owner's yes: show the owner the preview above, then run again with --approve settings=${DIGEST} --owner-words "<the owner's words>"`,
    ]);
    const state = loadSetupState(home);
    expect(state.completed).toEqual(['files']);
    expect(state.approvals).toEqual([]);
  });

  test("from the lead session, the owner's yes to the plan applies it and the setup state records its time and words", async () => {
    const made = { label: false };
    const h = harness([settingsStep(made)], LEAD);
    const words = 'Yes, go ahead with the labels.';
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest: DIGEST }],
          ownerWords: words,
        }),
      ),
    ).toBe(0);
    expect(h.gh).toEqual([
      ['api', '--method', 'POST', 'repos/acme/shop/labels', '--input', '-'],
    ]);
    expect(h.err).toEqual([]);
    const state = loadSetupState(h.home);
    expect(state.completed).toEqual(['settings']);
    expect(state.approvals).toEqual([
      {
        step: 'settings',
        digest: DIGEST,
        words,
        at: NOW.toISOString(),
        by: 'lead-session-1',
        appliedAt: NOW.toISOString(),
      },
    ]);
    expect(JSON.parse(readFileSync(setupStatePath(h.home), 'utf8'))).toEqual(
      expect.objectContaining({ approvals: state.approvals }),
    );

    // The same plan again (the label was removed): the earlier yes was used,
    // so the run needs the owner's yes again.
    made.label = false;
    h.gh.length = 0;
    h.err.length = 0;
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(2);
    expect(h.gh).toEqual([]);
    expect(h.err[0]).toContain('needs the owner');
    expect(loadSetupState(h.home).approvals).toHaveLength(1);
  });

  test('a yes to another plan is refused as stale and not recorded', async () => {
    const h = harness([settingsStep({ label: false })], LEAD);
    const other = planDigest([{ ...LABEL, body: { name: 'role:backend' } }]);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest: other }],
          ownerWords: 'yes',
        }),
      ),
    ).toBe(STALE_PLAN);
    expect(h.gh).toEqual([]);
    expect(h.err).toEqual([
      `setup: step settings now plans ${DIGEST}, not the ${other} the owner approved: show the owner the preview above and record their yes to it`,
    ]);
    expect(loadSetupState(h.home).approvals).toEqual([]);
  });

  test('the digest a dry run prints is the one apply checks', async () => {
    const dry = harness([settingsStep({ label: false })], LEAD);
    expect(await runSetup(dry.deps, options({ dryRun: true }))).toBe(0);
    const line = dry.out.find((one) => one.includes('plan digest'))!;
    const digest = /plan digest ([0-9a-f]{16})$/.exec(line)![1]!;
    expect(dry.out).toContain(
      `    from a session it makes them only with the owner's yes to this preview: --approve settings=${digest} --owner-words "<the owner's words>"`,
    );
    expect(dry.gh).toEqual([]);
    const plan = harness([settingsStep({ label: false })], LEAD);
    expect(await runSetup(plan.deps, options({ planJson: true }))).toBe(0);
    expect(JSON.parse(plan.out.join('\n')).steps[0].approval.digest).toBe(
      digest,
    );
    const apply = harness([settingsStep({ label: false })], LEAD);
    expect(
      await runSetup(
        apply.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest }],
          ownerWords: 'yes please',
        }),
      ),
    ).toBe(0);
    expect(apply.gh).toHaveLength(1);
  });

  test("the owner's own shell needs no recorded yes", async () => {
    const h = harness([settingsStep({ label: false })], OWNER);
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
    expect(h.gh).toHaveLength(1);
    expect(h.out.join('\n')).not.toContain('--approve');
    expect(loadSetupState(h.home).approvals).toEqual([]);
  });

  test('another session may not make an approval step’s changes, nor record a yes', async () => {
    const h = harness([settingsStep({ label: false })], BUILDER);
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(2);
    expect(h.err).toEqual([
      "setup: step settings changes GitHub repository settings, so only the owner's shell or the project's lead session makes its changes",
    ]);
    h.err.length = 0;
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest: DIGEST }],
          ownerWords: 'yes',
        }),
      ),
    ).toBe(2);
    expect(h.err).toEqual([
      "setup: only the project's lead session records the owner's approval",
    ]);
    expect(h.gh).toEqual([]);
    expect(existsSync(setupStatePath(h.home))).toBe(false);
  });

  test('an approval is refused from the owner shell and for a step the run does not run', async () => {
    const owner = harness([settingsStep({ label: false })], OWNER);
    const given = {
      approvals: [{ step: 'settings', digest: DIGEST }],
      ownerWords: 'yes',
    };
    expect(await runSetup(owner.deps, options({ yes: true, ...given }))).toBe(
      2,
    );
    expect(owner.err[0]).toContain("owner's shell needs no recorded approval");
    const lead = harness(
      [
        settingsStep({ label: false }),
        fileStep(join(testTempDir('setup-approval-'), 'f')),
      ],
      LEAD,
    );
    expect(
      await runSetup(
        lead.deps,
        options({ yes: true, only: 'files', ...given }),
      ),
    ).toBe(2);
    expect(lead.err).toEqual([
      'setup: --approve names settings, which this run does not run; the steps are files',
    ]);
    expect(owner.gh).toEqual([]);
    expect(lead.gh).toEqual([]);
  });

  test('read-only steps, steps that need no approval, dry runs and the plan need no yes from the lead', async () => {
    const home = testTempDir('setup-approval-');
    const file = join(home, 'local.txt');
    const steps = [fileStep(file), settingsStep({ label: true }), readOnlyStep];
    const h = harness(steps, LEAD, home);
    expect(await runSetup(h.deps, options({ dryRun: true }))).toBe(0);
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    expect(existsSync(file)).toBe(false);
    h.out.length = 0;
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
    expect(h.err).toEqual([]);
    expect(h.out.at(-1)).toBe('setup: every step is done');
    expect(readFileSync(file, 'utf8')).toBe('on\n');
    expect(loadSetupState(home).completed).toEqual([
      'files',
      'settings',
      'report',
    ]);
    expect(h.out.join('\n')).not.toContain('approval:');
  });

  test('an unused approval is named', async () => {
    const h = harness([settingsStep({ label: true })], LEAD);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest: DIGEST }],
          ownerWords: 'yes',
        }),
      ),
    ).toBe(0);
    expect(h.err).toEqual([
      `setup: the approval of settings plan ${DIGEST} was not used: no change of this run needed it`,
    ]);
    expect(loadSetupState(h.home).approvals).toEqual([]);
  });

  test('crewmill doctor needs no approval from any session', async () => {
    for (const caller of [LEAD, BUILDER]) {
      const made = { label: false };
      const h = harness([settingsStep(made), readOnlyStep], caller);
      // The label is missing, so the settings check fails; nothing is applied.
      expect(await runDoctorSteps(h.deps)).toBe(1);
      expect(h.out.at(-1)).toBe('doctor: FAILED in settings');
      expect(h.err).toEqual([]);
      expect(h.gh).toEqual([]);
      made.label = true;
      h.out.length = 0;
      expect(await runDoctorSteps(h.deps)).toBe(0);
      expect(h.out.at(-1)).toBe('doctor: ok (2 steps)');
    }
  });

  test('an apply that stops part way still marks the yes used', async () => {
    const made = { label: false };
    const failing: SetupStep = {
      ...settingsStep(made),
      apply: async () => {
        throw new Error('GitHub refused the label');
      },
    };
    const h = harness([failing], LEAD);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          approvals: [{ step: 'settings', digest: DIGEST }],
          ownerWords: 'yes',
        }),
      ),
    ).toBe(1);
    expect(h.err).toEqual(['GitHub refused the label']);
    expect(loadSetupState(h.home).approvals).toEqual([
      expect.objectContaining({
        digest: DIGEST,
        appliedAt: NOW.toISOString(),
      }),
    ]);
  });
});

describe('the caller', () => {
  const lead = () => 'lead-1';
  test.each([
    [{}, { kind: 'owner' }],
    [
      { PASEO_AGENT_ID: 'lead-1', FACTORY_AGENT_ROLE: 'lead' },
      { kind: 'lead', session: 'lead-1' },
    ],
    [
      { PASEO_AGENT_ID: 'other', FACTORY_AGENT_ROLE: 'lead' },
      { kind: 'session', role: 'lead', session: 'other' },
    ],
    [
      { PASEO_AGENT_ID: 'lead-1', FACTORY_AGENT_ROLE: 'platform-a' },
      { kind: 'session', role: 'platform-a', session: 'lead-1' },
    ],
    [{ FACTORY_AGENT_ROLE: 'lead' }, { kind: 'session', role: 'lead' }],
    [{ PASEO_AGENT_ID: 'x' }, { kind: 'session', session: 'x' }],
    // The standalone runtime's sessions (issue 311).
    [
      { CREWMILL_SESSION_ID: 'lead-1', FACTORY_AGENT_ROLE: 'lead' },
      { kind: 'lead', session: 'lead-1' },
    ],
    [{ CREWMILL_SESSION_ID: 'x' }, { kind: 'session', session: 'x' }],
  ])('%j is %j', (env, expected) => {
    expect(callerFrom(env, lead)).toEqual(expected);
  });

  test('a roster that cannot be read seats no lead', () => {
    expect(
      callerFrom(
        { PASEO_AGENT_ID: 'lead-1', FACTORY_AGENT_ROLE: 'lead' },
        () => {
          throw new Error('no roster');
        },
      ),
    ).toEqual({ kind: 'session', role: 'lead', session: 'lead-1' });
  });
});

describe('the approval arguments and records', () => {
  test('takes approvals with the owner words', () => {
    expect(
      parseSetupArgs([
        '--yes',
        '--approve',
        `github-settings=${DIGEST}`,
        '--approve',
        `jobs=${DIGEST}`,
        '--owner-words',
        'Yes to both.',
      ]),
    ).toMatchObject({
      yes: true,
      approvals: [
        { step: 'github-settings', digest: DIGEST },
        { step: 'jobs', digest: DIGEST },
      ],
      ownerWords: 'Yes to both.',
    });
  });

  test.each([
    [['--approve', 'jobs'], '--approve takes <step>=<digest>'],
    [['--approve', 'jobs=abc'], '--approve takes <step>=<digest>'],
    [['--approve', `Jobs=${DIGEST}`], '--approve takes <step>=<digest>'],
    [['--approve', `jobs=${DIGEST}=x`], '--approve takes <step>=<digest>'],
    [
      ['--approve', `jobs=${DIGEST}`, '--approve', `jobs=${DIGEST}`],
      '--approve names jobs twice',
    ],
    [['--approve', `jobs=${DIGEST}`], '--approve needs --owner-words'],
    [['--owner-words', 'yes'], '--owner-words goes with --approve'],
    [
      ['--approve', `jobs=${DIGEST}`, '--owner-words', ' '],
      '--owner-words needs the owner’s words',
    ],
    [
      ['--approve', `jobs=${DIGEST}`, '--owner-words', 'y'.repeat(2001)],
      '--owner-words is at most 2000 characters',
    ],
    [
      [
        '--approve',
        `jobs=${DIGEST}`,
        '--owner-words',
        'a',
        '--owner-words',
        'b',
      ],
      '--owner-words is given twice',
    ],
    [
      ['--approve', `jobs=${DIGEST}`, '--owner-words', 'yes', '--dry-run'],
      'drop --plan or --dry-run',
    ],
    [
      [
        '--approve',
        `jobs=${DIGEST}`,
        '--owner-words',
        'yes',
        '--plan',
        '--json',
      ],
      'drop --plan or --dry-run',
    ],
  ])('refuses %j', (args, message) => {
    expect(parseSetupArgs(args)).toEqual(expect.stringContaining(message));
  });

  test('a setup state from before approvals loads with none, and a damaged record is refused', () => {
    const home = testTempDir('setup-approval-state-');
    writeFileSync(
      setupStatePath(home),
      JSON.stringify({ version: 1, answers: {}, completed: ['runtime'] }),
    );
    expect(loadSetupState(home).approvals).toEqual([]);
    const record = {
      step: 'jobs',
      digest: DIGEST,
      words: 'yes',
      at: NOW.toISOString(),
      by: 'lead-1',
    };
    expect(isOwnerApproval(record)).toBe(true);
    for (const damaged of [
      { ...record, digest: 'short' },
      { ...record, words: '' },
      { ...record, at: 'yesterday' },
      { ...record, by: '' },
      { ...record, appliedAt: 5 },
      { ...record, extra: true },
    ]) {
      expect(isOwnerApproval(damaged)).toBe(false);
      writeFileSync(
        setupStatePath(home),
        JSON.stringify({
          version: 1,
          answers: {},
          completed: [],
          approvals: [damaged],
        }),
      );
      expect(() => loadSetupState(home)).toThrow(/not a version 1 setup state/);
    }
  });
});

describe('passkey-only changes', () => {
  const RULESET: Change = {
    kind: 'github',
    summary: 'create the default branch ruleset',
    method: 'POST',
    path: 'repos/acme/shop/rulesets',
    body: { name: 'protect-main', target: 'branch' },
  };
  const RULESET_DIGEST = planDigest([RULESET]);
  const REPO = { repo: 'acme/shop' };
  const PAGE = `${ORIGIN}/setup`;
  const EXPIRES = '2026-12-25T10:02:00Z';
  const rulesetStep = (made: { label: boolean }) => settingsStep(made, RULESET);
  const signed = (digest = RULESET_DIGEST) =>
    ownerProof({ repository: 'acme/shop', step: 'settings', digest }, EXPIRES);

  test.each([
    ['POST', 'repos/acme/shop/rulesets', 'writes a repository ruleset'],
    ['PUT', 'repos/acme/shop/rulesets/42', 'writes a repository ruleset'],
    ['DELETE', '/repos/acme/shop/rulesets/42', 'writes a repository ruleset'],
    ['PUT', 'Repos/Acme/Shop/RuleSets/1', 'writes a repository ruleset'],
    ['POST', 'orgs/acme/rulesets', 'writes an organization ruleset'],
    [
      'PUT',
      'repos/acme/shop/branches/main/protection',
      'writes a branch protection',
    ],
    [
      'POST',
      'repos/acme/shop/branches/release%2F1/protection/required_status_checks/contexts',
      'writes a branch protection',
    ],
    [
      'PUT',
      'repos/acme/shop/actions/secrets/DEPLOY_TOKEN',
      'stores an Actions secret',
    ],
    ['PUT', 'orgs/acme/actions/secrets/TOKEN', 'stores an Actions secret'],
    [
      'PUT',
      'repos/acme/shop/environments/production/secrets/KEY?x=1',
      'stores an environment secret',
    ],
    [
      'PUT',
      'https://api.github.com/repos/acme/shop/rulesets/1',
      'writes a repository ruleset',
    ],
    [
      'PUT',
      'https://github.example.com/api/v3/repos/acme/shop/branches/main/protection',
      'writes a branch protection',
    ],
    [
      'PUT',
      'repos/acme/shop/dependabot/secrets/NPM_TOKEN',
      'stores a Dependabot secret',
    ],
    ['PUT', 'orgs/acme/codespaces/secrets/KEY', 'stores a Codespaces secret'],
    ['POST', 'repos/acme/shop/labels', undefined],
    ['POST', 'https://api.github.com/repos/acme/shop/labels', undefined],
    ['POST', 'repos/acme/shop/actions/variables', undefined],
    ['PATCH', 'repos/acme/shop', undefined],
    ['PUT', 'repos/acme/shop/actions/permissions/workflow', undefined],
  ] as const)('%s %s is %j', (method, path, reason) => {
    expect(passkeyReason({ kind: 'github', summary: 'x', method, path })).toBe(
      reason,
    );
  });

  test.each([
    [['secret', 'set', 'TOKEN'], 'stores an Actions secret'],
    [['secret', 'delete', 'TOKEN'], 'stores an Actions secret'],
    [['secret', 'list'], undefined],
    [
      ['api', '--method', 'PUT', 'repos/acme/shop/rulesets/1'],
      'writes a repository ruleset',
    ],
    [
      [
        'api',
        '--method',
        'PUT',
        'https://api.github.com/repos/acme/shop/rulesets/1',
      ],
      'writes a repository ruleset',
    ],
    [
      [
        'api',
        'graphql',
        '-f',
        'query=mutation { createBranchProtectionRule(input: {}) { clientMutationId } }',
      ],
      'writes a branch protection',
    ],
    [
      [
        'api',
        'graphql',
        '-f',
        'query=mutation { updateRepositoryRuleset(input: {}) { clientMutationId } }',
      ],
      'writes a repository ruleset',
    ],
    [
      [
        'api',
        'graphql',
        '-f',
        'query={ repository(owner: "acme", name: "shop") { rulesets(first: 5) { totalCount } } }',
      ],
      undefined,
    ],
    [['api', 'repos/acme/shop/labels'], undefined],
    [['pr', 'create'], undefined],
  ] as const)('gh %j is %j', (args, reason) => {
    for (const command of ['gh', '/opt/homebrew/bin/gh'])
      expect(
        passkeyReason({
          kind: 'command',
          summary: 'x',
          command,
          args: [...args],
        }),
      ).toBe(reason);
  });

  test('a plan names every distinct reason once, and other change kinds are never passkey-only', () => {
    expect(
      planPasskeyReason([
        RULESET,
        { ...RULESET, path: 'repos/acme/shop/rulesets/7', method: 'PUT' },
        {
          ...RULESET,
          path: 'repos/acme/shop/actions/secrets/A',
          method: 'PUT',
        },
        LABEL,
      ]),
    ).toBe('writes a repository ruleset and stores an Actions secret');
    expect(planPasskeyReason([LABEL])).toBeUndefined();
    expect(planPasskeyReason(null)).toBeUndefined();
    expect(
      planPasskeyReason([
        {
          kind: 'file',
          summary: 'a file',
          path: '/x/repos/acme/shop/rulesets',
          content: '',
        },
        {
          kind: 'command',
          summary: 'x',
          command: 'bash',
          args: ['repos/acme/shop/rulesets'],
        },
      ]),
    ).toBeUndefined();
  });

  test('the plan marks a passkey-only step, and its preview names the dashboard setup page', async () => {
    const plan = harness([rulesetStep({ label: false })], LEAD);
    withDashboard(plan.deps);
    expect(
      await runSetup(plan.deps, options({ planJson: true, answers: REPO })),
    ).toBe(0);
    const parsed = JSON.parse(plan.out.join('\n'));
    expectPlanSchema(parsed);
    expect(parsed.steps[0].approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: RULESET_DIGEST,
      required: true,
      passkey: 'writes a repository ruleset',
    });
    const dry = harness([rulesetStep({ label: false })], LEAD);
    withDashboard(dry.deps);
    expect(
      await runSetup(dry.deps, options({ dryRun: true, answers: REPO })),
    ).toBe(0);
    expect(dry.out).toContain(
      `    it writes a repository ruleset, so from a session only the owner makes these changes, with their passkey on the dashboard's setup page, ${PAGE}`,
    );
    expect(dry.out.join('\n')).not.toContain('--owner-words');
    // A step that declares no approval still needs one for a ruleset.
    const undeclared = harness(
      [{ ...rulesetStep({ label: false }), approval: undefined }],
      BUILDER,
    );
    expect(
      await runSetup(
        undeclared.deps,
        options({ planJson: true, answers: REPO }),
      ),
    ).toBe(0);
    expect(JSON.parse(undeclared.out.join('\n')).steps[0].approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: RULESET_DIGEST,
      required: true,
      passkey: 'writes a repository ruleset',
    });
  });

  test("from the lead session, the owner's words to a passkey-only plan are refused and change nothing", async () => {
    const home = testTempDir('setup-passkey-');
    const file = join(home, 'local.txt');
    const made = { label: false };
    const h = harness([fileStep(file), rulesetStep(made)], LEAD, home);
    withDashboard(h.deps);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: REPO,
          approvals: [{ step: 'settings', digest: RULESET_DIGEST }],
          ownerWords: 'Yes, create the ruleset.',
        }),
      ),
    ).toBe(2);
    expect(h.err).toEqual([
      `setup: step settings writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page, ${PAGE}, or runs crewmill setup in their own shell; the --approve of settings was not recorded`,
    ]);
    expect(h.gh).toEqual([]);
    expect(made.label).toBe(false);
    // The step before it needs no approval and was made; no yes was recorded.
    expect(readFileSync(file, 'utf8')).toBe('on\n');
    const state = loadSetupState(home);
    expect(state.completed).toEqual(['files']);
    expect(state.approvals).toEqual([]);

    // Without --approve the lead gets the same pointer, and without a
    // dashboard origin it says to set one.
    const bare = harness([rulesetStep(made)], LEAD);
    withDashboard(bare.deps, null);
    expect(
      await runSetup(bare.deps, options({ yes: true, answers: REPO })),
    ).toBe(2);
    expect(bare.err).toEqual([
      "setup: step settings writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page (set the dashboard's tailnet origin first: scripts/factory/dashboard/README.md), or runs crewmill setup in their own shell",
    ]);
    expect(bare.gh).toEqual([]);
  });

  test('another session is pointed at the dashboard too, and makes no change', async () => {
    const h = harness([rulesetStep({ label: false })], BUILDER);
    withDashboard(h.deps);
    expect(await runSetup(h.deps, options({ yes: true, answers: REPO }))).toBe(
      2,
    );
    expect(h.err[0]).toContain(
      "writes a repository ruleset, so from a session the owner's words do not make its changes",
    );
    expect(h.gh).toEqual([]);
    expect(existsSync(setupStatePath(h.home))).toBe(false);
  });

  test('a lead run without --yes and without a terminal hears that the step is passkey-only, not to add --yes', async () => {
    const h = harness([rulesetStep({ label: false })], LEAD);
    withDashboard(h.deps);
    expect(await runSetup(h.deps, options({ answers: REPO }))).toBe(2);
    expect(h.err).toEqual([
      `setup: step settings writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page, ${PAGE}, or runs crewmill setup in their own shell`,
    ]);
    expect(h.gh).toEqual([]);
  });

  test('a dashboard that does not serve the repository is named, not linked', async () => {
    const h = harness([rulesetStep({ label: false })], LEAD);
    h.deps.setupPage = async () => ({
      problem: 'the dashboard does not serve acme/shop yet',
    });
    expect(await runSetup(h.deps, options({ yes: true, answers: REPO }))).toBe(
      2,
    );
    expect(h.err[0]).toContain(
      "with their passkey on the dashboard's setup page (the dashboard does not serve acme/shop yet), or runs crewmill setup in their own shell",
    );
    expect(h.err[0]).not.toContain('/setup');
    h.err.length = 0;
    h.deps.setupPage = async () => {
      throw new Error('dashboard.json is not JSON');
    };
    expect(await runSetup(h.deps, options({ yes: true, answers: REPO }))).toBe(
      2,
    );
    expect(h.err[0]).toContain(
      '(the dashboard settings cannot be read: dashboard.json is not JSON)',
    );
    expect(h.gh).toEqual([]);
  });

  test("the owner's own shell applies a passkey-only plan as before", async () => {
    const h = harness([rulesetStep({ label: false })], OWNER);
    expect(await runSetup(h.deps, options({ yes: true, answers: REPO }))).toBe(
      0,
    );
    expect(h.gh).toEqual([
      ['api', '--method', 'POST', 'repos/acme/shop/rulesets', '--input', '-'],
    ]);
    expect(loadSetupState(h.home).approvals).toEqual([]);
  });

  test.each([
    ['the dashboard (the owner’s job, no session)', OWNER],
    ['the lead session carrying it', LEAD],
    ['another session carrying it', BUILDER],
  ])(
    'applied with the owner’s passkey from %s, the passkey-only plan runs and is recorded',
    async (_who, caller) => {
      const h = harness([rulesetStep({ label: false })], caller);
      withDashboard(h.deps);
      const proof = signed();
      expect(
        await runSetup(
          h.deps,
          options({
            yes: true,
            answers: REPO,
            ...passkeyApply('settings', RULESET_DIGEST, proof),
          }),
        ),
      ).toBe(0);
      expect(h.err).toEqual([]);
      expect(h.gh).toEqual([
        ['api', '--method', 'POST', 'repos/acme/shop/rulesets', '--input', '-'],
      ]);
      expect(loadSetupState(h.home).approvals).toEqual([
        expect.objectContaining({
          step: 'settings',
          digest: RULESET_DIGEST,
          by: 'owner:iphone',
          passkey: expect.objectContaining({ nonce: proof.nonce }),
          appliedAt: NOW.toISOString(),
        }),
      ]);
    },
  );

  test('a passkey signed for an older preview of a passkey-only plan is refused and changes nothing', async () => {
    const h = harness([rulesetStep({ label: false })], LEAD);
    withDashboard(h.deps);
    const older = planDigest([LABEL]);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: REPO,
          ...passkeyApply('settings', older, signed(older)),
        }),
      ),
    ).toBe(STALE_PLAN);
    expect(h.gh).toEqual([]);
    expect(loadSetupState(h.home).approvals).toEqual([]);
  });

  test("a plan with no ruleset or secret keeps the owner's words from the lead", async () => {
    const h = harness([settingsStep({ label: false })], LEAD);
    withDashboard(h.deps);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: REPO,
          approvals: [{ step: 'settings', digest: DIGEST }],
          ownerWords: 'Yes, the labels.',
        }),
      ),
    ).toBe(0);
    expect(h.gh).toHaveLength(1);
    expect(loadSetupState(h.home).approvals).toEqual([
      expect.objectContaining({ words: 'Yes, the labels.', by: LEAD.session }),
    ]);
  });

  test('the setup page is on the dashboard origin, naming the registry project only among several', () => {
    expect(setupPageUrl(ORIGIN, undefined)).toBe(`${ORIGIN}/setup`);
    expect(setupPageUrl(ORIGIN, 'shop')).toBe(`${ORIGIN}/setup?project=shop`);
    expect(setupPageUrl(undefined, 'shop')).toBeUndefined();
    const entry = (id: string, repo: string, enabled = true) => ({
      id,
      repo,
      home: id,
      enabled,
    });
    const registry = (...projects: ReturnType<typeof entry>[]): Registry => ({
      version: 1,
      projects,
    });
    const two = registry(
      entry('shop', 'acme/shop'),
      entry('blog', 'acme/blog'),
    );
    expect(setupPageProject(two, 'Acme/Shop')).toEqual({ id: 'shop' });
    const notServed = {
      problem:
        "the dashboard does not serve acme/other yet: it serves the enabled projects of the installation's registry, which crewmill onboard acme/other --join <installation> adds it to",
    };
    // A repository the registry does not list (a new project on an
    // installation that serves others) gets no link to another's page.
    expect(setupPageProject(two, 'acme/other')).toEqual(notServed);
    expect(
      setupPageProject(
        registry(
          entry('blog', 'acme/blog'),
          entry('other', 'acme/other', false),
        ),
        'acme/other',
      ),
    ).toEqual(notServed);
    expect(setupPageProject(two, undefined)).toEqual({
      problem: expect.stringContaining('does not serve this repository yet'),
    });
    // One enabled project, or no registry: the page takes no query.
    expect(
      setupPageProject(
        registry(entry('shop', 'acme/shop'), entry('blog', 'acme/blog', false)),
        'acme/shop',
      ),
    ).toEqual({ id: undefined });
    expect(setupPageProject(null, 'acme/shop')).toEqual({ id: undefined });
  });
});
