import { existsSync } from 'node:fs';
import type { Command } from '../command-registry.ts';

export default {
  installation: true,
  names: ['backup'],
  usage: [
    "crewmill backup                   once a day, a dated snapshot of the program folder into the factory home's backup/ (backup.ts; backup.off stops it)",
  ],
  async run(rest) {
    if (rest.length) {
      process.stderr.write('usage: crewmill backup\n');
      return 2;
    }
    const { installationRoot, registryPath } = await import('../projects.ts');
    const { backupInstallation } = await import('../installation-backup.ts');
    let root = installationRoot();
    if (!existsSync(registryPath(root))) {
      const { commandPaths } = await import('../command-registry.ts');
      root = (await commandPaths()).root;
    }
    return backupInstallation(root, (line) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
  },
} satisfies Command;
