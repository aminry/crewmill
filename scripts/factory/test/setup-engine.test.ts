import { expectPlanSchema } from './setup-plan-schema.ts';
import { issueTemplate } from '../setup/steps/first-work.ts';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { RunResult, Runner } from '../runner.ts';
import { takeLock } from '../lock.ts';
import {
  lineDiff,
  makeChange,
  previewChange,
  readOnlyRunner,
  readsOnly,
} from '../setup/changes.ts';
import {
  parseTyped,
  refusal,
  runAutoRepairs,
  runDoctorSteps,
  runSetup,
  SETUP_LOCK,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import {
  doctorCommand,
  firstInstallEnv,
  loadAnswersFile,
  parseSetupArgs,
  setupCommand,
} from '../setup/cli.ts';
import { projectFixture } from './project-fixture.ts';
import { realHomeGuard } from '../setup/home-guard.ts';
import {
  loadSetupState,
  saveSetupState,
  setupStatePath,
} from '../setup/state-file.ts';
import {
  performAll,
  type Answers,
  type Change,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../setup/step.ts';
import { SETUP_STEPS } from '../setup/steps.ts';

const ok: RunResult = { code: 0, stdout: '', stderr: '' };

interface Harness {
  deps: EngineDeps;
  home: string;
  out: string[];
  err: string[];
  asked: string[];
  ran: { command: string; args: string[]; input?: string }[];
}

/** An engine with a recording runner and a scripted person at the prompt. */
function harness(
  steps: readonly SetupStep[],
  options: {
    interactive?: boolean;
    typed?: (string | Error)[];
    confirm?: boolean;
    home?: string;
  } = {},
): Harness {
  const home = options.home ?? testTempDir('setup-engine-');
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const ran: Harness['ran'] = [];
  const typed = [...(options.typed ?? [])];
  const run: Runner = (command, args, runOptions) => {
    ran.push({ command, args, input: runOptions?.input });
    return ok;
  };
  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: options.interactive ?? false,
    ask: async (question) => {
      asked.push(question.id);
      const next = typed.shift();
      if (next === undefined)
        throw new Error(`nothing typed for ${question.id}`);
      if (next instanceof Error) throw next;
      return next;
    },
    confirm: async () => options.confirm ?? false,
    waitForPerson: async () => {},
    now: () => new Date('2026-12-24T23:00:00Z'),
  };
  return {
    deps: {
      caller: { kind: 'owner' },
      steps,
      home,
      userHome: home,
      uid: 501,
      env: { FACTORY_HOME: home },
      run,
      io,
    },
    home,
    out,
    err,
    asked,
    ran,
  };
}

const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: false,
  planJson: false,
  answers: {},
  ...overrides,
});

/** Writes `content` to `path` until the file holds it. */
function fileStep(path: string, content: string): SetupStep<string | null> {
  const read = () => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  return {
    id: 'files',
    title: 'a settings file',
    detect: async () => {
      const now = read();
      return {
        facts: now,
        lines: [`settings: ${now === null ? 'missing' : 'present'}`],
      };
    },
    questions: () => [],
    plan: (detected) =>
      detected.facts === content
        ? []
        : [{ kind: 'file', summary: 'the settings', path, content }],
    apply: performAll,
    verify: async () => [
      {
        name: 'settings',
        ok: read() === content,
        lines: ['settings: checked'],
      },
    ],
  };
}

/** Plans one label until `made` says it exists. */
function labelStep(made: { label: boolean }): SetupStep {
  return {
    id: 'labels',
    title: 'the task labels',
    detect: async () => ({
      facts: made.label,
      lines: [`label: ${made.label}`],
    }),
    questions: () => [],
    plan: () =>
      made.label
        ? []
        : [
            {
              kind: 'github',
              summary: 'create the role label',
              method: 'POST',
              path: 'repos/acme/shop/labels',
              body: { name: 'role:platform', color: 'F9D0C4' },
            },
          ],
    apply: performAll,
    verify: async () => [{ name: 'label', ok: true, lines: [] }],
  };
}

const questions: Question[] = [
  { id: 'colour', prompt: 'Which colour?', kind: 'text', suggestion: 'red' },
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
  { id: 'token', prompt: 'The API token', kind: 'text', secret: true },
];

/** Asks the three questions above, then writes the two plain answers to a file. */
function askingStep(path: string): SetupStep {
  return {
    id: 'asking',
    title: 'a step with questions',
    detect: async () => ({ facts: null, lines: ['nothing yet'] }),
    questions: () => questions,
    plan: (_detected, answers) =>
      existsSync(path)
        ? []
        : [
            {
              kind: 'file',
              summary: 'the answers',
              path,
              content: `${answers.colour} ${answers.queue} ${String(answers.token).length}\n`,
            },
          ],
    apply: performAll,
    verify: async () => [{ name: 'written', ok: existsSync(path), lines: [] }],
  };
}

describe('crewmill setup --dry-run', () => {
  test("prints each registered step's detection and preview and changes nothing", async () => {
    const h = harness(SETUP_STEPS);
    expect(await runSetup(h.deps, options({ dryRun: true }))).toBe(0);
    expect(h.out[0]).toBe('setup --dry-run: previews only, nothing is changed');
    for (const [index, step] of SETUP_STEPS.entries())
      expect(h.out).toContain(
        `[${index + 1}/${SETUP_STEPS.length}] ${step.id}: ${step.title}`,
      );
    expect(h.out).toContain('  detected:');
    expect(h.out).toContain(`    project home ${h.home}: present`);
    expect(h.out).toContain('  changes: none');
    expect(h.ran.filter((call) => !readsOnly(call.command, call.args))).toEqual(
      [],
    );
    expect(existsSync(setupStatePath(h.home))).toBe(false);
  });

  test('previews a file diff, a GitHub call and open questions, and makes none of them', async () => {
    const home = testTempDir('setup-dry-');
    const settings = join(home, 'settings.txt');
    writeFileSync(settings, 'one\ntwo\nthree\n');
    const h = harness(
      [
        fileStep(settings, 'one\nTWO\nthree\n'),
        labelStep({ label: false }),
        askingStep(join(home, 'answers.txt')),
      ],
      { home, interactive: true },
    );
    expect(await runSetup(h.deps, options({ dryRun: true }))).toBe(0);
    expect(h.out).toEqual([
      'setup --dry-run: previews only, nothing is changed',
      '[1/3] files: a settings file',
      '  detected:',
      '    settings: present',
      '  changes: 1',
      `    1. write ${settings} (mode 0600): the settings`,
      '        one',
      '       -two',
      '       +TWO',
      '        three',
      '[2/3] labels: the task labels',
      '  detected:',
      '    label: false',
      '  changes: 1',
      '    1. GitHub POST repos/acme/shop/labels: create the role label',
      '       {',
      '         "name": "role:platform",',
      '         "color": "F9D0C4"',
      '       }',
      '[3/3] asking: a step with questions',
      '  detected:',
      '    nothing yet',
      '  question colour: Which colour? (suggested: "red")',
      '  question queue: Which merge queue? [none, github] (suggested: "none", few pull requests a day)',
      '  question token: The API token',
      '  changes: waiting on the answers above',
    ]);
    expect(h.asked).toEqual([]);
    expect(h.ran).toEqual([]);
    expect(readFileSync(settings, 'utf8')).toBe('one\ntwo\nthree\n');
    expect(existsSync(join(home, 'answers.txt'))).toBe(false);
    expect(existsSync(setupStatePath(home))).toBe(false);
  });

  test('--plan --json gives the detections, questions with suggestions, and previews, without a secret', async () => {
    const home = testTempDir('setup-plan-');
    const h = harness(
      [labelStep({ label: false }), askingStep(join(home, 'a'))],
      {
        home,
      },
    );
    expect(
      await runSetup(
        h.deps,
        options({ planJson: true, answers: { colour: 'blue' } }),
      ),
    ).toBe(0);
    const plan = JSON.parse(h.out.join('\n'));
    expect(plan.steps[0]).toMatchObject({
      id: 'labels',
      detected: { facts: false, lines: ['label: false'] },
      questions: [],
      changes: [
        { kind: 'github', method: 'POST', path: 'repos/acme/shop/labels' },
      ],
    });
    expect(plan.steps[0].previews).toEqual([
      {
        heading: 'GitHub POST repos/acme/shop/labels: create the role label',
        detail: ['{', '  "name": "role:platform",', '  "color": "F9D0C4"', '}'],
      },
    ]);
    expect(plan.steps[1].changes).toBeNull();
    expect(plan.steps[1].previews).toBeNull();
    expect(plan.steps[1].questions).toEqual([
      expect.objectContaining({ id: 'colour', open: false }),
      expect.objectContaining({
        id: 'queue',
        open: true,
        suggestion: 'none',
        reason: 'few pull requests a day',
      }),
      {
        id: 'token',
        prompt: 'The API token',
        kind: 'text',
        secret: true,
        open: true,
      },
    ]);
    expect(plan.answers).toEqual({ colour: 'blue' });
    expect(h.ran).toEqual([]);
    expect(existsSync(setupStatePath(home))).toBe(false);
  });
});

describe('apply makes only what plan returned', () => {
  test('makes the planned file and GitHub call, verifies, and records the steps done', async () => {
    const home = testTempDir('setup-apply-');
    const settings = join(home, 'conf', 'settings.txt');
    const made = { label: false };
    const h = harness([fileStep(settings, 'on\n'), labelStep(made)], { home });
    const run = h.deps.run;
    h.deps.run = (command, args, runOptions) => {
      const result = run(command, args, runOptions);
      if (command === 'gh') made.label = true;
      return result;
    };
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
    expect(readFileSync(settings, 'utf8')).toBe('on\n');
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(h.ran).toEqual([
      {
        command: 'gh',
        args: [
          'api',
          '--method',
          'POST',
          'repos/acme/shop/labels',
          '--input',
          '-',
        ],
        input: JSON.stringify({ name: 'role:platform', color: 'F9D0C4' }),
      },
    ]);
    expect(h.out).toContain('  files: done');
    expect(h.out.at(-1)).toBe('setup: every step is done');
    expect(loadSetupState(home).completed).toEqual(['files', 'labels']);
    // Run again: each step detects its outcome in place and plans nothing.
    h.ran.length = 0;
    expect(await runSetup(h.deps, options())).toBe(0);
    expect(h.ran).toEqual([]);
  });

  const misbehaving = (
    path: string,
    apply: SetupStep['apply'],
    phase: Partial<SetupStep> = {},
  ): SetupStep => ({
    ...fileStep(path, 'planned\n'),
    apply,
    ...phase,
  });

  test.each([
    {
      name: 'a change with another path',
      apply: async (changes: Change[], context: SetupContext) => {
        const [change] = changes as Extract<Change, { kind: 'file' }>[];
        await context.perform({ ...change!, path: `${change!.path}.other` });
        return { changes };
      },
      message: /tried a change it did not plan: write .*settings\.txt\.other/,
    },
    {
      name: 'a change with other content',
      apply: async (changes: Change[], context: SetupContext) => {
        const [change] = changes as Extract<Change, { kind: 'file' }>[];
        await context.perform({ ...change!, content: 'unplanned\n' });
        return { changes };
      },
      message: /tried a change it did not plan/,
    },
    {
      name: 'the same change twice',
      apply: async (changes: Change[], context: SetupContext) => {
        await context.perform(changes[0]!);
        await context.perform(changes[0]!);
        return { changes };
      },
      message: /tried a change it did not plan/,
    },
    {
      name: 'none of its planned changes',
      apply: async (changes: Change[]) => ({ changes }),
      message: /made 0 of its 1 planned changes/,
    },
    {
      name: 'a GitHub write behind its runner',
      apply: async (changes: Change[], context: SetupContext) => {
        context.run('gh', [
          'api',
          '--method',
          'PUT',
          'repos/acme/shop/rulesets',
        ]);
        return { changes };
      },
      message: /apply is read-only: refused gh api --method PUT/,
    },
  ])('refuses a step that makes $name', async ({ apply, message }) => {
    const home = testTempDir('setup-unplanned-');
    const path = join(home, 'settings.txt');
    const h = harness([misbehaving(path, apply)], { home });
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(1);
    expect(h.err.join('\n')).toMatch(message);
    expect(existsSync(`${path}.other`)).toBe(false);
    expect(h.ran).toEqual([]);
    expect(loadSetupState(home).completed).toEqual([]);
  });

  test('refuses a change or a GitHub write from detect, plan or verify', async () => {
    const home = testTempDir('setup-readonly-');
    const path = join(home, 'settings.txt');
    const sneaky = (phase: 'detect' | 'verify'): SetupStep => ({
      ...fileStep(path, 'x\n'),
      [phase]: async (context: SetupContext) => {
        await context.perform({
          kind: 'file',
          summary: 'sneak',
          path,
          content: 'x\n',
        });
        return phase === 'detect' ? { facts: null, lines: [] } : [];
      },
    });
    for (const phase of ['detect', 'verify'] as const) {
      const h = harness([sneaky(phase)], { home });
      expect(await runSetup(h.deps, options({ yes: true }))).toBe(1);
      expect(h.err.join('\n')).toContain(
        `setup: files ${phase} changes nothing: refused the file change "sneak"`,
      );
    }
    const writer: SetupStep = {
      ...fileStep(path, 'x\n'),
      detect: async (context) => {
        context.run('gh', ['api', 'repos/acme/shop/labels', '-f', 'name=x']);
        return { facts: null, lines: [] };
      },
    };
    const h = harness([writer], { home });
    expect(await runSetup(h.deps, options({ dryRun: true }))).toBe(1);
    expect(h.err.join('\n')).toContain(
      'files detect is read-only: refused gh api',
    );
    expect(h.ran).toEqual([]);
  });

  test('stops a step whose outcome does not hold after its changes', async () => {
    const home = testTempDir('setup-holds-');
    const h = harness([labelStep({ label: false })], { home });
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(1);
    expect(h.err).toEqual([
      'setup: step labels still plans 1 changes after making them: create the role label',
    ]);
  });

  test('asks before making changes, and needs --yes without a person', async () => {
    const home = testTempDir('setup-confirm-');
    const path = join(home, 'settings.txt');
    const person = harness([fileStep(path, 'x\n')], {
      home,
      interactive: true,
      confirm: false,
    });
    expect(await runSetup(person.deps, options())).toBe(1);
    expect(person.err).toEqual(["setup: stopped before files's changes"]);
    const script = harness([fileStep(path, 'x\n')], { home });
    expect(await runSetup(script.deps, options())).toBe(2);
    expect(script.err[0]).toMatch(/has changes to make: run again with --yes/);
    const fromFile = harness([fileStep(path, 'x\n')], { home });
    expect(
      await runSetup(fromFile.deps, options({ answersFile: 'setup.yml' })),
    ).toBe(2);
    expect(fromFile.err).toEqual([
      'setup: step files has changes to make: a run from an answers file makes them only with --yes',
    ]);
    expect(existsSync(path)).toBe(false);
  });

  test('every registered step makes exactly the changes it plans', async () => {
    for (const step of SETUP_STEPS) {
      const home = testTempDir(`setup-conformance-${step.id}-`);
      const performed: Change[] = [];
      const writes: string[][] = [];
      const context: SetupContext = {
        home,
        userHome: home,
        uid: 501,
        env: { FACTORY_HOME: home },
        run: (command, args) => {
          writes.push([command, ...args]);
          return ok;
        },
        perform: async (change) => {
          performed.push(change);
        },
      };
      const detected = await step.detect(context);
      const answers: Answers = Object.fromEntries(
        step
          .questions(detected, {})
          .flatMap((question) =>
            question.suggestion === undefined
              ? []
              : [[question.id, question.suggestion]],
          ),
      );
      const planned = step.plan(detected, answers);
      const applied = await step.apply(structuredClone(planned), context);
      expect(performed).toEqual(planned);
      expect(applied.changes).toEqual(planned);
      // The same rule as the read-only runner, on every command the step ran.
      expect(
        writes.filter((call) => !readsOnly(call[0]!, call.slice(1))),
      ).toEqual([]);
    }
  });
});

describe('repository selection before resuming stored answers', () => {
  const approval = {
    step: 'jobs',
    digest: '0123456789abcdef',
    words: 'yes',
    at: '2026-12-24T23:00:00Z',
    by: 'lead',
  };

  test.each([
    {
      name: 'matching checkout',
      repo: 'ACME/Shop',
      installed: true,
      resume: true,
    },
    {
      name: 'another checkout',
      repo: 'acme/other',
      installed: true,
      resume: false,
    },
    {
      name: 'another path before cloning',
      repo: 'acme/other',
      installed: false,
      resume: false,
    },
    {
      name: 'legacy answers in a shared installation',
      routed: true,
      repo: undefined,
      installed: true,
      resume: false,
    },
    {
      name: 'legacy answers for a single project check only',
      routed: false,
      repo: undefined,
      installed: true,
      resume: false,
    },
  ])('$name', async ({ repo, installed, resume, routed }) => {
    const seen: (Answers | undefined)[] = [];
    const step: SetupStep = {
      id: 'probe',
      title: 'read scoped answers',
      detect: async () => ({ facts: {}, lines: [] }),
      questions: () => [],
      plan: () => [],
      apply: performAll,
      verify: async (context) => {
        seen.push(context.answers);
        return [{ name: 'scope', ok: true, lines: [] }];
      },
    };
    const h = harness([step]);
    const checkout = join(h.home, 'product');
    h.deps.env.FACTORY_PRODUCT_DIR = checkout;
    if (installed) projectFixture(checkout);
    if (routed) h.deps.env.FACTORY_HOME = testTempDir('selected-home-');
    const answers = {
      jobs: ['cost'],
      mergeQueue: 'github',
      ...(repo ? { repo } : {}),
    };
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({
        version: 1,
        answers,
        ...(!installed ? { pendingCheckout: join(h.home, 'previous') } : {}),
        completed: ['jobs'],
        approvals: [approval],
      }),
    );

    expect(await runDoctorSteps(h.deps)).toBe(0);
    expect(seen[0]?.jobs).toEqual(['cost']);
    expect(seen[0]?.mergeQueue).toBe(
      resume || routed === false ? 'github' : undefined,
    );
    expect(await runAutoRepairs(h.deps, 'dry')).toMatchObject({
      unchecked: [],
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]?.jobs).toEqual(['cost']);
    expect(seen[1]?.mergeQueue).toBe(resume ? 'github' : undefined);
    const before = readFileSync(setupStatePath(h.home), 'utf8');
    if (repo) {
      h.out.length = 0;
      expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
      const plan = JSON.parse(h.out.join('\n'));
      expect(plan.answers.jobs).toEqual(['cost']);
      expect(plan.answers.mergeQueue).toBe(resume ? 'github' : undefined);
    }
    expect(readFileSync(setupStatePath(h.home), 'utf8')).toBe(before);
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
    expect(seen).toHaveLength(3);
    for (const answers of seen.slice(2)) {
      expect(answers?.jobs).toEqual(['cost']);
      expect(answers?.mergeQueue).toBe(resume ? 'github' : undefined);
    }

    const saved = loadSetupState(h.home);
    expect(saved.approvals).toEqual([approval]);
    expect(saved.completed).toEqual(resume ? ['jobs', 'probe'] : ['probe']);
    expect(saved.answers.jobs).toEqual(resume ? ['cost'] : undefined);
    if (!resume && repo) {
      expect(await runAutoRepairs(h.deps, 'dry')).toMatchObject({
        unchecked: [],
      });
      expect(seen.at(-1)?.jobs).toEqual(['cost']);
      expect(seen.at(-1)?.mergeQueue).toBeUndefined();
    }
    if (!repo) {
      const warning =
        /saved setup answers.*no repository.*run crewmill setup again/i;
      expect(h.err.filter((line) => warning.test(line))).toHaveLength(
        routed ? 3 : 2,
      );
    }
  });

  test('installation jobs alone never trigger an unscoped repository warning', async () => {
    const h = harness([]);
    h.deps.env.FACTORY_PRODUCT_DIR = join(h.home, 'next');
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({
        version: 1,
        answers: {},
        installationJobs: ['cost'],
        pendingCheckout: join(h.home, 'previous'),
        completed: [],
      }),
    );
    await runDoctorSteps(h.deps);
    expect(h.err.join('\n')).not.toMatch(/saved setup answers/i);
    await runAutoRepairs(h.deps, 'dry');
    expect(h.err.join('\n')).not.toMatch(/saved setup answers/i);
  });

  test('shared jobs must be valid answer data and cannot be saved as a secret', async () => {
    const h = harness([]);
    const path = setupStatePath(h.home);
    const state = loadSetupState(h.home);
    let tooDeep: unknown = 'cost';
    for (let depth = 0; depth < 17; depth++) tooDeep = [tooDeep];
    writeFileSync(
      path,
      JSON.stringify({ ...state, installationJobs: tooDeep }),
    );
    expect(() => loadSetupState(h.home)).toThrow(/version 1 setup state/);
    state.installationJobs = ['cost'];
    const guard = await realHomeGuard(h.deps.env);
    expect(() =>
      saveSetupState(h.home, state, new Set(['jobs']), new Date(), guard),
    ).toThrow(/secret answer to jobs/);
  });

  test('an invalid requested repository stops before replacing the saved snapshot', async () => {
    const h = harness([]);
    const path = setupStatePath(h.home);
    const previous = JSON.stringify({
      version: 1,
      answers: { repo: 'acme/shop', jobs: ['cost'] },
      completed: ['jobs'],
      approvals: [approval],
    });
    writeFileSync(path, previous);
    expect(
      await runSetup(h.deps, options({ answers: { repo: 'typo' }, yes: true })),
    ).toBe(2);
    expect(h.err).toContain('setup: repo must be a GitHub owner/repository');
    expect(readFileSync(path, 'utf8')).toBe(previous);
  });
});

describe('answers and the setup state', () => {
  test('a run stopped half way resumes and asks no question it already asked; no secret is kept', async () => {
    const home = testTempDir('setup-resume-');
    const written = join(home, 'answers.txt');
    const step = askingStep(written);
    const first = harness([step], {
      home,
      interactive: true,
      typed: ['', new Error('interrupted at the prompt')],
    });
    expect(await runSetup(first.deps, options({ yes: true }))).toBe(1);
    expect(first.asked).toEqual(['colour', 'queue']);
    expect(first.err).toEqual(['interrupted at the prompt']);
    expect(loadSetupState(home)).toMatchObject({
      answers: { colour: 'red' },
      completed: [],
    });

    const second = harness([step], {
      home,
      interactive: true,
      typed: ['2', 's3cret-token-value'],
    });
    expect(await runSetup(second.deps, options({ yes: true }))).toBe(0);
    expect(second.asked).toEqual(['queue', 'token']);
    expect(second.out[0]).toBe(
      `setup: resuming from ${setupStatePath(home)} (1 answers kept)`,
    );
    expect(readFileSync(written, 'utf8')).toBe('red github 18\n');
    const kept = readFileSync(setupStatePath(home), 'utf8');
    expect(JSON.parse(kept)).toEqual({
      version: 1,
      answers: { colour: 'red', queue: 'github' },
      completed: ['asking'],
      approvals: [],
      updatedAt: '2026-12-24T23:00:00.000Z',
    });
    expect(kept).not.toContain('s3cret');
    expect(statSync(setupStatePath(home)).mode & 0o777).toBe(0o600);
    // The preview showed the file's content: the token went in as its length only.
    expect([...first.out, ...second.out].join('\n')).not.toContain('s3cret');
  });

  test('refuses a planned change that holds a secret answer, before printing it', async () => {
    const home = testTempDir('setup-leak-');
    const leaky: SetupStep = {
      ...askingStep(join(home, 'a')),
      plan: (_detected, answers) => [
        {
          kind: 'command',
          summary: 'store the token',
          command: 'security',
          args: ['add-generic-password', '-w', String(answers.token)],
        },
      ],
    };
    const h = harness([leaky], {
      home,
      interactive: true,
      typed: ['', '', 'hunter2-token'],
    });
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(1);
    expect(h.err).toEqual([
      'setup: step asking planned a change that holds the secret answer to token; nothing was changed',
    ]);
    expect([...h.out, ...h.err].join('\n')).not.toContain('hunter2');
    expect(h.ran).toEqual([]);
  });

  test.each(['ab\\cd-token', 'ab"cd-token', 'ab\ncd-token'])(
    'finds the secret %j in a change however JSON escapes it',
    async (token) => {
      const home = testTempDir('setup-escaped-');
      const leaky: SetupStep = {
        ...askingStep(join(home, 'a')),
        plan: (_detected, answers) => [
          {
            kind: 'file',
            summary: 'the settings',
            path: join(home, 'a'),
            content: `token: ${String(answers.token)}\n`,
          },
          {
            kind: 'github',
            summary: 'a variable',
            method: 'POST',
            path: 'repos/acme/shop/actions/variables',
            body: { name: 'X', value: String(answers.token) },
          },
        ],
      };
      const h = harness([leaky], {
        home,
        interactive: true,
        typed: ['', '', token],
      });
      expect(await runSetup(h.deps, options({ yes: true }))).toBe(1);
      expect(h.err).toEqual([
        'setup: step asking planned a change that holds the secret answer to token; nothing was changed',
      ]);
      expect(existsSync(join(home, 'a'))).toBe(false);
      expect(h.out.join('\n')).not.toContain('cd-token');
    },
  );

  test('re-asks a typed answer the question does not take', async () => {
    const home = testTempDir('setup-retype-');
    const h = harness([askingStep(join(home, 'a'))], {
      home,
      interactive: true,
      typed: ['blue', 'merge-train', '1', 'token'],
    });
    expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
    expect(h.asked).toEqual(['colour', 'queue', 'queue', 'token']);
    expect(h.err).toEqual(['  the answer is one of none, github']);
  });

  test('--answers with a missing answer stops a non-interactive run naming the question ID', async () => {
    const home = testTempDir('setup-missing-');
    const h = harness([askingStep(join(home, 'a'))], { home });
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: { colour: 'blue' },
          answersFile: 'setup.yml',
        }),
      ),
    ).toBe(2);
    expect(h.err).toEqual([
      'setup: question queue (asking) has no answer in setup.yml: Which merge queue?',
    ]);
    expect(existsSync(join(home, 'a'))).toBe(false);
  });

  test('an answers file may not hold a secret, nor an answer the question does not take', async () => {
    const home = testTempDir('setup-secret-');
    const secret = harness([askingStep(join(home, 'a'))], { home });
    expect(
      await runSetup(
        secret.deps,
        options({
          yes: true,
          answers: { colour: 'blue', queue: 'none', token: 'x' },
        }),
      ),
    ).toBe(2);
    expect(secret.err[0]).toMatch(
      /^setup: question token \(asking\) is a secret, which is never read from an answers file/,
    );
    const wrong = harness([askingStep(join(home, 'a'))], { home });
    expect(
      await runSetup(
        wrong.deps,
        options({ yes: true, answers: { queue: 'mergify' } }),
      ),
    ).toBe(2);
    expect(wrong.err).toEqual([
      'setup: question queue (asking): the answer is one of none, github, not "mergify"',
    ]);
    // Without a person, a secret has nowhere to come from.
    const script = harness([askingStep(join(home, 'a'))], { home });
    expect(
      await runSetup(
        script.deps,
        options({ yes: true, answers: { colour: 'b', queue: 'none' } }),
      ),
    ).toBe(2);
    expect(script.err[0]).toMatch(
      /question token \(asking\) is a secret and needs a person/,
    );
    expect(existsSync(setupStatePath(home))).toBe(false);
  });

  test('--only runs one step and names the steps when it is unknown', async () => {
    const home = testTempDir('setup-only-');
    const h = harness(
      [fileStep(join(home, 's'), 'x\n'), labelStep({ label: true })],
      {
        home,
      },
    );
    expect(
      await runSetup(h.deps, options({ dryRun: true, only: 'labels' })),
    ).toBe(0);
    expect(h.out.filter((line) => line.startsWith('['))).toEqual([
      '[1/1] labels: the task labels',
    ]);
    expect(await runSetup(h.deps, options({ only: 'nope' }))).toBe(2);
    expect(h.err).toEqual(['setup: no step nope; the steps are files, labels']);
  });

  test('a damaged setup state is refused, not overwritten', async () => {
    const home = testTempDir('setup-damaged-');
    writeFileSync(setupStatePath(home), '{"version":2}');
    const h = harness([labelStep({ label: true })], { home });
    expect(await runSetup(h.deps, options())).toBe(1);
    expect(h.err[0]).toMatch(/is not a version 1 setup state; move it aside/);
    expect(readFileSync(setupStatePath(home), 'utf8')).toBe('{"version":2}');
  });

  test('reads an answers file of question IDs and refuses anything else', () => {
    const home = testTempDir('setup-answers-');
    const file = join(home, 'setup.yml');
    writeFileSync(
      file,
      'repo: acme/shop\ninstallation: { join: default }\nbuilders: [claude, codex]\nmergeQueue: github\n',
    );
    expect(loadAnswersFile(file)).toEqual({
      repo: 'acme/shop',
      installation: { join: 'default' },
      builders: ['claude', 'codex'],
      mergeQueue: 'github',
    });
    writeFileSync(file, '- a\n- b\n');
    expect(() => loadAnswersFile(file)).toThrow(/is a mapping of question IDs/);
    writeFileSync(file, '"not an id": 1\n');
    expect(() => loadAnswersFile(file)).toThrow(/is not a question ID/);
    writeFileSync(file, 'a: 1\na: 2\n');
    expect(() => loadAnswersFile(file)).toThrow(/is not YAML/);
    expect(() => loadAnswersFile(join(home, 'missing.yml'))).toThrow(/ENOENT/);
  });
});

describe('a first install from a clone', () => {
  test('names the installation home and its product checkout, as the installed commands do, until there is a product', () => {
    const root = testTempDir('setup-first-install-');
    const user = join(root, 'user');
    const missing = join(root, 'product');
    expect(firstInstallEnv({ PATH: '/bin' }, user, missing)).toEqual({
      PATH: '/bin',
      FACTORY_HOME: join(user, '.local', 'share', 'crewmill'),
      FACTORY_PRODUCT_DIR: join(user, '.local', 'share', 'crewmill', 'product'),
    });
    expect(
      firstInstallEnv({ FACTORY_INSTALLATION: 'second' }, user, missing),
    ).toMatchObject({
      FACTORY_HOME: join(user, '.local', 'share', 'crewmill-second'),
      FACTORY_PRODUCT_DIR: join(
        user,
        '.local',
        'share',
        'crewmill-second',
        'product',
      ),
    });
    expect(
      firstInstallEnv({ FACTORY_HOME: join(root, 'home') }, user, missing),
    ).toMatchObject({ FACTORY_PRODUCT_DIR: join(root, 'home', 'product') });
    // A named product checkout, or one beside the factory checkout, is used as it is.
    expect(
      firstInstallEnv({ FACTORY_PRODUCT_DIR: missing }, user, missing),
    ).toBeNull();
    // A plain folder there is not a product checkout; a Git checkout is.
    mkdirSync(missing);
    expect(firstInstallEnv({}, user, missing)).not.toBeNull();
    mkdirSync(join(missing, '.git'));
    expect(firstInstallEnv({}, user, missing)).toBeNull();
  });

  test('setup and the doctor run themselves again once with that environment, and the run again goes to the engine', async () => {
    const root = testTempDir('setup-first-install-');
    const place = {
      env: { PATH: '/bin' },
      userHome: join(root, 'user'),
      productDir: join(root, 'product'),
    };
    const reruns: NodeJS.ProcessEnv[] = [];
    const rerun = (env: NodeJS.ProcessEnv) => {
      reruns.push(env);
      return 7;
    };
    let engine = 0;
    const depsFor = async (): Promise<EngineDeps> => {
      engine += 1;
      throw new Error('the engine ran');
    };
    const home = join(place.userHome, '.local', 'share', 'crewmill');
    const expected = {
      PATH: '/bin',
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: join(home, 'product'),
    };
    expect(
      await setupCommand(
        ['acme/shop', '--dry-run'],
        depsFor,
        false,
        rerun,
        place,
      ),
    ).toBe(7);
    expect(await doctorCommand([], depsFor, rerun, place)).toBe(7);
    expect(reruns).toEqual([expected, expected]);
    expect(engine).toBe(0);

    // The run again has FACTORY_PRODUCT_DIR, so it never runs itself again.
    const child = { ...place, env: expected };
    await setupCommand(
      ['acme/shop', '--dry-run'],
      depsFor,
      false,
      rerun,
      child,
    );
    await expect(doctorCommand([], depsFor, rerun, child)).rejects.toThrow(
      'the engine ran',
    );
    expect(reruns).toHaveLength(2);
    expect(engine).toBe(2);

    // An installation name that is not one stops before anything runs.
    const bad = { ...place, env: { FACTORY_INSTALLATION: 'Not A Name' } };
    expect(await doctorCommand([], depsFor, rerun, bad)).toBe(2);
    expect(reruns).toHaveLength(2);
  });
});

describe('the setup arguments', () => {
  test.each([
    [['acme/shop', '--dry-run'], { repo: 'acme/shop', dryRun: true }],
    [['--answers', 's.yml', '--yes'], { answersFile: 's.yml', yes: true }],
    [
      ['--only', 'state', '--plan', '--json'],
      { only: 'state', planJson: true },
    ],
  ])('takes %j', (args, expected) => {
    expect(parseSetupArgs(args)).toMatchObject(expected);
  });

  test.each([
    [['--plan'], '--plan and --json go together'],
    [['--json'], '--plan and --json go together'],
    [['--plan', '--json', '--yes'], '--plan changes nothing'],
    [['--answers'], '--answers needs a value'],
    [['--only', '--yes'], '--only needs a value'],
    [['acme/..'], 'is not a GitHub owner/repository'],
    [['a/b', 'c/d'], 'too many arguments'],
    [['--force'], 'unknown option --force'],
  ])('refuses %j', (args, message) => {
    expect(parseSetupArgs(args)).toEqual(expect.stringContaining(message));
  });
});

describe('questions, previews and changes', () => {
  const choice = questions[1]!;
  test('reads typed answers in each kind', () => {
    expect(parseTyped(choice, '')).toBe('none');
    expect(parseTyped(choice, '2')).toBe('github');
    expect(parseTyped(choice, 'github')).toBe('github');
    expect(parseTyped({ id: 'b', prompt: 'p', kind: 'boolean' }, 'yes')).toBe(
      true,
    );
    expect(parseTyped({ id: 'b', prompt: 'p', kind: 'boolean' }, 'n')).toBe(
      false,
    );
    expect(
      parseTyped({ id: 'l', prompt: 'p', kind: 'list' }, 'claude, codex,'),
    ).toEqual(['claude', 'codex']);
    expect(
      parseTyped({ id: 't', prompt: 'p', kind: 'text' }, '  '),
    ).toBeUndefined();
    expect(refusal(choice, 'mergify')).toBe(
      'the answer is one of none, github',
    );
    expect(refusal({ id: 'b', prompt: 'p', kind: 'boolean' }, 'yes')).toBe(
      'the answer is true or false',
    );
    expect(
      refusal(
        {
          id: 'n',
          prompt: 'p',
          kind: 'text',
          validate: (v) => (v === 'x' ? 'not x' : undefined),
        },
        'x',
      ),
    ).toBe('not x');
  });

  test('a line diff shows the changed lines with a little context', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
    const after =
      ['a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'i'].join('\n') + '\n';
    expect(lineDiff(before, after)).toEqual([
      '  (2 unchanged)',
      ' c',
      ' d',
      '-e',
      '+E',
      ' f',
      ' g',
      ' h',
      '+i',
    ]);
    expect(lineDiff(null, 'x\n')).toEqual(['--- (new file)', '+x']);
    expect(lineDiff('x\n', 'x\n')).toEqual(['(unchanged)']);
  });

  test('previews and makes a launchd agent, a command and a manual change', async () => {
    const home = testTempDir('setup-make-');
    const ran: string[] = [];
    const waited: string[] = [];
    const deps = {
      run: ((command, args) => {
        ran.push([command, ...args].join(' '));
        return ok;
      }) as Runner,
      userHome: home,
      uid: 501,
      waitForPerson: async (change: { summary: string }) => {
        waited.push(change.summary);
      },
    };
    const agent: Change = {
      kind: 'launchd',
      summary: 'the collect job',
      label: 'io.example.collect',
      plist: '<plist>\n</plist>\n',
    };
    const plist = join(
      home,
      'Library',
      'LaunchAgents',
      'io.example.collect.plist',
    );
    expect(previewChange(agent, home)).toEqual({
      heading: `load launchd agent io.example.collect from ${plist}: the collect job`,
      detail: ['<plist>', '</plist>'],
    });
    await makeChange(agent, deps);
    expect(readFileSync(plist, 'utf8')).toBe('<plist>\n</plist>\n');
    const command: Change = {
      kind: 'command',
      summary: 'install the commands',
      command: 'sh',
      args: ['install.sh', "it's"],
      detail: ['label: io.example.collect'],
    };
    expect(previewChange(command, home)).toEqual({
      heading: `run sh install.sh 'it'\\''s': install the commands`,
      detail: ['label: io.example.collect'],
    });
    await makeChange(command, deps);
    const manual: Change = {
      kind: 'manual',
      summary: 'install the review-gate App',
      url: 'https://github.com/settings/apps/new',
      instructions: ['Choose: only this repository'],
    };
    expect(previewChange(manual, home)).toEqual({
      heading: 'by hand: install the review-gate App',
      detail: [
        'open https://github.com/settings/apps/new',
        'Choose: only this repository',
      ],
    });
    await makeChange(manual, deps);
    expect(ran).toEqual([
      'launchctl bootout gui/501/io.example.collect',
      `launchctl bootstrap gui/501 ${plist}`,
      "sh install.sh it's",
    ]);
    expect(waited).toEqual(['install the review-gate App']);
    expect(() =>
      previewChange({ ...agent, label: '../escape' } as Change, home),
    ).toThrow(/launchd label/);
    const failing = {
      ...deps,
      run: (() => ({
        code: 1,
        stdout: '',
        stderr: 'HTTP 422\nmore',
      })) as Runner,
    };
    await expect(
      makeChange(
        { kind: 'github', summary: 's', method: 'PUT', path: 'repos/a/b' },
        failing,
      ),
    ).rejects.toThrow('setup: GitHub PUT repos/a/b failed: HTTP 422');
    // A command says why it failed last, after its progress lines
    // (docs/notes/maintenance.md, "Keep the reason a child command failed").
    const chatty = {
      ...deps,
      run: (() => ({
        code: 1,
        stdout: '',
        stderr:
          'Lockfile is up to date, resolution step is skipped\nERR_PNPM_NO_PKG_MANIFEST No package.json found\n\n',
      })) as Runner,
    };
    await expect(
      makeChange(
        {
          kind: 'command',
          summary: 's',
          command: 'bash',
          args: ['install.sh'],
        },
        chatty,
      ),
    ).rejects.toThrow(
      'setup: bash install.sh failed: ERR_PNPM_NO_PKG_MANIFEST No package.json found',
    );
  });
});

describe('the read-only phases and the change guards', () => {
  test.each([
    ['gh', ['api', 'repos/acme/shop/rulesets'], true],
    ['gh', ['api', '--method', 'GET', 'repos/acme/shop'], true],
    ['gh', ['api', '-X', 'PATCH', 'repos/acme/shop'], false],
    ['gh', ['api', 'repos/acme/shop/labels', '-f', 'name=x'], false],
    ['gh', ['pr', 'view', '1'], true],
    ['gh', ['auth', 'status'], true],
    ['gh', ['auth', 'token'], false],
    ['gh', ['label', 'create', 'x'], false],
    ['gh', ['secret', 'set', 'X'], false],
    ['gh', ['repo', 'edit', '--enable-auto-merge'], false],
    ['gh', ['workflow', 'run', 'ci.yml'], false],
    ['git', ['rev-parse', 'HEAD'], true],
    ['git', ['-C', '/tmp/x', 'status', '--porcelain'], true],
    ['git', ['-C', '/tmp/x', '-c', 'a=b', 'status', '--porcelain'], false],
    ['git', ['fetch', 'origin'], false],
    ['git', ['push', 'origin', 'HEAD'], false],
    ['git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], false],
    ['git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], true],
    ['git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/x'], false],
    ['git', ['config', '--get', 'remote.origin.url'], true],
    ['git', ['config', 'user.name', 'x'], false],
    ['git', ['remote', 'get-url', 'origin'], true],
    ['paseo', ['project', 'ls', '--json'], true],
    ['paseo', ['project', 'create', '/tmp/x'], false],
    ['git', ['remote', 'add', 'x', 'y'], false],
    ['git', ['worktree', 'list', '--porcelain'], true],
    ['git', ['worktree', 'add', '/tmp/x'], false],
    ['git', ['branch', '--show-current'], true],
    ['git', ['branch', '-D', 'main'], false],
    ['launchctl', ['print', 'gui/501/io.example.collect'], true],
    ['launchctl', ['bootstrap', 'gui/501', '/tmp/x.plist'], false],
    [
      'systemctl',
      ['--user', 'show', 'io.example.collect.service', '--property=LoadState'],
      true,
    ],
    ['systemctl', ['--user', 'status', 'io.example.collect.service'], true],
    ['systemctl', ['--user', 'start', 'io.example.collect.service'], false],
    ['systemctl', ['--user', 'enable', '--now', 'x.service'], false],
    ['systemctl', ['--user', 'daemon-reload'], false],
    ['systemctl', ['show', 'x.service'], false],
    ['systemctl', ['--user', 'show', 'x.service', '--runtime'], false],
    ['systemctl', ['--user', 'show', '--property=Version'], true],
    [
      'systemctl',
      ['--user', 'status', 'x.service', '--no-pager', '--lines=5'],
      true,
    ],
    ['systemctl', ['--user', 'show', 'x.service', '--property-x'], false],
    ['systemctl', ['--user', 'show', 'x.service', '--host=other'], false],
    ['systemctl', ['--user', 'show', 'x.service', '-H', 'other'], false],
    ['loginctl', ['show-user', 'u', '--property=Linger'], true],
    ['loginctl', ['show-user', 'u', '-H', 'other'], false],
    ['loginctl', ['show-user', 'u', '--machine=box'], false],
    ['loginctl', ['enable-linger'], false],
    ['security', ['find-generic-password', '-s', 'crewmill'], true],
    ['security', ['find-generic-password', '-s', 'crewmill', '-w'], false],
    ['security', ['add-generic-password', '-s', 'crewmill'], false],
    ['gh', ['api', '-XPOST', 'repos/o/r/labels'], false],
    ['gh', ['api', 'repos/o/r/labels', '--field=name=x'], false],
    ['gh', ['api', 'repos/o/r/labels', '--raw-field=name=x'], false],
    ['gh', ['api', 'repos/o/r/labels', '-fname=x'], false],
    ['gh', ['api', 'repos/o/r/labels', '--input=body.json'], false],
    ['gh', ['api', 'graphql', '--raw-field=query=mutation{x}'], false],
    [
      'gh',
      ['api', '-X', 'GET', 'graphql', '-f', 'query={viewer{login}}'],
      false,
    ],
    ['gh', ['api', '-XGET', 'search/issues', '-f', 'q=repo:o/r'], true],
    ['gh', ['auth', 'status', '--show-token'], false],
    ['gh', ['auth', 'status', '-t'], false],
    ['gh', ['--version'], true],
    ['git', ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'], false],
    ['git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], true],
    ['git', ['diff', '--output=/tmp/x'], false],
    ['git', ['log', '--output', '/tmp/x'], false],
    ['git', ['diff', '--ext-diff'], false],
    ['git', ['config', '--get', 'a.b', '--add'], false],
    ['git', ['remote', '-v'], true],
    ['git', ['remote', 'set-url', 'origin', 'x'], false],
    ['git', ['--version'], true],
    ['security', ['list-keychains', '-d', 'user'], true],
    ['security', ['list-keychains', '-d', 'user', '-s', 'x.keychain'], false],
    ['security', ['delete-generic-password', '-s', 'crewmill'], false],
    ['git', ['-c', 'core.fsmonitor=touch /tmp/x', 'status'], false],
    ['git', ['-C', '/tmp/x', '-c', 'diff.external=sh', 'diff'], false],
    ['git', ['--config-env=core.pager=X', 'log'], false],
    ['git', ['ls-remote', '--upload-pack=touch /tmp/x', '.'], false],
    ['git', ['ls-remote', '-u', 'touch /tmp/x', '.'], false],
    ['git', ['ls-remote', 'origin', 'refs/heads/main'], true],
    [
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-C',
        '/tree',
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
        '--ignored',
      ],
      true,
    ],
    [
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-C',
        '/tree',
        'diff',
        '--output=/path',
      ],
      false,
    ],
    ['git', ['-C', '/repo', 'worktree', 'list', '--porcelain'], true],
    ['git', ['-C', '/repo', 'worktree', 'remove', '--force', '/tree'], false],
    ['lsof', ['-n', '-P', '-FpRucfn'], true],
    ['lsof', ['-n', '-P', '-FpRucfn', '-v'], false],
    ['paseo', ['workspace', 'ls', '--json', '--background'], true],
    ['paseo', ['workspace', 'archive', 'id'], false],
    ['paseo', ['inspect', '--version', '--json'], false],
    ['paseo', ['send', 'id', 'hello'], false],
    [
      'paseo',
      ['logs', 'id', '--tail', '1', '--filter', 'text', '--json'],
      true,
    ],
    ['git', ['cat-file', '--filters', 'HEAD:a'], false],
    ['git', ['cat-file', '--textc', 'HEAD:a'], false],
    ['git', ['cat-file', '-p', 'HEAD:a'], true],
    ['git', ['ls-remote', '--upl=touch /tmp/x', '.'], false],
    ['git', ['ls-remote', '--upload=touch /tmp/x', '.'], false],
    ['git', ['ls-remote', '--exe=touch /tmp/x', '.'], false],
    ['git', ['ls-remote', '--heads', '--symref', 'origin'], true],
    ['gh', ['api', '-X', 'GET', '/graphql', '-f', 'query=x'], false],
    ['gh', ['api', 'https://api.github.com/graphql'], false],
    ['yarn', ['version'], false],
    ['node', ['--version'], true],
    ['node', ['-e', 'require("fs").rmSync("/x")'], false],
    ['ps', ['-o', 'pid=,lstart=', '-p', '7001'], true],
    ['ps', ['-o', 'pid=,lstart=', '-p', '7001,7002'], true],
    ['ps', ['-o', 'pid=,lstart=', '-p', '7001,0'], false],
    ['ps', ['-o', 'pid=,lstart=', '-p', '1,,3'], false],
    ['ps', ['-o', 'pid=,lstart=', '-p', '123,-a'], false],
    ['ps', ['-o', 'pid=,args=', '-p', '123'], false],
    ['ps', ['-o', 'lstart=', '-p', '3,4'], false],
    ['curl', ['-X', 'POST', 'https://example.test'], false],
    ['rm', ['-rf', '/tmp/x'], false],
    ['sw_vers', ['-productVersion'], true],
  ] as const)('%s %j reads only: %s', (command, args, reads) => {
    expect(readsOnly(command, args)).toBe(reads);
    const run = readOnlyRunner(() => ok, 'state detect');
    if (reads) expect(run(command, [...args])).toBe(ok);
    else
      expect(() => run(command, [...args])).toThrow(
        /^setup: state detect is read-only: refused /,
      );
  });

  test('runs git without its optional locks', () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const run = readOnlyRunner((_command, _args, runOptions) => {
      seen.push(runOptions?.env);
      return ok;
    }, 'state verify');
    run('git', ['status', '--porcelain'], {
      env: {
        PATH: '/bin',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: 'touch /tmp/x',
        GIT_CONFIG_PARAMETERS: "'diff.external'='sh'",
        GIT_EXTERNAL_DIFF: 'sh',
        GIT_CONFIG_GLOBAL: '/tmp/fsmonitor.gitconfig',
        GIT_SSH_COMMAND: 'touch /tmp/x',
        GIT_EXEC_PATH: '/tmp/helpers',
        GIT_TRACE: '/tmp/trace',
      },
    });
    run('gh', ['api', 'repos/o/r'], { env: { PATH: '/bin' } });
    expect(seen).toEqual([
      { PATH: '/bin', GIT_OPTIONAL_LOCKS: '0' },
      { PATH: '/bin' },
    ]);
  });

  test('refuses a GitHub path or a command that reads as an option', async () => {
    const ran: string[][] = [];
    const deps = {
      run: ((command, args) => {
        ran.push([command, ...args]);
        return ok;
      }) as Runner,
      userHome: testTempDir('setup-inject-'),
      uid: 501,
      waitForPerson: async () => {},
    };
    for (const path of [
      '--hostname=evil.example',
      'https://evil.example/x',
      '',
    ])
      await expect(
        makeChange(
          { kind: 'github', summary: 's', method: 'POST', path },
          deps,
        ),
      ).rejects.toThrow(/is not a GitHub API path/);
    await expect(
      makeChange(
        { kind: 'command', summary: 's', command: '--version', args: [] },
        deps,
      ),
    ).rejects.toThrow(/is not a command name or path/);
    expect(ran).toEqual([]);
  });

  test('writes a file through a new temporary file, never through one left behind', async () => {
    const home = testTempDir('setup-temp-');
    const target = join(home, 'settings.txt');
    const elsewhere = join(home, 'elsewhere.txt');
    writeFileSync(elsewhere, 'keep\n');
    symlinkSync(elsewhere, `${target}.setup-${process.pid}`);
    await makeChange(
      { kind: 'file', summary: 's', path: target, content: 'new\n' },
      {
        run: () => ok,
        userHome: home,
        uid: 501,
        waitForPerson: async () => {},
      },
    );
    expect(readFileSync(target, 'utf8')).toBe('new\n');
    expect(readFileSync(elsewhere, 'utf8')).toBe('keep\n');
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    await expect(
      makeChange(
        { kind: 'file', summary: 's', path: 'relative.txt', content: '' },
        {
          run: () => ok,
          userHome: home,
          uid: 501,
          waitForPerson: async () => {},
        },
      ),
    ).rejects.toThrow(/is not an absolute path/);
  });

  test('one setup run at a time changes an installation; a preview needs no lock', async () => {
    const home = testTempDir('setup-lock-');
    const path = join(home, 'settings.txt');
    const release = takeLock(join(home, SETUP_LOCK));
    try {
      const busy = harness([fileStep(path, 'x\n')], { home });
      expect(await runSetup(busy.deps, options({ yes: true }))).toBe(1);
      expect(busy.err).toEqual([
        `setup: another crewmill setup is running on this installation (${join(home, SETUP_LOCK)})`,
      ]);
      expect(existsSync(path)).toBe(false);
      const preview = harness([fileStep(path, 'x\n')], { home });
      expect(await runSetup(preview.deps, options({ dryRun: true }))).toBe(0);
    } finally {
      release();
    }
    const free = harness([fileStep(path, 'x\n')], { home });
    expect(await runSetup(free.deps, options({ yes: true }))).toBe(0);
    expect(existsSync(join(home, SETUP_LOCK))).toBe(false);
  });

  test('refuses a setup state keyed by anything but question IDs', async () => {
    const home = testTempDir('setup-keys-');
    writeFileSync(
      setupStatePath(home),
      JSON.stringify({ version: 1, answers: { '--yes': true }, completed: [] }),
    );
    expect(() => loadSetupState(home)).toThrow(
      /is not a version 1 setup state/,
    );
  });
});

test('doctor only reconciles provider requests on a write-enabled probe', async () => {
  const { runDoctorSteps } = await import('../setup/engine.ts');
  const { current } = await import('../state.ts');
  const { factoryPaths } = await import('../log.ts');
  const { ownerInbox } = await import('../inbox.ts');
  const cli = {
    cli: 'codex',
    installed: true,
    loggedIn: false,
    detail: 'not logged in (run `codex login`)',
  };
  const h = harness([
    {
      ...labelStep({ label: true }),
      id: 'runtime',
      detect: async () => ({
        facts: { clis: [cli] },
        lines: ['probe completed'],
      }),
    },
  ]);
  h.deps.inbox = true;
  const paths = factoryPaths(h.deps.env);
  const list = () => ownerInbox(current(paths));
  expect(await runDoctorSteps(h.deps)).toBe(0);
  expect(existsSync(paths.log)).toBe(false);
  h.deps.caller = { kind: 'session' };
  await runDoctorSteps(h.deps, { fix: true });
  expect(existsSync(paths.log)).toBe(false);
  h.deps.caller = { kind: 'owner' };
  expect(await runDoctorSteps(h.deps, { fix: true })).toBe(0);
  expect(list()).toMatchObject([{ kind: 'signin' }]);
  cli.installed = false;
  h.deps.caller = { kind: 'session' };
  await runDoctorSteps(h.deps, { fix: true });
  expect(list()).toMatchObject([{ kind: 'signin' }]);
  h.deps.caller = { kind: 'lead', session: 'lead' };
  expect(await runDoctorSteps(h.deps, { fix: true })).toBe(0);
  expect(list()).toEqual([]);
  h.deps.env.FACTORY_HOME = paths.log;
  cli.installed = true;
  expect(await runDoctorSteps(h.deps, { fix: true })).toBe(0);
  expect(h.err.join()).toContain('owner inbox');
  expect(h.out.join()).toContain('probe completed');
});

test('only lead requests approval and inbox faults preserve verified setup', async () => {
  const { current } = await import('../state.ts');
  const { factoryPaths } = await import('../log.ts');
  const { ownerInbox } = await import('../inbox.ts');
  const home = testTempDir('setup-inbox-');
  const path = join(home, 'settings');
  const step = { ...fileStep(path, 'done'), approval: 'Approval required' };
  const h = harness([step], { home });
  h.deps.inbox = true;
  h.deps.caller = { kind: 'session' };
  const paths = factoryPaths(h.deps.env);
  expect(await runSetup(h.deps, options({ yes: true }))).toBe(2);
  expect(ownerInbox(current(paths))).toEqual([]);
  h.deps.caller = { kind: 'lead', session: 'lead' };
  expect(await runSetup(h.deps, options({ yes: true }))).toBe(2);
  expect(ownerInbox(current(paths))).toMatchObject([{ kind: 'setup' }]);
  h.deps.caller = { kind: 'owner' };
  h.deps.env.FACTORY_HOME = path;
  expect(await runSetup(h.deps, options({ yes: true }))).toBe(0);
  expect(h.err.join()).toContain('owner inbox');
  expect(loadSetupState(home).completed).toContain('files');
});

test('the JSON plan carries every list choice and marks a run-only answer', async () => {
  const home = testTempDir('setup-choice-plan-');
  const step = fileStep(join(home, 'sample.txt'), 'body');
  const h = harness(
    [
      {
        ...step,
        questions: () => [
          {
            id: 'accounts',
            kind: 'list',
            prompt: 'Accounts',
            listChoices: ['first', 'second'],
          },
          {
            id: 'enable',
            kind: 'boolean',
            prompt: 'Enable?',
            remember: false,
            suggestion: false,
          },
        ],
      },
    ],
    { home },
  );
  expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
  const plan = JSON.parse(h.out.join('\n'));
  expectPlanSchema(plan);
  expect(plan.steps[0].questions[0].listChoices).toEqual(['first', 'second']);
  expect(plan.steps[0].questions[1]).toMatchObject({
    remember: false,
    open: true,
    suggestion: false,
  });
});

test.each([true, false])(
  'terminal summaries and account choices are printable, details=%s',
  async (details) => {
    const home = testTempDir('setup-details-');
    const step = fileStep(join(home, 'sample.txt'), 'full body\n');
    const h = harness(
      [
        {
          ...step,
          questions: () => [
            {
              id: 'accounts',
              kind: 'list',
              prompt: 'Accounts',
              listChoices: ['a\rb'],
            },
          ],
          plan: () => [
            {
              kind: 'file',
              path: join(home, 'sample.txt'),
              content: 'full body\n',
              summary: 'write\nfile',
            },
          ],
        },
      ],
      { home, interactive: true, confirm: false },
    );
    h.deps.io.ask = async (question) => {
      h.asked.push(...(question.listChoices ?? []));
      return 'a';
    };
    h.deps.io.showDetails = async () => details;
    expect(await runSetup(h.deps, options())).toBe(1);
    expect(h.asked).toEqual(['a\\u000db']);
    expect(h.out).toContain('  - write\\u000afile');
    expect(h.out.join('\n').includes('+full body')).toBe(details);
  },
);

test('command enables styled prompts only on two terminals without scripting flags', async () => {
  const root = testTempDir('setup-gating-');
  const file = join(root, 'answers.yml');
  writeFileSync(file, '{}');
  const place = {
    env: { FACTORY_PRODUCT_DIR: root },
    userHome: root,
    productDir: root,
  };
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: true,
    });
    const check = async (args: string[], styled: boolean) => {
      let observed: boolean | undefined;
      const h = harness([]);
      await setupCommand(
        ['acme/shop', ...args],
        async (io) => {
          observed = !!io.showDetails;
          return h.deps;
        },
        true,
        undefined,
        place,
      );
      expect(observed, args.join(' ')).toBe(styled);
    };
    await check([], true);
    await check(['--answers', file], false);
    await check(['--yes'], false);
    await check(['--dry-run'], false);
    await check(['--plan', '--json'], false);
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: false,
    });
    await check([], false);
  } finally {
    if (original) Object.defineProperty(process.stdout, 'isTTY', original);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    if (input) Object.defineProperty(process.stdin, 'isTTY', input);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

test.each([true, false])(
  'terminal keeps the command and offers the issue template (expand=%s)',
  async (expand) => {
    const step = fileStep(testTempDir('setup-summary-') + '/unused', 'x');
    const template = issueTemplate('acme/shop', {
      roles: ['role:platform'],
      waves: [],
      wavesLimited: false,
      task: 'type:task',
      rolePrefix: 'role:',
      wavePrefix: 'wave:',
      epicPrefix: 'epic:',
      sizePrefix: 'size:',
    });
    const command = template.at(-1)!.trim();
    const h = harness(
      [
        {
          ...step,
          id: 'first-work',
          detect: async () => ({
            facts: null,
            lines: ['repository: acme/shop', 'no open tasks', ...template],
          }),
          plan: () => [],
          verify: async () => [
            {
              name: 'first work',
              ok: true,
              lines: ['checked'],
              result: { needsWork: true },
            },
          ],
        },
        {
          ...step,
          id: 'verify',
          plan: () => [],
          verify: async () => [
            {
              name: 'runner',
              ok: true,
              lines: ['checked'],
              result: { lead: 'seat-42', dashboard: true, runner: 'on' },
            },
          ],
        },
      ],
      { interactive: true },
    );
    h.deps.env.FACTORY_DASHBOARD_PORT = '9078';
    h.deps.io.showDetails = async (message) => {
      expect(message).toBe('Show the issue template?');
      return expand;
    };
    expect(await runSetup(h.deps, options())).toBe(0);
    expect(h.out).toContain('  ✓ ' + command);
    expect(h.out.includes('    ' + template[0])).toBe(expand);
    expect(h.out).not.toContain('  detected:');
    expect(h.out.join('\n')).toContain(
      'Lead: seat-42\n  Dashboard: http://127.0.0.1:9078/\n  Commands: crewmill, crewmill-task\n  Task runner: on\n  Next: file the first task',
    );
  },
);

test('terminal hides the approval digest and shows how to enable a dry runner', async () => {
  const made = { label: false };
  const h = harness(
    [
      {
        ...labelStep(made),
        approval: 'changes labels',
        verify: async () => [
          {
            name: 'task runner',
            ok: true,
            lines: ['checked'],
            result: { runner: 'dry', dashboard: false },
          },
        ],
      },
    ],
    { interactive: true, confirm: true },
  );
  h.deps.run = () => {
    made.label = true;
    return ok;
  };
  h.deps.io.showDetails = async () => false;
  expect(await runSetup(h.deps, options())).toBe(0);
  expect(h.out.join('\n')).toContain('changes labels');
  expect(h.out.join('\n')).not.toMatch(/digest|[a-f0-9]{16}/);
  expect(h.out).toContain('  Task runner: dry');
  expect(h.out.at(-1)).toContain('setup --only verify');
});

test('terminal presentation is opt-in and leaves the script and JSON plan intact', async () => {
  const step = { ...labelStep({ label: false }), approval: 'changes labels' };
  const plain = harness([step]);
  expect(await runSetup(plain.deps, options({ dryRun: true }))).toBe(0);
  expect(plain.out).toContain('  detected:');
  expect(plain.out).toContain('    label: false');
  expect(plain.out.join('\n')).toMatch(/plan digest [a-f0-9]{16}/);
  const file = harness([step]);
  expect(
    await runSetup(
      file.deps,
      options({ dryRun: true, answersFile: 'setup.yml' }),
    ),
  ).toBe(0);
  expect(file.out).toEqual(plain.out);
  const json = harness([step]);
  json.deps.io.showDetails = async () => {
    throw new Error('unexpected prompt');
  };
  expect(await runSetup(json.deps, options({ planJson: true }))).toBe(0);
  const script = harness([step]);
  expect(await runSetup(script.deps, options({ planJson: true }))).toBe(0);
  expect(json.out).toEqual(script.out);
});

test.each([true, false])(
  'terminal keeps notices and failed check diagnostics (ok=%s)',
  async (ok) => {
    const heading = 'Decisions reopened after owner passkey compromise:';
    const pending = 'a lost turn may still run on the worker';
    const h = harness([
      {
        ...fileStep(join(testTempDir('setup-notices-'), 'settings'), 'x'),
        id: 'state',
        detect: async () => ({
          facts: null,
          lines: [
            'warning: first hold',
            'checkout',
            'log',
            'warning: later hold',
          ],
        }),
        plan: () => [],
        verify: async () => [
          {
            name: 'event log',
            ok: true,
            lines: ['malformed: 2', heading, '  - decision-1'],
          },
          { name: 'remote sessions', ok: true, lines: [pending] },
          {
            name: 'provider',
            ok: true,
            lines: ['warning: provider unavailable', '  - account'],
            error: 'probe unavailable',
          },
          {
            name: 'checkout',
            ok,
            lines: ['checkout diagnostics'],
            fix: 'repair checkout',
          },
        ],
      },
    ]);
    h.deps.io.showDetails = async () => false;
    expect(await runSetup(h.deps, options())).toBe(ok ? 0 : 1);
    expect(h.out).toEqual(
      expect.arrayContaining([
        '  warning: first hold',
        '  warning: later hold',
        '  malformed: 2',
        '  ' + heading,
        '    - decision-1',
        '  ' + pending,
        '  warning: provider unavailable',
        '    - account',
      ]),
    );
    expect(h.out.join('\n')).not.toContain('✓ warning:');
    expect(h.err).toContain('probe unavailable');
    if (!ok) {
      expect(h.out).toContain('  checkout diagnostics');
      expect(h.out).toContain('  FAILED checkout: repair checkout');
      expect(h.out).not.toContain('  ✓ Verified');
    }
  },
);
