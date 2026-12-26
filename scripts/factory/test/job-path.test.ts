// The PATH an installer gives its job (`job_path` in project-env.sh): every
// tool resolves in the job to the program the installer found, even when the
// folder of another tool holds a copy too (issue 315's CI run: the runner's
// /usr/bin/gh, beside git, shadowed the gh found first).
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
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

function jobPath(path: string, ...tools: string[]) {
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
    { env: { PATH: path }, encoding: 'utf8' },
  );
}

/** Which folder's copy a tool runs from, under a PATH. */
const which = (path: string, tool: string) =>
  spawnSync('/bin/sh', ['-c', `command -v ${tool}`], {
    env: { PATH: path },
    encoding: 'utf8',
  }).stdout.trim();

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
    const result = jobPath(caller, ...tools);
    expect([result.status, result.stderr]).toEqual([0, '']);
    const path = result.stdout.trim();
    for (const tool of tools)
      expect(which(path, tool)).toBe(which(caller, tool));
    expect(which(path, 'gh')).toBe(join(at.user!, 'gh'));
    // Each folder once, in the caller's order, then the system folders.
    expect(path).toBe(
      `${at.user}:${at.system}:${at.pnpm}:/usr/bin:/bin:/usr/sbin:/sbin`,
    );
  }
});

test('a folder named twice, or with a trailing slash, is listed once', () => {
  const at = folders({ tools: ['gh', 'git'] });
  const result = jobPath(`${at.tools}/:${at.tools}:/usr/bin:/bin`, 'gh', 'git');
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(
    `${at.tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
  );
});

test('a tool that is not on the PATH stops the installer, naming it', () => {
  const at = folders({ tools: ['gh'] });
  const result = jobPath(
    `${at.tools}:/usr/bin:/bin`,
    'gh',
    'no-such-tool-here',
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe(
    'test-installer: no-such-tool-here is not on PATH',
  );
});
