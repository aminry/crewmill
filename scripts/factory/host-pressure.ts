import { hostReadings } from './host-readings.ts';
import { TASK_PROJECT } from './project.ts';

export function hostHold(): string | null {
  const { cpu, memory, free } = hostReadings();
  const { maxCpuLoadPct, maxMemoryUsedPct, minFreeDiskPct } = TASK_PROJECT;
  if (cpu >= maxCpuLoadPct)
    return `CPU load ${cpu.toFixed(1)}% reaches ${maxCpuLoadPct}%`;
  if (memory >= maxMemoryUsedPct)
    return `memory use ${memory.toFixed(1)}% reaches ${maxMemoryUsedPct}%`;
  if (free === null) return 'free disk unavailable';
  if (free <= minFreeDiskPct)
    return `free disk ${free.toFixed(1)}% at or below ${minFreeDiskPct}%`;
  return null;
}
