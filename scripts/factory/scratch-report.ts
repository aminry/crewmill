import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writePrivate } from './seat-state.ts';
import { owners } from './scratch-owners.ts';
import { rootFault, sharedScratchRoot } from './scratch.ts';

const reading = (home: string) => join(home, 'scratch-size.json');

interface Sample {
  bytes: number;
  at: number;
}
interface Cache {
  root: string;
  cursor: string;
  sizes: Record<string, Sample>;
  entries: number;
}
function readCache(home: string, root: string): Cache {
  try {
    const value = JSON.parse(readFileSync(reading(home), 'utf8'));
    if (
      value.root === root &&
      typeof value.cursor === 'string' &&
      value.sizes &&
      Number.isSafeInteger(value.entries)
    )
      return value;
  } catch {
    /* The next sweep creates a new sample. */
  }
  return { root, cursor: '', sizes: {}, entries: 0 };
}

// Rotate after each attempt, including refusals. A busy child cannot starve
// later siblings, and a partial read never replaces a completed reading.
export function measureScratch(
  home: string,
  root: string,
  now = new Date(),
  limit = 16,
) {
  try {
    if (rootFault(root, { uid: process.getuid!(), home: homedir() })) return;
    const cache = readCache(home, root);
    const folders = readdirSync(root).sort();
    const next = folders.findIndex((name) => name > cache.cursor);
    const start = next < 0 ? 0 : next;
    const batch = folders
      .slice(start)
      .concat(folders.slice(0, start))
      .slice(0, limit);
    const sizes: Record<string, Sample> = Object.create(null);
    for (const name of folders) {
      const prior = cache.sizes[name];
      if (
        prior &&
        Number.isSafeInteger(prior.bytes) &&
        prior.bytes >= 0 &&
        Number.isSafeInteger(prior.at)
      )
        sizes[name] = prior;
    }
    if (batch.length) {
      const result = spawnSync(
        'nice',
        [
          '-n',
          '15',
          'python3',
          '-I',
          join(import.meta.dirname, 'sweep-size.py'),
          root,
          '12000',
          'rotate',
        ],
        {
          input: JSON.stringify(batch.map((name) => join(root, name))),
          encoding: 'utf8',
          timeout: 15000,
          killSignal: 'SIGKILL',
          maxBuffer: 8192,
        },
      );
      if (result.status === 0) {
        const lines = result.stdout.trim().split('\n');
        if (lines.length === batch.length)
          batch.forEach((name, i) => {
            const text = lines[i]!;
            if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text)))
              sizes[name] = { bytes: Number(text), at: now.getTime() };
          });
      }
    }
    writePrivate(
      reading(home),
      JSON.stringify({
        root,
        sizes,
        entries: folders.length,
        cursor: batch.at(-1) ?? '',
      }),
    );
  } catch {
    /* Preserve the previous cache if a pass was interrupted. */
  }
}
function amount(bytes: number) {
  return (
    (bytes / 1024 ** 2).toFixed(1) +
    (process.platform === 'darwin' ? ' MiB private' : ' MiB apparent')
  );
}
function age(sample: Sample, now: Date) {
  return (
    Math.max(0, Math.floor((now.getTime() - sample.at) / 60000)) + ' min ago'
  );
}
export function scratchStatus(home: string, now = new Date()) {
  const root = sharedScratchRoot();
  const cache = readCache(home, root);
  const samples = Object.values(cache.sizes).filter(
    (row) =>
      Number.isSafeInteger(row?.bytes) &&
      row.bytes >= 0 &&
      Number.isSafeInteger(row.at),
  );
  const oldest = samples.reduce<Sample | undefined>(
    (oldest, one) => (!oldest || one.at < oldest.at ? one : oldest),
    undefined,
  );
  const size = oldest
    ? amount(samples.reduce((total, item) => total + item.bytes, 0)) +
      ' (' +
      samples.length +
      '/' +
      cache.entries +
      ' entries, oldest ' +
      age(oldest, now) +
      ')'
    : 'awaiting first measurement';
  try {
    const problems: string[] = [];
    const rows = owners(home, (line) => problems.push(line)).filter(
      (row) => row.root === root,
    );
    return [
      'Scratch: ' + size + ', ' + rows.length + ' session folders',
      ...problems,
      ...(rows.filter((r) => r.waiting).length
        ? [rows.filter((r) => r.waiting).length + ' waiting']
        : []),
      ...rows.map((row) => {
        const task = row.issue
          ? ' #' + row.issue
          : row.pull
            ? ' ' + row.pull
            : '';
        const state = !row.sessions.length
          ? 'no recorded session'
          : row.fallback
            ? 'retention check'
            : row.sessions.length + ' recorded sessions';
        const sample = cache.sizes[row.name];
        const size =
          sample &&
          Number.isSafeInteger(sample.bytes) &&
          Number.isSafeInteger(sample.at)
            ? amount(sample.bytes) + ' ' + age(sample, now)
            : 'size pending';
        return (
          '  ' +
          row.name +
          ' ' +
          row.role +
          task +
          ': ' +
          (row.waiting ?? state) +
          ' (' +
          size +
          ')'
        );
      }),
    ];
  } catch {
    return ['Scratch: ' + size + ', ownership unreadable'];
  }
}
