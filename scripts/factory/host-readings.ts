import { statfsSync } from 'node:fs';
import os from 'node:os';

export function hostReadings() {
  const cpu = (100 * os.loadavg()[0]!) / Math.max(1, os.cpus().length);
  const memory = 100 * (1 - os.freemem() / os.totalmem());
  try {
    const { bavail, blocks } = statfsSync(process.cwd());
    if (blocks > 0) return { cpu, memory, free: (100 * bavail) / blocks };
  } catch {
    // A missing reading holds additional starts until the next pass.
  }
  return { cpu, memory, free: null };
}
