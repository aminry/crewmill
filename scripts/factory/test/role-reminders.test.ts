import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import * as reminders from '../role-reminders.ts';
import * as project from '../project.ts';
import { sessionSpec } from '../recycle.ts';
import { paseoRunArgs } from '../runtime/index.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const { protectedIndex, readReminders, reminderBlock } = reminders;

// Exercise the factory's own repository with the example project's area path.
vi.mock('../project-file.ts', async (load) => {
  const actual = await load<typeof import('../project-file.ts')>();
  return {
    ...actual,
    loadProjectSnapshot(
      ...args: Parameters<typeof actual.loadProjectSnapshot>
    ) {
      const snapshot = actual.loadProjectSnapshot(...args);
      snapshot.config.factory.repo = snapshot.config.product.repo;
      snapshot.config.review.scriptReadMarkdown.push(
        snapshot.config.task.areas,
      );
      return snapshot;
    },
  };
});

const now = new Date('2027-01-01T23:59:59Z');
const header = '## Reviewed role reminders';
const original = 'Check the rename source when selecting gates.';
const corrected = 'Check both sides of each rename before selecting gates.';
const index = (text: string) =>
  [header, '- backend 2027-01-01 ' + text, '## More'].join('\n');

test('the factory assigns exact-head approval of its configured area index to G6', () => {
  const guard = project.FACTORY.reviewers.find(
    (reviewer) => reviewer.name === project.G6_NAME,
  );
  expect(guard?.exactHeadPath).toBe(project.TASK_PROJECT.areas);
});

test('the configured area index needs the script-read floor and G6', () => {
  const { review, task } = project.PROJECT_CONFIG;
  const enabled = { ...review, scriptReadMarkdown: [task.areas] };
  expect(protectedIndex({ task, review: enabled })).toBe(task.areas);
  expect(
    protectedIndex({ task, review: { ...enabled, scriptReadMarkdown: [] } }),
  ).toBeUndefined();
  const policy = { default: ['g5'], classes: [], maxRounds: null };
  expect(
    protectedIndex({ task, review: { ...enabled, policy } }),
  ).toBeUndefined();
  expect(
    protectedIndex({
      task,
      review: {
        ...enabled,
        policy: { ...policy, default: ['g6'], carryPaths: [task.areas] },
      },
    }),
  ).toBeUndefined();
});

test('the UTC review day is inclusive and only original plain sentences qualify', () => {
  const unsafe = [
    'See https://example.org.',
    'Use **bold**.',
    'Use \u202elabels.',
    'One. Two.',
    'Use @mentions.',
    'Read [this].',
    'Hide\ttext.',
  ];
  const notes = [
    header,
    '- lead 2027-01-01 Other role.',
    '- backend 2027-02-29 Invalid date.',
    ...unsafe.map((text) => '- backend 2027-01-01 ' + text),
    '- backend 2027-01-01 ' + original,
    '## Next',
    '- backend 2027-01-01 Outside.',
  ].join('\n');
  expect(reminderBlock(notes, 'backend', now).split('\n').slice(1)).toEqual([
    '- ' + original,
  ]);
  expect(reminderBlock(notes, 'backend', new Date('2027-01-02Z'))).toBe('');
});

test('counts the heading and whole UTF-8 lines, in index order', () => {
  const many = [
    header,
    ...[1, 2, 3, 4, 5, 6].map((n) => '- backend 2027-01-01 Check ' + n + '.'),
  ].join('\n');
  const block = reminderBlock(many, 'backend', now);
  expect(block.split('\n').slice(1)).toEqual([
    '- Check 1.',
    '- Check 2.',
    '- Check 3.',
    '- Check 4.',
  ]);
  const room = 1024 - Buffer.byteLength(block.split('\n')[0]! + '\n- .');
  const full = 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  expect(
    Buffer.byteLength(reminderBlock(index(full + '.'), 'backend', now)),
  ).toBe(1024);
  expect(reminderBlock(index(full + 'x.'), 'backend', now)).toBe('');
});

test('only a new start or handover reads the landed revision in the registered checkout', () => {
  const root = testTempDir('reminder-');
  const checkout = projectFixture(join(root, 'registered'));
  const sibling = projectFixture(join(root, 'sibling'));
  const path = project.TASK_PROJECT.areas;
  const file = join(checkout, path);
  const land = (dir: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    fixtureGit(dir, 'add', '--', path);
    fixtureGit(dir, 'commit', '-qm', 'Update the reviewed index');
    return fixtureGit(dir, 'rev-parse', 'HEAD');
  };
  const before = fixtureGit(checkout, 'rev-parse', 'HEAD');
  const proposed = land(checkout, index(original));
  expect(readReminders(checkout, 'HEAD', path, 'backend', now)).toBe('');
  expect(readReminders(checkout, before, path, 'backend', now)).toBe('');
  const foreign = land(sibling, index('Use other advice.'));
  expect(readReminders(checkout, foreign, path, 'backend', now)).toBe('');
  writeFileSync(file, index('Read the workspace.'));
  let base = proposed;
  const read = () => readReminders(checkout, base, path, 'backend', now);
  expect(read()).toContain(original);
  const pinned = vi
    .spyOn(reminders, 'readReminders')
    .mockImplementation((_dir, _sha, registered, target) =>
      readReminders(checkout, base, registered, target, now),
    );
  try {
    const start = (provider: 'claude' | 'codex', limited = false) =>
      sessionSpec(
        'backend-a',
        root,
        'Builder',
        undefined,
        'wks_0a1b',
        undefined,
        { provider, model: 'test', thinking: 'high', mode: 'auto' },
        limited,
        false,
        { issue: '42' },
      );
    const running = start('claude');
    expect(paseoRunArgs(running).at(-1)).toBe(running.prompt);
    expect(start('codex').prompt).toBe(running.prompt);
    expect(running.prompt).toContain(original);
    expect(pinned).toHaveBeenCalledWith(
      expect.any(String),
      project.PRODUCT_CONFIG_COMMIT,
      path,
      'backend',
      expect.any(Date),
    );
    expect(project.withRoleReminders('Start', 'frontend-a')).toBe('Start');
    base = land(checkout, index(corrected));
    expect(running.prompt).not.toContain(corrected);
    expect(start('claude', true).prompt).toContain(corrected);
    expect(start('codex').prompt).toContain(corrected);
    expect(start('claude').prompt).not.toContain(original);
    base = land(checkout, '# Area notes');
    expect(start('claude').prompt).not.toContain(corrected);
    expect(read()).toBe('');
    base = land(
      checkout,
      index('Preserve whole rows.') + 'x'.repeat(256 * 1024),
    );
    expect(read()).toBe('');
    base = land(checkout, index('Read the regular file.'));
    expect(read()).toContain('Read the regular file.');
    unlinkSync(file);
    symlinkSync(join(sibling, path), file);
    fixtureGit(checkout, 'add', '--', path);
    fixtureGit(checkout, 'commit', '-qm', 'Replace index by link');
    base = fixtureGit(checkout, 'rev-parse', 'HEAD');
    expect(read()).toBe('');
  } finally {
    pinned.mockRestore();
  }
});
