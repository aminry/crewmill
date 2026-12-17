import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { fixtureGit, projectFixture } from '../../test/project-fixture.ts';
import { DISPLAY_FONT, projectDisplayFont } from '../src/display-font.ts';

// Bytes a text decoding would damage, behind the WOFF2 signature.
const FONT = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0xff, 0xfe, 0x0a]);

function project(write?: (path: string) => void) {
  const checkout = projectFixture(testTempDir('display-font-'));
  if (write) {
    write(join(checkout, DISPLAY_FONT));
    fixtureGit(checkout, 'add', '.factory');
    fixtureGit(checkout, 'commit', '-qm', 'Dashboard font');
    fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  return checkout;
}

test('gives the committed font byte for byte, whatever the working tree holds', () => {
  const checkout = project((path) => writeFileSync(path, FONT));
  writeFileSync(join(checkout, DISPLAY_FONT), 'edited, not reviewed');
  expect(projectDisplayFont(checkout)).toEqual(FONT);
  rmSync(join(checkout, DISPLAY_FONT));
  expect(projectDisplayFont(checkout)).toEqual(FONT);
});

test('a project that brings no font has none, committed or not', () => {
  const checkout = project();
  writeFileSync(join(checkout, DISPLAY_FONT), FONT);
  expect(projectDisplayFont(checkout)).toBeUndefined();
});

test.each([
  {
    kind: 'a link',
    write: (path: string) => symlinkSync('project.yml', path),
    problem: 'must be a regular file',
  },
  {
    kind: 'a folder',
    write: (path: string) => {
      mkdirSync(path);
      writeFileSync(join(path, 'font'), FONT);
    },
    problem: 'must be a regular file',
  },
  {
    kind: 'another format',
    write: (path: string) => writeFileSync(path, 'OTTO font'),
    problem: 'is not a WOFF2 font',
  },
  {
    kind: 'an oversized file',
    write: (path: string) =>
      writeFileSync(path, Buffer.concat([FONT, Buffer.alloc(512 * 1024)])),
    problem: 'is larger than 512 KiB',
  },
])('refuses $kind', ({ write, problem }) => {
  const checkout = project(write);
  expect(() => projectDisplayFont(checkout)).toThrow(
    `${DISPLAY_FONT} ${problem}`,
  );
});
