// The PATH an installer gives its job (`job_path` in project-env.sh): every
// tool resolves in the job to the program the installer found, even when the
// folder of another tool holds a copy too (issue 315's CI run: the runner's
// /usr/bin/gh, beside git, shadowed the gh found first).
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const projectEnv = join(import.meta.dirname, '../project-env.sh');

/** Folders of stand-in programs: `{ folder: [program, ...] }`. */
function folders(layout: Record<string, string[]>) {
  const root = testTempDir('job-path-');
  const made: Record<string, string> = {};
  for (const [name, programs] of Object.entries(layout)) {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    for (const program of programs)
      standIn(join(folder, program), `#!/bin/sh\necho ${name}\n`);
    made[name] = folder;
  }
  return made;
}

function jobPath(path: string, tools: string[], home = '/nonexistent') {
  return spawnSync(
    '/bin/bash',
    [
      '-c',
      '. "$1"; shift; job_path "$@"',
      'bash',
      projectEnv,
      'test-installer',
      ...tools,
    ],
    { env: { PATH: path, HOME: home }, encoding: 'utf8' },
  );
}

/** Which program a tool runs as, under a PATH, as bash finds it. */
const which = (path: string, tool: string, home = '/nonexistent') =>
  spawnSync('/bin/bash', ['-c', `command -v ${tool}`], {
    env: { PATH: path, HOME: home },
    encoding: 'utf8',
  }).stdout.trim();

/** A job PATH that runs each tool as the caller's shell finds it, with no empty entry. */
function expectSamePrograms(
  caller: string,
  path: string,
  tools: string[],
  home?: string,
) {
  // The same program, however each PATH spells its folder (each stand-in
  // links to one shared shim, so the folder decides, not the file's target).
  const program = (found: string) =>
    join(realpathSync(dirname(found)), basename(found));
  for (const tool of tools)
    expect(program(which(path, tool))).toBe(program(which(caller, tool, home)));
  expect(path.split(':')).not.toContain('');
}

test('each tool resolves in the job to the program the installer found, whatever the order of the tools', () => {
  // A newer gh in a user folder; git and curl in another folder that also
  // holds an older gh (as a system folder does), and pnpm in a third one.
  const at = folders({
    user: ['gh'],
    system: ['git', 'curl', 'gh'],
    pnpm: ['pnpm'],
  });
  // The installer's shell: its own tools from the real system after these.
  const caller = `${at.user}:${at.system}:${at.pnpm}:/usr/bin:/bin`;
  for (const tools of [
    ['gh', 'git', 'curl', 'pnpm'],
    ['pnpm', 'curl', 'git', 'gh'],
  ]) {
    const result = jobPath(caller, tools);
    expect([result.status, result.stderr]).toEqual([0, '']);
    const path = result.stdout.trim();
    expectSamePrograms(caller, path, tools);
    expect(which(path, 'gh')).toBe(join(at.user!, 'gh'));
    // Each folder once, in the caller's order, then the system folders.
    expect(path).toBe(
      `${at.user}:${at.system}:${at.pnpm}:/usr/bin:/bin:/usr/sbin:/sbin`,
    );
  }
});

test('a folder named twice, or with a trailing slash, is listed once', () => {
  const at = folders({ tools: ['gh', 'git'] });
  const result = jobPath(`${at.tools}/:${at.tools}:/usr/bin:/bin`, [
    'gh',
    'git',
  ]);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(
    `${at.tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
  );
});

test('a tool found in a system folder lists that folder once, in its place', () => {
  // git and curl from the system, as on a Linux machine, after a user's gh.
  const at = folders({ user: ['gh'] });
  const result = jobPath(`${at.user}:/usr/bin:/bin`, ['gh', 'env']);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(`${at.user}:/usr/bin:/bin:/usr/sbin:/sbin`);
});

test('a tool that is not on the PATH stops the installer, naming it', () => {
  const at = folders({ tools: ['gh'] });
  const result = jobPath(`${at.tools}:/usr/bin:/bin`, [
    'gh',
    'no-such-tool-here',
  ]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe(
    'test-installer: no-such-tool-here is not on PATH',
  );
});

test('a PATH entry written as bash reads it (a leading ~, repeated slashes) gives the job the folder found', () => {
  const at = folders({ 'home/.local/bin': ['gh'], other: ['gh', 'git'] });
  const home = join(at['home/.local/bin']!, '../..');
  // A common profile line: PATH="~/.local/bin:$PATH", unexpanded.
  for (const caller of [
    `~/.local/bin:${at.other}:/usr/bin:/bin`,
    `${at['home/.local/bin']}//:${at.other}:/usr/bin:/bin`,
  ]) {
    // The caller's shell finds the user folder's gh, as the entry spells it.
    expect(which(caller, 'gh', home).replace(/\/+/g, '/')).toBe(
      join(at['home/.local/bin']!, 'gh'),
    );
    const result = jobPath(caller, ['gh', 'git'], home);
    expect([result.status, result.stderr]).toEqual([0, '']);
    expectSamePrograms(caller, result.stdout.trim(), ['gh', 'git'], home);
  }
});

test('a found folder that no PATH entry names stops the installer, naming the tool', () => {
  const at = folders({ tools: ['gh'], elsewhere: ['gh'] });
  // Bash also expands `~user` entries, which the helper does not read: here
  // the shell's search answers with a folder that no entry names as written.
  const result = spawnSync(
    '/bin/bash',
    [
      '-c',
      `. "$1"; elsewhere=$2; command() { if [ "$*" = "-v -- gh" ]; then echo "$elsewhere/gh"; else builtin command "$@"; fi; }; job_path test-installer gh`,
      'bash',
      projectEnv,
      at.elsewhere!,
    ],
    { env: { PATH: `${at.tools}:/usr/bin:/bin` }, encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe(
    `test-installer: gh is in ${at.elsewhere}, which no PATH entry names as written; put that folder on PATH`,
  );
});

test('--first puts a folder before the tools’ folders, once, and refuses a copy of a tool in it', () => {
  // The installation's own commands, also the folder gh was found in.
  const at = folders({ commands: ['crewmill-task', 'gh'], tools: ['git'] });
  const first = jobPath(`${at.tools}:${at.commands}:/usr/bin:/bin`, [
    '--first',
    `${at.commands}/`,
    'gh',
    'git',
  ]);
  expect([first.status, first.stderr]).toEqual([0, '']);
  expect(first.stdout.trim()).toBe(
    `${at.commands}:${at.tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
  );
  // A git in the commands folder would run in the job before the one found.
  const shadow = folders({
    commands: ['crewmill-task', 'git'],
    tools: ['git'],
  });
  const refused = jobPath(`${shadow.tools}:/usr/bin:/bin`, [
    '--first',
    shadow.commands!,
    'git',
  ]);
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe('');
  expect(refused.stderr.trim()).toBe(
    `test-installer: ${shadow.commands}, which the job searches first, has another git than ${shadow.tools}/git; remove one of them, or put ${shadow.commands} before ${shadow.tools} on PATH`,
  );
});
