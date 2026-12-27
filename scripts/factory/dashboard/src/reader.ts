// One long-lived reader per project keeps the snapshot and log cursor across
// bursts. Only completed versions cross over to the request thread.
import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.ts';

const port = parentPort!;
const { fixed, ...options } = workerData;
const store = new Store({
  ...options,
  now: fixed === undefined ? undefined : () => fixed,
});

function publish(tick: boolean) {
  const before = store.snapshot;
  const changed = store.refresh(tick);
  // /api/state can change even when every displayed field stays identical.
  if (!changed && before === store.snapshot) return;
  const { snapshot, model, views, version } = store;
  port.postMessage({ snapshot, model, views, version });
}

let timer: NodeJS.Timeout | undefined;
let tick = false;
port.on('message', (reason: string) => {
  tick ||= reason === 'tick';
  // Bound the wait even if the directory keeps changing.
  timer ??= setTimeout(() => {
    timer = undefined;
    publish(tick);
    tick = false;
  }, 100);
});
publish(false);
