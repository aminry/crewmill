import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  activeNamePolicy,
  compileNamePolicy,
  nameEntry,
  POLICY_FILE,
  policyMatches,
  SHIPPED_POLICY,
  useNamePolicy,
  type NamePolicyFile,
} from '../project-names.ts';
import {
  NAME,
  PREFIX,
  SHORT,
  TEST_POLICY,
  TEST_SALT,
  testPolicyFile,
  WORD,
} from './name-policy-fixture.ts';

const matches = (text: string) => policyMatches(text, TEST_POLICY);

test('a full name is found through case, spacing, punctuation and a joined prefix', () => {
  for (const text of [
    'Widget Works',
    'WIDGET WORKS',
    'widget-works',
    'widget_works',
    'acme/WidgetWorks#12',
    'widgetworks2',
    'my.widget.works.yml',
  ])
    expect(matches(text), text).toHaveLength(1);
  expect(matches('see acme/WidgetWorks#12')).toEqual(['WidgetWorks']);
  expect(matches('a widget that works')).toEqual([]);
  // A name is read per line, never across a line break.
  expect(matches('widget\nworks')).toEqual([]);
});

test('a word is found only as a whole word, any case', () => {
  expect(matches(`wave:${WORD.toUpperCase()}`)).toEqual([WORD.toUpperCase()]);
  expect(matches(`${WORD}s ${WORD}y un${WORD}`)).toEqual([]);
});

test('a prefix is found only before a dash or an underscore', () => {
  const upper = PREFIX.toUpperCase();
  expect(matches(`${upper}_VALUE and ${PREFIX}-task`)).toEqual([
    `${upper}_`,
    `${PREFIX}-`,
  ]);
  expect(matches(`x${PREFIX}-task ${PREFIX} #1 ${PREFIX}.x`)).toEqual([]);
});

test('a short name is found only on its own, in its own case', () => {
  for (const text of [
    `${SHORT} #12 sat`,
    `(${SHORT} issue)`,
    SHORT,
    `see ${SHORT}: done`,
    `[${SHORT}]`,
    `'${SHORT}'`,
  ])
    expect(matches(text), text).toEqual([SHORT]);
  for (const text of [
    `sha512-ab/${SHORT}+cd==`,
    `'${SHORT}x'`,
    `${SHORT}Y`,
    `A${SHORT}`,
    `${SHORT.toLowerCase()} #1`,
    // Set off on one side only.
    `ab/${SHORT} done`,
    `(${SHORT}+1)`,
  ])
    expect(matches(text), text).toEqual([]);
});

test('the phrase software factory passes, in the test and the shipped policy', () => {
  for (const text of [
    'Crewmill: an AI software factory for your repository',
    'software-factory',
    'SOFTWARE_FACTORY_REPO',
  ]) {
    expect(matches(text), text).toEqual([]);
    expect(policyMatches(text, SHIPPED_POLICY), text).toEqual([]);
  }
});

test('a policy without a salt or names, or with a malformed entry, fails', () => {
  const good = testPolicyFile();
  const broken: [Partial<NamePolicyFile>, string][] = [
    [{ ...good, salt: '' }, 'no salt'],
    [{ ...good, names: [] }, 'holds no names'],
    [
      { ...good, names: [{ kind: 'text', length: 3, hash: 'x' }] },
      'malformed entry',
    ],
    [
      {
        ...good,
        names: [{ kind: 'nope' as 'text', length: 3, hash: 'a'.repeat(64) }],
      },
      'malformed entry',
    ],
  ];
  for (const [file, message] of broken)
    expect(() => compileNamePolicy(file as NamePolicyFile)).toThrow(message);
  expect(() => nameEntry(TEST_SALT, 'abbr', 'A B')).toThrow(
    'letters or digits',
  );
});

test('the shipped policy keeps names only as hashes, one or more of each kind', () => {
  const file = JSON.parse(readFileSync(POLICY_FILE, 'utf8')) as NamePolicyFile;
  expect(Object.keys(file).sort()).toEqual(['comment', 'names', 'salt']);
  for (const entry of file.names)
    expect(Object.keys(entry).sort()).toEqual(['hash', 'kind', 'length']);
  expect([...SHIPPED_POLICY.kinds.keys()].sort()).toEqual([
    'abbr',
    'prefix',
    'text',
    'word',
  ]);
  // The placeholders are no shipped names, and generic factory words pass.
  expect(
    policyMatches(`${NAME} ${SHORT} ${WORD} ${PREFIX}-x`, SHIPPED_POLICY),
  ).toEqual([]);
  expect(
    policyMatches(
      'A project, a pull request, the merge queue, Factory CI result',
      SHIPPED_POLICY,
    ),
  ).toEqual([]);
});

test('a test policy replaces the shipped one only until it is restored', () => {
  expect(activeNamePolicy()).toBe(SHIPPED_POLICY);
  const restore = useNamePolicy(TEST_POLICY);
  expect(policyMatches(NAME)).toEqual([NAME]);
  restore();
  expect(activeNamePolicy()).toBe(SHIPPED_POLICY);
  expect(policyMatches(NAME)).toEqual([]);
});

test('the entry command prints the hash of a name under the shipped salt', () => {
  const printed = execFileSync(
    process.execPath,
    [join(import.meta.dirname, '../project-names.ts'), '--entry', 'word', WORD],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(printed)).toEqual(
    nameEntry(SHIPPED_POLICY.salt, 'word', WORD),
  );
});

test('check-project-names.py finds exactly the lines this module finds', () => {
  const lines = [
    'Widget Works',
    'acme/WidgetWorks#12',
    'a widget that works',
    `wave:${WORD}`,
    `${WORD}s`,
    `${PREFIX.toUpperCase()}_VALUE`,
    `${PREFIX} #1`,
    `(${SHORT} issue)`,
    `A${SHORT}`,
    `sha512-ab/${SHORT}+cd==`,
    `ab/${SHORT} done`,
    `(${SHORT}+1)`,
    // Spaces outside ASCII set a short name off in both readers.
    `\u00a0${SHORT} done`,
    `see\u2003${SHORT}`,
    `${SHORT}\u00a0#1`,
    `\ufeff${SHORT}`,
    `\x1c${SHORT}`,
    // The concept name passes both readers.
    'software-factory',
    'Nothing here',
  ];
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("names", sys.argv[1])',
    'names = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(names)',
    'policy = names.Policy(json.loads(sys.argv[2]))',
    'for line in json.loads(sys.argv[3]):',
    '    print(int(policy.names(line.encode())))',
  ].join('\n');
  const printed = execFileSync(
    'python3',
    [
      '-I',
      '-c',
      script,
      join(import.meta.dirname, '../check-project-names.py'),
      JSON.stringify(testPolicyFile()),
      JSON.stringify(lines),
    ],
    { encoding: 'utf8' },
  );
  expect(printed.trim().split('\n').map(Number)).toEqual(
    lines.map((line) => (matches(line).length ? 1 : 0)),
  );
  expect(printed.trim().split('\n').map(Number)).toEqual([
    1, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0,
  ]);
});
