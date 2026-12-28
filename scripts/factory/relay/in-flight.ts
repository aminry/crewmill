import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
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
      if (
        !requests ||
        typeof requests !== 'object' ||
        Array.isArray(requests) ||
        Object.values(requests).some(
          (owner) =>
            !owner ||
            typeof owner.session !== 'string' ||
            !Number.isSafeInteger(owner.pid) ||
            owner.pid <= 1 ||
            typeof owner.start !== 'string',
        )
      )
        throw Error('invalid request owner');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw Error(
          'cannot read ' +
            file +
            '. Restore a valid copy before restarting the relay or recycling builders.',
          { cause: error },
        );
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
  if (!start) {
    if (processAlive(pid)) throw Error('cannot read relay child start time');
    return () => {};
  }
  update(home, (requests) => {
    requests[id] = { session, pid, start };
  });
  return () =>
    update(home, (requests) => {
      delete requests[id];
    });
}

/** Only the hard stop of a running turn cancels requests. An upstream
 * write may have already happened. Preserve that uncertainty across restarts. */
export function terminateRequests(home: string, session: string) {
  update(home, (requests) => {
    for (const owner of Object.values(requests)) {
      if (owner.session !== session) continue;
      const start = processStart(owner.pid);
      if (!owner.start || !start) {
        if (processAlive(owner.pid))
          throw Error('cannot confirm relay child start time');
        continue;
      }
      if (start !== owner.start) continue;
      try {
        process.kill(-owner.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      appendFileSync(
        join(home, 'relay.log'),
        new Date().toISOString() +
          ' session=' +
          session +
          ' forced stop: outcome unknown\n',
        { mode: 0o600 },
      );
    }
  });
}
