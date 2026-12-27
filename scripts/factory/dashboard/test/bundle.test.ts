// The app's bundle: built in memory, and esbuild's service gone afterwards.
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { bundleUi } from '../src/bundle.ts';

/** This process's esbuild children, as `pid command` lines. */
const esbuildChildren = () =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match && Number(match[2]) === process.pid)
    .map((match) => `${match![1]} ${match![3]}`)
    .filter((line) => /esbuild/.test(line));

test('builds the same app each time, and leaves no esbuild process running', async () => {
  const [first, second] = await Promise.all([bundleUi(), bundleUi()]);
  expect(second.version).toBe(first.version);
  expect(first.js.length).toBeGreaterThan(0);
  expect(first.css.length).toBeGreaterThan(0);
  // esbuild's stop() kills its service and resolves without waiting for it
  // to exit, so the process may still be listed for a moment on a busy host.
  await expect.poll(esbuildChildren, { timeout: 10_000 }).toEqual([]);
  // A later build starts the service again, and stops it again.
  expect((await bundleUi()).version).toBe(first.version);
  await expect.poll(esbuildChildren, { timeout: 10_000 }).toEqual([]);
}, 60_000);
