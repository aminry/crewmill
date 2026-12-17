// A task's wave comes from the project file's planId.taskWave pattern (capture
// group 1), not from a pattern fixed in the factory: a project whose task ids
// have another shape gets its waves too, and a project with no pattern gets
// none.
import { beforeEach, expect, test, vi } from 'vitest';
import { collect } from '../collect.ts';
import { plan } from '../collectors/plan.ts';
import { factoryPaths, type Paths } from '../log.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const project = vi.hoisted(() => ({
  taskWave: null as RegExp | null,
  wave: /^r\d$/,
  exact: /^r\d\.[A-Z]+-\d+$/,
}));

vi.mock('../project.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../project.ts')>();
  return {
    ...original,
    PLAN_ID: {
      ...original.PLAN_ID,
      get wave() {
        return project.wave;
      },
      get exact() {
        return project.exact;
      },
      get taskWave() {
        return project.taskWave;
      },
    },
  };
});

vi.mock('../project-input.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../project-input.ts')>();
  const task = (id: string) => ({
    id,
    title: `Task ${id}`,
    acceptance: [{ id: `${id}.AC1`, text: 'It works' }],
  });
  return {
    ...original,
    readPlans: () => [
      {
        milestones: [
          {
            code: 'r1',
            title: 'Billing',
            epics: [
              { key: 'PAY', title: 'Payments', tasks: [task('r1.PAY-12')] },
            ],
          },
        ],
      },
    ],
  };
});

// An empty history of the base branch: nothing has landed.
const history: Runner = (command, args) =>
  command === 'git' && args[0] === 'log'
    ? { code: 0, stdout: '', stderr: '' }
    : { code: 1, stdout: '', stderr: 'no tool in tests' };

let paths: Paths;
beforeEach(() => {
  paths = factoryPaths({ FACTORY_HOME: testTempDir('shop-plan-wave-') });
  project.wave = /^r\d$/;
  project.taskWave = null;
});

const pass = () => {
  const [report] = collect([plan], {
    paths,
    run: history,
    env: {},
    now: () => new Date('2026-12-01T14:00:00Z'),
  });
  expect(report).toMatchObject({ name: 'plan', ok: true });
  return report!;
};
const subjects = () => current(paths).subjects;
const waveOfTask = () => {
  pass();
  return subjects()['task:r1.PAY-12']?.fields.wave;
};

test('a task id of another shape gets the wave its project pattern captures', () => {
  project.taskWave = /^(r\d)\./;
  expect(waveOfTask()).toBe('r1');
  expect(subjects()['wave:r1']).toMatchObject({
    title: 'Wave r1: Billing',
    fields: { tasks_total: 1 },
  });
});

test('a project with no task wave pattern gets no wave on its tasks', () => {
  expect(waveOfTask()).toBeUndefined();
  expect(pass().events).toBe(0);
});

test('this factory pattern does not wave a task id of another shape', () => {
  project.taskWave = /^(0|2[a-z])-/;
  expect(waveOfTask()).toBeUndefined();
});

test('a wave the pattern no longer gives is cleared once, not rewritten on every pass', () => {
  project.taskWave = /^(r\d)\./;
  expect(waveOfTask()).toBe('r1');
  project.taskWave = null;
  expect(pass().events).toBeGreaterThan(0);
  expect(subjects()['task:r1.PAY-12']!.fields.wave).toBeUndefined();
  expect(pass().events).toBe(0);
  expect(pass().events).toBe(0);
});
