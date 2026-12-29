// Issue 102: the Paseo calls the factory made by hand now come from
// SessionSpec and WorkspaceSpec data through the Paseo runtime. These tests
// keep a copy of each argument list as the factory built it before the move
// (`legacy*`, from main at 612c9cb6, word for word) and compare the runtime's
// with it for every role.
//
// Two differences are by design and named where they apply: a session start
// puts `--json` before the prompt (the recycle job added it after the prompt;
// the review runner and the lead launch already put it before), and the
// onboarding start leaves out the `--` before its prompt (a prompt can never
// start with `-`: the runtime refuses one). Paseo parses both the same.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MODEL_ENTRIES } from '../model-routes.ts';
import { STANDING, TASK_PROJECT, PRODUCT } from '../project.ts';
import { REVIEW_LABEL } from '../project-roles.ts';
import {
  BUILDERS,
  promptFor,
  sessionSpec,
  taskWorkspaceSpec,
  workspaceSpec,
  type SlotTask,
} from '../recycle.ts';
import { onboardingSpec } from '../init.ts';
import { reviewSessionSpec } from '../review-runner.ts';
import type { Entry } from '../capacity.ts';
import { TASK_LABEL } from '../task-runner.ts';
import {
  createPaseoRuntime,
  paseoArchiveArgs,
  paseoRunArgs,
  paseoSendArgs,
  paseoWaitArgs,
  paseoWorkspaceArchiveArgs,
  paseoWorkspaceCreateArgs,
  PREVIEW_WORKSPACE,
} from '../runtime/paseo.ts';
import type { Runner } from '../runner.ts';

const configured = vi.hoisted(() => ({
  identity: undefined as { name: string; email: string } | undefined,
}));
vi.mock('../project.ts', async (load) => ({
  ...(await load<typeof import('../project.ts')>()),
  get COMMIT_IDENTITY() {
    return configured.identity;
  },
}));

test('replacement builders and reviews inherit the configured Git identity', () => {
  const identity = { name: 'Seat', email: 'seat@users.noreply.github.com' };
  configured.identity = identity;
  try {
    const entry = MODEL_ENTRIES.opus;
    const builder = sessionSpec(
      BUILDERS[0]!,
      '/program',
      'Seat',
      undefined,
      WORKSPACE,
      '/scratch/root',
      entry,
    );
    const reviewer = reviewSessionSpec({
      review: { id: 'r-1', reviewer: 'g5' },
      role: 'reviewer',
      entry,
      title: 'Review',
      workspace: WORKSPACE,
      scratch: '/scratch/root',
      home: '/srv/factory',
      prompt: 'Review',
    });
    for (const seat of [builder, reviewer])
      expect(seat.env).toMatchObject({
        GIT_AUTHOR_NAME: identity.name,
        GIT_COMMITTER_EMAIL: identity.email,
        GIT_CONFIG_KEY_0: 'core.hooksPath',
      });
  } finally {
    configured.identity = undefined;
  }
});

const WORKSPACE = 'wks_0a1b2c';
const SESSION = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const NOW = new Date('2026-12-25T09:47:00Z');

/** Every role the recycle job starts: the standing seats, every builder and the desk. */
const ROLES = [
  ...new Set([...Object.keys(STANDING), ...BUILDERS, TASK_PROJECT.desk]),
];
const ENTRIES = Object.values(MODEL_ENTRIES) as Entry[];

afterEach(() => {
  vi.unstubAllEnvs();
});

// --- The argument lists as the factory built them before the move. ---

/** recycle.ts `runArgs`, before the move. */
function legacyRunArgs(
  role: string,
  program: string,
  name: string,
  file: string | undefined,
  workspace: string,
  scratch: string | undefined,
  entry: Entry,
  limited: boolean,
  closed: boolean,
  task: SlotTask | undefined,
  wake: string[],
) {
  const seat = Object.hasOwn(STANDING, role)
    ? STANDING[role as keyof typeof STANDING]
    : undefined;
  return [
    'run',
    '--no-wait',
    '--title',
    name,
    '--provider',
    `${entry.provider}/${entry.model}`,
    '--thinking',
    entry.thinking,
    '--mode',
    entry.mode,
    '--workspace',
    workspace,
    '--label',
    `team=${TASK_PROJECT.team}`,
    '--label',
    `role=${role}`,
    '--label',
    'phase=2',
    ...(task?.issue ? ['--label', `${TASK_LABEL}=${task.issue}`] : []),
    '--env',
    `FACTORY_AGENT_ROLE=${seat?.role ?? role}`,
    ...(scratch ? ['--env', `FACTORY_SCRATCH=${scratch}`] : []),
    ...(process.env.FACTORY_PROJECT_ID
      ? ['--env', `FACTORY_PROJECT_ID=${process.env.FACTORY_PROJECT_ID}`]
      : []),
    ...(role !== TASK_PROJECT.desk &&
    ['claude', 'codex'].includes(entry.provider)
      ? ['--env', 'CREWMILL_UNATTENDED=1']
      : []),
    promptFor(role, program, file, limited, closed, task, wake),
  ];
}

/** recycle.ts `launch`: the run with `--json` added after the prompt. */
const legacyLaunch = (args: string[]) => [...args, '--json'];

/** recycle.ts `workspaceArgs`, before the move. */
const legacyWorkspaceArgs = (role: string, cwd: string, projectId: string) => [
  'workspace',
  'create',
  '--isolation',
  'local',
  '--path',
  cwd,
  '--project',
  projectId,
  '--title',
  `${TASK_PROJECT.prefix.toUpperCase()} ${role}`,
  '--json',
];

const minuteStamp = (now: Date) =>
  `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 16).replace(':', '')}`;

/** recycle.ts `taskWorkspaceArgs`, before the move. */
const legacyTaskWorkspaceArgs = (
  slot: string,
  issue: string,
  checkout: string,
  now: Date,
  projectId: string,
) => [
  'workspace',
  'create',
  '--isolation',
  'worktree',
  '--path',
  checkout,
  '--project',
  projectId,
  '--title',
  `${TASK_PROJECT.prefix.toUpperCase()} ${slot} #${issue}`,
  '--mode',
  'branch-off',
  '--new-branch',
  `${slot}/issue-${issue}-${minuteStamp(now)}`,
  '--base',
  `origin/${PRODUCT.base}`,
  '--worktree-slug',
  `${TASK_PROJECT.prefix}-${slot}-${issue}-${minuteStamp(now)}`,
  '--json',
];

/** review-runner.ts's review session start, before the move. */
function legacyReviewRun(
  title: string,
  entry: Entry,
  workspace: string,
  role: string,
  review: { id: string; reviewer: string },
  scratch: string,
  home: string,
  prompt: string,
) {
  return [
    'run',
    '--no-wait',
    '--title',
    title,
    '--provider',
    `${entry.provider}/${entry.model}`,
    '--thinking',
    entry.thinking,
    '--mode',
    entry.mode,
    '--workspace',
    workspace,
    '--label',
    `team=${TASK_PROJECT.team}`,
    '--label',
    `role=${role}`,
    '--label',
    `${REVIEW_LABEL}=${review.id}`,
    '--env',
    `FACTORY_AGENT_ROLE=${review.reviewer}`,
    '--env',
    `FACTORY_SCRATCH=${scratch}`,
    '--env',
    `FACTORY_HOME=${home}`,
    ...(process.env.FACTORY_PROJECT_ID
      ? ['--env', `FACTORY_PROJECT_ID=${process.env.FACTORY_PROJECT_ID}`]
      : []),
    ...(['claude', 'codex'].includes(entry.provider)
      ? ['--env', 'CREWMILL_UNATTENDED=1']
      : []),
    '--json',
    prompt,
  ];
}

/** init.ts's onboarding start, before the move. */
const legacyOnboardingRun = (
  repo: string,
  checkout: string,
  prompt: string,
  waitSeconds: number,
) => [
  'run',
  '--new-workspace',
  'local',
  '--cwd',
  checkout,
  '--title',
  `Factory onboarding: ${repo}`,
  '--provider',
  'codex',
  '--mode',
  'auto-review',
  '--label',
  `factory-init=${repo.toLowerCase()}`,
  '--wait-timeout',
  `${waitSeconds}s`,
  '--json',
  '--',
  prompt,
];

/** A start's arguments with `--json` moved from after the prompt to before it. */
function jsonBeforePrompt(args: string[]): string[] {
  expect(args.at(-1)).toBe('--json');
  return [...args.slice(0, -2), '--json', args.at(-2)!];
}

describe('a session start matches the arguments the recycle job ran, for every role', () => {
  const variants: {
    file?: string;
    scratch?: string;
    task?: SlotTask;
    limited: boolean;
    closed: boolean;
    wake: string[];
  }[] = [
    { limited: false, closed: false, wake: [] },
    {
      file: 'g5.md',
      scratch: '/scratch/root',
      limited: true,
      closed: false,
      wake: ['Current factory status (report data):\n    none'],
    },
    {
      scratch: '/scratch/root',
      task: { issue: '790', decisionContext: 'Decided: keep it.' },
      limited: false,
      closed: true,
      wake: [],
    },
    { task: { issue: null }, limited: false, closed: false, wake: [] },
  ];

  test.each(ROLES)('%s', (role) => {
    for (const project of [undefined, 'shop']) {
      if (project) vi.stubEnv('FACTORY_PROJECT_ID', project);
      for (const entry of ENTRIES)
        for (const one of variants) {
          const args = [
            role,
            '/program',
            `SHOP ${role}`,
            one.file,
            WORKSPACE,
            one.scratch,
            entry,
            one.limited,
            one.closed,
            one.task,
            one.wake,
          ] as const;
          expect(paseoRunArgs(sessionSpec(...args))).toEqual(
            jsonBeforePrompt(legacyLaunch(legacyRunArgs(...args))),
          );
          // A dry run names the same command, as it did, with the workspace
          // it would open and the prompt left out.
          const preview = [...args] as Parameters<typeof legacyRunArgs>;
          preview[4] = PREVIEW_WORKSPACE;
          expect(
            createPaseoRuntime(() => {
              throw new Error('a dry run runs nothing');
            }).describe({
              kind: 'start',
              spec: sessionSpec(...preview),
            }),
          ).toBe(
            `paseo ${legacyRunArgs(...preview)
              .slice(0, -1)
              .join(' ')} <fixed prompt>`,
          );
        }
      vi.unstubAllEnvs();
    }
  });

  test('the start runs those arguments and reads back the session the old launch read', () => {
    const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    let answer = JSON.stringify({ id: SESSION });
    const runtime = createPaseoRuntime((_command, args, options) => {
      calls.push({ args, env: options?.env });
      return { code: 0, stdout: answer, stderr: '' };
    });
    const spec = sessionSpec(
      'backend-a',
      '/program',
      'SHOP backend-a #790',
      undefined,
      WORKSPACE,
      '/scratch/root',
      MODEL_ENTRIES.opus,
      false,
      false,
      { issue: '790' },
    );
    expect(runtime.start(spec)).toEqual({
      id: SESSION,
      workspaceId: WORKSPACE,
    });
    expect(calls[0]!.args).toEqual(paseoRunArgs(spec));
    // The old launch took a bare ID on stdout too, and an unreadable one as unconfirmed.
    answer = `${SESSION}\n`;
    expect(runtime.start(spec).id).toBe(SESSION);
    answer = 'Started.';
    expect(runtime.start(spec)).toEqual({ workspaceId: WORKSPACE });
  });
});

describe('a workspace opens with the arguments the factory ran', () => {
  test.each(ROLES)('%s: its local workspace and its task worktree', (role) => {
    for (const [cwd, project] of [
      ['/work/shop', 'prj_a1b2'],
      ['/work/shop app', 'prj_0000000000000000'],
    ] as const) {
      expect(
        paseoWorkspaceCreateArgs(workspaceSpec(role, cwd, project)),
      ).toEqual(legacyWorkspaceArgs(role, cwd, project));
      expect(
        paseoWorkspaceCreateArgs(
          taskWorkspaceSpec(role, '4100', cwd, NOW, project),
        ),
      ).toEqual(legacyTaskWorkspaceArgs(role, '4100', cwd, NOW, project));
      // A dry run's workspace line, as it was.
      expect(
        createPaseoRuntime(() => {
          throw new Error('a dry run runs nothing');
        }).describe({
          kind: 'workspace.create',
          spec: taskWorkspaceSpec(role, '4100', cwd, NOW, project),
        }),
      ).toBe(
        `paseo ${legacyTaskWorkspaceArgs(role, '4100', cwd, NOW, project).join(' ')}`,
      );
    }
  });

  test('a review workspace opens with the review runner’s flags', () => {
    expect(
      paseoWorkspaceCreateArgs({
        isolation: 'local',
        path: '/scratch/root/review-r1',
        project: 'prj_a1b2',
        title: 'SHOP G5 acme/shop#42',
      }),
    ).toEqual([
      'workspace',
      'create',
      '--isolation',
      'local',
      '--path',
      '/scratch/root/review-r1',
      '--project',
      'prj_a1b2',
      '--title',
      'SHOP G5 acme/shop#42',
      '--json',
    ]);
  });
});

describe('a review session starts with the arguments the review runner ran', () => {
  test.each([
    ['g5', 'reviewer'],
    ['g6', 'security'],
  ] as const)('%s', (reviewer, role) => {
    for (const project of [undefined, 'shop']) {
      if (project) vi.stubEnv('FACTORY_PROJECT_ID', project);
      for (const entry of ENTRIES) {
        const review = { id: 'r-4130-1', reviewer };
        const title = `SHOP ${reviewer.toUpperCase()} acme/shop#4130`;
        const prompt = 'Review acme/shop#4130.\n{"evidence":true}';
        expect(
          paseoRunArgs(
            reviewSessionSpec({
              review,
              role,
              entry,
              title,
              workspace: WORKSPACE,
              scratch: '/scratch/root',
              home: '/srv/factory',
              prompt,
            }),
          ),
        ).toEqual(
          legacyReviewRun(
            title,
            entry,
            WORKSPACE,
            role,
            review,
            '/scratch/root',
            '/srv/factory',
            prompt,
          ),
        );
      }
      vi.unstubAllEnvs();
    }
  });
});

describe('the onboarding session starts and is waited on as init ran it', () => {
  test('the waited start in a new local workspace, without the `--` before its prompt', () => {
    const prompt = 'Onboard the GitHub repository acme/Shop to the factory.';
    const legacy = legacyOnboardingRun(
      'acme/Shop',
      '/scratch/onboarding/checkout-1',
      prompt,
      1200,
    );
    expect(
      paseoRunArgs(
        onboardingSpec('acme/Shop', '/scratch/onboarding/checkout-1', prompt),
      ),
    ).toEqual(legacy.filter((arg) => arg !== '--'));
  });

  test('the start and the wait run as a top-level session for as long as init waited', () => {
    vi.stubEnv('PASEO_AGENT_ID', SESSION);
    const calls: Parameters<Runner>[] = [];
    const runtime = createPaseoRuntime((...call) => {
      calls.push(call);
      return { code: 0, stdout: '{}', stderr: '' };
    });
    runtime.start(onboardingSpec('acme/shop', '/scratch/c', 'Onboard it.'));
    runtime.wait(SESSION, 1200);
    expect(calls[1]![1]).toEqual(['wait', SESSION, '--timeout', '1200']);
    for (const [command, , options] of calls) {
      expect(command).toBe('paseo');
      expect(options?.timeoutMs).toBe((1200 + 30) * 1000);
      expect(options?.env?.PASEO_AGENT_ID).toBeUndefined();
    }
    expect(paseoWaitArgs(SESSION, 1200)).toEqual([
      'wait',
      SESSION,
      '--timeout',
      '1200',
    ]);
  });
});

describe('messages and archives run the arguments the factory ran', () => {
  test('a send with no behavior (the recycle job’s wakes) and with each behavior', () => {
    expect(paseoSendArgs(SESSION, 'Wake up.')).toEqual([
      'send',
      SESSION,
      'Wake up.',
      '--no-wait',
    ]);
    for (const behavior of ['queue', 'steer', 'interrupt'] as const)
      expect(paseoSendArgs(SESSION, 'WATCH: x', behavior)).toEqual([
        'send',
        SESSION,
        'WATCH: x',
        '--behavior',
        behavior,
        '--no-wait',
      ]);
  });

  test('a resume is the limit-resume job’s queued send', () => {
    const calls: string[][] = [];
    createPaseoRuntime((_command, args) => {
      calls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    }).resume(SESSION, 'Your usage limit has reset: continue.');
    expect(calls).toEqual([
      [
        'send',
        SESSION,
        'Your usage limit has reset: continue.',
        '--behavior',
        'queue',
        '--no-wait',
      ],
    ]);
  });

  test('a session archive, forced or not, and a workspace archive', () => {
    expect(paseoArchiveArgs(SESSION)).toEqual(['archive', SESSION]);
    expect(paseoArchiveArgs(SESSION, { force: true })).toEqual([
      'archive',
      SESSION,
      '--force',
    ]);
    expect(paseoWorkspaceArchiveArgs(WORKSPACE)).toEqual([
      'workspace',
      'archive',
      WORKSPACE,
    ]);
  });
});
