import { writeSync } from 'node:fs';
import { workerData } from 'node:worker_threads';
import { fleetProgress, scheduleFleetReports } from './fleet-progress.ts';

// Worker stderr is normally forwarded through the blocked main thread.
function report() {
  const detail = fleetProgress(
    workerData as string,
    undefined,
    Date.now(),
    process.pid,
  );
  if (detail) writeSync(2, `Slow ${detail}\n`);
}

scheduleFleetReports(report);
