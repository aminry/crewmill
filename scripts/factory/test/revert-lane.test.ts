import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { MAIN_RED_LABEL } from '../main-health.ts';
import { MAIN_REVERT_SUBJECT } from '../main-revert-git.ts';
import { PRODUCT } from '../project.ts';
import {
  exactInverse,
  exactRevertOf,
  inRevertLane,
  labelUrgency,
  type ChangedFile,
} from '../revert-lane.ts';
import type { Runner } from '../runner.ts';

const repo = `repos/${PRODUCT.repo}`;
const landedSha = 'a'.repeat(40);
const head = 'b'.repeat(40);
const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

/**
 * Real `git show` patches (from the first `@@`, as GitHub's `patch` field):
 * a landing that changes a line, adds a file and adds a newline at the end of
 * a file, then `git revert` of it after ten lines were added above the change,
 * so the revert's hunk has other line numbers and more context.
 */
const landedFiles: ChangedFile[] = [
  {
    filename: 'src/app.ts',
    status: 'modified',
    patch: '@@ -1,3 +1,4 @@\n one\n-two\n+two!\n+three\n four',
  },
  { filename: 'src/new.ts', status: 'added', patch: '@@ -0,0 +1 @@\n+new' },
  {
    filename: 'src/eof.ts',
    status: 'modified',
    patch: '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b',
  },
];
const revertFiles: ChangedFile[] = [
  {
    filename: 'src/app.ts',
    status: 'modified',
    patch:
      '@@ -9,6 +9,5 @@ pre8\n pre9\n pre10\n one\n-two!\n-three\n+two\n four',
  },
  { filename: 'src/new.ts', status: 'removed', patch: '@@ -1 +0,0 @@\n-new' },
  {
    filename: 'src/eof.ts',
    status: 'modified',
    patch: '@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file',
  },
];

function world() {
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    [`pulls/7/commits?per_page=100`]: [
      {
        sha: head,
        commit: {
          message: `Revert "Add the thing"\n\nThis reverts commit ${landedSha}.`,
        },
      },
    ],
    [`commits/${landedSha}/pulls`]: [
      {
        number: 5,
        merged_at: '2026-12-22T10:00:00Z',
        merge_commit_sha: landedSha,
        base: { ref: PRODUCT.base },
      },
    ],
    [`commits/${landedSha}`]: {
      parents: [{ sha: 'c'.repeat(40) }],
      files: landedFiles,
    },
    [`pulls/7/files?per_page=100`]: revertFiles,
  };
  const failing = new Set<string>();
  /** Paths GitHub answers with a 422, as for a commit it does not have. */
  const missing = new Set<string>();
  const run: Runner = (command, args) => {
    expect(command).toBe('gh');
    const path = args[1]!.slice(repo.length + 1);
    calls.push(path);
    if (failing.has(path))
      return { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 502)' };
    if (missing.has(path))
      return {
        code: 1,
        stdout: '',
        stderr: `gh: No commit found for SHA: ${landedSha} (HTTP 422)`,
      };
    if (!(path in answers)) throw new Error(`unexpected ${path}`);
    return ok(answers[path]);
  };
  return { run, calls, answers, failing, missing };
}

describe('an exact revert of one landed pull request', () => {
  test('is the inverse of every file, whatever the base moved', () => {
    expect(exactInverse(landedFiles, revertFiles)).toBe(true);
  });

  test('is found in a landing split over hunks the revert joins', () => {
    const landed = [
      {
        filename: 'a.ts',
        status: 'modified',
        patch: '@@ -1,2 +1,2 @@\n-x\n+y\n k\n@@ -9,2 +9,2 @@\n k\n-p\n+q',
      },
    ];
    const revert = [
      {
        filename: 'a.ts',
        status: 'modified',
        patch: '@@ -1,10 +1,10 @@\n-y\n+x\n k\n k\n k\n k\n-q\n+p',
      },
    ];
    expect(exactInverse(landed, revert)).toBe(true);
    expect(
      exactInverse(landed, [
        { ...revert[0]!, patch: '@@ -1,10 +1,10 @@\n-q\n+p\n k\n-y\n+x' },
      ]),
    ).toBe(false);
  });

  test.each<[string, ChangedFile[]]>([
    ['one file left out', revertFiles.slice(0, 1)],
    [
      'an extra file',
      [...revertFiles, { filename: 'x', status: 'added', patch: '+x' }],
    ],
    [
      'a changed line kept',
      [
        {
          ...revertFiles[0]!,
          patch: '@@ -1,4 +1,3 @@\n one\n-two!\n+two\n four',
        },
        revertFiles[1]!,
        revertFiles[2]!,
      ],
    ],
    [
      'the same change again, not its inverse',
      [{ ...landedFiles[0]! }, revertFiles[1]!, revertFiles[2]!],
    ],
    [
      'a file with no patch',
      [
        { ...revertFiles[0]!, patch: undefined },
        revertFiles[1]!,
        revertFiles[2]!,
      ],
    ],
    [
      'one more change in the same file',
      [
        {
          ...revertFiles[0]!,
          patch: `${revertFiles[0]!.patch}\n-five\n+six`,
        },
        revertFiles[1]!,
        revertFiles[2]!,
      ],
    ],
    [
      'the newline at the end of the file left as it is',
      [
        revertFiles[0]!,
        revertFiles[1]!,
        { ...revertFiles[2]!, patch: '@@ -1,2 +1,2 @@\n a\n-b\n+b' },
      ],
    ],
    [
      'a line no unified diff has',
      [
        { ...revertFiles[0]!, patch: `${revertFiles[0]!.patch}\n*junk` },
        revertFiles[1]!,
        revertFiles[2]!,
      ],
    ],
    [
      'a rename',
      [
        { ...revertFiles[0]!, status: 'renamed', previous_filename: 'old.ts' },
        revertFiles[1]!,
        revertFiles[2]!,
      ],
    ],
  ])('is not one with %s', (_, files) => {
    expect(exactInverse(landedFiles, files)).toBe(false);
  });

  test('is read in four calls and names the landed pull request', () => {
    const { run, calls } = world();
    expect(exactRevertOf(run, 7, head)).toBe(5);
    expect(calls).toHaveLength(4);
  });

  test("is found for the factory's own main-red revert", () => {
    const w = world();
    (
      w.answers['pulls/7/commits?per_page=100'] as {
        commit: { message: string };
      }[]
    )[0]!.commit.message = `${MAIN_REVERT_SUBJECT} ${landedSha}`;
    expect(exactRevertOf(w.run, 7, head)).toBe(5);
  });

  test.each<[string, (w: ReturnType<typeof world>) => void]>([
    [
      'two reverted commits',
      (w) => {
        (
          w.answers['pulls/7/commits?per_page=100'] as {
            commit: { message: string };
          }[]
        )[0]!.commit.message += `\nThis reverts commit ${'d'.repeat(40)}.`;
      },
    ],
    [
      'a commit no merged pull request landed',
      (w) => {
        w.answers[`commits/${landedSha}/pulls`] = [];
      },
    ],
    [
      'a commit that was only on a merged branch, not its squash',
      (w) => {
        w.answers[`commits/${landedSha}/pulls`] = [
          {
            number: 5,
            merged_at: '2026-12-22T10:00:00Z',
            merge_commit_sha: 'c'.repeat(40),
            base: { ref: PRODUCT.base },
          },
        ];
      },
    ],
    [
      'a pull request merged into another base',
      (w) => {
        w.answers[`commits/${landedSha}/pulls`] = [
          {
            number: 5,
            merged_at: '2026-12-22T10:00:00Z',
            merge_commit_sha: landedSha,
            base: { ref: 'release/1' },
          },
        ];
      },
    ],
    [
      'a merge commit',
      (w) => {
        w.answers[`commits/${landedSha}`] = {
          parents: [{ sha: 'c'.repeat(40) }, { sha: 'e'.repeat(40) }],
          files: landedFiles,
        };
      },
    ],
    [
      'a later head than the one asked',
      (w) => {
        (
          w.answers['pulls/7/commits?per_page=100'] as { sha: string }[]
        )[0]!.sha = 'f'.repeat(40);
      },
    ],
    [
      'a reverted commit GitHub does not have',
      (w) => {
        w.missing.add(`commits/${landedSha}/pulls`);
      },
    ],
    [
      'an answer of the wrong shape',
      (w) => {
        w.answers[`commits/${landedSha}/pulls`] = { message: 'odd' };
      },
    ],
    [
      'a commit without a message',
      (w) => {
        w.answers['pulls/7/commits?per_page=100'] = [{ sha: head, commit: {} }];
      },
    ],
    [
      'a diff that is not the inverse',
      (w) => {
        w.answers['pulls/7/files?per_page=100'] = landedFiles;
      },
    ],
  ])('is none with %s', (_, change) => {
    const w = world();
    change(w);
    expect(exactRevertOf(w.run, 7, head)).toBeNull();
  });

  test('is unknown when a read fails in a way that may pass, so nothing is decided', () => {
    const w = world();
    w.failing.add(`commits/${landedSha}`);
    const reasons: string[] = [];
    expect(
      exactRevertOf(w.run, 7, head, (why) => reasons.push(why)),
    ).toBeUndefined();
    expect(reasons).toEqual([
      `commits/${landedSha}: gh: Server Error (HTTP 502)`,
    ]);
  });
});

describe('the fast lane', () => {
  const labelled = [{ name: MAIN_RED_LABEL }];

  test("needs the lead's label: an unlabelled pull request costs no read", () => {
    const root = testTempDir('revert-lane-');
    const w = world();
    expect(inRevertLane(root, w.run, { number: 7, head, labels: [] })).toBe(
      false,
    );
    expect(w.calls).toEqual([]);
  });

  test.each([MAIN_RED_LABEL, PRODUCT.labels.trainPriority])(
    'takes an exact revert labelled %s, read once per head',
    (name) => {
      const root = testTempDir('revert-lane-');
      const w = world();
      const lines: string[] = [];
      const pull = { number: 7, head, labels: [{ name }] };
      expect(inRevertLane(root, w.run, pull, (line) => lines.push(line))).toBe(
        true,
      );
      expect(inRevertLane(root, w.run, pull)).toBe(true);
      expect(w.calls).toHaveLength(4);
      expect(lines).toEqual([
        `revert-lane: #7 at bbbbbbbb is an exact revert of #5: fast lane`,
      ]);
    },
  );

  test('leaves out a labelled pull request that is no exact revert, and keeps that answer', () => {
    const root = testTempDir('revert-lane-');
    const w = world();
    w.answers['pulls/7/files?per_page=100'] = landedFiles;
    const pull = { number: 7, head, labels: labelled };
    expect(inRevertLane(root, w.run, pull)).toBe(false);
    expect(inRevertLane(root, w.run, pull)).toBe(false);
    expect(w.calls).toHaveLength(4);
  });

  test('asks again after a failed read, and logs it once per head', () => {
    const root = testTempDir('revert-lane-');
    const w = world();
    w.failing.add(`pulls/7/files?per_page=100`);
    const lines: string[] = [];
    const pull = { number: 7, head, labels: labelled };
    const ask = () =>
      inRevertLane(root, w.run, pull, (line) => lines.push(line), 1000);
    expect(ask()).toBeUndefined();
    expect(ask()).toBeUndefined();
    expect(w.calls).toHaveLength(8);
    expect(lines).toEqual([
      'revert-lane: #7 at bbbbbbbb could not be read (pulls/7/files?per_page=100: gh: Server Error (HTTP 502)): not refreshed, asked again each tick',
    ]);
    w.failing.clear();
    expect(ask()).toBe(true);
    expect(
      JSON.parse(readFileSync(join(root, 'revert-lane.json'), 'utf8')),
    ).toEqual({ 7: { head, reverts: 5, at: 1000 } });
  });

  test('keeps a missing object as no exact revert, so it is not asked again', () => {
    const root = testTempDir('revert-lane-');
    const w = world();
    w.missing.add(`commits/${landedSha}/pulls`);
    const pull = { number: 7, head, labels: labelled };
    expect(inRevertLane(root, w.run, pull)).toBe(false);
    expect(inRevertLane(root, w.run, pull)).toBe(false);
    expect(w.calls).toHaveLength(2);
  });

  test('drops a decision older than 30 days when it writes', () => {
    const root = testTempDir('revert-lane-');
    const day = 24 * 60 * 60 * 1000;
    const w = world();
    inRevertLane(
      root,
      w.run,
      { number: 7, head, labels: labelled },
      undefined,
      0,
    );
    const other = 'e'.repeat(40);
    w.answers['pulls/8/commits?per_page=100'] = [];
    inRevertLane(
      root,
      w.run,
      { number: 8, head: other, labels: labelled },
      undefined,
      31 * day,
    );
    expect(
      JSON.parse(readFileSync(join(root, 'revert-lane.json'), 'utf8')),
    ).toEqual({ 8: { head: other, reverts: null, at: 31 * day } });
  });

  test('ranks release-critical over main-red and train-priority over the rest', () => {
    expect(labelUrgency([{ name: PRODUCT.labels.releaseCritical }])).toBe(2);
    expect(labelUrgency(labelled)).toBe(1);
    expect(labelUrgency([{ name: PRODUCT.labels.trainPriority }])).toBe(1);
    expect(labelUrgency([{ name: PRODUCT.labels.queuePriority! }])).toBe(1);
    expect(labelUrgency([{ name: 'other' }])).toBe(0);
  });
});
