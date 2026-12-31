import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { backup } from './backup.ts';
import { checkoutProgramDirectory } from './program-directory.ts';
import { ownProjectRevision } from './project-bootstrap.ts';
import { loadProjectSnapshot } from './project-file.ts';
import { projectHome, readRegistry, refuseRealHome } from './projects.ts';

function targets(root: string) {
  refuseRealHome(root, process.env);
  const dir = join(root, 'backup');
  const registry = readRegistry(root);
  if (!registry) return [{ id: undefined, home: root, dir }];
  // Priority can change. The installation home owns the pre-registry snapshots.
  return registry.projects.map((entry) => {
    const home = projectHome(root, entry);
    return {
      id: entry.id,
      home,
      dir: home === root ? dir : join(dir, 'projects', entry.id),
    };
  });
}

export function projectBackupDirectory(root: string, home: string) {
  return targets(root).find((target) => target.home === home)?.dir;
}

function checkBackupFolders(root: string, dir: string) {
  // Retention and partial cleanup must stay inside this project's tree.
  const base = join(root, 'backup');
  const parents = dir === base ? [base] : [base, join(base, 'projects'), dir];
  for (const path of [...parents, join(dir, 'factory'), join(dir, 'program')]) {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found && !found.isDirectory())
      throw new Error('invalid backup directory');
  }
}

function registeredProgram(home: string) {
  if (!lstatSync(home).isDirectory()) throw Error('invalid project home');
  const checkout = join(home, 'product');
  try {
    const { config } = loadProjectSnapshot(
      checkout,
      ownProjectRevision(checkout),
    );
    return checkoutProgramDirectory({}, checkout, config.product.programDir);
  } catch {
    // A configuration error can include source text. Keep it out of backup.log.
    throw new Error('cannot read project settings in the product checkout');
  }
}

export async function backupInstallation(
  root: string,
  out: (line: string) => void,
  day = new Date().toISOString().slice(0, 10),
  keep?: number,
) {
  if (existsSync(join(root, 'backup.off'))) {
    out('backup: off: backup.off is there');
    return 0;
  }
  let status = 0;
  for (const { id, home, dir } of targets(root)) {
    const report = (line: string) =>
      out(id === undefined ? line : id + ': ' + line);
    try {
      refuseRealHome(home, process.env);
      const source =
        id === undefined
          ? (await import('./product.ts')).programDirectory()
          : registeredProgram(home);
      if (!source) throw Error('cannot find the product program directory');
      checkBackupFolders(root, dir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // An hourly tick and a manual retry share the same partial names.
      const result = withLock(join(dir, 'backup.lock'), () =>
        backup({
          source,
          factoryHome: home,
          backupDir: dir,
          day,
          keep,
          out: report,
        }),
      );
      if (result.kind === 'refused') status = 1;
    } catch (error) {
      report('backup: failed: ' + (error as Error).message);
      status = 1;
    }
  }
  return status;
}

export function backupWarnings(root: string, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86400000).toISOString().slice(0, 10);
  const warnings: string[] = [];
  for (const { id, dir } of targets(root)) {
    try {
      checkBackupFolders(root, dir);
      const complete = [today, yesterday].some((day) =>
        ['program', 'factory'].every((part) =>
          lstatSync(join(dir, part, day), {
            throwIfNoEntry: false,
          })?.isDirectory(),
        ),
      );
      if (!complete)
        warnings.push(
          'warning: ' +
            (id ?? 'local') +
            ': no complete backup today or yesterday (UTC)',
        );
    } catch {
      warnings.push(
        'warning: ' + (id ?? 'local') + ': cannot read backup snapshots',
      );
    }
  }
  return warnings;
}
