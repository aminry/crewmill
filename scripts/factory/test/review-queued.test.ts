import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  parseReviewQueuedLine,
  reviewQueuedHint,
  reviewQueuedLine,
} from '../review-queued.ts';
import { lineKey } from '../watch-notify.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
const ID = '5e0e0e0e-1111-4222-8333-000000000056';
const HEAD = 'a'.repeat(40);
const REPO = 'example-org/widgets';

test('host placement waits tell the lead which slots to check', () => {
  const line = reviewQueuedLine({
    id: ID,
    reason: 'hosts',
    minutes: 31,
    reviewer: 'g5',
    repo: REPO,
    number: 12,
    head: HEAD,
  });
  expect(parseReviewQueuedLine(line)?.reason).toBe('hosts');
  expect(reviewQueuedHint(line)).toContain('no reachable review host');
});

test('a review-queued line reads back, and its key is the request and the reason, not the minutes', () => {
  const line = reviewQueuedLine({
    id: ID,
    reason: 'cap',
    minutes: 75,
    reviewer: 'g6',
    repo: REPO,
    number: 12,
    head: HEAD,
    detail: '8/8',
  });
  expect(line).toBe(
    `ACTION review-queued review:${ID} cap 75 g6 ${REPO}#12 ${HEAD} 8/8`,
  );
  expect(parseReviewQueuedLine(line)).toEqual({
    id: ID,
    reason: 'cap',
    minutes: 75,
    reviewer: 'g6',
    repo: REPO,
    number: 12,
    head: HEAD,
    detail: '8/8',
  });
  expect(lineKey(line)).toBe(`review-queued review:${ID} cap`);
  expect(lineKey(line.replace(' 75 ', ' 90 '))).toBe(lineKey(line));
  // Only bounded, validated fields reach the lead.
  for (const bad of [
    line.replace(`review:${ID}`, 'review:not-an-id'),
    line.replace(' cap ', ' busy '),
    line.replace(` ${HEAD}`, ' abc'),
    `${line} ; rm -rf`,
    line.replace(`${REPO}#12`, `${REPO}#0`),
  ]) {
    expect(parseReviewQueuedLine(bad)).toBeUndefined();
    expect(reviewQueuedHint(bad)).toBeUndefined();
  }
});

test('the watch CLI tells the lead of a review queued past the project threshold once per reason', () => {
  const home = testTempDir('review-queued-cli-');
  const product = join(home, 'product');
  const config = parse(defaultProjectYaml()) as {
    product: { repo: string; owner: string };
    project: { team: string };
    ops: { scheduled: unknown[]; watchProbes: unknown[] };
    notices?: Record<string, unknown>;
  };
  config.product.repo = REPO;
  config.product.owner = 'example-org';
  config.ops = { scheduled: [], watchProbes: [] };
  config.notices = { ...config.notices, reviewQueuedMin: 30 };
  projectFixture(product, stringify(config));
  writeFileSync(
    join(home, 'roster.md'),
    `## Roster\n| Role | Agent ID | Model |\n| --- | --- | --- |\n| Lead | ${LEAD} | Claude |\n`,
  );
  writeFileSync(join(home, 'review-sessions.on'), '');
  const sendsFile = join(home, 'paseo-sends.log');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'paseo'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  process.stdout.write(JSON.stringify([{ id: ${JSON.stringify(LEAD)}, labels: { team: ${JSON.stringify(config.project.team)} } }]));
} else if (args[0] === 'send') {
  fs.appendFileSync(${JSON.stringify(sendsFile)}, args[2] + '\\n');
}
`,
  );
  // Asked 40 minutes ago; the review job passed just now.
  const requestedAt = new Date(Date.now() - 40 * 60_000).toISOString();
  writeFileSync(
    join(home, 'review-sessions.json'),
    JSON.stringify([
      {
        id: ID,
        repo: REPO,
        number: 12,
        reviewer: 'g5',
        proofPlan: false,
        head: HEAD,
        requestedAt,
        status: 'queued',
        attempts: 0,
      },
    ]),
  );
  const dispatch = (value: Record<string, unknown>) =>
    writeFileSync(
      join(home, 'review-dispatch.json'),
      JSON.stringify({ job: new Date().toISOString(), ...value }),
    );
  const sends = () =>
    existsSync(sendsFile)
      ? readFileSync(sendsFile, 'utf8').trim().split('\n')
      : [];
  const cli = join(import.meta.dirname, '..', 'factory.ts');
  const watch = () => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        cli,
        'watch',
        '--push',
        '--notify',
        '--only',
        'review-queued',
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: bin + delimiter + process.env.PATH,
          HOME: home,
          TMPDIR: process.env.TMPDIR,
          VITEST: '1',
          FACTORY_HOME: home,
          FACTORY_DATA: home,
          FACTORY_PRODUCT_DIR: product,
        },
        timeout: 25_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
  };

  // The routed job runs every 2 minutes; these runs are seconds apart, so a
  // run "two minutes later" ages the reading the last one recorded.
  const settledFile = join(home, 'review-queued.json');
  const twoMinutesLater = () => {
    const kept = JSON.parse(readFileSync(settledFile, 'utf8')) as Record<
      string,
      { since: string }
    >;
    for (const one of Object.values(kept))
      one.since = new Date(Date.parse(one.since) - 120_000).toISOString();
    writeFileSync(settledFile, JSON.stringify(kept));
  };

  // A first reading is not yet a reason: nothing is sent.
  dispatch({ noRoom: ['g5'] });
  watch();
  expect(sends()).toEqual([]);
  expect(JSON.parse(readFileSync(settledFile, 'utf8'))).toEqual({
    [ID]: { reason: 'accounts', since: expect.any(String) },
  });
  twoMinutesLater();
  watch();
  expect(sends()).toEqual([
    expect.stringMatching(
      new RegExp(
        `^WATCH: ACTION review-queued review:${ID} accounts 4\\d g5 ${REPO}#12 ${HEAD} \\| the G5 review of widgets#12 at aaaaaaaaa has waited 4\\d min in the review queue: no provider account has room for G5 \\(crewmill status shows the capacity\\)\\. The builder is not told; crewmill status shows the queue$`,
      ),
    ),
  ]);

  // The same reason on the next tick: not told again.
  twoMinutesLater();
  watch();
  expect(sends()).toHaveLength(1);

  // The reason changes to the installation cap: told again, with the count.
  dispatch({
    noRoom: [],
    atInstallationCap: ['g5'],
    installationCap: { limit: 8, running: 8 },
  });
  watch();
  expect(sends()).toHaveLength(1);
  twoMinutesLater();
  watch();
  expect(sends()).toHaveLength(2);
  expect(sends()[1]).toMatch(
    new RegExp(
      `^WATCH: ACTION review-queued review:${ID} cap 4\\d g5 ${REPO}#12 ${HEAD} 8/8 \\| .*: the installation session cap is reached \\(8/8 sessions\\)\\.`,
    ),
  );

  // An unreadable queue keeps the notice it sent: nothing is told twice.
  const rows = readFileSync(join(home, 'review-sessions.json'), 'utf8');
  writeFileSync(join(home, 'review-sessions.json'), '{not json');
  watch();
  writeFileSync(join(home, 'review-sessions.json'), rows);
  watch();
  expect(sends()).toHaveLength(2);
});
