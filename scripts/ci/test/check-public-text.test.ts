import { execFile } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { publicTextProblems } from '../check-public-text.ts';
import { policyMatches, useNamePolicy } from '../project-names.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  NAME,
  SHORT,
  TEST_POLICY,
  testPolicyFile,
} from './name-policy-fixture.ts';

const run = promisify(execFile);
// The shipped policy's names are hashes no test can spell, so the command line
// run below is a copy of the check beside the placeholder test policy.
function checkWithTestPolicy(): string {
  const folder = testTempDir('public-text-');
  for (const file of ['check-public-text.ts', 'project-names.ts'])
    copyFileSync(join(import.meta.dirname, '..', file), join(folder, file));
  writeFileSync(
    join(folder, 'project-names-policy.json'),
    JSON.stringify(testPolicyFile()),
  );
  return join(folder, 'check-public-text.ts');
}

let restore = () => {};
beforeAll(() => {
  restore = useNamePolicy(TEST_POLICY);
});
afterAll(() => restore());

test('the text policy is the tracked-file policy, short names included', () => {
  expect(policyMatches(`see acme/${NAME}#12`)).toEqual([NAME]);
  expect(policyMatches(`${SHORT} #6827 sat`)).toEqual([SHORT]);
  expect(policyMatches(`(${SHORT}) and '${SHORT}'`)).toEqual([SHORT, SHORT]);
  // The concept name is no project's name.
  expect(policyMatches('an AI software factory')).toEqual([]);
  // Inside a word, a hash or a sentence, it is not a name.
  expect(
    policyMatches(`sha512-ab/${SHORT}+c= ${SHORT}Y A${SHORT} Ww. Who calmly`),
  ).toEqual([]);
});

test('names each place that names a project, never the name itself', () => {
  expect(
    publicTextProblems({
      title: `Fix the ${NAME} stall`,
      body: `Seen on ${SHORT} #6827.`,
      commits: [
        { sha: 'a'.repeat(40), message: 'Clean message' },
        { sha: 'b'.repeat(40), message: `Fix ${SHORT}'s and ${NAME}` },
      ],
    }),
  ).toEqual([
    'the title names a project (1 match(es))',
    'the body names a project (1 match(es))',
    "commit bbbbbbbb's message names a project (2 match(es))",
  ]);
  expect(
    publicTextProblems({
      title: 'Hold a project whose test areas are incomplete',
      body: 'A project with a red full run pauses only its affected areas.',
      commits: [{ sha: 'c'.repeat(40), message: 'Generic change' }],
    }),
  ).toEqual([]);
});

test('lets the two machine lines through only in their exact form', () => {
  const lines = [
    'A generic change.',
    `Contract pair: acme/${NAME.replace(' ', '')}#12`,
    `<!-- factory-owner-project: ${NAME.replace(' ', '-').toLowerCase()} -->`,
  ].join('\n');
  const check = (body: string) =>
    publicTextProblems({ title: 't', body, commits: [] });
  expect(check(lines)).toEqual([]);
  expect(check(`${lines}\nAlso seen on ${SHORT} #1.`)).toEqual([
    'the body names a project (1 match(es))',
  ]);
  // Anything else on a contract pair line is text.
  expect(check(`Contract pair: ${NAME} incident 12 detail`)).toHaveLength(1);
  expect(
    check(`Contract pair: acme/${NAME.replace(' ', '')}#12 and more`),
  ).toHaveLength(1);
});

test('reads the current title, body and every page of commits, and fails on a name', async () => {
  const requests: string[] = [];
  let body = 'A generic change.';
  let listed = 2;
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.setHeader('content-type', 'application/json');
    const { port } = server.address() as AddressInfo;
    if (request.url === '/repos/example-owner/factory/pulls/271')
      return response.end(
        JSON.stringify({ title: 'Generic', body, commits: listed }),
      );
    if (
      request.url?.startsWith('/repos/example-owner/factory/pulls/271/commits')
    ) {
      if (!request.url.includes('page=2')) {
        response.setHeader(
          'link',
          `<http://127.0.0.1:${port}/repos/example-owner/factory/pulls/271/commits?per_page=100&page=2>; rel="next"`,
        );
        return response.end(
          JSON.stringify([{ sha: 'a'.repeat(40), commit: { message: 'One' } }]),
        );
      }
      return response.end(
        JSON.stringify([
          { sha: 'b'.repeat(40), commit: { message: `For the ${NAME}` } },
        ]),
      );
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const script = checkWithTestPolicy();
    const check = () =>
      run('node', [script], {
        env: {
          ...process.env,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
          GITHUB_REPOSITORY: 'example-owner/factory',
          GITHUB_TOKEN: 'test-token',
          PULL_REQUEST: '271',
        },
      }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => ({
          code: error.code,
          stdout: error.stdout,
        }),
      );
    const failed = await check();
    expect(failed.code).toBe(1);
    expect(failed.stdout).toMatch(
      /^::error::commit bbbbbbbb's message names a project \(1 match\(es\)\)\. /,
    );
    expect(failed.stdout).not.toContain(NAME);
    expect(requests).toEqual([
      '/repos/example-owner/factory/pulls/271',
      '/repos/example-owner/factory/pulls/271/commits?per_page=100',
      '/repos/example-owner/factory/pulls/271/commits?per_page=100&page=2',
    ]);
    body = `Edited to name the ${NAME}.`;
    expect((await check()).stdout).toContain(
      '::error::the body names a project',
    );
    // More commits than GitHub lists (it stops at 250) fail closed.
    body = 'A generic change.';
    listed = 251;
    expect(await check()).toEqual({
      code: 1,
      stdout:
        "::error::GitHub listed 2 of the pull request's 251 commits, so not every message could be read.\n",
    });
  } finally {
    server.close();
  }
});
