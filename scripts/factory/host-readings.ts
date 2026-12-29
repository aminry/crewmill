import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { hostMemory } from './host-memory.ts';

type MemoryReading = {
  memory: number;
  source?: string;
  pressure?: string;
};

function used(total: number, available: number, source: string): MemoryReading {
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    !Number.isSafeInteger(available) ||
    available < 0 ||
    available > total
  )
    return { memory: NaN, source };
  return { memory: (100 * (total - available)) / total, source };
}

function probe(path: string): string {
  if (path === '/proc/meminfo') return fs.readFileSync(path, 'utf8');
  const args =
    path === '/usr/sbin/sysctl'
      ? ['-n', 'kern.memorystatus_vm_pressure_level']
      : [];
  return execFileSync(path, args, { encoding: 'utf8', timeout: 2000 });
}

export function memoryReading(
  platform: string,
  read = probe,
  total = os.totalmem(),
): MemoryReading {
  try {
    if (platform === 'linux') {
      const info = read('/proc/meminfo');
      return used(
        Number(/^MemTotal:\s*(\d+) kB$/m.exec(info)?.[1]),
        Number(/^MemAvailable:\s*(\d+) kB$/m.exec(info)?.[1]),
        'Linux MemAvailable',
      );
    }
    if (platform === 'darwin') {
      const stats = read('/usr/bin/vm_stat');
      const pageSize = Number(/page size of (\d+) bytes/.exec(stats)?.[1]);
      const free = Number(/^Pages free:\s*(\d+)\.$/m.exec(stats)?.[1]);
      const inactive = Number(/^Pages inactive:\s*(\d+)\.$/m.exec(stats)?.[1]);
      const speculative = Number(
        /^Pages speculative:\s*(\d+)\.$/m.exec(stats)?.[1],
      );
      const files = Number(/^File-backed pages:\s*(\d+)\.$/m.exec(stats)?.[1]);
      // File backing and queue membership overlap. Bound the cache estimate
      // by both counts so inactive anonymous pages alone cannot buy a start.
      const cache = Math.min(files, inactive + speculative);
      const level = read('/usr/sbin/sysctl').trim();
      if (!['1', '2', '4'].includes(level) || !pageSize) return { memory: NaN };
      return {
        ...used(
          total,
          (free + cache) * pageSize,
          'macOS free + estimated file cache',
        ),
        pressure:
          level === '1' ? 'normal' : level === '2' ? 'warning' : 'critical',
      };
    }
    return used(total, os.freemem(), 'free memory');
  } catch {
    return { memory: NaN };
  }
}

// CLI children run outside the worker's module mocks. Both the watch warning
// and the mover's check for room use the worker fixture (session-env-setup.ts).
const testHost = { cpu: 0, memory: 50, free: 50 };
function useTestHost() {
  const fixture = process.env.CREWMILL_TEST_WATCH;
  return fixture === undefined ? Boolean(process.env.VITEST) : fixture === '1';
}

// Keep the process scan off the builder admission path.
export function processReading() {
  return useTestHost() ? undefined : hostMemory();
}

export function hostReadings(dir: string) {
  if (useTestHost()) return { ...testHost };
  const cpu = (100 * os.loadavg()[0]!) / Math.max(1, os.cpus().length);
  const reading = memoryReading(os.platform());
  return { cpu, ...reading, free: freeDiskPercent(dir) };
}

export function freeDiskPercent(dir: string) {
  if (useTestHost()) return testHost.free;
  try {
    const { bavail, blocks } = fs.statfsSync(dir);
    if (blocks > 0) return (100 * bavail) / blocks;
  } catch {
    // A missing reading holds additional starts until the next pass.
  }
  return null;
}
