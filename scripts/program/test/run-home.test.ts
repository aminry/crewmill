// scripts/testing/temp-run.ts: what a test run is given in place of the
// machine's own folders.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

test('a run has its own home, so no test reads this machine’s session records', () => {
  expect(dirname(homedir())).toBe(tmpdir());
  expect(homedir()).not.toBe(userInfo().homedir);
});

// Git's trace names every child a command starts. Without the run home's
// settings, each commit starts `git maintenance run --auto`, which detaches and
// repacks a repository of this size after the commit returns, deleting the
// loose object folders a test may be copying (issue 461).
test('a commit in a run starts no background maintenance or gc', () => {
  const repository = testTempDir('run-home-git-');
  const traces = testTempDir('run-home-trace-');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repository,
        '-c',
        'user.name=Factory Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GIT_TRACE2_EVENT: traces },
      },
    );
  git('init', '--quiet');
  // Over the geometric repack's 256 loose objects, so maintenance would act.
  for (let file = 0; file < 400; file++)
    writeFileSync(join(repository, `file-${file}`), `${file}\n`);
  git('add', '.');
  git('commit', '--quiet', '-m', 'Many loose objects');

  const started = readdirSync(traces).flatMap((name) =>
    readFileSync(join(traces, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((event) => event.event === 'child_start')
      .map((event) => event.argv!.join(' ')),
  );
  expect(started.filter((argv) => /\b(maintenance|gc)\b/.test(argv))).toEqual(
    [],
  );
  expect(readdirSync(join(repository, '.git/objects/pack'))).toEqual([]);
});
