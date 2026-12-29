import { afterAll, vi } from 'vitest';
// A Vitest setup file: every test file starts without the factory and Paseo
// settings of the session that started the run (session-env.ts).
import process from 'node:process';
import { installWatchFixture } from './child-times.ts';
import { clearSessionEnv } from './session-env.ts';

clearSessionEnv(process.env);
afterAll(installWatchFixture());

// Running the suite can itself push the host above the builder thresholds.
vi.mock('../factory/host-readings.ts', () => ({
  processReading: vi.fn(),
  freeDiskPercent: vi.fn(() => 50),
  hostReadings: vi.fn(() => ({ cpu: 0, memory: 50, free: 50 })),
}));
