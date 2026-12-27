// scripts/testing/temp-run.ts: what a test run is given in place of the
// machine's own folders.
import { execFileSync } from 'node:child_process';
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  chmodSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { waitForContract } from '../../testing/temp-run.ts';
import {
  contractDue,
  reserveContract,
} from '../../factory/contract-priority.ts';
import { ensureScratchRoot } from '../../factory/scratch.ts';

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

function markedScratch() {
  const root = testTempDir('contract-priority-');
  expect(
    ensureScratchRoot(root, { uid: process.getuid!(), home: homedir() }),
  ).toEqual({ root });
  return root;
}

test('Vitest waits for the last active lane, warns once and exempts the installation suite', async () => {
  const scratch = markedScratch();
  const queue = reserveContract(scratch, 'queue');
  const pulls = reserveContract(scratch, 'pulls');
  const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.useFakeTimers();
  try {
    await waitForContract({});
    await waitForContract({ FACTORY_SCRATCH: scratch, FACTORY_CONTRACT: '1' });
    expect(output).not.toHaveBeenCalled();
    let launched = false;
    const start = waitForContract({ FACTORY_SCRATCH: scratch }).then(() => {
      launched = true;
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(launched).toBe(false);
    queue();
    await vi.advanceTimersByTimeAsync(2000);
    expect(launched).toBe(false);
    pulls();
    await vi.advanceTimersByTimeAsync(2000);
    await start;
    expect(launched).toBe(true);
    expect(output).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith(
      expect.stringContaining('waiting for installation contract runs'),
    );
  } finally {
    vi.useRealTimers();
    output.mockRestore();
    queue();
    pulls();
  }
});

test('Vitest exits with a clear failure when a reservation outlives the local wait budget', async () => {
  const scratch = markedScratch();
  const release = reserveContract(scratch, 'queue');
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const clock = vi
    .spyOn(performance, 'now')
    .mockReturnValueOnce(0)
    .mockReturnValue(3_600_000);
  try {
    await expect(waitForContract({ FACTORY_SCRATCH: scratch })).rejects.toThrow(
      'kept priority for an hour',
    );
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
    release();
  }
});

test('an unmarked, linked or writable scratch folder cannot hold starts', async () => {
  const scratch = markedScratch();
  const parent = testTempDir('untrusted-priority-');
  const link = join(parent, 'link');
  symlinkSync(scratch, link);
  const unmarked = join(parent, 'unmarked');
  mkdirSync(unmarked);
  const forged = join(unmarked, 'contract-priority-queue.lock');
  mkdirSync(forged);
  writeFileSync(
    join(forged, 'owner'),
    JSON.stringify({ pid: process.pid, start: '' }),
  );
  const release = reserveContract(scratch, 'queue');
  try {
    expect(contractDue(scratch)).toBe(true);
    expect(contractDue(link)).toBe(false);
    expect(contractDue(unmarked)).toBe(false);
    chmodSync(scratch, 0o777);
    expect(contractDue(scratch)).toBe(false);
    await waitForContract({ FACTORY_SCRATCH: unmarked });
  } finally {
    release();
  }
});

test('a dead owner neither stalls the test runner nor prevents a new reservation', async () => {
  const scratch = markedScratch();
  const lock = join(scratch, 'contract-priority-pulls.lock');
  mkdirSync(lock);
  writeFileSync(
    join(lock, 'owner'),
    JSON.stringify({ pid: 2147483647, start: 'gone' }),
  );
  expect(contractDue(scratch)).toBe(false);
  await waitForContract({ FACTORY_SCRATCH: scratch });
  const release = reserveContract(scratch, 'pulls');
  try {
    expect(contractDue(scratch)).toBe(true);
  } finally {
    release();
  }
  expect(contractDue(scratch)).toBe(false);
});
