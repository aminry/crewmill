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
  | Pick<Store, 'snapshot' | 'model' | 'views' | 'analyticsDigest'>
  | { failure: string }
  | 'unchanged';

function publish(tick: boolean) {
  const before = store.snapshot;
  try {
    const changed = store.refresh(tick);
    // An unchanged check still acknowledges the poll for the health deadline.
    if (!changed && before === store.snapshot) {
      port.postMessage('unchanged');
      return;
    }
    const { snapshot, model, views, analyticsDigest } = store;
    port.postMessage({ snapshot, model, views, analyticsDigest });
  } catch (error) {
    // Rotation can race open(). Discard any partially advanced cursor and
    // retry from the snapshot on the next poll.
    store = createStore();
    // Filesystem errors carry the operation and errno. Omit paths and input
    // fragments from parser exceptions.
    const { code, syscall, name } =
      error instanceof Error ? (error as NodeJS.ErrnoException) : {};
    port.postMessage({
      failure:
        [syscall, code ?? name].filter(Boolean).join(' ') || 'read failed',
    });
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
