// scripts/testing/temp-run.ts: what a test run is given in place of the
// machine's own folders.
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { expect, test } from 'vitest';

test('a run has its own home, so no test reads this machine’s session records', () => {
  expect(dirname(homedir())).toBe(tmpdir());
  expect(homedir()).not.toBe(userInfo().homedir);
});
