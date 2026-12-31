import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { useNamePolicy } from '../../ci/project-names.ts';
import { NAME, SHORT, TEST_POLICY } from '../../ci/test/name-policy-fixture.ts';
import { installedFactoryRepo } from '../project-bootstrap.ts';
import {
  ghTarget,
  ghWrites,
  linesNamingProject,
  projectNamesIn,
  publicTextRefusal,
  registeredTerms,
  rewordAdvice,
  withoutProjectNames,
  type PublicTextGuard,
} from '../public-text.ts';
import { realRunner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// The policy names only placeholder projects here (name-policy-fixture.ts).
let restore = () => {};
beforeAll(() => {
  restore = useNamePolicy(TEST_POLICY);
});
afterAll(() => restore());
const FACTORY = 'example-owner/factory';
const guard: PublicTextGuard = {
  factoryRepo: FACTORY,
  terms: registeredTerms(
    [
      { id: 'shop', repo: 'acme/storefront' },
      { id: 'web', repo: 'acme/web' },
      { id: 'factory', repo: FACTORY },
    ],
    FACTORY,
  ),
};
const refused = (args: string[], input?: string) =>
  publicTextRefusal('gh', args, input, guard);

test('a registered project is named by its id, its repository and the repository name; the factory and short words are not', () => {
  expect(guard.terms).toEqual([
    'shop',
    'acme/storefront',
    'storefront',
    'acme/web',
  ]);
  expect(
    projectNamesIn('Seen on acme/storefront#12 and in Shop', guard.terms),
  ).toEqual(['acme/storefront', 'Shop']);
  // A name inside a longer word is no name.
  expect(projectNamesIn('shopping, workshop, shop-floor', guard.terms)).toEqual(
    ['shop'],
  );
  // Policy names come back in the order the text holds them.
  expect(projectNamesIn(`${SHORT} #6827 and ${NAME}`, [])).toEqual([
    SHORT,
    NAME,
  ]);
});

test('refuses each way the factory writes to its own repository when the text names a project', () => {
  const file = join(testTempDir('public-text-'), 'body.md');
  writeFileSync(file, `Fixes the ${NAME} stall.\n`);
  for (const [args, input] of [
    [
      [
        'api',
        `repos/${FACTORY}/issues/5/comments`,
        '-f',
        `body=On ${SHORT} #1`,
      ],
    ],
    [
      ['api', '--method', 'POST', `repos/${FACTORY}/pulls`, '--input', '-'],
      JSON.stringify({ title: 'Generic', body: 'From acme/storefront' }),
    ],
    [
      [
        'api',
        '-X',
        'PATCH',
        `/repos/${FACTORY}/pulls/5`,
        '-F',
        `body=@${file}`,
      ],
    ],
    [['pr', 'comment', '5', '--repo', FACTORY, '--body-file', file]],
    [['pr', 'edit', `https://github.com/${FACTORY}/pull/5`, '--body', 'shop']],
    [['issue', 'create', `-R`, FACTORY, '--title', `${SHORT} stall`]],
    [['pr', 'review', '5', `--repo=${FACTORY}`, '--body', NAME]],
  ] as [string[], string?][])
    expect(refused(args, input), args.join(' ')).toMatch(
      new RegExp(
        `^the text to post on ${FACTORY} names a project \\(\\d match\\(es\\)\\); `,
      ),
    );
});

test('posts a raw field that starts with @ as text, and reads a typed or --input file', () => {
  // The merge job's queue command: `-f` posts `@mergifyio queue` as it is.
  for (const flag of ['-f', '--raw-field'])
    expect(
      refused([
        'api',
        '--method',
        'POST',
        `repos/${FACTORY}/issues/5/comments`,
        flag,
        'body=@mergifyio queue',
      ]),
    ).toBeNull();
  expect(
    refused([
      'api',
      `repos/${FACTORY}/issues/5/comments`,
      '-f',
      `body=@mergifyio queue for the ${NAME} stall`,
    ]),
  ).toMatch(/names a project/);
  const file = join(testTempDir('public-text-'), 'body.json');
  writeFileSync(file, JSON.stringify({ body: `Fixes the ${NAME} stall.` }));
  for (const args of [
    ['api', '--method', 'POST', `repos/${FACTORY}/pulls`, '--input', file],
    [
      'api',
      '-X',
      'PATCH',
      `repos/${FACTORY}/pulls/5`,
      '--field',
      `body=@${file}`,
    ],
  ])
    expect(refused(args), args.join(' ')).toMatch(/names a project/);
});

test('lets clean text, reads, other repositories and the two machine lines through', () => {
  const clean = `body=A project's full run pauses only its areas.`;
  expect(
    refused(['api', `repos/${FACTORY}/issues/5/comments`, '-f', clean]),
  ).toBeNull();
  // Reading names nothing in public.
  expect(refused(['api', `repos/${FACTORY}/issues?q=${NAME}`])).toBeNull();
  expect(
    refused([
      'api',
      '--method',
      'GET',
      `repos/${FACTORY}/pulls`,
      '-f',
      `q=${NAME}`,
    ]),
  ).toBeNull();
  // A project's own repository may name the project.
  expect(
    refused([
      'api',
      'repos/acme/storefront/issues/5/comments',
      '-f',
      `body=${NAME}`,
    ]),
  ).toBeNull();
  expect(
    refused([
      'pr',
      'comment',
      '5',
      '--repo',
      'acme/storefront',
      '--body',
      'shop',
    ]),
  ).toBeNull();
  expect(
    publicTextRefusal('paseo', ['send', NAME], undefined, guard),
  ).toBeNull();
  expect(
    publicTextRefusal(
      'gh',
      ['api', `repos/${FACTORY}/pulls`, '-f', NAME],
      undefined,
      {
        ...guard,
        factoryRepo: undefined,
      },
    ),
  ).toBeNull();
  // The contract pair and the project owner marker still name a project
  // until the cutover gives them an opaque form, each on a line of its own.
  const body = [
    'A generic change.',
    'Contract pair: acme/storefront#12',
    '<!-- factory-owner-project: shop -->',
  ].join('\n');
  expect(
    refused(
      ['api', '--method', 'POST', `repos/${FACTORY}/pulls`, '--input', '-'],
      JSON.stringify({ body }),
    ),
  ).toBeNull();
  expect(
    refused(
      ['api', '--method', 'POST', `repos/${FACTORY}/pulls`, '--input', '-'],
      JSON.stringify({ body: `${body}\nAlso for shop.` }),
    ),
  ).not.toBeNull();
  // Only the exact contract pair form is a machine line.
  expect(
    refused(
      ['api', '--method', 'POST', `repos/${FACTORY}/pulls`, '--input', '-'],
      JSON.stringify({ body: 'Contract pair: shop incident 12' }),
    ),
  ).not.toBeNull();
});

test('reads the target and the write from the arguments', () => {
  expect(ghTarget(['api', 'repos/A/B/issues'])).toBe('a/b');
  expect(ghTarget(['pr', 'view', 'https://github.com/A/B/pull/1'])).toBe('a/b');
  expect(ghTarget(['pr', 'comment', '1'])).toBeUndefined();
  // A call that names no repository is read where gh would send it.
  const bare = ['pr', 'comment', '1', '--body', `On ${SHORT} #1`];
  const elsewhere = () => 'acme/storefront';
  expect(
    publicTextRefusal(
      'gh',
      bare,
      undefined,
      guard,
      { GH_REPO: FACTORY },
      elsewhere,
    ),
  ).not.toBeNull();
  expect(
    publicTextRefusal('gh', bare, undefined, guard, {}, () => FACTORY),
  ).not.toBeNull();
  expect(
    publicTextRefusal('gh', bare, undefined, guard, {}, elsewhere),
  ).toBeNull();
  expect(
    publicTextRefusal(
      'gh',
      bare,
      undefined,
      guard,
      { GH_REPO: 'acme/storefront' },
      () => FACTORY,
    ),
  ).toBeNull();
  expect(ghWrites(['api', 'repos/a/b/pulls/1'])).toBe(false);
  expect(ghWrites(['api', 'repos/a/b/pulls/1', '--method=PATCH'])).toBe(true);
  expect(ghWrites(['api', 'graphql', '-f', 'query=x'])).toBe(true);
  expect(ghWrites(['pr', 'view', '1'])).toBe(false);
  expect(ghWrites(['issue', 'comment', '1'])).toBe(true);
});

test.each([
  [['api', 'graphql', '-f', 'query=query { viewer { login } }'], false],
  [['api', 'graphql', '--raw-field=query={viewer{login}}'], false],
  [['api', 'graphql', '-F', 'query=@file'], true],
  [['api', 'graphql', '-XGET', '-f', 'query=mutation { change }'], true],
  [['api', 'graphql', '-f', 'query=subscription { events }'], true],
  [['api', 'graphql', '-f', 'query=fragment F on User { id }'], true],
  [['api', 'graphql', '-f', 'query=query Q { x } # mutation M { y }'], false],
  [['api', 'graphql', '--input=-'], true],
  [['api', 'graphql', '-f', 'query=query { x } mutation M { y }'], true],
  [['api', 'graphql', '-f', 'query=query A{x} query B{y}'], true],
  [['api', 'graphql', '-f', 'query=query { x'], true],
  [['api', 'graphql', '-f', 'query={x}', '-f', 'query=mutation{y}'], true],
  [['api', 'graphql', '-f', 'query={x}', '--input=payload'], true],
  [['api', 'repos/o/r/issues', '-f', 'query={x}'], true],
  [['api', '-XPOST', 'repos/o/r/labels'], true],
  [['api', '-X=POST', 'repos/o/r/labels'], true],
  [['api', '-X', 'GET', 'repos/o/r', '-X', 'DELETE'], true],
  [['api', 'repos/o/r/labels', '--field=name=x'], true],
  [['api', 'repos/o/r/labels', '--raw-field=name=x'], true],
  [['api', 'repos/o/r/labels', '-fname=x'], true],
  [['api', 'repos/o/r/labels', '-ifname=x'], true],
  [['api', 'repos/o/r/labels', '--input=body.json'], true],
  [['api', 'graphql', '--raw-field=query=mutation{x}'], true],
  [['api', '-XGET', 'search/issues', '-f', 'q=x'], false],
  [['api', 'repos/o/r', '-H', 'Accept: x', '-q', '.name'], false],
  [['api', 'repos/o/r', '--jq=.f', '-i'], false],
])('gh %j writes: %s', (args, writes) => {
  expect(ghWrites(args)).toBe(writes);
});

test('reads the text of every spelling of a field and an input file', () => {
  const dir = testTempDir('public-text-spellings-');
  const body = join(dir, 'body.json');
  writeFileSync(body, JSON.stringify({ body: `${SHORT} #1` }));
  const target = `repos/${FACTORY}/issues/1/comments`;
  for (const args of [
    ['api', '-XPOST', target, `--raw-field=body=${SHORT} #1`],
    ['api', target, `-fbody=${SHORT} #1`],
    ['api', target, `--input=${body}`],
    ['api', target, `--field=body=@${body}`],
  ])
    expect(
      publicTextRefusal('gh', args, undefined, guard, {}, () => FACTORY),
    ).not.toBeNull();
});

test('the real runner refuses before it runs gh', () => {
  const repo = installedFactoryRepo();
  expect(repo).toBeTruthy();
  const result = realRunner(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/issues/1/comments`,
      '-f',
      `body=${SHORT} #1`,
    ],
    { env: { PATH: '' } },
  );
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(
    /^crewmill refused it: the text to post on .* names a project/,
  );
  // With an empty PATH a call that is let through fails to start instead.
  const passed = realRunner(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/issues/1/comments`,
      '-f',
      'body=clean',
    ],
    { env: { PATH: '' } },
  );
  expect(passed.stderr).not.toMatch(/crewmill refused it/);
});

test('the lines that name a project are found by number, and the advice gives where and how many, never the names', () => {
  const text = `Checked the head.\nContract of acme/storefront: passed.\nNothing else.\nThe ${SHORT} lead asked for it.`;
  expect(linesNamingProject(text, guard.terms)).toEqual([2, 4]);
  expect(linesNamingProject('Checked the head.', guard.terms)).toEqual([]);
  const advice = rewordAdvice('verdict body', [2, 4]);
  expect(advice).toContain(
    'the verdict body names a project (lines 2, 4, 2 in all)',
  );
  expect(advice).toContain('run the same command again');
  expect(rewordAdvice('verdict body', [7])).toContain('(line 7, 1 in all)');
  expect(rewordAdvice('verdict')).toContain('the verdict names a project, and');
});

test('a project name in reviewer evidence is replaced by a generic phrase', () => {
  expect(
    withoutProjectNames(`Contract of acme/storefront and ${NAME}`, guard.terms),
  ).toBe('Contract of a project and a project');
  expect(withoutProjectNames('Factory CI result', guard.terms)).toBe(
    'Factory CI result',
  );
});
