import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, expect } from 'vitest';
import { parse } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { captureArgs, extractUi, readCapture } from '../capture.ts';

test('a hostile head can change the UI alone and cannot link outside it', () => {
  const root = testTempDir('capture-');
  const repo = join(root, 'repo');
  const ui = join(repo, 'scripts/factory/dashboard/ui');
  mkdirSync(ui, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  function commit(label: string) {
    git('add', '.');
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.org',
      'commit',
      '-qm',
      label,
    );
    return git('rev-parse', 'HEAD');
  }
  const harness = join(repo, 'scripts/capture.ts');
  const page = join(ui, 'main.tsx');
  writeFileSync(page, 'before');
  writeFileSync(harness, 'trusted');
  const base = commit('base');
  writeFileSync(page, 'after');
  writeFileSync(harness, 'throw new Error()');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"install":"exit 1"}}');
  const head = commit('head');
  for (const [sha, expected] of [
    [head, 'after'],
    [base, 'before'],
  ] as const) {
    const source = join(root, expected);
    extractUi(repo, sha, source);
    expect(readFileSync(join(source, 'main.tsx'), 'utf8')).toBe(expected);
    expect(existsSync(join(source, 'scripts'))).toBe(false);
    expect(existsSync(join(source, 'package.json'))).toBe(false);
    const args = captureArgs(source);
    expect(args).toContain('--network=none');
    expect(args).toContain('--read-only');
    expect(args.filter((arg) => arg.startsWith('type='))).toEqual([
      'type=bind,source=' +
        source +
        ',target=/app/scripts/factory/dashboard/ui,readonly',
    ]);
    expect(args).not.toContain('--env');
    expect(args).not.toContain('-e');
  }
  symlinkSync('../src', join(ui, 'escape'));
  expect(() => extractUi(repo, commit('link'), join(root, 'unsafe'))).toThrow(
    'Unsafe UI entry',
  );
});

test('both jobs use hosted runners with only read permissions and an immutable harness', () => {
  const workflow = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/capture.yml'),
      'utf8',
    ),
  );
  expect(workflow.permissions).toEqual({
    contents: 'read',
    'pull-requests': 'read',
  });
  expect(workflow.jobs.resolve.if).toContain('github.ref_protected');
  const job = workflow.jobs.capture;
  expect(job.needs).toBe('resolve');
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job.strategy).toEqual({
    'fail-fast': false,
    matrix: { side: ['base', 'head'] },
  });
  expect(job.steps[0].with).toEqual({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  });
  expect(JSON.stringify(job)).not.toMatch(
    /secrets|github.token|actions\/cache/i,
  );
});

test('a failed assertion retains its image and cannot inject a pass or a log command', () => {
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000005a000000384',
    'hex',
  );
  const stdout = Buffer.from(
    JSON.stringify({
      visible: false,
      png: png.toString('base64'),
      status: '::notice::pass',
      exit: 0,
    }),
  );
  expect(readCapture(stdout)).toEqual({
    png,
    status: 'Inbox ask missing',
    exit: 1,
  });
  expect(() =>
    readCapture(Buffer.from('{"visible":true,"png":"bad"}')),
  ).toThrow();
});
