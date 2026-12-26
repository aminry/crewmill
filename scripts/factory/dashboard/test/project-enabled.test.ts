// The gate of the dashboard's answer and chat processes: a process answers
// only while the registry still enables its project at the same home,
// checkout and repository.
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { factoryPaths } from '../../log.ts';
import type { Registry } from '../../projects.ts';
import { projectStillEnabled } from '../project-enabled.ts';

const shop = { id: 'shop', repo: 'acme/shop', home: '.', enabled: true };
const blog = {
  id: 'blog',
  repo: 'acme/blog',
  home: 'projects/blog',
  enabled: true,
};

function installation(registry?: Registry) {
  const root = realpathSync(testTempDir('dashboard-project-enabled-'));
  if (registry)
    writeFileSync(join(root, 'projects.json'), JSON.stringify(registry));
  return root;
}

/** Whether the process loaded for `id` (`acme/<id>`, at its own home and checkout) may answer. */
function answers(
  root: string,
  id: string | undefined,
  overrides: { repository?: string; home?: string; checkout?: string } = {},
) {
  const home =
    overrides.home ?? (id === 'blog' ? join(root, 'projects/blog') : root);
  return projectStillEnabled(
    root,
    overrides.repository ?? `acme/${id ?? 'shop'}`,
    factoryPaths({ FACTORY_HOME: home }),
    id === undefined ? {} : { FACTORY_PROJECT_ID: id },
    overrides.checkout ?? join(home, 'product'),
  );
}

test('an enabled project at its own home, checkout and repository answers', () => {
  const root = installation({ version: 1, projects: [shop, blog] });
  expect(answers(root, 'shop')).toBe(true);
  expect(answers(root, 'blog')).toBe(true);
});

test('a disabled, missing or moved project answers nothing', () => {
  const root = installation({
    version: 1,
    projects: [shop, { ...blog, enabled: false }],
  });
  expect(answers(root, 'blog')).toBe(false);
  expect(answers(root, 'news')).toBe(false);
  expect(answers(root, undefined)).toBe(false);
  expect(answers(root, 'shop', { repository: 'acme/other' })).toBe(false);
  expect(answers(root, 'shop', { home: join(root, 'elsewhere') })).toBe(false);
  expect(
    answers(root, 'shop', { checkout: join(root, 'other-checkout') }),
  ).toBe(false);
});

test('without a registry only a process loaded for no project answers', () => {
  const root = installation();
  expect(answers(root, undefined)).toBe(true);
  expect(answers(root, 'shop')).toBe(false);
});
