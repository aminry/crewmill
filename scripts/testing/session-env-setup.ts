import { afterAll, vi } from 'vitest';
// A Vitest setup file: every test file starts without the factory and Paseo
// settings of the session that started the run (session-env.ts).
import process from 'node:process';
import { installWatchFixture } from './child-times.ts';
import { clearSessionEnv } from './session-env.ts';

clearSessionEnv(process.env);
process.env.CREWMILL_TEST_WATCH = '1';
afterAll(installWatchFixture());

// Running the suite can itself push the host above the builder thresholds.
vi.mock('../factory/host-readings.ts', () => ({
  hostReadings: vi.fn(() => ({ cpu: 0, memory: 50, free: 50 })),
}));
