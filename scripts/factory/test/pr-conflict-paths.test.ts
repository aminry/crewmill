import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { draftConflictPaths } from '../pr-conflict-paths.ts';
import { PRODUCT } from '../project.ts';
import { realRunner, type Runner } from '../runner.ts';

test('reads real conflict paths from the observed Git commits and omits unsafe names', () => {
  const root = testTempDir('pr-conflict-paths-');
  const source = join(root, 'source');
  const scratch = join(root, 'scratch');
  const cachedProduct = join(root, 'product');
  mkdirSync(source);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) => {
    const result = realRunner(
      'git',
      [
        '-C',
        source,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        ...args,
      ],
      { env },
    );
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git('init', '--quiet', '--template=', '-b', PRODUCT.base);
  const files = ['budgets/bundle.json', 'scripts/visual/run.sh', 'unsafe\n'];
  for (const file of files.slice(0, 2)) {
    mkdirSync(join(source, file, '..'), { recursive: true });
  }
  const commit = (contents: string) => {
    for (const file of files) writeFileSync(join(source, file), contents);
    git('add', '--all');
    git('commit', '-m', contents);
    return git('rev-parse', 'HEAD');
  };
  const common = commit('original');
  git('clone', '--quiet', '--no-local', source, cachedProduct);
  const base = commit('base');
  git('switch', '--detach', common);
  const head = commit('draft');
  const pull = 4136;
  git('update-ref', `refs/pull/${pull}/head`, head);
  const negotiationTips: string[] = [];
  const run: Runner = (command, args, options) => {
    const url = args.indexOf(`https://github.com/${PRODUCT.repo}.git`);
    const local = [...args];
    if (url !== -1) {
      const tipFlag = args.indexOf('--negotiation-tip');
      expect(tipFlag).toBeGreaterThan(0);
      negotiationTips.push(args[tipFlag + 1]!);
      local[url] = `file://${source}`;
    }
    return realRunner(command, local, options);
  };

  expect(
    draftConflictPaths(run, pull, base, head, scratch, cachedProduct),
  ).toEqual(files.slice(0, 2));
  expect(
    draftConflictPaths(run, pull, common, head, scratch, cachedProduct),
  ).toEqual([]);
  expect(negotiationTips).toEqual([common, common]);
});
