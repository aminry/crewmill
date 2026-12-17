// How many test files run at once. Each worker starts its own chains of
// subprocesses, so on a Mac which other sessions are already loading, more
// workers mostly make every clock-bounded chain wait longer (product #4848).
// A run takes the cores that are free when it starts: at least 4, so a full
// run still ends in minutes, and at most 8, past which an idle Mac ran the
// suite no faster. A small machine keeps Vitest's own default, one per core
// less one.

export function testWorkers(cores: number, load: number): number {
  const free = cores - Math.ceil(load);
  return Math.max(1, Math.min(cores - 1, 8, Math.max(4, free)));
}
