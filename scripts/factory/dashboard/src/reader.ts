// One long-lived reader per project keeps the snapshot and log cursor across
// bursts. Only completed versions cross over to the request thread.
import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.ts';

const port = parentPort!;
const { fixed, ...options } = workerData;
const createStore = () =>
  new Store({
    ...options,
    now: fixed === undefined ? undefined : () => fixed,
  });

let store = createStore();
export type ReaderUpdate =
  Pick<Store, 'snapshot' | 'model' | 'views'> | 'failed' | 'unchanged';

function publish(tick: boolean) {
  const before = store.snapshot;
  try {
    const changed = store.refresh(tick);
    // An unchanged check still acknowledges the poll for the health deadline.
    if (!changed && before === store.snapshot) {
      port.postMessage('unchanged');
      return;
    }
    const { snapshot, model, views } = store;
    port.postMessage({ snapshot, model, views });
  } catch {
    // Rotation can race open(). Discard any partially advanced cursor and
    // retry from the snapshot on the next poll.
    store = createStore();
    port.postMessage('failed');
  }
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
