import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { processAlive, processStart, withLock, type Owner } from '../lock.ts';

interface RequestOwner extends Owner {
  session: string;
}

// Several hosts and a restarting relay can share the installation. Reap by
// child identity, so a request survives the relay that started it.
function update(
  home: string,
  change: (requests: Record<string, RequestOwner>) => void,
) {
  const dir = join(home, 'relay');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'in-flight.json');
  withLock(file + '.lock', () => {
    let requests: Record<string, RequestOwner> = {};
    try {
      requests = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const before = JSON.stringify(requests);
    for (const [id, owner] of Object.entries(requests)) {
      if (!processAlive(owner.pid)) delete requests[id];
      else {
        const start = processStart(owner.pid);
        if (start && owner.start && start !== owner.start) delete requests[id];
      }
    }
    change(requests);
    const after = JSON.stringify(requests);
    if (after !== before) {
      const tmp = file + '.' + randomUUID();
      writeFileSync(tmp, after, { mode: 0o600 });
      renameSync(tmp, file);
    }
  });
}

/** A restarted relay also calls this without a session to sweep dead children. */
export function relayBusy(home: string, session?: string): boolean {
  let busy = false;
  update(home, (requests) => {
    busy = Object.values(requests).some((owner) => owner.session === session);
  });
  return busy;
}

export function trackRequest(home: string, session: string, pid: number) {
  const id = randomUUID();
  const start = processStart(pid);
  if (!start && processAlive(pid))
    throw Error('cannot read relay child start time');
  update(home, (requests) => {
    requests[id] = { session, pid, start };
  });
  return () =>
    update(home, (requests) => {
      delete requests[id];
    });
}
