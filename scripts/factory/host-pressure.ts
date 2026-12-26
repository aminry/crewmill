import { hostReadings } from './host-readings.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { hostDefaults } from './project-operations.ts';
import { TASK_PROJECT } from './project.ts';

export function hostHold(): string | null {
  const { cpu, memory, free } = hostReadings(PRODUCT_DIR);
  const { maxCpuLoadPct, maxMemoryUsedPct, minFreeDiskPct } = {
    ...hostDefaults,
    ...TASK_PROJECT,
  };
  if (!Number.isFinite(cpu)) return 'CPU load unavailable';
  if (!Number.isFinite(memory)) return 'memory use unavailable';
  if (cpu >= maxCpuLoadPct)
    return `CPU load ${cpu.toFixed(1)}% reaches ${maxCpuLoadPct}%`;
  if (memory >= maxMemoryUsedPct)
    return `memory use ${memory.toFixed(1)}% reaches ${maxMemoryUsedPct}%`;
  if (free === null || !Number.isFinite(free)) return 'free disk unavailable';
  if (free <= minFreeDiskPct)
    return `free disk ${free.toFixed(1)}% at or below ${minFreeDiskPct}%`;
  return null;
}
