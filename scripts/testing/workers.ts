// How many test files run at once. Each worker starts its own chains of
// subprocesses, so on a shared host which other sessions are already loading,
// more workers mostly make every clock-bounded chain wait longer.
//
// A run on a shared host keeps back as many of the free cores as the host's
// one-minute load, but takes at least half of them, rounded up: the host's
// other work comes in bursts that average smooths over, and a run that took
// every core free at its start left none for them. On an 18-core Mac at loads
// of 12 to 20, five workers ran a contract test of eleven CLI runs 1.5 times as
// long as two did and eight workers twice as long, while the suite ran no
// faster with eight than with five; over the installation's contract runs,
// that test passed 25 of its 30 seconds in 17 of the 131 runs whose suite ran
// three files or more at once on average, and in none of the 57 that ran fewer
// (issue 148).
// An idle host keeps every core, up to 8, past which an idle Mac ran the suite
// no faster, and one less than the cores on a small machine.
//
// A dedicated single-job CI runner, whose load average reflects prior
// sequential steps or a container host rather than competing local sessions,
// keeps a floor of 4 instead.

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
  const busy = Math.ceil(currentLoad);
  const free = Math.max(0, available - busy);
  const wanted = options.dedicatedCi
    ? Math.max(4, free)
    : Math.max(free - busy, Math.ceil(free / 2));
  return Math.max(1, Math.min(available - 1, 8, wanted));
}
