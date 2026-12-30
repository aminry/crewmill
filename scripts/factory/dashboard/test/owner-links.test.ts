import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { ownerDashboardUrl } from '../src/config.ts';

test('owner notices select the configured HTTPS origin and the registered project', () => {
  const home = testTempDir('dashboard-notice-');
  const settings = join(home, 'dashboard.json');
  const env = {
    FACTORY_INSTALLATION_HOME: home,
    FACTORY_PROJECT_ID: 'two',
    FACTORY_DASHBOARD_CONFIG: settings,
  };
  expect(ownerDashboardUrl(env, home)).toBeUndefined();
  writeFileSync(
    settings,
    JSON.stringify({
      tailnet_origin: 'https://device.example.ts.net:8445',
      port: 3000,
    }),
  );
  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'one', repo: 'sample/one', home: '.', enabled: true },
        { id: 'two', repo: 'sample/two', home: 'two', enabled: true },
      ],
    }),
  );
  expect(ownerDashboardUrl(env, home, undefined, 'ask-one')).toBe(
    'https://device.example.ts.net:8445/?project=two#ask-ask-one',
  );
  expect(ownerDashboardUrl(env, home, 'sample/one')).toBe(
    'https://device.example.ts.net:8445/?project=one',
  );
  expect(ownerDashboardUrl(env, home, 'sample/missing')).toBeUndefined();
});
