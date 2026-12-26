// The task block of a goal's design plan (goal/plan.ts, goal/tasks.schema.json)
// and the CI check that runs it (goal/check-plan.ts).
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { checkPlanFiles } from '../goal/check-plan.ts';
import {
  checkPlan,
  estimateLine,
  estimatePlan,
  isPlanPath,
  MAX_PLAN,
} from '../goal/plan.ts';
import schema from '../goal/tasks.schema.json' with { type: 'json' };

const require = createRequire(import.meta.url);

const PROSE = ['# A plan', '', 'Why and how.', '', '## Tasks', ''];
const TASKS = [
  'version: 1',
  'tasks:',
  '  - key: read-model',
  '    title: Read the settings through one module',
  '    role: backend',
  '    size: M',
  '    acceptance:',
  '      - Every settings read goes through the module.',
  '  - key: page',
  '    title: Show the settings on one page',
  '    role: frontend',
  '    size: S',
  '    depends: [read-model]',
  '    acceptance:',
  '      - The page lists every setting.',
];
/** A plan whose task block's YAML starts on line 8 (`version: 1`). */
const plan = (yaml: readonly string[] = TASKS, fence = '```crewmill-tasks') =>
  [...PROSE, fence, ...yaml, '```', ''].join('\n');
/** The plan line of a YAML line index. */
const line = (index: number) => PROSE.length + 2 + index;
const replace = (at: number, ...lines: string[]) => [
  ...TASKS.slice(0, at),
  ...lines,
  ...TASKS.slice(at + 1),
];

describe('the task block', () => {
  test('a valid block gives its tasks with the line each starts on', () => {
    const result = checkPlan(plan(), { roles: ['backend', 'frontend'] });
    expect(result.errors).toEqual([]);
    expect(result.block).toEqual({ start: 7, end: 23 });
    expect(result.tasks).toEqual([
      {
        key: 'read-model',
        title: 'Read the settings through one module',
        role: 'backend',
        acceptance: ['Every settings read goes through the module.'],
        depends: [],
        size: 'M',
        line: line(2),
      },
      {
        key: 'page',
        title: 'Show the settings on one page',
        role: 'frontend',
        acceptance: ['The page lists every setting.'],
        depends: ['read-model'],
        size: 'S',
        line: line(8),
      },
    ]);
  });

  test('the schema compiles strictly and names the fields the checker reads', () => {
    const { default: Ajv2020 } =
      require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    expect(() => new Ajv2020({ strict: true }).compile(schema)).not.toThrow();
    expect(Object.keys(schema.$defs.task.properties)).toEqual([
      'key',
      'title',
      'role',
      'acceptance',
      'depends',
      'size',
    ]);
    expect(schema.$defs.task.required).toEqual([
      'key',
      'title',
      'role',
      'acceptance',
      'size',
    ]);
  });

  test.each([
    [
      'a size outside S, M, L',
      replace(5, '    size: XL'),
      5,
      'tasks[0].size must be one of S, M, L',
    ],
    [
      'an unknown field',
      replace(5, '    size: M', '    owner: someone'),
      6,
      'tasks[0] has an unknown field owner (the fields are key, title, role, acceptance, depends, size)',
    ],
    [
      'a missing field, on the line its task starts',
      [...TASKS.slice(0, 5), ...TASKS.slice(6)],
      2,
      'tasks[0] needs size',
    ],
    [
      'a key that is not a lowercase key',
      replace(2, '  - key: Read_Model'),
      2,
      'tasks[0].key must be a lowercase key: a letter, then letters, digits or hyphens, at most 40',
    ],
    [
      'an empty acceptance list',
      [...TASKS.slice(0, 6), '    acceptance: []', ...TASKS.slice(8)],
      6,
      'tasks[0].acceptance needs at least 1',
    ],
    [
      'a blank acceptance line',
      replace(7, "      - '  '"),
      7,
      'tasks[0].acceptance[0] must be one line with text on it',
    ],
    [
      'a version other than 1',
      replace(0, 'version: 2'),
      0,
      'version must be 1',
    ],
    [
      'an unknown dependency',
      replace(12, '    depends: [read-modle]'),
      12,
      'tasks[1].depends names read-modle, which no task of the block has',
    ],
    [
      'a task that depends on itself',
      replace(12, '    depends: [page]'),
      12,
      'tasks[1].depends names the task itself',
    ],
    [
      'a role the project has no builder seat for',
      replace(10, '    role: design'),
      10,
      'tasks[1].role design is not a builder role of the project (backend, frontend)',
    ],
    [
      'a key used twice, on the second',
      replace(8, '  - key: read-model'),
      8,
      'tasks[1].key read-model is the key of the task on line 10 too',
    ],
    [
      'a YAML syntax error',
      replace(3, '    title: a: b'),
      3,
      'the block is not valid YAML: ',
    ],
  ])('%s fails with its line', (_, yaml, index, message) => {
    const result = checkPlan(plan(yaml), { roles: ['backend', 'frontend'] });
    expect(result.tasks).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
    const found = result.errors.find((error) =>
      error.message.startsWith(message),
    );
    expect(found, JSON.stringify(result.errors)).toBeDefined();
    expect(found!.line).toBe(line(index));
    // The line named is the line of the plan file that holds the error.
    if (!message.startsWith('tasks[0] needs'))
      expect(plan(yaml).split('\n')[found!.line - 1]).toBe(yaml[index]);
  });

  test('a dependency cycle is named once, with its tasks', () => {
    const yaml = [
      ...replace(12, '    depends: [read-model]'),
      '  - key: third',
      '    title: A third task',
      '    role: backend',
      '    size: S',
      '    depends: [page]',
      '    acceptance: [It is done.]',
    ];
    yaml[5] = '    size: M\n    depends: [third]';
    const result = checkPlan(plan(yaml.join('\n').split('\n')));
    expect(result.errors).toEqual([
      {
        line: line(2),
        message:
          'the dependencies form a cycle: read-model -> third -> page -> read-model',
      },
    ]);
  });

  test('every error of the block comes in one run, sorted by line', () => {
    const yaml = [
      ...replace(5, '    size: XL'),
      ...replace(10, '    role: design').slice(8, 10),
    ];
    const result = checkPlan(
      plan([
        ...yaml.slice(0, 8),
        '  - key: page',
        '    title: Show the settings',
        '    role: design',
        '    size: S',
        '    depends: [nothing]',
        '    acceptance: [It is shown.]',
      ]),
      { roles: ['backend'] },
    );
    expect(result.errors.map((error) => [error.line, error.message])).toEqual([
      [line(5), 'tasks[0].size must be one of S, M, L'],
      [
        line(10),
        'tasks[1].role design is not a builder role of the project (backend)',
      ],
      [
        line(12),
        'tasks[1].depends names nothing, which no task of the block has',
      ],
    ]);
  });

  test('what the plan quotes in a message cannot reach a terminal as a control character', () => {
    const result = checkPlan(
      plan([
        ...TASKS.slice(0, 6),
        '    "own\\e[2Jer": x',
        ...TASKS.slice(6, 12),
        '    depends: ["read-model\\nfake: line"]',
        ...TASKS.slice(13),
      ]),
    );
    const messages = result.errors.map((error) => error.message);
    expect(messages).toContain(
      'tasks[0] has an unknown field own\\u001b[2Jer (the fields are key, title, role, acceptance, depends, size)',
    );
    expect(messages).toContain(
      'tasks[1].depends names read-model\\u000afake: line, which no task of the block has',
    );
    for (const message of messages)
      // eslint-disable-next-line no-control-regex
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  test('a title or acceptance line with a control character fails', () => {
    const result = checkPlan(
      plan(replace(3, '    title: "Ring \\a the bell"')),
    );
    expect(result.errors).toEqual([
      {
        line: line(3),
        message: 'tasks[0].title must be one line with text on it',
      },
    ]);
  });

  test('a plan over the size limit is not read', () => {
    const result = checkPlan(`${plan()}${' '.repeat(MAX_PLAN)}`);
    expect(result).toEqual({
      block: null,
      tasks: [],
      errors: [
        {
          line: 1,
          message: `the plan has ${plan().length + MAX_PLAN} characters; a plan holds at most ${MAX_PLAN}`,
        },
      ],
      oversized: true,
    });
  });

  test('roles are not checked when none are given (the factory CI)', () => {
    expect(checkPlan(plan(replace(10, '    role: design'))).errors).toEqual([]);
  });

  test('a plan with no block, two blocks or an unclosed one fails', () => {
    expect(checkPlan('# A plan\n\nNo tasks yet.\n')).toEqual({
      block: null,
      tasks: [],
      errors: [
        {
          line: 1,
          message:
            'the plan has no task block: end it with a ```crewmill-tasks fence holding the tasks as YAML',
        },
      ],
    });
    const twice = `${plan()}\n\`\`\`crewmill-tasks\nversion: 1\n\`\`\`\n`;
    expect(checkPlan(twice).errors).toEqual([
      {
        line: 25,
        message:
          'a second crewmill-tasks block: a plan has one, at its end (the first is on line 7)',
      },
    ]);
    const open = plan().replace(/```\n$/, '');
    expect(checkPlan(open).errors).toContainEqual({
      line: 7,
      message: 'the crewmill-tasks block is not closed',
    });
  });

  test('a block shown inside another fence is an example, not the plan', () => {
    const example = [
      '# A plan',
      '',
      '````markdown',
      '```crewmill-tasks',
      'version: 2',
      '```',
      '````',
      '',
    ].join('\n');
    expect(checkPlan(example).block).toBeNull();
    const both = `${example}${plan()}`;
    const result = checkPlan(both);
    expect(result.errors).toEqual([]);
    expect(result.block?.start).toBe(7 + PROSE.length + 1);
  });

  test('an indented fence, a tilde fence and CRLF line endings read the same', () => {
    const indented = [
      ...PROSE,
      '  ```crewmill-tasks',
      ...TASKS.map((one) => `  ${one}`),
      '  ```',
    ].join('\n');
    expect(checkPlan(indented).tasks).toHaveLength(2);
    expect(
      checkPlan(plan(TASKS, '~~~crewmill-tasks').replace(/```\n$/, '~~~\n'))
        .tasks,
    ).toHaveLength(2);
    const crlf = checkPlan(
      plan(replace(5, '    size: XL')).replace(/\n/g, '\r\n'),
    );
    expect(crlf.errors[0]).toEqual({
      line: line(5),
      message: 'tasks[0].size must be one of S, M, L',
    });
  });

  test('a plan path is a Markdown file directly in docs/plans/', () => {
    expect(isPlanPath('docs/plans/settings-page.md')).toBe(true);
    expect(isPlanPath('docs/plans/sub/settings.md')).toBe(false);
    expect(isPlanPath('docs/plans/settings.txt')).toBe(false);
    expect(isPlanPath('docs/plans/../secrets.md')).toBe(false);
    expect(isPlanPath('other/plans/settings.md')).toBe(false);
  });
});

describe('the estimated cost', () => {
  test('is the task count times the median finished task', () => {
    const estimate = estimatePlan(7, { median: 6.5, count: 20 });
    expect(estimate.dollars).toBe(45.5);
    expect(estimateLine(estimate, 5)).toBe(
      '7 tasks, estimated $45.50 (7 x median $6.50 over 20 tasks)',
    );
  });

  test('is unknown under the sample count, and says how many it needs', () => {
    const estimate = estimatePlan(1, null);
    expect(estimate.dollars).toBeNull();
    expect(estimateLine(estimate, 5)).toBe(
      '1 task, cost unknown until 5 finished tasks have a known cost',
    );
  });

  test('fits a commit status description at the block limit', () => {
    expect(
      `goal #9999999: ${estimateLine(estimatePlan(50, { median: 12345.67, count: 100 }), 5)}`
        .length,
    ).toBeLessThanOrEqual(140);
  });
});

describe('check-plan.ts, the CI check', () => {
  const files = () => {
    const dir = testTempDir('goal-plan-');
    const good = join(dir, 'good.md');
    const bad = join(dir, 'bad.md');
    const none = join(dir, 'none.md');
    writeFileSync(good, plan());
    writeFileSync(bad, plan(replace(5, '    size: XL')));
    writeFileSync(none, '# Written before goal mode\n');
    return { good, bad, none };
  };

  test('prints file:line errors and GitHub annotations, and fails', () => {
    const { good, bad } = files();
    const out: string[] = [];
    expect(checkPlanFiles([good, bad], (one) => out.push(one), true)).toBe(1);
    expect(out).toEqual([
      `${good}: 2 tasks, valid`,
      `${bad}:${line(5)}: tasks[0].size must be one of S, M, L`,
      `::error file=${bad},line=${line(5)}::tasks[0].size must be one of S, M, L`,
    ]);
  });

  test('--if-present passes a plan with no block, and only then', () => {
    const { good, none } = files();
    const out: string[] = [];
    expect(
      checkPlanFiles(
        ['--if-present', good, none],
        (one) => out.push(one),
        false,
      ),
    ).toBe(0);
    expect(out).toEqual([
      `${good}: 2 tasks, valid`,
      '1 plan with no crewmill-tasks block skipped',
    ]);
    expect(checkPlanFiles([none], () => {}, false)).toBe(1);
  });

  test('--if-present fails an oversized plan, which may hold a block', () => {
    const { good } = files();
    const big = join(testTempDir('goal-plan-big-'), 'big.md');
    writeFileSync(big, `# No block shown\n${' '.repeat(MAX_PLAN)}`);
    const out: string[] = [];
    expect(
      checkPlanFiles(
        ['--if-present', good, big],
        (one) => out.push(one),
        false,
      ),
    ).toBe(1);
    expect(out).toEqual([
      `${good}: 2 tasks, valid`,
      `${big}:1: the plan has ${MAX_PLAN + 17} characters; a plan holds at most ${MAX_PLAN}`,
    ]);
  });

  test('--roles checks each role', () => {
    const { good } = files();
    const out: string[] = [];
    expect(
      checkPlanFiles(
        ['--roles', 'backend', good],
        (one) => out.push(one),
        false,
      ),
    ).toBe(1);
    expect(out).toEqual([
      `${good}:${line(10)}: tasks[1].role frontend is not a builder role of the project (backend)`,
    ]);
  });

  test('an unknown option or no file is a usage error', () => {
    expect(checkPlanFiles(['--strict', 'x.md'], () => {}, false)).toBe(2);
    expect(checkPlanFiles([], () => {}, false)).toBe(2);
  });
});
