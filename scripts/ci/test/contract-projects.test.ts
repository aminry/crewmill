import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  batchPairs,
  batchTargets,
  contractPairs,
  contractProjects,
  contractTargets,
  withProject,
} from '../contract-projects.ts';
import { queueDraftMembers } from '../queue-draft.ts';

const script = join(import.meta.dirname, '../contract-projects.ts');
const run = promisify(execFile);

const projects = [
  { repo: 'example-owner/first-project', key: 'CONTRACT_KEY_FIRST' },
  { repo: 'example-owner/second.project', key: 'CONTRACT_KEY_SECOND' },
];
const variable = JSON.stringify(projects);

test('reads the listed projects and fails closed on an unset or malformed list', () => {
  expect(contractProjects(variable)).toEqual(projects);
  expect(contractProjects('[]')).toEqual([]);
  expect(() => contractProjects(undefined)).toThrow(/is not set/);
  expect(() => contractProjects('  ')).toThrow(/is not set/);
  expect(() => contractProjects('{')).toThrow(/not JSON/);
  expect(() => contractProjects('{"repo": "a/b"}')).toThrow(/not a JSON array/);
  for (const entry of [
    null,
    'example-owner/first-project',
    [],
    { repo: 'example-owner/first-project' },
    { repo: 'first-project', key: 'KEY' },
    { repo: 'example-owner/first project', key: 'KEY' },
    { repo: 'example-owner/first-project', key: 'key' },
    { repo: 'example-owner/first-project', key: '1KEY' },
    // GitHub reserves the prefix, and GITHUB_TOKEN is not a deploy key.
    { repo: 'example-owner/first-project', key: 'GITHUB_TOKEN' },
    { repo: 'example-owner/first-project', key: 'KEY', ref: 'main' },
  ])
    expect(() => contractProjects(JSON.stringify([entry]))).toThrow(
      /entry 0 is not/,
    );
  expect(() =>
    contractProjects(
      JSON.stringify([
        projects[0],
        { repo: 'Example-Owner/First-Project', key: 'OTHER' },
      ]),
    ),
  ).toThrow(/lists Example-Owner\/First-Project twice/);
  // One secret holds one repository's key.
  expect(() =>
    contractProjects(
      JSON.stringify([
        projects[0],
        { repo: 'other-owner/first-project', key: projects[0]!.key },
      ]),
    ),
  ).toThrow(/gives the secret CONTRACT_KEY_FIRST to more than one project/);
});

const ref = (body: string, repo = 'example-owner/first-project') =>
  contractTargets(body, projects).find((target) => target.repo === repo)!.ref;

test('pairs a project with the pull request a line of the body names', () => {
  const body = [
    '## Proof plan',
    'The renamed result needs the matching project change.',
    '',
    'Contract pair: example-owner/second.project#4846',
    'Refs: issue 12',
  ].join('\r\n');
  expect(contractPairs(body, projects)).toEqual(
    new Map([['example-owner/second.project', 4846]]),
  );
  // An unpaired project runs at its default branch.
  expect(contractTargets(body, projects)).toEqual([
    { ...projects[0], ref: '' },
    { ...projects[1], ref: 'refs/pull/4846/merge' },
  ]);
  // GitHub's names ignore case.
  expect(
    ref(
      'Contract pair: Example-Owner/Second.Project#7',
      'example-owner/second.project',
    ),
  ).toBe('refs/pull/7/merge');
  expect(ref('')).toBe('');
});

test('refuses a pairing it cannot follow instead of testing the default branch', () => {
  const refuse = (body: string, reason: RegExp) =>
    expect(() => ref(body)).toThrow(reason);
  refuse(
    'Contract pair: example-owner/unlisted#12',
    /names example-owner\/unlisted, which FACTORY_CONTRACT_PROJECTS does not list/,
  );
  refuse(
    'Contract pair: example-owner/first-project#1\nContract pair: example-owner/first-project#2',
    /pairs example-owner\/first-project more than once/,
  );
  for (const almost of [
    'Contract pair: example-owner/first-project #12',
    'Contract pair: example-owner/first-project#0',
    'Contract pair: example-owner/first-project',
    'contract pair: example-owner/first-project#12',
    '- Contract pair: example-owner/first-project#12',
    'Contract pair: example-owner/first-project#12 and more',
  ])
    refuse(almost, /1 contract pair line\(s\) but 0 in the form/);
  // Prose about pairs is not a pairing line.
  expect(
    ref('Contract pairs land in order.\nA contract pair is optional.'),
  ).toBe('');
});

test('reads no pairing from a fenced code block, which quotes the form', () => {
  const quoted = [
    'Name the project pull request like this:',
    '```',
    'Contract pair: <owner>/<name>#<number>',
    '```',
    '~~~~ text',
    'Contract pair: example-owner/first-project#3',
    '~~~',
    'still inside the four-tilde fence',
    'Contract pair: example-owner/first-project#4',
    '~~~~ not a close: it has text after it',
    'Contract pair: example-owner/first-project#6',
    '~~~~',
    '```',
    '```js',
    'Contract pair: example-owner/first-project#7',
    '```',
  ].join('\n');
  expect(ref(quoted)).toBe('');
  expect(ref(`${quoted}\nContract pair: example-owner/first-project#5`)).toBe(
    'refs/pull/5/merge',
  );
});

test('lists a project under its key for the setup script, keeping the others', () => {
  expect(withProject(undefined, 'example-owner/first-project', 'KEY_A')).toBe(
    '[{"repo":"example-owner/first-project","key":"KEY_A"}]',
  );
  expect(withProject('[]', 'example-owner/first-project', 'KEY_A')).toBe(
    '[{"repo":"example-owner/first-project","key":"KEY_A"}]',
  );
  // A new key for a listed project replaces its entry.
  expect(
    JSON.parse(
      withProject(variable, 'Example-Owner/First-Project', 'CONTRACT_KEY_NEW'),
    ),
  ).toEqual([
    projects[1],
    { repo: 'Example-Owner/First-Project', key: 'CONTRACT_KEY_NEW' },
  ]);
  expect(() =>
    withProject(variable, 'example-owner/third', 'GITHUB_TOKEN'),
  ).toThrow(/entry 2 is not/);
  // The setup script cannot hand a listed project's secret to another.
  expect(() =>
    withProject(variable, 'other-owner/first-project', 'CONTRACT_KEY_FIRST'),
  ).toThrow(/more than one project/);
  // A malformed list is not overwritten.
  expect(() => withProject('{', 'example-owner/third', 'KEY')).toThrow(
    /not JSON/,
  );
});

test('writes each project and its revision as the job matrix, from the current body', async () => {
  const requests: { url?: string; headers: IncomingHttpHeaders }[] = [];
  let body: string | null = 'Contract pair: example-owner/first-project#4846';
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ number: 271, body }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const output = join(testTempDir('contract-matrix-'), 'output');
    const matrix = async (list: string) => {
      writeFileSync(output, '');
      const result = await run('node', [script, 'matrix'], {
        env: {
          ...process.env,
          FACTORY_CONTRACT_PROJECTS: list,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_REPOSITORY: 'example-owner/factory',
          GITHUB_TOKEN: 'test-token',
          GITHUB_OUTPUT: output,
          PULL_REQUEST: '271',
        },
      }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => error,
      );
      return { ...result, output: readFileSync(output, 'utf8') };
    };

    expect(await matrix(variable)).toEqual({
      code: 0,
      stdout:
        'example-owner/first-project: the body pairs this change with refs/pull/4846/merge.\n' +
        'example-owner/second.project: its default branch.\n',
      output: `matrix=${JSON.stringify([
        { ...projects[0], ref: 'refs/pull/4846/merge' },
        { ...projects[1], ref: '' },
      ])}\n`,
    });
    expect(requests).toEqual([
      expect.objectContaining({
        url: '/repos/example-owner/factory/pulls/271',
        headers: expect.objectContaining({
          authorization: 'Bearer test-token',
        }),
      }),
    ]);
    // A re-run reads the body as it is then.
    body = null;
    expect((await matrix(variable)).output).toBe(
      `matrix=${JSON.stringify(projects.map((project) => ({ ...project, ref: '' })))}\n`,
    );

    // An installation with no contract projects is not red for ever.
    expect(await matrix('[]')).toEqual({
      code: 0,
      stdout:
        '::notice::FACTORY_CONTRACT_PROJECTS lists no project: no contract suite runs.\n',
      output: 'matrix=[]\n',
    });
    expect(requests).toHaveLength(2);
    // Any other empty list would pass the job empty, which Factory CI skips
    // only for exactly [] (ci.yml), so it fails.
    for (const empty of ['[ ]', ' []', '[]\n'])
      expect(await matrix(empty)).toMatchObject({
        code: 1,
        stdout: expect.stringMatching(/is not exactly \[\]/),
      });
    expect(requests).toHaveLength(2);

    // An unset list fails the job, naming the variable, and writes no matrix.
    expect(await matrix('')).toMatchObject({
      code: 1,
      stdout: expect.stringMatching(
        /^::error::The repository variable FACTORY_CONTRACT_PROJECTS is not set/,
      ),
      output: '',
    });
    // So does a pairing the job cannot follow.
    body = 'Contract pair: example-owner/unlisted#3';
    expect(await matrix(variable)).toMatchObject({ code: 1, output: '' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// Real Mergify drafts of the factory repository (2026-12-23), verbatim but
// for the repository's path: a draft stacked on two pull requests queued ahead
// of its batch, and a batch of two tested as one tip.
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const STACKED_TITLE =
  'merge queue: batch stylish-rillettes-0555e2 checking #566 on main (c486541), stacked on #567 and #564';
const STACKED_BODY = fixture('queue-draft-stacked.txt');
const BATCH_BODY = fixture('queue-draft-batch.txt');

test('a queue draft holds the pull requests its title checks and its build order lists', () => {
  // Stacked: the ahead ones come from the title and from their own heading,
  // and the "still in the queue" bullet of another heading adds nothing.
  expect(queueDraftMembers(STACKED_TITLE, STACKED_BODY)).toEqual([
    566, 567, 564,
  ]);
  expect(queueDraftMembers(STACKED_TITLE, '')).toEqual([566, 567, 564]);
  expect(queueDraftMembers('', STACKED_BODY)).toEqual([566, 567, 564]);
  // Without the fix, a stacked draft held only its own batch.
  expect(queueDraftMembers(STACKED_TITLE, STACKED_BODY)).not.toEqual([566]);
  // A batch of two on one build-order line, and two ahead.
  expect(queueDraftMembers('', BATCH_BODY)).toEqual([577, 580, 563, 564]);
  expect(
    queueDraftMembers(
      'merge queue: batch scrappy-pistache-d623f3 checking #529 on main (e2b94cf), stacked on #542, #523 and #527',
      '',
    ),
  ).toEqual([529, 542, 523, 527]);
  expect(
    queueDraftMembers(
      'merge queue: checking #1 + #2 together on main (abc)',
      '',
    ),
  ).toEqual([1, 2]);
  expect(queueDraftMembers('Some pull request', 'no list')).toEqual([]);
});

test("a queue draft's pairs are its members' pairs, and two different pairs of one project throw", () => {
  const pairs = batchPairs(
    [
      { number: 566, body: 'Contract pair: example-owner/first-project#12' },
      { number: 560, body: 'No pair here.' },
    ],
    projects,
  );
  expect([...pairs]).toEqual([['example-owner/first-project', 12]]);
  expect(
    batchTargets(
      [{ number: 566, body: 'Contract pair: example-owner/first-project#12' }],
      projects,
    ).map(({ ref }) => ref),
  ).toEqual(['refs/pull/12/merge', '']);
  // The same pair twice is one pair.
  expect(
    batchPairs(
      [
        { number: 1, body: 'Contract pair: example-owner/first-project#12' },
        { number: 2, body: 'Contract pair: example-owner/first-project#12' },
      ],
      projects,
    ).get('example-owner/first-project'),
  ).toBe(12);
  expect(() =>
    batchPairs(
      [
        { number: 1, body: 'Contract pair: example-owner/first-project#12' },
        { number: 2, body: 'Contract pair: example-owner/first-project#13' },
      ],
      projects,
    ),
  ).toThrow(/pairs example-owner\/first-project with #12 and, in #2, with #13/);
});

test("a queue draft's matrix runs a paired project at the pair its members name", async () => {
  const pulls: Record<string, object> = {
    '573': {
      number: 573,
      draft: true,
      title: STACKED_TITLE,
      body: STACKED_BODY,
      head: {
        ref: 'mergify/merge-queue/stylish-rillettes-0555e2-b92c847f27',
        repo: { full_name: 'example-owner/factory' },
      },
      user: { login: 'mergify[bot]' },
    },
    '566': {
      number: 566,
      state: 'open',
      merged: false,
      body: '',
      head: { repo: { full_name: 'example-owner/factory' } },
    },
    // Queued ahead of the batch, so its code is on the draft too.
    '567': {
      number: 567,
      state: 'open',
      merged: false,
      body: 'Contract pair: example-owner/first-project#4846',
      head: { repo: { full_name: 'example-owner/factory' } },
    },
    // Merged while the draft runs: on main, so its pair no longer counts.
    '564': {
      number: 564,
      state: 'closed',
      merged: true,
      body: 'Contract pair: example-owner/second-project#7',
    },
  };
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    const number = /pulls\/(\d+)$/.exec(request.url ?? '')?.[1] ?? '';
    response.end(JSON.stringify(pulls[number] ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const output = join(testTempDir('contract-matrix-'), 'output');
    const matrix = async (pull: string) => {
      writeFileSync(output, '');
      await run('node', [script, 'matrix'], {
        env: {
          ...process.env,
          FACTORY_CONTRACT_PROJECTS: variable,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_REPOSITORY: 'example-owner/factory',
          GITHUB_TOKEN: 'test-token',
          GITHUB_OUTPUT: output,
          PULL_REQUEST: pull,
        },
      });
      return readFileSync(output, 'utf8');
    };
    expect(await matrix('573')).toBe(
      `matrix=${JSON.stringify([
        { ...projects[0], ref: 'refs/pull/4846/merge' },
        { ...projects[1], ref: '' },
      ])}\n`,
    );
    // A member closed without merging fails the listing.
    pulls['564'] = { ...pulls['564'], merged: false };
    await expect(matrix('573')).rejects.toMatchObject({
      stdout: expect.stringMatching(
        /#564 of the queue draft #573 is closed without merging/,
      ),
    });
    expect(readFileSync(output, 'utf8')).toBe('');
    pulls['564'] = { ...pulls['564'], merged: true };
    // A member from a fork, or one GitHub does not place in this repository,
    // fails the listing: no Contract of job runs a fork's code.
    for (const repo of [{ full_name: 'someone/factory-fork' }, null]) {
      pulls['566'] = { ...pulls['566'], head: { repo } };
      await expect(matrix('573')).rejects.toMatchObject({
        stdout: expect.stringMatching(
          /#566 of the queue draft #573 is a fork's pull request/,
        ),
      });
      expect(readFileSync(output, 'utf8')).toBe('');
    }
    pulls['566'] = {
      ...pulls['566'],
      head: { repo: { full_name: 'example-owner/factory' } },
    };
    // A look-alike that is not the bot's draft keeps its own body.
    pulls['573'] = { ...pulls['573'], user: { login: 'someone' } };
    expect(await matrix('573')).toBe(
      `matrix=${JSON.stringify(projects.map((project) => ({ ...project, ref: '' })))}\n`,
    );
  } finally {
    server.close();
  }
});
