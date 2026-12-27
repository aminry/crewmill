// The scratch root is shared by the installation's projects, builders and
// checkouts. Each serialized lane signals before waiting for the suite turn,
// so a queue draft waiting behind local work already holds fresh starts.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { lockHolder, takeLock } from './lock.ts';

const reservation = (scratch: string, lane: 'queue' | 'pulls') =>
  join(scratch, `contract-priority-${lane}.lock`);

export function reserveContract(scratch: string, lane: 'queue' | 'pulls') {
  mkdirSync(scratch, { recursive: true });
  return takeLock(reservation(scratch, lane));
}

export function contractDue(scratch: string) {
  return (['queue', 'pulls'] as const).some(
    (lane) => lockHolder(reservation(scratch, lane)).state === 'held',
  );
}
