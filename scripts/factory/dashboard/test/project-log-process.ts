// A test-only inspector with its project's configuration loaded once. Read
// the log and committed owner keys afresh on every request.
import { runDoctor } from '../../doctor.ts';
import { factoryPaths } from '../../log.ts';
import { current, writeSnapshot } from '../../state.ts';

const paths = factoryPaths();
const operations = {
  snapshot: () => writeSnapshot(paths),
  state: () => current(paths),
  doctor: () => runDoctor({ paths }),
};

export type ProjectLogOperation = keyof typeof operations;
export type ProjectLogResult<T extends ProjectLogOperation> = ReturnType<
  (typeof operations)[T]
>;

if (!process.send)
  throw new Error('Project log inspector needs an IPC channel');
process.on('message', (operation: ProjectLogOperation) => {
  process.send!(operations[operation]());
});
process.once('disconnect', () => process.exit(0));
