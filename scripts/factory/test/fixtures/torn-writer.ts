// A writer killed mid-write (G5 change 4): it takes the lock, writes half an
// event with no newline, says so, and waits to be killed while holding the lock.
//   node torn-writer.ts <factory home>
import { appendFileSync } from 'node:fs';
import { withLock } from '../../lock.ts';
import { factoryPaths } from '../../log.ts';

const paths = factoryPaths({ FACTORY_HOME: process.argv[2] });
withLock(paths.lock, () => {
  appendFileSync(paths.log, '{"v":1,"ts":"2026-12-01T10:00:00Z","by":"platf');
  process.stdout.write('torn\n');
  // Hold the lock until the test kills this process.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
});
