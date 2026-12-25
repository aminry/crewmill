// How many test files run at once. Each worker starts its own chains of
// subprocesses, so on a shared host which other sessions are already loading,
// more workers mostly make every clock-bounded chain wait longer.
// A run takes the cores that are free when it starts: down to 1 when host load
// saturates a shared machine so subprocess-spawning tests do not starve each
// other, and at most 8, past which an idle Mac ran the suite no faster. A
// dedicated single-job CI runner (whose load average reflects prior sequential
// steps or a container host rather than competing local sessions) keeps a floor
// of 4, capped at one worker per core less one on a small machine.

export interface TestWorkersOptions {
  /**
   * True on a dedicated single-job CI runner (`GITHUB_ACTIONS=true`), where
   * loadavg reflects prior sequential steps or a container host rather than
   * competing local sessions. Keeps a floor of 4 (capped at cores - 1).
   */
  dedicatedCi?: boolean;
}

export function testWorkers(
  cores: number,
  load: number,
  options: TestWorkersOptions = {},
): number {
  const available = Number.isFinite(cores) ? Math.max(1, Math.floor(cores)) : 1;
  const currentLoad = Number.isNaN(load) ? 0 : Math.max(0, load);
  const free = available - Math.ceil(currentLoad);
  const floor = options.dedicatedCi ? 4 : 1;
  return Math.max(1, Math.min(available - 1, 8, Math.max(floor, free)));
}
