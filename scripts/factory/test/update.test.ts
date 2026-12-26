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
          'compile-cache.ts',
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

  test('installs the newest commit whose CI passed while the newest one on main is still running', () => {
    const { app, home, run } = setup(
      `case "$*" in *"head_sha=$(cat "$FACTORY_HOME/green")"*) echo success ;; *) true ;; esac`,
    );
    // A third landing on main whose run has not finished yet.
    const work = join(home, 'app-work');
    writeFileSync(join(work, 'file'), 'newer\n');
    git(work, 'commit', '-qam', 'newer');
    git(work, 'push', '-q', 'origin', 'HEAD:main');
    const newer = git(work, 'rev-parse', 'HEAD');
    writeFileSync(join(home, 'green'), app.next);
    const result = run();
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(app.head()).toBe(app.next);
    expect(result.stdout).toContain(
      `CI of ${newer.slice(0, 9)} on main is not finished; installing ${app.next.slice(0, 9)}, the newest commit whose CI passed`,
    );
  });

  test('holds the app back when no commit after the release has passed CI yet', () => {
    const { app, home, run } = setup('true');
    const work = join(home, 'app-work');
    writeFileSync(join(work, 'file'), 'newer\n');
    git(work, 'commit', '-qam', 'newer');
    git(work, 'push', '-q', 'origin', 'HEAD:main');
    const newer = git(work, 'rev-parse', 'HEAD');
    const result = run();
    expect(result.status).toBe(0);
    expect(app.head()).toBe(app.old);
    expect(result.stdout).toContain(
      `CI of ${newer.slice(0, 9)} on main is not finished`,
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

  // Issue 352 / 374: a merge queue landing installs on the queue run of its tree.
  describe("with main's own run unfinished", () => {
    /**
     * A pull request head on `parent` whose tree is `treeOf`'s, kept where
     * GitHub keeps one (refs/pull/N/head), and a gh that answers: main's run
     * `push`, the pull request runs listed, and each commit's tree.
     */
    function queued(
      push: string,
      { parent = 'old', treeOf = 'next', extraMain = false } = {},
    ) {
      const fixture = setup(`. "$FACTORY_HOME/gh-answer"`);
      const { app, home } = fixture;
      const origin = join(home, 'app.git');
      const work = join(home, 'app-queue');
      git(home, 'clone', '-q', origin, work);
      let target = app.next;
      if (extraMain) {
        writeFileSync(join(work, 'more'), 'more\n');
        git(work, 'add', '--all');
        git(work, 'commit', '-qm', 'more');
        git(work, 'push', '-q', 'origin', 'HEAD:main');
        target = git(work, 'rev-parse', 'HEAD');
      }
      const tree = git(
        work,
        'rev-parse',
        `${treeOf === 'next' ? target : treeOf}^{tree}`,
      );
      const head = git(
        work,
        'commit-tree',
        tree,
        '-p',
        parent === 'old' ? app.old : parent,
        '-m',
        'Merge queue draft',
      );
      git(work, 'push', '-q', 'origin', `${head}:refs/pull/7/head`);
      writeFileSync(
        join(home, 'gh-answer'),
        [
          'case "$*" in',
          `  *event=push*) ${push} ;;`,
          `  *event=pull_request*) echo "4242 ${head}" ;;`,
          `  *git/commits/${head}*) echo ${git(work, 'rev-parse', `${head}^{tree}`)} ;;`,
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      return { ...fixture, target, head };
    }

    test('installs a commit whose tree a pull request run passed', () => {
      const { app, run, asked, target } = queued('true');
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(app.head()).toBe(target);
      expect(result.stdout).toContain(
        `the app moves to ${target.slice(0, 9)}: pull request CI run 4242 passed on its tree`,
      );
      expect(asked()).toContain(
        'actions/workflows/ci.yml/runs?event=pull_request&status=success&per_page=20',
      );
    });

    test('installs the newest main commit on its queue tree run ahead of an older green push run', () => {
      const { app, run, target } = queued('true', {
        parent: 'old',
        extraMain: true,
      });
      // With a 2-commit history on the queue head matching the 2-commit advance
      // on main, the newest commit installs directly via its queue run.
      const work = join(app.checkout, '..', 'app-queue');
      const mid = git(
        work,
        'commit-tree',
        `${app.next}^{tree}`,
        '-p',
        app.old,
        '-m',
        'PR 1',
      );
      const head2 = git(
        work,
        'commit-tree',
        `${target}^{tree}`,
        '-p',
        mid,
        '-m',
        'PR 2',
      );
      git(work, 'push', '-q', 'origin', `${head2}:refs/pull/8/head`);
      writeFileSync(
        join(app.checkout, '..', 'gh-answer'),
        [
          'case "$*" in',
          `  *head_sha=${app.next}*event=push*) echo success ;;`,
          '  *event=push*) true ;;',
          `  *event=pull_request*) echo "4243 ${head2}" ;;`,
          `  *git/commits/${head2}*) echo ${git(work, 'rev-parse', `${head2}^{tree}`)} ;;`,
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(app.head()).toBe(target);
      expect(result.stdout).toContain(
        `the app moves to ${target.slice(0, 9)}: pull request CI run 4243 passed on its tree`,
      );
    });

    test('waits for a run whose head has another tree', () => {
      const { app, run } = queued('true', { treeOf: 'HEAD~1' });
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(app.head()).toBe(app.old);
      expect(result.stdout).toContain('on main is not finished');
    });

    test('waits when main gained more since the merge base than the head holds', () => {
      // The run tested the head merged with a main that may have brought more.
      const { app, run } = queued('true', { extraMain: true });
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(app.head()).toBe(app.old);
    });

    test("never overrides main's own failed run", () => {
      const { app, run, asked } = queued('echo failure');
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(app.head()).toBe(app.old);
      expect(result.stdout).toContain('on main is failure');
      expect(asked()).not.toContain('event=pull_request');
    });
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
