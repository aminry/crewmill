// The app's bundle: built in memory, and esbuild's service gone afterwards.
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { bundleUi } from '../src/bundle.ts';

/** This process's child processes. */
const children = () => {
  try {
    return execFileSync('pgrep', ['-P', String(process.pid)], {
      encoding: 'utf8',
    }).trim();
  } catch {
    // pgrep exits 1 when it finds none.
    return '';
  }
};

test('builds the same app each time, and leaves no esbuild process running', async () => {
  const [first, second] = await Promise.all([bundleUi(), bundleUi()]);
  expect(second.version).toBe(first.version);
  expect(first.js.length).toBeGreaterThan(0);
  expect(first.css.length).toBeGreaterThan(0);
  expect(children()).toBe('');
  // A later build starts the service again, and stops it again.
  expect((await bundleUi()).version).toBe(first.version);
  expect(children()).toBe('');
}, 60_000);
