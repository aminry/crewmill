import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// update.sh moves the app only to a commit whose Factory CI passed, and the
// product to its main. Real repositories; only gh is a stand-in.
vi.setConfig({ testTimeout: 30_000 });

const script = fileURLToPath(new URL('../update.sh', import.meta.url));
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const env = {
  PATH: process.env.PATH!,
  HOME: process.env.HOME!,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

/** A factory home whose two checkouts are one commit behind their origins. */
function setup(answer: string, installAnswer?: string) {
  const home = realpathSync(testTempDir('shop-update-'));
  scratch.push(home);
  const repository = (name: string) => {
    const origin = join(home, `${name}.git`);
    const work = join(home, `${name}-work`);
    git(home, 'init', '-q', '--bare', '--initial-branch=main', origin);
    git(home, 'clone', '-q', origin, work);
    const commit = (text: string) => {
      writeFileSync(join(work, 'file'), `${text}\n`);
      if (name === 'app' && text === 'new') {
        const scripts = join(work, 'scripts/factory');
        mkdirSync(scripts, { recursive: true });
        for (const file of [
          'project-cli.ts',
          'project-bootstrap.ts',
          'legacy-installation.ts',
          'installation.ts',
          'project-env.sh',
        ]) {
          cpSync(
            fileURLToPath(new URL(`../${file}`, import.meta.url)),
            join(scripts, file),
          );
        }
        writeFileSync(
          join(work, 'package.json'),
          '{"type":"module","dependencies":{}}\n',
        );
      }
      if (name === 'app' && installAnswer && text === 'new')
        writeFileSync(join(work, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      git(work, 'add', '--all');
      git(work, 'commit', '-qm', text);
      git(work, 'push', '-q', 'origin', 'HEAD:main');
      return git(work, 'rev-parse', 'HEAD');
    };
    const old = commit('old');
    const checkout = join(home, name);
    git(home, 'clone', '-q', origin, checkout);
    return {
      checkout,
      old,
      next: commit('new'),
      head: () => git(checkout, 'rev-parse', 'HEAD'),
    };
  };
  const app = repository('app');
  const product = repository('product');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s | %s\\n' "$(pwd -P)" "$*" >> "${join(home, 'asked')}"\n${answer}\n`,
  );
  if (installAnswer)
    standIn(join(bin, 'pnpm'), '#!/bin/sh\n' + installAnswer + '\n');
  const run = () =>
    spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { ...env, PATH: `${bin}:${env.PATH}`, FACTORY_HOME: home },
    });
  const asked = () =>
    existsSync(join(home, 'asked'))
      ? readFileSync(join(home, 'asked'), 'utf8')
      : '';
  const factory = (verb: 'status' | 'watch') =>
    execFileSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        fileURLToPath(new URL('../factory.ts', import.meta.url)),
        verb,
      ],
      {
        env: {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
        },
        encoding: 'utf8',
      },
    );
  return { app, product, run, asked, factory, home };
}

describe('update.sh', () => {
  test('moves both checkouts when the CI run of the new commit passed', () => {
    const { app, product, run, asked } = setup('echo success');
    const result = run();
    expect([result.status, result.stderr, result.stdout]).toEqual([0, '', '']);
    expect(app.head()).toBe(app.next);
    expect(product.head()).toBe(product.next);
    // Asked from the app, whose repository gh then names, about that commit's
    // push run on main.
    expect(asked()).toContain(`${app.checkout} | api `);
    expect(asked()).toContain(
      `actions/workflows/ci.yml/runs?head_sha=${app.next}&branch=main&event=push`,
    );
  });

  test('a new release keeps the stored origin, not what a rewrite rule shows', () => {
    const { app, run } = setup('echo success');
    const stored = 'alias:app';
    const rule = `url.${git(app.checkout, 'remote', 'get-url', 'origin')}.insteadOf`;
    git(app.checkout, 'config', rule, stored);
    git(app.checkout, 'remote', 'set-url', 'origin', stored);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(app.head()).toBe(app.next);
    expect(git(app.checkout, 'config', '--get', 'remote.origin.url')).toBe(
      stored,
    );
  });

  test.each([
    ['a failed run', 'echo failure', 'failure'],
    ['no finished run', 'true', 'not finished'],
    ['an answer it cannot read', 'echo broken; exit 1', 'unreadable'],
  ])('holds the app back on %s, and still moves the product', (...row) => {
    const [, answer, word] = row;
    const { app, product, run } = setup(answer);
    // Edits and leftovers go all the same: the app runs exactly a commit.
    writeFileSync(join(app.checkout, 'file'), 'edited\n');
    writeFileSync(join(app.checkout, 'left'), 'left\n');
    const result = run();
    expect(result.status).toBe(0);
    expect(app.head()).toBe(app.old);
    expect(readFileSync(join(app.checkout, 'file'), 'utf8')).toBe('old\n');
    expect(existsSync(join(app.checkout, 'left'))).toBe(false);
    expect(product.head()).toBe(product.next);
    expect(result.stdout).toContain(
      `CI of ${app.next.slice(0, 9)} on main is ${word}`,
    );
  });

  // One behaviour per case, and at most three update.sh or factory runs in it:
  // as one scenario these were fourteen such runs in a row, and their sum passed
  // the time limit on a busy Mac (product #4852).
  describe('a release that failed CI', () => {
    function blockedRelease() {
      const fixture = setup('cat "$FACTORY_HOME/conclusion"');
      const { app, home, run } = fixture;
      const block = join(home, 'app-ci-block');
      return {
        ...fixture,
        block,
        /** What update.sh records for it. */
        record: `${app.old} ${app.next} failure\n`,
        /** One update.sh run, with this answer to its CI query. */
        update(answer: string) {
          writeFileSync(join(home, 'conclusion'), answer);
          expect(run().status).toBe(0);
        },
      };
    }

    test.each([
      [
        'status',
        (old: string, next: string) =>
          `Factory app stays at ${old.slice(0, 9)}: CI of ${next.slice(0, 9)} on main is failure`,
      ],
      [
        'watch',
        (old: string, next: string) =>
          `INCIDENT factory-release-ci factory:${next} failure-from-${old.slice(0, 9)} 0`,
      ],
    ] as const)(
      'is reported by factory %s from the existing CI query',
      (verb, line) => {
        const { app, asked, block, record, factory, update } = blockedRelease();
        update('failure\n');
        expect(app.head()).toBe(app.old);
        expect(readFileSync(block, 'utf8')).toBe(record);
        const query = asked();
        expect(factory(verb)).toContain(line(app.old, app.next));
        expect(asked()).toBe(query);
      },
    );

    // The next three start from the block the case above shows update.sh
    // records.
    test('is no longer blocked by an answer with more than a conclusion', () => {
      const { app, block, record, factory, update } = blockedRelease();
      writeFileSync(block, record);
      update('failure\nINCIDENT fake attacker forged 0\n');
      expect(app.head()).toBe(app.old);
      expect(existsSync(block)).toBe(false);
      expect(factory('watch')).not.toMatch(/factory-release-ci|INCIDENT fake/);
    });

    test('is no longer blocked while the new run is unfinished', () => {
      const { app, block, record, factory, update } = blockedRelease();
      writeFileSync(block, record);
      update('');
      expect(app.head()).toBe(app.old);
      expect(factory('status')).not.toContain('Factory app stays at');
      expect(factory('watch')).not.toContain('factory-release-ci');
    });

    test('is installed, and no longer blocked, once its run passes', () => {
      const { app, block, record, factory, update } = blockedRelease();
      writeFileSync(block, record);
      update('success\n');
      expect(app.head()).toBe(app.next);
      expect(factory('status')).not.toContain('Factory app stays at');
    });

    test('is reported again when it fails after its block has cleared', () => {
      const { block, record, factory, update } = blockedRelease();
      writeFileSync(block, record);
      update('');
      update('failure\n');
      expect(factory('watch')).toContain('factory-release-ci');
    });
  });

  test('keeps the previous app when the selected app cannot provision dependencies', () => {
    const { app, product, run } = setup(
      'echo success',
      'echo package setup failed >&2; exit 1',
    );
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('package setup failed');
    expect(app.head()).toBe(app.old);
    expect(product.head()).toBe(product.next);
  });

  test('asks nothing when the app is already at main', () => {
    const { app, run, asked } = setup('echo success');
    run();
    const before = asked();
    expect(run().status).toBe(0);
    expect(app.head()).toBe(app.next);
    expect(asked()).toBe(before);
  });
});
