import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { escalate, escalationLines, STALE_MS } from '../escalate.ts';
import type { Paths } from '../log.ts';

const NOW = new Date('2026-12-22T18:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
const cause = {
  what: '#9827 approved but conflicts with main',
  evidence: 'mergeable CONFLICTING since 14:02Z',
  tried: 'told the owner, offered two seats',
  decide: 'who merges main',
};
const home = (): Paths => {
  const root = testTempDir('escalate-');
  return { root } as Paths;
};

test('a raised cause is one line with its four parts, kept while it is raised again', () => {
  const paths = home();
  expect(escalate(paths, 'pr-stalled:9827', cause, NOW)).toBe(true);
  expect(escalate(paths, 'pr-stalled:9827', cause, later(10 * 60_000))).toBe(
    true,
  );
  const { lines, texts } = escalationLines(paths, later(20 * 60_000));
  expect(lines).toEqual(['ACTION escalate esc:pr-stalled:9827 raised 20']);
  expect(texts.get('esc:pr-stalled:9827')).toBe(
    '#9827 approved but conflicts with main, mergeable CONFLICTING since 14:02Z, tried: told the owner, offered two seats, decide: who merges main',
  );
});

test('a cause no pass raises again stops', () => {
  const paths = home();
  escalate(paths, 'pr-stalled:9827', cause, NOW);
  expect(escalationLines(paths, later(STALE_MS + 1)).lines).toEqual([]);
});

test('an invalid key is refused, and fields lose line breaks and secret-shaped text', () => {
  const paths = home();
  expect(escalate(paths, 'Bad Key', cause, NOW)).toBe(false);
  expect(escalate(paths, '', cause, NOW)).toBe(false);
  escalate(
    paths,
    'k',
    { ...cause, what: 'two\nlines', evidence: 'token ghp_' + 'a'.repeat(36) },
    NOW,
  );
  const text = escalationLines(paths, NOW).texts.get('esc:k')!;
  expect(text).toContain('two lines, (withheld: it looked like a secret)');
  expect(text).not.toContain('ghp_');
});

test('a damaged file is started again, and entries it cannot read are skipped', () => {
  const paths = home();
  const file = join(paths.root, 'escalations.json');
  writeFileSync(file, 'not json');
  expect(escalationLines(paths, NOW).lines).toEqual([]);
  expect(escalate(paths, 'k', cause, NOW)).toBe(true);
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, 'utf8')),
      'Bad Key': { seen: NOW.toISOString(), since: NOW.toISOString() },
      j: { seen: 'never' },
    }),
  );
  expect(escalationLines(paths, NOW).lines).toEqual([
    'ACTION escalate esc:k raised 0',
  ]);
});

test('an entry missing a part is skipped, and an older entry is cleaned again', () => {
  const paths = home();
  const at = NOW.toISOString();
  writeFileSync(
    join(paths.root, 'escalations.json'),
    JSON.stringify({
      missing: { seen: at, since: at, what: 'x' },
      old: {
        seen: at,
        since: at,
        what: 'a\u2028b\u200bc',
        evidence: 'ghp_' + 'b'.repeat(36),
        tried: 't',
        decide: 'd',
      },
    }),
  );
  const { lines, texts } = escalationLines(paths, NOW);
  expect(lines).toEqual(['ACTION escalate esc:old raised 0']);
  expect(texts.get('esc:old')).toBe(
    'a b c, (withheld: it looked like a secret), tried: t, decide: d',
  );
});

test('a long harmless field is cut to 300 characters, not withheld', () => {
  const paths = home();
  for (const length of [301, 600]) {
    escalate(paths, 'k', { ...cause, evidence: 'e'.repeat(length) }, NOW);
    const text = escalationLines(paths, NOW).texts.get('esc:k')!;
    expect(text).toContain(`${'e'.repeat(299)}…, tried:`);
    expect(text).not.toContain('withheld');
  }
  escalate(paths, 'k', { ...cause, evidence: 'e'.repeat(300) }, NOW);
  expect(escalationLines(paths, NOW).texts.get('esc:k')).toContain(
    `${'e'.repeat(300)}, tried:`,
  );
  // A cut never splits a character in two.
  escalate(paths, 'k', { ...cause, evidence: '😀'.repeat(400) }, NOW);
  expect(escalationLines(paths, NOW).texts.get('esc:k')).toContain(
    `${'😀'.repeat(299)}…, tried:`,
  );
});

test('a cause raised again after it went stale counts from then, and stale ones leave the file', () => {
  const paths = home();
  escalate(paths, 'k', cause, NOW);
  escalate(paths, 'gone', cause, NOW);
  const back = later(STALE_MS + 60_000);
  escalate(paths, 'k', cause, back);
  expect(escalationLines(paths, back).lines).toEqual([
    'ACTION escalate esc:k raised 0',
  ]);
  expect(
    Object.keys(
      JSON.parse(readFileSync(join(paths.root, 'escalations.json'), 'utf8')),
    ),
  ).toEqual(['k']);
});

test('at most 100 causes are kept, the latest raised', () => {
  const paths = home();
  for (let i = 0; i < 105; i++) escalate(paths, `k${i}`, cause, later(i));
  const { lines } = escalationLines(paths, later(200));
  expect(lines).toHaveLength(100);
  expect(lines).not.toContain('ACTION escalate esc:k4 raised 0');
  expect(lines).toContain('ACTION escalate esc:k104 raised 0');
});

test('only the routed watch job sends a raised cause, once, whatever other notify jobs run', () => {
  const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
  const root = testTempDir('escalate-cli-');
  const product = join(root, 'product');
  const config = parse(defaultProjectYaml()) as {
    project: { team: string };
    ops: { scheduled: unknown[]; watchProbes: unknown[] };
  };
  config.ops = { scheduled: [], watchProbes: [] };
  projectFixture(product, stringify(config));
  writeFileSync(
    join(root, 'roster.md'),
    `## Roster\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${LEAD} | Claude |\n`,
  );
  const sends = join(root, 'paseo-sends.log');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  standIn(join(bin, 'gh'), `#!${process.execPath}\nprocess.exit(1);\n`);
  standIn(
    join(bin, 'paseo'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  process.stdout.write(JSON.stringify([{ id: ${JSON.stringify(LEAD)}, labels: { team: ${JSON.stringify(config.project.team)} } }]));
} else if (args[0] === 'send') {
  fs.appendFileSync(${JSON.stringify(sends)}, args[2] + '\\n');
}
`,
  );
  escalate({ root } as Paths, 'pr-stalled:9827', cause, new Date());
  const watch = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        join(import.meta.dirname, '..', 'factory.ts'),
        'watch',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: bin + delimiter + process.env.PATH,
          HOME: root,
          TMPDIR: process.env.TMPDIR,
          VITEST: '1',
          FACTORY_HOME: root,
          FACTORY_DATA: root,
          FACTORY_PRODUCT_DIR: product,
        },
        timeout: 60_000,
      },
    );
    return result;
  };
  const escalations = () => {
    let text = '';
    try {
      text = readFileSync(sends, 'utf8');
    } catch {
      // Nothing sent yet.
    }
    return text.split('\n').filter((line) => line.includes('ESCALATE: '));
  };
  watch('--watch-job', '--notify');
  watch('--push', '--notify', '--only', 'pr-conflict');
  expect(escalations()).toEqual([]);
  watch('--push', '--notify', '--only', 'routed');
  watch('--push', '--notify', '--only', 'routed');
  watch('--watch-job', '--notify');
  expect(escalations()).toEqual([
    'WATCH: ESCALATE: #9827 approved but conflicts with main, mergeable CONFLICTING since 14:02Z, tried: told the owner, offered two seats, decide: who merges main',
  ]);
}, 120_000);
