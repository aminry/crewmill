import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['backup'],
  usage: [
    "crewmill backup                   once a day, a dated snapshot of the program folder into the factory home's backup/ (backup.ts; backup.off stops it)",
  ],
  async run(rest) {
    const { ensureRoot } = await import('../log.ts');
    const { backup } = await import('../backup.ts');
    const { programDirectory } = await import('../product.ts');

    const paths = await commandPaths();
    if (rest.length) {
      process.stderr.write('usage: crewmill backup\n');
      return 2;
    }
    const program = programDirectory();
    if (!program) {
      process.stderr.write(
        'factory: the product program directory must be found\n',
      );
      return 2;
    }
    ensureRoot(paths);
    if (existsSync(join(paths.root, 'backup.off'))) {
      process.stdout.write(
        `${new Date().toISOString()} backup: off: backup.off is there\n`,
      );
      return 0;
    }
    const result = backup({
      source: program,
      backupDir: join(paths.root, 'backup'),
      factoryHome: paths.root,
      day: new Date().toISOString().slice(0, 10),
      out: (line) =>
        process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    });
    return result.kind === 'refused' ? 1 : 0;
  },
} satisfies Command;
