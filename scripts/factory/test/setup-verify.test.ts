import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { RunResult, Runner } from '../runner.ts';
import { launchdPlistPath } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, saveSetupState } from '../setup/state-file.ts';
import type { Question } from '../setup/step.ts';
import {
  createVerifyStep,
  logSince,
  parseLaunchctlPrint,
  TASK_RUNNER_QUESTION,
} from '../setup/steps/verify.ts';
import { projectFixture } from './project-fixture.ts';

const SCRIPTS_DIR = join(
  resolve(import.meta.dirname, '../../..'),
  'scripts',
  'factory',
);
const LABEL = 'io.github.crewmill.recycle';
const INSTALLED = new Date('2026-12-25T06:00:00Z');

const printed = (pass: { runs: number; exit?: number; running?: boolean }) =>
  [
    `gui/501/${LABEL} = {`,
    '\tactive count = 0',
    `\tstate = ${pass.running ? 'running' : 'not running'}`,
    '\tprogram = /bin/bash',
    `\truns = ${pass.runs}`,
    ...(pass.exit === undefined ? [] : [`\tlast exit code = ${pass.exit}`]),
    '}',
  ].join('\n');

interface World {
  home: string;
  userHome: string;
  ran: string[][];
  asked: Question[];
  out: string[];
  /** What `launchctl print` says of the task runner's passes; null when not loaded. */
  pass: { runs: number; exit?: number; running?: boolean } | null;
  /** Whether `launchctl print` fails for the loaded agent. */
  printFails: boolean;
  writePlist: (mode: string) => void;
  writeLog: (lines: string[]) => void;
  deps: EngineDeps;
}

/**
 * A Mac whose jobs step installed the task runner `dry`: launchd answers
 * `launchctl print` from `pass`, the task runner's log is `recycle.log`, and
 * `recycle/install.sh on` rewrites the agent's property list as it does.
 */
function world(
  options: {
    mode?: string | null;
    pass?: World['pass'];
    log?: string[];
    sleep?: (w: World) => Promise<void>;
    waitMs?: number;
  } = {},
): World {
  const root = testTempDir('setup-verify-');
  const home = join(root, 'factory-home');
  const userHome = join(root, 'user-home');
  mkdirSync(join(home, 'app', '.git'), { recursive: true });
  mkdirSync(join(userHome, 'Library', 'LaunchAgents'), { recursive: true });
  const product = projectFixture(join(root, 'product'));
  const ran: string[][] = [];
  const asked: Question[] = [];
  const out: string[] = [];
  const plist = launchdPlistPath(userHome, LABEL);
  const w: World = {
    home,
    userHome,
    ran,
    asked,
    out,
    pass: options.pass === undefined ? { runs: 1, exit: 0 } : options.pass,
    printFails: false,
    writePlist: (mode) => {
      writeFileSync(
        plist,
        `<plist><dict><key>Label</key><string>${LABEL}</string><key>EnvironmentVariables</key><dict><key>FACTORY_RECYCLE</key><string>${mode}</string></dict></dict></plist>\n`,
      );
      utimesSync(plist, INSTALLED, INSTALLED);
    },
    writeLog: (lines) =>
      writeFileSync(
        join(home, 'recycle.log'),
        lines.map((l) => `${l}\n`).join(''),
      ),
    deps: undefined as unknown as EngineDeps,
  };
  if (options.mode !== null) w.writePlist(options.mode ?? 'dry');
  if (options.log) w.writeLog(options.log);

  let prints = 0;
  const run: Runner = (command, args): RunResult => {
    ran.push([command, ...args]);
    if (command === 'launchctl' && args[0] === 'print') {
      const label = (args[1] ?? '').replace('gui/501/', '');
      // The jobs step's read finds the agent loaded; the step's own read of
      // its record then fails, as when launchd stops answering between them.
      if (label === LABEL && w.printFails && (prints += 1) % 2 === 0)
        return { code: 5, stdout: '', stderr: 'Input/output error' };
      if (label === LABEL && w.pass)
        return { code: 0, stdout: printed(w.pass), stderr: '' };
      return { code: 113, stdout: '', stderr: 'Could not find service' };
    }
    if (command === 'bash' && args[0]?.endsWith('/recycle/install.sh')) {
      w.writePlist(args[1]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${command}` };
  };

  const step = createVerifyStep({
    jobs: { checkout: product, scriptsDir: SCRIPTS_DIR },
    waitMs: options.waitMs ?? 0,
    pollMs: 1,
    sleep: async () => options.sleep?.(w),
  });
  w.deps = {
    steps: [step],
    home,
    userHome,
    uid: 501,
    caller: { kind: 'owner' },
    // These tests model a Mac's launchd, on any host.
    env: { HOME: userHome, FACTORY_HOME: home, FACTORY_SCHEDULER: 'launchd' },
    run,
    io: {
      out: (line) => out.push(line),
      err: (line) => out.push(`stderr: ${line}`),
      interactive: false,
      ask: async (question) => {
        asked.push(question);
        return '';
      },
      confirm: async () => true,
      waitForPerson: async () => {},
      now: () => new Date('2026-12-25T06:10:00Z'),
    },
  };
  return w;
}

const setupOptions = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: true,
  planJson: false,
  answers: {},
  ...overrides,
});

const switchedOn = (w: World) =>
  w.ran.some(
    ([command, script, mode]) =>
      command === 'bash' &&
      script === join(SCRIPTS_DIR, 'recycle', 'install.sh') &&
      mode === 'on',
  );

describe('parseLaunchctlPrint', () => {
  test("reads launchd's run count, last exit status and state", () => {
    expect(parseLaunchctlPrint(printed({ runs: 3, exit: 0 }))).toEqual({
      runs: 3,
      lastExit: 0,
      running: false,
    });
    expect(parseLaunchctlPrint(printed({ runs: 1, running: true }))).toEqual({
      runs: 1,
      lastExit: null,
      running: true,
    });
    expect(
      parseLaunchctlPrint('\tlast exit code = 78: EX_CONFIG\n\truns = 2\n'),
    ).toEqual({ runs: 2, lastExit: 78, running: false });
    expect(parseLaunchctlPrint('')).toEqual({
      runs: null,
      lastExit: null,
      running: false,
    });
  });
});

describe('logSince', () => {
  test('keeps the lines from a time on, with the untimed lines that follow a kept one', () => {
    const since = Date.parse('2026-12-25T06:00:00Z');
    expect(
      logSince(
        [
          '2026-12-25T05:59:59.000Z DOUBT: an older install',
          '  its detail',
          '2026-12-25T06:00:01.000Z pass one',
          '  its detail',
          '',
          '2026-12-25T06:10:00.000Z pass two',
        ].join('\n'),
        since,
      ),
    ).toEqual([
      '2026-12-25T06:00:01.000Z pass one',
      '  its detail',
      '2026-12-25T06:10:00.000Z pass two',
    ]);
  });

  test('keeps the last twenty lines', () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `2026-12-25T06:00:${String(i).padStart(2, '0')}.000Z line ${i}`,
    );
    const kept = logSince(lines.join('\n'), 0);
    expect(kept).toHaveLength(20);
    expect(kept.at(-1)).toBe(lines.at(-1));
  });
});

describe('verify setup step', () => {
  test.each([false, true])(
    'verify stops setup when another loaded job failed (switch on: %s)',
    async (answer) => {
      const w = world();
      const run = w.deps.run;
      w.deps.run = (command, args, options) => {
        if (command === 'launchctl' && args[1]?.endsWith('.sweep'))
          return { code: 0, stdout: '\tlast exit code = 1\n', stderr: '' };
        return run(command, args, options);
      };
      expect(
        await runSetup(
          w.deps,
          setupOptions({ answers: { [TASK_RUNNER_QUESTION]: answer } }),
        ),
      ).toBe(1);
      expect(switchedOn(w)).toBe(false);
      expect(w.out.join('\n')).toContain(
        'io.github.crewmill.sweep: last exit 1',
      );
      expect(w.out).not.toContain('setup: every step is done');
    },
  );

  test('a signal in a dry pass overrides a stale zero and cannot start paid sessions', async () => {
    const w = world();
    const run = w.deps.run;
    w.deps.run = (command, args, options) => {
      const result = run(command, args, options);
      if (command === 'launchctl' && args[1]?.endsWith('.recycle'))
        return {
          ...result,
          stdout: result.stdout + '\n\tlast terminating signal = TERM\n',
        };
      return result;
    };
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: true } }),
      ),
    ).toBe(1);
    expect(switchedOn(w)).toBe(false);
    expect(w.out.join('\n')).toContain('terminated by signal');
  });

  test('a first dry pass that finished asks to switch the task runner on, suggests no, and Enter keeps it dry', async () => {
    const w = world({
      log: ['2026-12-25T06:00:02.000Z dry: nothing to start'],
    });
    w.deps.io.interactive = true;
    expect(await runSetup(w.deps, setupOptions({ yes: false }))).toBe(0);
    expect(w.asked).toMatchObject([
      { id: TASK_RUNNER_QUESTION, kind: 'boolean', suggestion: false },
    ]);
    expect(switchedOn(w)).toBe(false);
    expect(w.out).toContainEqual(
      expect.stringContaining(
        `task runner (${LABEL}): dry, its first pass finished with exit 0`,
      ),
    );
    // An approval is never kept: the next run asks again.
    expect(loadSetupState(w.home).answers).not.toHaveProperty(
      TASK_RUNNER_QUESTION,
    );
  });

  test('--yes alone never switches the task runner on: a run without a person needs the answer, and a no keeps it dry', async () => {
    const w = world();
    expect(await runSetup(w.deps, setupOptions())).toBe(2);
    expect(w.out).toContainEqual(
      expect.stringContaining(
        `setup: question ${TASK_RUNNER_QUESTION} (verify) has no answer`,
      ),
    );
    expect(switchedOn(w)).toBe(false);
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: false } }),
      ),
    ).toBe(0);
    expect(switchedOn(w)).toBe(false);
  });

  test('a verified dry run reopens only the run-only paid session question', async () => {
    const w = world();
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: false } }),
      ),
    ).toBe(0);
    expect(loadSetupState(w.home).completed).toContain('verify');
    expect(loadSetupState(w.home).answers).not.toHaveProperty(
      TASK_RUNNER_QUESTION,
    );
    w.out.length = 0;
    expect(await runSetup(w.deps, setupOptions({ planJson: true }))).toBe(0);
    const plan = JSON.parse(w.out.join('\n'));
    expect(plan.steps[0]).toMatchObject({
      id: 'verify',
      changes: null,
      digest: null,
      questions: [
        {
          id: TASK_RUNNER_QUESTION,
          open: true,
          remember: false,
          suggestion: false,
        },
      ],
    });
    expect(switchedOn(w)).toBe(false);
  });

  test('a yes switches it on, and is not kept for a later run', async () => {
    const w = world();
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: true } }),
      ),
    ).toBe(0);
    expect(switchedOn(w)).toBe(true);
    expect(w.out).toContainEqual(`  task runner (${LABEL}): on`);
    expect(loadSetupState(w.home).answers).not.toHaveProperty(
      TASK_RUNNER_QUESTION,
    );

    // Back to dry: a later run without a yes leaves it dry.
    w.writePlist('dry');
    w.ran.length = 0;
    expect(await runSetup(w.deps, setupOptions())).toBe(2);
    expect(switchedOn(w)).toBe(false);
  });

  test('a yes left in the setup state by an older run is dropped, not acted on', async () => {
    const w = world();
    saveSetupState(
      w.home,
      {
        version: 1,
        completed: [],
        answers: { [TASK_RUNNER_QUESTION]: true },
        approvals: [],
      },
      new Set(),
      new Date('2026-12-25T06:00:00Z'),
      () => {},
    );
    expect(await runSetup(w.deps, setupOptions())).toBe(2);
    expect(switchedOn(w)).toBe(false);
    expect(loadSetupState(w.home).answers).not.toHaveProperty(
      TASK_RUNNER_QUESTION,
    );
  });

  test("from the lead session, a yes switches it on only with the owner's recorded yes to that plan", async () => {
    const w = world();
    w.deps.caller = { kind: 'lead', session: 'lead-session-1' };
    const answers = { [TASK_RUNNER_QUESTION]: true };
    expect(
      await runSetup(w.deps, setupOptions({ planJson: true, answers })),
    ).toBe(0);
    const { approval } = JSON.parse(w.out.join('\n')).steps[0];
    expect(approval).toMatchObject({
      reason: 'switches the task runner on, which starts paid builder sessions',
      required: true,
    });
    w.out.length = 0;
    expect(await runSetup(w.deps, setupOptions({ answers }))).toBe(2);
    expect(switchedOn(w)).toBe(false);
    expect(
      await runSetup(
        w.deps,
        setupOptions({
          answers,
          approvals: [{ step: 'verify', digest: approval.digest }],
          ownerWords: 'Switch the task runner on.',
        }),
      ),
    ).toBe(0);
    expect(switchedOn(w)).toBe(true);
  });

  test('a pass that gave up fails, though it exited 0, and is never offered for switching on', async () => {
    const w = world({
      log: [
        '2026-12-25T06:00:02.000Z DOUBT: private factory seat state must be initialized',
      ],
    });
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: true } }),
      ),
    ).toBe(1);
    expect(switchedOn(w)).toBe(false);
    const text = w.out.join('\n');
    expect(text).toContain('FAILED dry pass');
    expect(text).toContain('private factory seat state must be initialized');
  });

  test("a gave-up line from before this install's property list is not this install's pass", async () => {
    const w = world({
      log: [
        '2026-12-25T05:00:00.000Z DOUBT: private factory seat state must be initialized',
      ],
    });
    expect(await runDoctorSteps(w.deps)).toBe(0);
    expect(w.out.join('\n')).toContain('nothing since');
  });

  test('a pass that exited non-zero fails', async () => {
    const w = world({ pass: { runs: 1, exit: 1 } });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(w.out.join('\n')).toContain('passes: 1 started, last exit 1');
  });

  test('detect waits for a first pass that is still running', async () => {
    let slept = 0;
    const w = world({
      pass: { runs: 1, running: true },
      waitMs: 60_000,
      sleep: async (world) => {
        slept += 1;
        world.pass = { runs: 1, exit: 0 };
      },
    });
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: false } }),
      ),
    ).toBe(0);
    expect(slept).toBe(1);
  });

  test('the doctor, --dry-run and --plan --json report a pass still running without waiting for it', async () => {
    let slept = 0;
    const w = world({
      pass: { runs: 1, running: true },
      waitMs: 60_000,
      sleep: async () => {
        slept += 1;
      },
    });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    expect(await runSetup(w.deps, setupOptions({ dryRun: true }))).toBe(0);
    expect(await runSetup(w.deps, setupOptions({ planJson: true }))).toBe(0);
    expect(slept).toBe(0);
    expect(w.out.join('\n')).toContain(
      'passes: 1 started, none finished yet, one running now',
    );
  });

  test('a loaded task runner whose launchd record cannot be read fails at once, naming the failed read', async () => {
    let slept = 0;
    const w = world({
      waitMs: 60_000,
      sleep: async () => {
        slept += 1;
      },
    });
    w.printFails = true;
    expect(
      await runSetup(
        w.deps,
        setupOptions({ answers: { [TASK_RUNNER_QUESTION]: true } }),
      ),
    ).toBe(1);
    expect(slept).toBe(0);
    expect(switchedOn(w)).toBe(false);
    const text = w.out.join('\n');
    expect(text).toContain(
      'passes: unknown (launchd did not answer: Input/output error)',
    );
    expect(text).toContain(
      `check the job with launchctl print gui/501/${LABEL}`,
    );
  });

  test('a first pass that does not finish in time fails with how to check again', async () => {
    const w = world({ pass: { runs: 0 } });
    expect(await runSetup(w.deps, setupOptions())).toBe(1);
    expect(w.out.join('\n')).toContain(
      'wait for its first pass (launchd starts one at load and every 10 minutes), then run crewmill setup --only verify',
    );
  });

  test('a task runner that is not installed names the jobs step', async () => {
    const w = world({ mode: null, pass: null });
    expect(await runDoctorSteps(w.deps)).toBe(1);
    const text = w.out.join('\n');
    expect(text).toContain(`task runner (${LABEL}): not installed`);
    expect(text).toContain('crewmill setup --only jobs');
  });
});
