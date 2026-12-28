import { test, expect } from 'vitest';
import { columns } from '../ui/goals.tsx';

test('the graph and list put prerequisites first and preserve pending tasks', () => {
  const task = {
    role: 'backend',
    size: 'S' as const,
    acceptance: ['Ready'],
    title: 'Task',
  };
  const tasks = [
    { ...task, key: 'join', depends: ['left', 'right'] },
    { ...task, key: 'left', depends: ['root'] },
    { ...task, key: 'root', depends: [] },
    { ...task, key: 'right', depends: ['root'] },
  ];
  expect(columns(tasks).map((layer) => layer.map((node) => node.key))).toEqual([
    ['root'],
    ['left', 'right'],
    ['join'],
  ]);
  expect(columns([{ ...tasks[0]!, depends: ['missing'] }]).flat()).toHaveLength(
    1,
  );
});
