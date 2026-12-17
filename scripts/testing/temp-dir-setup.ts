// A Vitest setup file: removes the folders `testTempDir` made in each test file.
import { afterAll } from 'vitest';
import { removeTempDirsAfterFile } from './temp-dir.ts';

removeTempDirsAfterFile(afterAll);
