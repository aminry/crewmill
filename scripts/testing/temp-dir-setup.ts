// A Vitest setup file: removes the folders `testTempDir` and `fileTempDir`
// make, each test's when it ends and the rest when the test file ends.
import { afterAll, beforeEach, TestRunner } from 'vitest';
import { removeTempDirs } from './temp-dir.ts';

removeTempDirs({
  afterAll,
  beforeEach,
  currentTest: () => TestRunner.getCurrentTest(),
});
