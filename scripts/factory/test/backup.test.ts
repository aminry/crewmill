// Real folders in a temporary tree: a program folder, and the backup folder the
// snapshots go in. Nothing here reads or writes the real factory home.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { takeLock } from '../lock.ts';
import {
  backupInstallation,
  backupWarnings,
  projectBackupDirectory,
} from '../installation-backup.ts';
import { projectFixture } from './project-fixture.ts';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  backup,
  backupCheckoutLines,
  KEEP_DAYS,
  snapshots,
} from '../backup.ts';

function setup() {
  const top = testTempDir('backup-');
  const source = join(top, 'program');
  const backupDir = join(top, 'home', 'backup');
  mkdirSync(join(source, 'handover'), { recursive: true });
  writeFileSync(join(source, 'team-brief.md'), 'brief\n');
  writeFileSync(join(source, 'how-we-work.md'), 'rules\n');
  writeFileSync(join(source, 'handover', 'platform.md'), 'handover one\n');
  writeFileSync(join(source, '.DS_Store'), 'junk');
  const lines: string[] = [];
  const take = (day: string, keep?: number) =>
    backup({ source, backupDir, day, keep, out: (line) => lines.push(line) });
  const snap = (day: string, ...path: string[]) =>
    join(backupDir, 'program', day, ...path);
  return { top, source, backupDir, lines, take, snap };
}
/** Change a file the way an agent does: new content, a later modification time. */
const edit = (path: string, text: string, secondsLater = 5) => {
  writeFileSync(path, text);
  const when = new Date(Date.now() + secondsLater * 1000);
  utimesSync(path, when, when);
};

describe('the first snapshot', () => {
  test('is a full copy of the program folder, without .DS_Store', () => {
    const t = setup();
    const result = t.take('2026-12-07');
    expect(result).toMatchObject({ kind: 'done', day: '2026-12-07' });
    expect(readFileSync(t.snap('2026-12-07', 'team-brief.md'), 'utf8')).toBe(
      'brief\n',
    );
    expect(
      readFileSync(t.snap('2026-12-07', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover one\n');
    expect(existsSync(t.snap('2026-12-07', '.DS_Store'))).toBe(false);
    expect(readFileSync(join(t.backupDir, 'last'), 'utf8')).toBe(
      '2026-12-07 files=3 copied=3 linked=0 links=0\n',
    );
  });

  test('keeps the modification time of each file', () => {
    const t = setup();
    const old = new Date('2026-11-24T12:00:00Z');
    utimesSync(join(t.source, 'handover', 'platform.md'), old, old);
    t.take('2026-12-07');
    expect(
      statSync(t.snap('2026-12-07', 'handover', 'platform.md')).mtimeMs,
    ).toBe(old.getTime());
  });

  test('copies a symbolic link as a link and follows none', () => {
    const t = setup();
    symlinkSync('/etc/hosts', join(t.source, 'outside'));
    symlinkSync('handover', join(t.source, 'inside'));
    const result = t.take('2026-12-07');
    expect(result).toMatchObject({ counts: { links: 2 } });
    expect(lstatSync(t.snap('2026-12-07', 'outside')).isSymbolicLink()).toBe(
      true,
    );
    expect(readlinkSync(t.snap('2026-12-07', 'outside'))).toBe('/etc/hosts');
    expect(readlinkSync(t.snap('2026-12-07', 'inside'))).toBe('handover');
  });
});

describe('what a snapshot leaves out', () => {
  const put = (t: ReturnType<typeof setup>, ...path: string[]) => {
    mkdirSync(join(t.source, ...path.slice(0, -1)), { recursive: true });
    writeFileSync(join(t.source, ...path), 'x\n');
  };

  test('every node_modules, as a folder or a link, at any depth', () => {
    const t = setup();
    put(t, 'node_modules', 'pkg', 'index.js');
    put(t, 'task', 'node_modules', 'pkg', 'index.js');
    put(t, 'task', 'notes.md');
    symlinkSync('../node_modules', join(t.source, 'handover', 'node_modules'));
    const result = t.take('2026-12-07');
    expect(result).toMatchObject({ counts: { files: 4, links: 0 } });
    expect(readdirSync(t.snap('2026-12-07')).sort()).toEqual([
      'handover',
      'how-we-work.md',
      'task',
      'team-brief.md',
    ]);
    expect(readdirSync(t.snap('2026-12-07', 'task'))).toEqual(['notes.md']);
    expect(readdirSync(t.snap('2026-12-07', 'handover'))).toEqual([
      'platform.md',
    ]);
  });

  test('a folder holding a .git file or folder, and the line names it', () => {
    const t = setup();
    put(t, 'probe', '.git'); // a git worktree has a file
    put(t, 'probe', 'package.json');
    put(t, 'task', 'clone', '.git', 'HEAD'); // a clone has a folder
    put(t, 'task', 'clone', 'src', 'a.ts');
    put(t, 'task', 'notes.md');
    const result = t.take('2026-12-07');
    expect(result).toMatchObject({
      counts: { files: 4, checkouts: ['probe', 'task/clone'] },
    });
    expect(existsSync(t.snap('2026-12-07', 'probe'))).toBe(false);
    expect(readdirSync(t.snap('2026-12-07', 'task'))).toEqual(['notes.md']);
    expect(t.lines.at(-1)).toMatch(
      /; left out 2 git checkouts: probe, task\/clone$/,
    );
    expect(readFileSync(join(t.backupDir, 'last'), 'utf8')).toBe(
      '2026-12-07 files=4 copied=4 linked=0 links=0 checkouts=2\n',
    );
    expect(backupCheckoutLines(t.backupDir)).toEqual([
      'ACTION backup-checkout-skipped backup:2026-12-07 skipped 2',
    ]);
  });

  test('a single git checkout uses singular wording and clears on the next clean backup (issue 2455)', () => {
    const t = setup();
    put(t, 'probe', '.git');
    put(t, 'probe', 'package.json');
    expect(t.take('2026-12-07')).toMatchObject({
      counts: { files: 3, checkouts: ['probe'] },
    });
    expect(t.lines.at(-1)).toMatch(/; left out 1 git checkout: probe$/);
    expect(backupCheckoutLines(t.backupDir)).toEqual([
      'ACTION backup-checkout-skipped backup:2026-12-07 skipped 1',
    ]);

    // Removing the checkout clears the watch line on the next snapshot.
    unlinkSync(join(t.source, 'probe', '.git'));
    expect(t.take('2026-12-08')).toMatchObject({
      counts: { checkouts: [] },
    });
    expect(backupCheckoutLines(t.backupDir)).toEqual([]);
  });

  test('backupCheckoutLines returns empty when last is missing, clean, zero, or malformed', () => {
    const t = setup();
    expect(backupCheckoutLines(t.backupDir)).toEqual([]);
    mkdirSync(t.backupDir, { recursive: true });
    for (const bad of [
      '',
      '2026-12-07 files=3 copied=3 linked=0 links=0\n',
      '2026-12-07 files=3 copied=3 linked=0 links=0 checkouts=0\n',
      'not-a-date checkouts=2\n',
      '2026-12-07 checkouts=-1\n',
    ]) {
      writeFileSync(join(t.backupDir, 'last'), bad);
      expect(backupCheckoutLines(t.backupDir), bad).toEqual([]);
    }
  });

  test('never the program folder itself, even with a .git of its own', () => {
    const t = setup();
    put(t, '.git', 'HEAD');
    expect(t.take('2026-12-07')).toMatchObject({ kind: 'done' });
    expect(
      readFileSync(t.snap('2026-12-07', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover one\n');
    expect(t.lines.at(-1)).not.toContain('left out');
  });
});

describe('the next day', () => {
  test('holds the new content and keeps the old day as it was', () => {
    const t = setup();
    t.take('2026-12-07');
    edit(join(t.source, 'handover', 'platform.md'), 'handover two\n');
    writeFileSync(join(t.source, 'handover', 'design.md'), 'new\n');
    t.take('2026-12-08');
    expect(
      readFileSync(t.snap('2026-12-08', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover two\n');
    expect(existsSync(t.snap('2026-12-08', 'handover', 'design.md'))).toBe(
      true,
    );
    expect(
      readFileSync(t.snap('2026-12-07', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover one\n');
    expect(existsSync(t.snap('2026-12-07', 'handover', 'design.md'))).toBe(
      false,
    );
  });

  test('a file deleted from the source is gone from the new day and kept in the old one', () => {
    const t = setup();
    t.take('2026-12-07');
    unlinkSync(join(t.source, 'handover', 'platform.md'));
    t.take('2026-12-08');
    expect(existsSync(t.snap('2026-12-08', 'handover', 'platform.md'))).toBe(
      false,
    );
    expect(
      readFileSync(t.snap('2026-12-07', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover one\n');
  });

  test('a file that did not change is a hard link, and one that did is a copy', () => {
    const t = setup();
    t.take('2026-12-07');
    edit(join(t.source, 'handover', 'platform.md'), 'handover two\n');
    const result = t.take('2026-12-08');
    expect(result).toMatchObject({ counts: { copied: 1, linked: 2 } });
    expect(statSync(t.snap('2026-12-08', 'team-brief.md')).ino).toBe(
      statSync(t.snap('2026-12-07', 'team-brief.md')).ino,
    );
    expect(
      statSync(t.snap('2026-12-08', 'handover', 'platform.md')).ino,
    ).not.toBe(statSync(t.snap('2026-12-07', 'handover', 'platform.md')).ino);
  });

  test('a file whose size changed is a copy even when its modification time did not', () => {
    const t = setup();
    const path = join(t.source, 'team-brief.md');
    const fixed = new Date('2026-12-01T00:00:00Z');
    utimesSync(path, fixed, fixed);
    t.take('2026-12-07');
    writeFileSync(path, 'a longer brief\n');
    utimesSync(path, fixed, fixed);
    t.take('2026-12-08');
    expect(readFileSync(t.snap('2026-12-08', 'team-brief.md'), 'utf8')).toBe(
      'a longer brief\n',
    );
  });
});

describe('a pass that must not take a snapshot', () => {
  test('the same day twice takes one', () => {
    const t = setup();
    t.take('2026-12-07');
    edit(join(t.source, 'team-brief.md'), 'brief two\n');
    expect(t.take('2026-12-07')).toEqual({ kind: 'exists', day: '2026-12-07' });
    expect(readFileSync(t.snap('2026-12-07', 'team-brief.md'), 'utf8')).toBe(
      'brief\n',
    );
  });

  test('refuses a program path without the builder handover directory', () => {
    const t = setup();
    t.take('2026-12-07');
    renameSync(join(t.source, 'handover'), join(t.source, 'elsewhere'));
    expect(t.take('2026-12-08')).toMatchObject({ kind: 'refused' });
    expect(t.lines.at(-1)).toContain('handover directory');
    expect(snapshots(join(t.backupDir, 'program'))).toEqual(['2026-12-07']);
    expect(existsSync(t.snap('2026-12-08.partial'))).toBe(false);
  });

  test('backs up an existing program folder without the legacy rules pointer', () => {
    const t = setup();
    unlinkSync(join(t.source, 'how-we-work.md'));
    expect(t.take('2026-12-07')).toMatchObject({ kind: 'done' });
    expect(readFileSync(t.snap('2026-12-07', 'team-brief.md'), 'utf8')).toBe(
      'brief\n',
    );
    expect(
      readFileSync(t.snap('2026-12-07', 'handover', 'platform.md'), 'utf8'),
    ).toBe('handover one\n');
    expect(existsSync(t.snap('2026-12-07', 'how-we-work.md'))).toBe(false);
  });

  test('a folder that is missing is refused', () => {
    const t = setup();
    const result = backup({
      source: join(t.top, 'nowhere'),
      backupDir: t.backupDir,
      day: '2026-12-07',
      out: () => undefined,
    });
    expect(result).toMatchObject({ kind: 'refused' });
    expect(existsSync(join(t.backupDir, 'program'))).toBe(false);
  });

  test.each(['today', '2026-12-7', '../2026-12-07', ''])(
    'the day %j is refused',
    (day) => {
      const t = setup();
      expect(t.take(day)).toMatchObject({ kind: 'refused' });
      expect(existsSync(join(t.backupDir, 'program'))).toBe(false);
    },
  );

  test('a leftover partial snapshot is replaced, and is not taken for a day', () => {
    const t = setup();
    mkdirSync(t.snap('2026-12-07.partial'), { recursive: true });
    writeFileSync(t.snap('2026-12-07.partial', 'stale'), 'old');
    expect(snapshots(join(t.backupDir, 'program'))).toEqual([]);
    expect(t.take('2026-12-07')).toMatchObject({ kind: 'done' });
    expect(existsSync(t.snap('2026-12-07.partial'))).toBe(false);
    expect(existsSync(t.snap('2026-12-07', 'stale'))).toBe(false);
  });

  test('a copy that fails leaves no partial snapshot and keeps the old days', () => {
    const t = setup();
    t.take('2026-12-07');
    writeFileSync(join(t.source, 'cannot-read'), 'x', { mode: 0o000 });
    const result = t.take('2026-12-08');
    // As root a mode 000 file still reads; then the pass simply succeeds.
    if (process.getuid!() !== 0) {
      expect(result).toMatchObject({ kind: 'refused' });
      expect(snapshots(join(t.backupDir, 'program'))).toEqual(['2026-12-07']);
      expect(readdirSync(join(t.backupDir, 'program'))).toEqual(['2026-12-07']);
    }
  });
});

describe('retention', () => {
  test('keeps the newest KEEP_DAYS snapshots and removes older ones after the new one is complete', () => {
    const t = setup();
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
    for (const day of days) t.take(day, 3);
    expect(snapshots(join(t.backupDir, 'program'))).toEqual([
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
    ]);
    // The oldest snapshot's unique files are gone with it; the newer ones are whole.
    expect(readFileSync(t.snap('2026-12-04', 'team-brief.md'), 'utf8')).toBe(
      'brief\n',
    );
    expect(t.lines.at(-1)).toContain('removed 2026-12-01');
  });

  test('never removes a folder that is not named like a date', () => {
    const t = setup();
    mkdirSync(join(t.backupDir, 'program', 'keep-me'), { recursive: true });
    mkdirSync(join(t.backupDir, 'program', '2026-12-01.partial'), {
      recursive: true,
    });
    t.take('2026-12-02', 1);
    t.take('2026-12-03', 1);
    expect(readdirSync(join(t.backupDir, 'program')).sort()).toEqual([
      '2026-12-01.partial',
      '2026-12-03',
      'keep-me',
    ]);
  });

  test('keeps 14 by default', () => {
    expect(KEEP_DAYS).toBe(14);
    const t = setup();
    for (let day = 1; day <= 16; day += 1)
      t.take(`2026-11-${String(day).padStart(2, '0')}`);
    const left = snapshots(join(t.backupDir, 'program'));
    expect(left).toHaveLength(14);
    expect(left[0]).toBe('2026-11-03');
  });

  test('a removed snapshot does not damage the ones that were hard linked to it', () => {
    const t = setup();
    t.take('2026-12-01', 2);
    t.take('2026-12-02', 2);
    t.take('2026-12-03', 2);
    expect(snapshots(join(t.backupDir, 'program'))).toEqual([
      '2026-12-02',
      '2026-12-03',
    ]);
    expect(readFileSync(t.snap('2026-12-02', 'team-brief.md'), 'utf8')).toBe(
      'brief\n',
    );
  });
});

describe('factory home events.jsonl and state.json backup (issue 3485)', () => {
  test('copies events.jsonl and state.json at mode 0600, never hard-links, skips symlinks and unrelated files', () => {
    const t = setup();
    const home = join(t.top, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'events.jsonl'), '{"v":1,"n":1}\n');
    writeFileSync(join(home, 'state.json'), '{"v":1,"subjects":{}}\n');
    writeFileSync(join(home, 'secret.pem'), 'do-not-copy\n');

    const result = backup({
      source: t.source,
      backupDir: t.backupDir,
      factoryHome: home,
      day: '2026-12-10',
      out: (line) => t.lines.push(line),
    });
    expect(result).toMatchObject({
      kind: 'done',
      day: '2026-12-10',
      factory: { copied: ['events.jsonl', 'state.json'], pruned: [] },
    });

    const fSnap = join(t.backupDir, 'factory', '2026-12-10');
    expect(readdirSync(fSnap).sort()).toEqual(['events.jsonl', 'state.json']);
    expect(readFileSync(join(fSnap, 'events.jsonl'), 'utf8')).toBe(
      '{"v":1,"n":1}\n',
    );
    expect(readFileSync(join(fSnap, 'state.json'), 'utf8')).toBe(
      '{"v":1,"subjects":{}}\n',
    );
    expect(statSync(join(fSnap, 'events.jsonl')).mode & 0o777).toBe(0o600);
    expect(statSync(join(fSnap, 'state.json')).mode & 0o777).toBe(0o600);
    expect(statSync(fSnap).mode & 0o777).toBe(0o700);
    // Independent copies: distinct inodes from the live factory home files.
    expect(statSync(join(fSnap, 'events.jsonl')).ino).not.toBe(
      statSync(join(home, 'events.jsonl')).ino,
    );
    expect(t.lines.at(-1)).toContain('factory: events.jsonl, state.json');

    // Second pass on the same day is a no-op (both program and factory exist).
    expect(
      backup({
        source: t.source,
        backupDir: t.backupDir,
        factoryHome: home,
        day: '2026-12-10',
        out: (line) => t.lines.push(line),
      }),
    ).toEqual({ kind: 'exists', day: '2026-12-10' });

    // Symlinked events.jsonl is refused/skipped (never followed).
    unlinkSync(join(home, 'events.jsonl'));
    symlinkSync('/etc/hosts', join(home, 'events.jsonl'));
    const nextDay = backup({
      source: t.source,
      backupDir: t.backupDir,
      factoryHome: home,
      day: '2026-12-11',
      out: (line) => t.lines.push(line),
    });
    expect(nextDay).toMatchObject({
      kind: 'done',
      factory: { copied: ['state.json'] },
    });
    expect(
      existsSync(join(t.backupDir, 'factory', '2026-12-11', 'events.jsonl')),
    ).toBe(false);
  });

  test('catches up factory snapshot when program snapshot already exists for today, and prunes past keep', () => {
    const t = setup();
    const home = join(t.top, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'events.jsonl'), '{"v":1,"day":1}\n');

    // Simulate a program-only backup having run earlier today before this change.
    expect(t.take('2026-12-10', 2)).toMatchObject({ kind: 'done' });
    expect(existsSync(join(t.backupDir, 'factory', '2026-12-10'))).toBe(false);

    // Passing factoryHome backs up factory/2026-12-10 without touching program/2026-12-10.
    const catchUp = backup({
      source: t.source,
      backupDir: t.backupDir,
      factoryHome: home,
      day: '2026-12-10',
      keep: 2,
      out: (line) => t.lines.push(line),
    });
    expect(catchUp).toMatchObject({
      kind: 'done',
      day: '2026-12-10',
      factory: { copied: ['events.jsonl'], pruned: [] },
    });

    // Retention prunes older factory snapshots beyond keep.
    for (const day of ['2026-12-11', '2026-12-12']) {
      backup({
        source: t.source,
        backupDir: t.backupDir,
        factoryHome: home,
        day,
        keep: 2,
        out: (line) => t.lines.push(line),
      });
    }
    expect(snapshots(join(t.backupDir, 'factory'))).toEqual([
      '2026-12-11',
      '2026-12-12',
    ]);
  });
});

test('a folder replacing a file still allows the next program and home snapshots', () => {
  const { source, backupDir } = setup();
  const home = join(backupDir, '..');
  mkdirSync(home, { recursive: true });
  const notes = join(source, 'notes');
  writeFileSync(notes, 'one');
  writeFileSync(join(home, 'events.jsonl'), 'events');
  const take = (day: string) =>
    backup({ source, backupDir, factoryHome: home, day, out: () => {} });
  expect(take('2026-12-01')).toMatchObject({ kind: 'done' });
  unlinkSync(notes);
  mkdirSync(notes);
  writeFileSync(join(notes, 'a.md'), 'two');
  for (const day of ['2026-12-02', '2026-12-03']) {
    expect(take(day)).toMatchObject({ kind: 'done' });
    expect(
      readFileSync(join(backupDir, 'program', day, 'notes', 'a.md'), 'utf8'),
    ).toBe('two');
    expect(
      readFileSync(join(backupDir, 'factory', day, 'events.jsonl'), 'utf8'),
    ).toBe('events');
  }
});

test('a daily installation pass isolates failures, retention and restore by registered home', async () => {
  const root = testTempDir('backup-installation-');
  const other = join(root, 'projects', 'other');
  const first = join(root, 'backup');
  const second = join(first, 'projects', 'other');
  const projects = [
    {
      id: 'other',
      repo: 'example/other',
      home: 'projects/other',
      enabled: false,
    },
    { id: 'primary', repo: 'example/primary', home: '.', enabled: true },
  ];
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({ version: 1, projects }),
  );
  const lines: string[] = [];
  const take = (day: string) =>
    backupInstallation(root, (line) => lines.push(line), day, 2);
  const program = (home: string) =>
    join(home, 'product', '.superpowers', 'program');
  for (const home of [root, other]) {
    projectFixture(join(home, 'product'));
    mkdirSync(join(program(home), 'handover'), { recursive: true });
    mkdirSync(join(home, 'handover'));
    writeFileSync(join(program(home), 'handover', 'builder.md'), home);
    writeFileSync(join(home, 'handover', 'lead.md'), home);
    writeFileSync(join(home, 'events.jsonl'), home);
  }
  const days = [
    '2026-12-01',
    '2026-12-02',
    '2026-12-03',
    '2026-12-04',
  ] as const;
  expect(await take(days[0])).toBe(0);
  expect(await take(days[1])).toBe(0);
  for (const [dir, home] of [
    [first, root],
    [second, other],
  ] as const) {
    const builder = (day: string) =>
      join(dir, 'program', day, 'handover', 'builder.md');
    expect(readFileSync(builder(days[1]), 'utf8')).toBe(home);
    expect(statSync(builder(days[1])).ino).toBe(statSync(builder(days[0])).ino);
    expect(
      readFileSync(join(dir, 'factory', days[1], 'events.jsonl'), 'utf8'),
    ).toBe(home);
  }
  renameSync(join(other, 'product'), join(other, 'unavailable'));
  for (const day of days.slice(2)) expect(await take(day)).toBe(1);
  expect(lines.some((line) => line.includes('other: backup: failed'))).toBe(
    true,
  );
  for (const part of ['factory', 'program']) {
    expect(snapshots(join(first, part))).toEqual(days.slice(2));
    expect(snapshots(join(second, part))).toEqual(days.slice(0, 2));
  }
  expect(backupWarnings(root, Date.parse(days[2]))).toEqual([]);
  const now = Date.parse(days[3]);
  expect(backupWarnings(root, now)).toEqual([expect.stringContaining('other')]);
  renameSync(join(other, 'unavailable'), join(other, 'product'));
  expect(await take(days[3])).toBe(0);
  expect(backupWarnings(root, now)).toEqual([]);
  for (const part of ['factory', 'program']) {
    expect(snapshots(join(first, part))).toEqual(days.slice(2));
    expect(snapshots(join(second, part))).toEqual([days[1], days[3]]);
    const dest = join(root, 'restore', part);
    cpSync(join(second, part, days[3]), dest, { recursive: true });
    const name = part === 'factory' ? 'lead.md' : 'builder.md';
    expect(readFileSync(join(dest, 'handover', name), 'utf8')).toBe(other);
  }
  // The scheduled CLI has no selected checkout. Even an invalid first
  // checkout must leave the installation command reachable.
  const cli = () =>
    execFileSync('bash', [join(import.meta.dirname, '../backup/tick.sh')], {
      env: {
        ...process.env,
        FACTORY_HOME: root,
        FACTORY_INSTALLATION_HOME: root,
        FACTORY_PRODUCT_DIR: join(root, 'missing'),
        FACTORY_PROGRAM_DIR: '',
      },
      encoding: 'utf8',
    });
  writeFileSync(join(root, 'backup.off'), '');
  expect(cli()).toContain('backup: off');
  unlinkSync(join(root, 'backup.off'));
  const output = cli();
  expect(output).toContain('primary: backup:');
  expect(output).toContain('other: backup:');
  expect(projectBackupDirectory(root, other)).toBe(second);
  expect(projectBackupDirectory(root, root)).toBe(first);
  const partial = join(second, 'program', '2026-12-05.partial');
  mkdirSync(partial);
  const release = takeLock(join(second, 'backup.lock'));
  try {
    const messages: string[] = [];
    expect(
      await backupInstallation(
        root,
        (line) => messages.push(line),
        '2026-12-05',
        2,
      ),
    ).toBe(1);
    expect(
      messages.some((line) => line.includes('other: backup: failed')),
    ).toBe(true);
    expect(existsSync(partial)).toBe(true);
    expect(existsSync(join(first, 'factory', '2026-12-05'))).toBe(true);
  } finally {
    release();
  }
  renameSync(second, join(root, 'saved'));
  symlinkSync(first, second);
  expect(await take('2027-01-01')).toBe(1);
  expect(backupWarnings(root, Date.parse('2027-01-01'))).toEqual([
    expect.stringContaining('other'),
  ]);
});
