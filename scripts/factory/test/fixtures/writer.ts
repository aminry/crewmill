// A writer process for the concurrency test: appends `count` events, one per
// lock, as `crewmill-task` does.
//   node writer.ts <factory home> <writer number> <count>
import { factoryPaths, appendLines } from '../../log.ts';

const [home, writer, count] = process.argv.slice(2);
const paths = factoryPaths({ FACTORY_HOME: home });
for (let index = 0; index < Number(count); index += 1)
  appendLines(paths, [
    JSON.stringify({
      v: 1,
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      by: 'platform:b1b75648',
      op: 'note',
      subject: `pr:${Number(writer) + 1}`,
      note: `writer ${writer} event ${index}`,
    }),
  ]);
