// Test temp folders come from `testTempDir`, which removes them, and a shell
// `mktemp` names where it writes. A raw call is how the factory Mac collected
// hundreds of thousands of folders. This is the factory's half of the product's
// test of the same name: the same rules over this repository's files.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');

const tracked = execFileSync('git', ['ls-files', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter(Boolean);

const read = (file: string) => readFileSync(join(root, file), 'utf8');

/**
 * Test code: scripts under a `test` or `e2e` folder, and `*.test.*` or
 * `*.spec.*` files anywhere.
 */
const testCode = tracked.filter(
  (file) =>
    /\.[cm]?[jt]sx?$/.test(file) &&
    (/(^|\/)(test|e2e)\//.test(file) ||
      /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)),
);

/** Shell: `*.sh`, other files with a shell shebang, and workflow steps. */
const shell = tracked.filter(
  (file) =>
    file.endsWith('.sh') ||
    /^\.github\/.*\.ya?ml$/.test(file) ||
    (/^scripts\/.*\/[^./]+$/.test(file) && /^#!.*\b(ba)?sh\b/.test(read(file))),
);

// Assembled, so this file does not match itself.
const rawMkdtemp = new RegExp(['\\bmkdte', 'mp(Sync)?\\s*\\('].join(''));
const command = ['mkte', 'mp'].join('');
const atCommand = new RegExp(
  `(?:^|[;&|(\`!]|\\b(?:then|do|if)\\s)\\s*${command}\\b([^;&|)\`]*)`,
);

/**
 * macOS `mktemp` ignores TMPDIR unless the template says where to write, so
 * every call gives a template (`"\${TMPDIR:-/tmp}/name.XXXXXX"`), never `-t`.
 */
function unplacedShellCalls(text: string) {
  return text.split('\n').flatMap((line, index) => {
    if (/^\s*#/.test(line)) return [];
    const call = atCommand.exec(line);
    if (!call) return [];
    // `$(...)` inside the template would end the match early.
    const rest = line.slice(call.index);
    return rest.includes('XXXXXX') && !/\s-t\s/.test(call[1])
      ? []
      : [index + 1];
  });
}

const rawCalls = (file: string, text: string) =>
  text
    .split('\n')
    .flatMap((line, index) =>
      rawMkdtemp.test(line) ? [`${file}:${index + 1}`] : [],
    );

test('the check reads the test code and the shell scripts it names', () => {
  expect(testCode.length).toBeGreaterThan(60);
  expect(testCode).toContain('scripts/factory/test/watch-notify.test.ts');
  expect(testCode).toContain('scripts/factory/dashboard/test/push.test.ts');
  expect(testCode).toContain('scripts/program/test/train-cycle.test.ts');
  expect(shell).toContain('scripts/factory/tick.sh');
  expect(shell).toContain('scripts/program/role-worktree.sh');
});

test('test code makes temp folders only with testTempDir', () => {
  expect(testCode.flatMap((file) => rawCalls(file, read(file)))).toEqual([]);
});

test('every shell temp file says where it is written', () => {
  expect(
    shell.flatMap((file) =>
      unplacedShellCalls(read(file)).map((line) => `${file}:${line}`),
    ),
  ).toEqual([]);
});

// Test code carries shell in strings; there only the substitution form is read.
const bare = new RegExp(`\\$\\(\\s*${command}(\\s+-[dqu]+)*\\s*\\)`);

test('shell inside test code does not take a bare temp file either', () => {
  expect(bare.test(`a=$(${command} -d)`)).toBe(true);
  expect(bare.test(`a=$(${command} -d "$HOST_ROOT/job.XXXXXX")`)).toBe(false);
  expect(testCode.filter((file) => bare.test(read(file)))).toEqual([]);
});

test('the shell rule tells a placed call from an unplaced one', () => {
  const lines = (...calls: string[]) =>
    calls.map((call) => call.replaceAll('MK', command)).join('\n');
  expect(
    unplacedShellCalls(
      lines(
        'a=$(MK)',
        'b=$(MK -d)',
        '  MK -d -t name',
        'x && MK -d',
        'c=$(MK -t name.XXXXXX)',
      ),
    ),
  ).toEqual([1, 2, 3, 4, 5]);
  expect(
    unplacedShellCalls(
      lines(
        'a=$(MK "${TMPDIR:-/tmp}/shop-a.XXXXXX")',
        'b=$(MK -d "$(dirname -- "$1")/.b.XXXXXX")',
        '# MK makes an owner-only directory',
        'command -v MK',
      ),
    ),
  ).toEqual([]);
});
