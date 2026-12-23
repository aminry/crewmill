import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { emptyState, type SubjectState } from '../fold.ts';
import { mergeFreezeSeen, recordMergeFreeze } from '../merge-freeze.ts';
import type { ProjectFile } from '../project-types.ts';
import { GREEN_UNMERGED_MIN, watchLines } from '../resets/watch.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  defaultProjectYaml,
  exposeGit,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

// The train that sat green under a release freeze (issue 4689).
const now = new Date('2026-12-16T06:05:51.000Z');
const ago = (minutes: number, from = now) =>
  new Date(from.getTime() - minutes * 60_000).toISOString();
const answer = (stdout: string, code = 0) => vi.fn(() => ({ code, stdout }));

test('only a yes from the probe is remembered', () => {
  const home = testTempDir('factory-merge-freeze-');
  const invoke = answer('{"frozen":true}\n');
  expect(recordMergeFreeze(home, now, invoke)).toBe(true);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('merge-freeze', [
    home,
    now.toISOString(),
  ]);
  expect(mergeFreezeSeen(home, now)).toBe(now.toISOString());

  const later = new Date(now.getTime() + 10 * 60_000);
  expect(recordMergeFreeze(home, later, answer('{"frozen":false}'))).toBe(true);
  expect(mergeFreezeSeen(home, later)).toBe(now.toISOString());
  for (const refused of [
    answer('{"frozen":true}', 1),
    answer('{"frozen":"true"}'),
    answer('[]'),
    answer('not JSON'),
  ])
    expect(recordMergeFreeze(home, later, refused)).toBe(false);
  expect(mergeFreezeSeen(home, later)).toBe(now.toISOString());
});

// The launchd tick and a manual `watch --all` record at once, with no lock.
test('each writer has its own temp file and a lost write is only a no', () => {
  const home = testTempDir('factory-merge-freeze-');
  const record = join(home, 'merge-freeze.json');
  const yes = answer('{"frozen":true}');
  // Another process's temp name is in no one's way.
  mkdirSync(`${record}.tmp`);
  expect(recordMergeFreeze(home, now, yes)).toBe(true);
  expect(statSync(record).mode & 0o777).toBe(0o600);

  rmSync(record);
  mkdirSync(record);
  expect(recordMergeFreeze(home, now, yes)).toBe(false);
  expect(readdirSync(home).sort()).toEqual([
    'merge-freeze.json',
    'merge-freeze.json.tmp',
  ]);
});

test('a missing, damaged or future record suppresses nothing', () => {
  const home = testTempDir('factory-merge-freeze-');
  expect(mergeFreezeSeen(home, now)).toBeNull();
  for (const contents of ['not JSON', '[]', '{"at":1}', '{"at":"soon"}']) {
    writeFileSync(join(home, 'merge-freeze.json'), contents);
    expect(mergeFreezeSeen(home, now)).toBeNull();
  }
  writeFileSync(
    join(home, 'merge-freeze.json'),
    JSON.stringify({ at: ago(-60) }),
  );
  expect(mergeFreezeSeen(home, now)).toBeNull();
});

describe('a green train and a freeze', () => {
  const state = emptyState();
  state.subjects['train:q4683'] = {
    kind: 'train',
    id: 'q4683',
    state: 'green',
    since: ago(29),
    fields: {},
  } as unknown as SubjectState;
  const lines = (frozenAt: string | null) =>
    watchLines(state, now, new Set(), new Set(), false, frozenAt).filter(
      (line) => line.includes('train:q4683'),
    );

  test('says nothing while the base is frozen', () => {
    expect(lines(ago(0))).toEqual([]);
  });

  test('waits the usual time again after the freeze lifts', () => {
    expect(lines(ago(GREEN_UNMERGED_MIN - 1))).toEqual([]);
    expect(lines(ago(GREEN_UNMERGED_MIN))).toEqual([
      `ACTION train-green-unmerged train:q4683 green ${GREEN_UNMERGED_MIN}`,
    ]);
  });

  test('counts from the green time when that is the later one', () => {
    expect(lines(ago(90))).toEqual([
      'ACTION train-green-unmerged train:q4683 green 29',
    ]);
    expect(lines(null)).toEqual([
      'ACTION train-green-unmerged train:q4683 green 29',
    ]);
  });
});

test('the watch job asks the project and holds the alert until the freeze is over', () => {
  const base = realpathSync(testTempDir('factory-merge-freeze-cli-'));
  const home = join(base, 'factory');
  const config = parse(defaultProjectYaml()) as ProjectFile;
  const entry = 'scripts/ops/release/freeze-state.ts';
  // `--push` also needs the run probes' answer: an empty one.
  const push = 'scripts/ops/watch/push-and-nightly.ts';
  config.ops.watchProbes = [
    { id: 'merge-freeze', source: 'product', entrypoint: entry },
    { id: 'push-and-nightly', source: 'product', entrypoint: push },
  ];
  const product = projectFixture(
    join(base, 'product-fixture'),
    stringify(config),
  );
  // The probe answers from a file the test flips, and notes each call.
  const frozen = join(base, 'frozen');
  const calls = join(base, 'calls');
  mkdirSync(join(product, 'scripts/ops/release'), { recursive: true });
  writeFileSync(
    join(product, entry),
    `
    import { appendFileSync, existsSync } from 'node:fs';
    appendFileSync(${JSON.stringify(calls)}, 'asked\\n');
    console.log(JSON.stringify({ frozen: existsSync(${JSON.stringify(frozen)}) }));
  `,
  );
  mkdirSync(join(product, 'scripts/ops/watch'), { recursive: true });
  writeFileSync(
    join(product, push),
    `console.log(JSON.stringify({ reachability: [], externalAnswered: true,
      staging: [], main: { lines: [], failures: [] }, reviewGates: [], nightly: [] }));`,
  );
  fixtureGit(product, 'add', 'scripts');
  fixtureGit(product, 'commit', '-qm', 'Add the freeze probe');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const train = (state: string) =>
    `${JSON.stringify({
      v: 1,
      // The log's timestamps carry no milliseconds.
      ts: new Date(Date.now() - 29 * 60_000)
        .toISOString()
        .replace(/\.\d+Z$/, 'Z'),
      by: 'collector:github',
      op: 'set',
      subject: 'train:q4683',
      state,
      fields: {},
    })}\n`;
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, 'events.jsonl'), train('green'));
  const bin = exposeGit(testTempDir('factory-merge-freeze-tools-'));
  const watch = (status = 0) => {
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        resolve(import.meta.dirname, '../factory.ts'),
        'watch',
        '--push',
        '--only',
        'train-green-unmerged',
      ],
      {
        cwd: base,
        env: {
          PATH: bin,
          HOME: base,
          FACTORY_HOME: home,
          FACTORY_MERGE_DIR: join(base, 'merge'),
          FACTORY_SCRATCH: join(base, 'scratch'),
          FACTORY_PRODUCT_DIR: product,
        },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(result.status, result.stderr).toBe(status);
    if (status) expect(result.stderr).toBe('Merge freeze watch hook failed\n');
    return result.stdout;
  };

  writeFileSync(frozen, '');
  const seen = join(home, 'merge-freeze.json');
  // A record that cannot be written holds nothing back and stops nothing.
  mkdirSync(seen);
  expect(watch(1)).toBe('ACTION train-green-unmerged train:q4683 green 29\n');
  rmSync(seen, { recursive: true });
  expect(watch()).toBe('');
  expect(existsSync(seen)).toBe(true);

  // The freeze lifts: nothing for the grace, then the alert as before.
  rmSync(frozen);
  expect(watch()).toBe('');
  writeFileSync(
    seen,
    JSON.stringify({
      at: new Date(
        Date.now() - (GREEN_UNMERGED_MIN + 1) * 60_000,
      ).toISOString(),
    }),
  );
  expect(watch()).toBe(
    `ACTION train-green-unmerged train:q4683 green ${GREEN_UNMERGED_MIN + 1}\n`,
  );

  // With no green train the watch does not ask.
  const asked = readFileSync(calls, 'utf8');
  writeFileSync(join(home, 'events.jsonl'), train('green') + train('landed'));
  rmSync(join(home, 'state.json'), { force: true });
  expect(watch()).toBe('');
  expect(readFileSync(calls, 'utf8')).toBe(asked);
}, 60_000);
