import { join } from 'node:path';
import { writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_LANDING_QUEUE } from '../project.ts';
import { REPO, mergifyLanded, readLandingState } from '../mergify-landed.ts';

test('an established queue upgrades and retries from its watermark without a repeat notice or deep scan', () => {
  if (PRODUCT_LANDING_QUEUE.engine !== 'mergify')
    throw new Error('expected a merge queue fixture');
  const { variable, value } = PRODUCT_LANDING_QUEUE;
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('upgrade-landed-') });
  const file = join(paths.root, 'mergify-landed.json');
  const now = new Date('2027-01-20T10:00:00Z');
  const watermark = now.getTime() - 10 * 60_000;
  const old = {
    done: [48],
    announced: [48],
    logged: [48],
    trainLogged: [48],
    told: {},
    watermark,
  };
  writeFileSync(file, JSON.stringify(old));
  utimesSync(file, new Date(watermark), new Date(watermark));
  expect(readLandingState(file)).toMatchObject(old);
  const notices: string[] = [];
  const called: string[] = [];
  const first = Array.from({ length: 50 }, (_, i) => ({
    number: i + 1,
    merged_at: i === 47 ? '2027-01-20T09:49:00Z' : null,
    updated_at: '2027-01-20T09:49:00Z',
    created_at: '2027-01-19T11:00:00Z',
  }));
  const tick = () =>
    mergifyLanded({
      paths,
      write: true,
      releaseLog: null,
      trainLogIssue: null,
      notify: (_role, line) => {
        notices.push(line);
        return true;
      },
      describe: () => null,
      now,
      run: (_program, args) => {
        const route = args[1]!;
        called.push(route);
        if (route === 'rate_limit')
          return {
            code: 0,
            stdout: JSON.stringify({ resources: {} }),
            stderr: '',
          };
        if (route.includes('actions/variables'))
          return {
            code: 0,
            stdout: JSON.stringify({
              variables: [
                { name: variable, value, updated_at: '2025-01-01T00:00:00Z' },
              ],
            }),
            stderr: '',
          };
        if (route.includes('pulls?state=closed'))
          return { code: 0, stdout: JSON.stringify(first), stderr: '' };
        return { code: 1, stdout: '', stderr: 'unexpected API call' };
      },
    });
  expect(tick().failed).toBe(false);
  expect(tick().failed).toBe(false);
  expect(
    called.filter((one) => one.includes('pulls?state=closed')),
  ).toHaveLength(2);
  expect(notices).toEqual([]);
  const tagged = JSON.parse(readFileSync(file, 'utf8'));
  expect(tagged.repository).toBe(REPO);
  expect(tagged.watermark).toBeGreaterThanOrEqual(watermark);
  expect(tagged.done).toContain(48);
  expect(tagged.announced).toContain(48);
});
