// The scratch root is shared by the installation's projects, builders and
// checkouts. Each serialized lane signals before waiting for the suite turn,
// so a queue draft waiting behind local work already holds fresh starts.
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { lockHolder, takeLock } from './lock.ts';
import { rootFault } from './scratch-root.ts';

const reservation = (scratch: string, lane: 'queue' | 'pulls') =>
  join(scratch, `contract-priority-${lane}.lock`);

export function reserveContract(scratch: string, lane: 'queue' | 'pulls') {
  return takeLock(reservation(scratch, lane), { timeoutMs: 1 });
}

export function contractDue(scratch: string) {
  // A builder can inherit an arbitrary path. Read lock owners only where
  // the job itself is permitted to write them.
  if (rootFault(scratch, { uid: process.getuid!(), home: homedir() }) !== null)
    return false;
  // A session stores its own files in a child but yields the shared lane.
  if (
    /^(session|review)-[a-zA-Z0-9_-]+$/.test(basename(scratch)) &&
    existsSync(join(scratch, '.factory-session'))
  ) {
    scratch = dirname(scratch);
    if (
      rootFault(scratch, { uid: process.getuid!(), home: homedir() }) !== null
    )
      return false;
  }
  return (['queue', 'pulls'] as const).some(
    (lane) => lockHolder(reservation(scratch, lane)).state === 'held',
  );
}
