import { hostReadings } from './host-readings.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { hostDefaults } from './project-operations.ts';
import { TASK_PROJECT } from './project.ts';

export function diskLines() {
  const floor = TASK_PROJECT.minFreeDiskPct ?? hostDefaults.minFreeDiskPct;
  const warning = Math.min(100, floor + 5);
  const early = Math.min(
    100,
    Math.max(
      warning + 1,
      TASK_PROJECT.sweepFreeDiskPct ?? hostDefaults.sweepFreeDiskPct,
    ),
  );
  return { floor, warning, early };
}

export function diskWarning(free: number | null) {
  const { floor, warning } = diskLines();
  if (free === null || !Number.isFinite(free) || free > warning) return [];
  return [
    `ACTION disk-low factory:disk floor-${floor}% ${free.toFixed(2)}% free, additional builder starts pause at ${floor}%`,
  ];
}

export function memoryHold(pressure: string | undefined) {
  return pressure === 'warning' || pressure === 'critical'
    ? 'macOS memory pressure ' + pressure
    : null;
}

export function hostHold(reading = hostReadings(PRODUCT_DIR)): string | null {
  const { cpu, memory, free, pressure } = reading;
  const { maxCpuLoadPct, maxMemoryUsedPct, minFreeDiskPct } = {
    ...hostDefaults,
    ...TASK_PROJECT,
  };
  if (!Number.isFinite(cpu)) return 'CPU load unavailable';
  if (!Number.isFinite(memory)) return 'memory use unavailable';
  if (cpu >= maxCpuLoadPct)
    return `CPU load ${cpu.toFixed(1)}% reaches ${maxCpuLoadPct}%`;
  const hold = memoryHold(pressure);
  if (hold) return hold;
  if (memory >= maxMemoryUsedPct)
    return `memory use ${memory.toFixed(1)}% reaches ${maxMemoryUsedPct}%`;
  if (free === null || !Number.isFinite(free)) return 'free disk unavailable';
  if (free <= minFreeDiskPct)
    return `free disk ${free.toFixed(1)}% at or below ${minFreeDiskPct}%`;
  return null;
}

export function hostStatus() {
  const reading = hostReadings(PRODUCT_DIR);
  const { memory, source, pressure } = reading;
  const available = Number.isFinite(memory)
    ? `${(100 - memory).toFixed(1)}% available`
    : 'unavailable';
  return {
    hold: hostHold(reading),
    summary: `Host memory: ${available}${source ? ` (${source})` : ''}${pressure ? `, pressure ${pressure}` : ''}`,
  };
}
