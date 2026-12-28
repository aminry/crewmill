import { expect, test, vi } from 'vitest';
import { renderShell, scriptJson } from '../src/shell.ts';
import { hrefOf, issueDraft, parseLocation } from '../ui/app.tsx';
import type { Boot, PageConfig } from '../ui/data.ts';

const HOSTILE = '</script><script>alert(1)</script><!-- & \u2028\u2029 \'"';

test('the boot block cannot close its element, and reads back exactly', () => {
  const json = scriptJson({ text: HOSTILE, nested: [HOSTILE] });
  expect(json).not.toMatch(/[<>&\u2028\u2029]/);
  expect(JSON.parse(json)).toEqual({ text: HOSTILE, nested: [HOSTILE] });
});

test('the page is the shell: its assets by version, the boot block and the app’s root', () => {
  const boot = {
    config: {
      name: `Factory ${HOSTILE}`,
      product: 'Shop',
      setup: false,
      passkeys: false,
      listener: 'local',
    },
    views: { needs: 0, note: HOSTILE },
  } as unknown as Boot;
  const page = renderShell(boot, 'abc123');
  expect(page).toContain(
    '<link rel="stylesheet" href="/assets/app.css?v=abc123">',
  );
  expect(page).toContain(
    '<script type="module" src="/assets/app.js?v=abc123"></script>',
  );
  expect(page).toContain('<div id="app"></div>');
  // One script element of each kind: the bundle and the boot block, nothing inline.
  expect(page.match(/<script\b/g)).toHaveLength(2);
  expect(page).not.toContain('alert(1)</script>');
  expect(page).toContain('<title>Factory &lt;/script&gt;');
  const block =
    /<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(
      page,
    )![1]!;
  expect(JSON.parse(block)).toEqual(boot);
});

test('the address picks the view and the panel over it, old names included', () => {
  expect(parseLocation('/', '')).toEqual({ route: 'inbox' });
  for (const route of ['inbox', 'control', 'plan', 'activity'])
    expect(parseLocation('/', `#${route}`)).toEqual({ route });
  expect(parseLocation('/', '#tasks')).toEqual({ route: 'tasks' });
  expect(parseLocation('/', '#tasks/blog/42')).toEqual({
    route: 'tasks',
    issue: { project: 'blog', n: 42 },
  });
  expect(parseLocation('/', '#tasks//42')).toEqual({
    route: 'tasks',
    issue: { project: '', n: 42 },
  });
  expect(parseLocation('/', '#chat/issue-42')).toEqual({
    route: 'inbox',
    chat: true,
    draft: '42',
  });
  expect(parseLocation('/', '#brief')).toEqual({ route: 'inbox' });
  expect(parseLocation('/', '#landing')).toEqual({ route: 'control' });
  expect(parseLocation('/', '#log')).toEqual({ route: 'activity' });
  expect(parseLocation('/', '#chat')).toEqual({ route: 'inbox', chat: true });
  expect(parseLocation('/', '#pr-1397')).toEqual({
    route: 'control',
    task: 'pr:1397',
  });
  expect(parseLocation('/', '#ask-fleet-routing')).toEqual({
    route: 'inbox',
    ask: 'ask-fleet-routing',
  });
  expect(parseLocation('/setup', '')).toEqual({ route: 'setup' });
  // Setup is a path, not a hash; anything unknown is the Inbox.
  for (const hash of [
    '#setup',
    '#nope',
    '#pr-',
    '#pr-1x',
    '#tasks/blog/0',
    '#tasks/a/b/1',
    '#tasks/blog/42x',
    '#chat/issue-0',
    '#chat/issue-1x',
  ])
    expect(parseLocation('/', hash)).toEqual({ route: 'inbox' });
});

test('a view’s address keeps the project', () => {
  const one = {
    name: 'F',
    product: 'P',
    setup: true,
    passkeys: false,
    listener: 'local',
  } as PageConfig;
  expect(hrefOf('plan', one)).toBe('/#plan');
  expect(hrefOf('setup', one)).toBe('/setup');
  const several = { ...one, project: 'a b&c' };
  expect(hrefOf('plan', several)).toBe('/?project=a%20b%26c#plan');
  expect(hrefOf('setup', several)).toBe('/setup?project=a%20b%26c');
});

test('a lead draft includes the selected project before the first snapshot', () => {
  const page = new URL('https://dashboard.example/?project=blog#chat/issue-42');
  vi.stubGlobal('location', page);
  try {
    expect(issueDraft({}, '42', 'blog')).toBe(
      'https://dashboard.example/?project=blog#tasks/blog/42 ',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
