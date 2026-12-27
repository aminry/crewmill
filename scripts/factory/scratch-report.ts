import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writePrivate } from './seat-state.ts';
import { owners } from './session-scratch.ts';
import { rootFault, sharedScratchRoot } from './scratch.ts';

const reading = (home: string) => join(home, 'scratch-size.json');

// The hourly sweep owns this work. An incomplete scan must leave the last
// complete sample and its original timestamp intact.
export function measureScratch(home: string, root: string) {
  try {
    if (rootFault(root, { uid: process.getuid!(), home: homedir() })) return;
    const result = spawnSync(
      'nice',
      [
        '-n',
        '15',
        'python3',
        '-I',
        join(import.meta.dirname, 'sweep-size.py'),
        root,
        '240000',
      ],
      {
        input: JSON.stringify([root]),
        encoding: 'utf8',
        timeout: 245_000,
        killSignal: 'SIGKILL',
      },
    );
    if (result.status !== 0 || !/^\d+$/.test(result.stdout.trim())) return;
    const bytes = Number(result.stdout);
    if (!Number.isSafeInteger(bytes)) return;
    writePrivate(
      reading(home),
      JSON.stringify({ root, bytes, at: Date.now() }),
    );
  } catch {
    // A read or cache failure must not change the sweep result.
  }
}

function cachedSize(home: string, root: string, now: Date) {
  try {
    const sample = JSON.parse(readFileSync(reading(home), 'utf8'));
    if (
      sample.root === root &&
      Number.isSafeInteger(sample.bytes) &&
      sample.bytes >= 0 &&
      Number.isSafeInteger(sample.at) &&
      sample.at > 0
    ) {
      const age = Math.max(0, Math.floor((now.getTime() - sample.at) / 60_000));
      const units =
        process.platform === 'darwin' ? 'MiB private' : 'MiB apparent';
      return (
        (sample.bytes / 1024 ** 2).toFixed(1) +
        ' ' +
        units +
        ' (' +
        age +
        ' min ago)'
      );
    }
  } catch {
    // The first successful background pass publishes this file.
  }
  return 'size unavailable (awaiting first measurement)';
}

export function scratchStatus(home: string, now = new Date()) {
  const root = sharedScratchRoot();
  const size = cachedSize(home, root, now);
  try {
    const rows = owners(home).filter((row) => row.root === root);
    return [
      'Scratch: ' + size + ', ' + rows.length + ' session folders',
      ...rows.map((row) => {
        const task = row.issue
          ? ' #' + row.issue
          : row.pull
            ? ' ' + row.pull
            : '';
        const state = row.creating
          ? 'creating'
          : row.pending
            ? 'launch pending'
            : row.sessions.length + ' recorded sessions';
        return '  ' + row.name + ' ' + row.role + task + ': ' + state;
      }),
    ];
  } catch {
    return ['Scratch: ' + size + ', ownership unreadable'];
  }
}
