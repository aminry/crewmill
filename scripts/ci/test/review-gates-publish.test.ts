import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  appJwt,
  type Fetch,
  parseJudged,
  publish,
  type PublishInput,
} from '../review-gates-publish.ts';

const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const MAIN = sha('c');
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const answer = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    head: HEAD,
    conclusion: 'success',
    title: 'G5 and G6 approve aaaaaaaa',
    summary: 'G5 approved aaaaaaaa.\nG6 approved aaaaaaaa.',
    judged: MAIN,
    attempt: '1',
    ...over,
  });

const input = (over: Partial<PublishInput> = {}): PublishInput => ({
  answer: answer(),
  pr: '7',
  repository: 'owner/repo',
  base: 'main',
  name: 'Review gates',
  appId: '12345',
  key: privateKey,
  attempt: '1',
  token: 'workflow-token',
  api: 'https://api.example',
  ...over,
});

interface Call {
  method: string;
  url: string;
  auth: string;
  body?: unknown;
}

function github(
  answers: Partial<Record<string, { status: number; body?: unknown }>> = {},
) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const path = url.replace('https://api.example', '');
    calls.push({
      method: init.method,
      url: path,
      auth: init.headers.authorization!,
      ...(init.body ? { body: JSON.parse(init.body) } : {}),
    });
    const key = `${init.method} ${path}`;
    const defaults: Record<string, { status: number; body?: unknown }> = {
      'GET /repos/owner/repo/git/ref/heads/main': {
        status: 200,
        body: { object: { sha: MAIN } },
      },
      'GET /repos/owner/repo/pulls/7': {
        status: 200,
        body: { state: 'open', head: { sha: HEAD }, base: { ref: 'main' } },
      },
      'GET /repos/owner/repo/installation': { status: 200, body: { id: 99 } },
      'POST /app/installations/99/access_tokens': {
        status: 201,
        body: { token: 'scoped-token' },
      },
      'POST /repos/owner/repo/check-runs': { status: 201, body: { id: 5 } },
      'DELETE /installation/token': { status: 204 },
    };
    const found = answers[key] ?? defaults[key];
    if (!found) throw new Error(`unexpected ${key}`);
    return { status: found.status, json: async () => found.body ?? null };
  };
  return { fetch, calls };
}

describe('parseJudged', () => {
  test('takes the answer review-gates-check.ts prints', () => {
    expect(parseJudged(answer())).toMatchObject({
      head: HEAD,
      judged: MAIN,
      conclusion: 'success',
    });
  });

  test.each([
    ['not JSON', 'nope', 'not JSON'],
    ['a skip', JSON.stringify({ skip: 'x' }), 'the fields skip'],
    ['an extra field', answer({ more: 1 }), 'the fields'],
    ['a short head', answer({ head: 'abc' }), 'head is not a commit id'],
    ['a short judging commit', answer({ judged: 'abc' }), 'judging commit'],
    ['another conclusion', answer({ conclusion: 'neutral' }), 'conclusion'],
    ['a two-line title', answer({ title: 'a\nb' }), 'title'],
    ['an empty title', answer({ title: '' }), 'title'],
    ['a long summary', answer({ summary: 'x'.repeat(4001) }), 'summary'],
    ['no run attempt', answer({ attempt: undefined }), 'the fields'],
    ['a run attempt that is no number', answer({ attempt: '' }), 'attempt'],
  ])('refuses %s', (_name, text, reason) => {
    expect(parseJudged(text)).toContain(reason);
  });
});

test('the app token is an RS256 JWT for the app, short-lived and signed by its key', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const [header, payload, signature] = appJwt('12345', privateKey, now).split(
    '.',
  );
  expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({
    alg: 'RS256',
    typ: 'JWT',
  });
  const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
  expect(claims).toEqual({
    iat: now / 1000 - 60,
    exp: now / 1000 + 540,
    iss: '12345',
  });
  expect(
    createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature!, 'base64url')),
  ).toBe(true);
});

describe('publish', () => {
  test("creates the check on the judged head with a token scoped to the repository's checks, and revokes it", async () => {
    const { fetch, calls } = github();
    expect(await publish(input(), fetch)).toBe(
      `Review gates: success on ${HEAD} (check run 5)`,
    );
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /repos/owner/repo/git/ref/heads/main',
      'GET /repos/owner/repo/pulls/7',
      'GET /repos/owner/repo/installation',
      'POST /app/installations/99/access_tokens',
      'POST /repos/owner/repo/check-runs',
      'DELETE /installation/token',
    ]);
    expect(calls[0]!.auth).toBe('Bearer workflow-token');
    expect(calls[1]!.auth).toBe('Bearer workflow-token');
    expect(calls[2]!.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(calls[3]!.body).toEqual({
      repositories: ['repo'],
      permissions: { checks: 'write' },
    });
    expect(calls[4]!.auth).toBe('Bearer scoped-token');
    expect(calls[4]!.body).toEqual({
      name: 'Review gates',
      head_sha: HEAD,
      external_id: '7',
      status: 'completed',
      conclusion: 'success',
      output: {
        title: 'G5 and G6 approve aaaaaaaa',
        summary: 'G5 approved aaaaaaaa.\nG6 approved aaaaaaaa.',
      },
    });
    expect(calls[5]!.auth).toBe('Bearer scoped-token');
  });

  test('a partial decision goes only to the separate text field of the failed check', async () => {
    const { fetch, calls } = github();
    const carry = `review-carry-v1 7 ${HEAD} - ${MAIN}`;
    await publish(
      input({
        answer: answer({
          conclusion: 'failure',
          carry,
          summary: 'Waiting for G5',
        }),
      }),
      fetch,
    );
    expect(calls[4]!.body).toMatchObject({
      conclusion: 'failure',
      output: { text: carry, summary: 'Waiting for G5' },
    });
    expect(
      typeof parseJudged(
        answer({ conclusion: 'failure', carry: carry + '\nmore' }),
      ),
    ).toBe('string');
  });

  test('refuses malformed or misbound partial approvals before reading GitHub', async () => {
    const carry = `review-carry-v1 7 ${HEAD} ${MAIN} -`;
    expect(typeof parseJudged(answer({ carry }))).toBe('string');
    for (const invalid of [
      carry.replace(HEAD, MAIN),
      carry.replace(' 7 ', ' 1234567890 '),
      carry.replace(MAIN, HEAD),
      carry.replace(MAIN, '-'),
      carry.replace(/-$/, MAIN),
    ])
      expect(
        typeof parseJudged(answer({ conclusion: 'failure', carry: invalid })),
      ).toBe('string');
    const { fetch, calls } = github();
    await expect(
      publish(
        input({ pr: '8', answer: answer({ conclusion: 'failure', carry }) }),
        fetch,
      ),
    ).rejects.toThrow('another pull request');
    expect(calls).toHaveLength(0);
  });

  test.each([
    ['a push since the judging read', { head: { sha: sha('e') } }],
    ['a change of base', { base: { ref: 'other' } }],
    ['a closed pull request', { state: 'closed' }],
  ])(
    'publishes nothing after %s, before touching the key',
    async (_name, over) => {
      const { fetch, calls } = github({
        'GET /repos/owner/repo/pulls/7': {
          status: 200,
          body: {
            state: 'open',
            head: { sha: HEAD },
            base: { ref: 'main' },
            ...over,
          },
        },
      });
      await expect(publish(input(), fetch)).rejects.toThrow(
        'pull request 7 is no longer open at aaaaaaaa into main: not published',
      );
      expect(calls).toHaveLength(2);
    },
  );

  test('publishes nothing when the pull request cannot be read', async () => {
    const { fetch, calls } = github({
      'GET /repos/owner/repo/pulls/7': { status: 404 },
    });
    await expect(publish(input(), fetch)).rejects.toThrow(
      'could not read pull request 7 (HTTP 404)',
    );
    expect(calls).toHaveLength(2);
  });

  test("refuses an answer judged by a commit that is no longer the base's tip, before touching the key", async () => {
    const { fetch, calls } = github({
      'GET /repos/owner/repo/git/ref/heads/main': {
        status: 200,
        body: { object: { sha: sha('d') } },
      },
    });
    await expect(publish(input(), fetch)).rejects.toThrow(
      'cccccccc judged, but main is at dddddddd: not published',
    );
    expect(calls).toHaveLength(1);
  });

  test("refuses when the base's tip cannot be read", async () => {
    const { fetch } = github({
      'GET /repos/owner/repo/git/ref/heads/main': { status: 502 },
    });
    await expect(publish(input(), fetch)).rejects.toThrow('HTTP 502');
  });

  test.each([
    ['a malformed answer', { answer: 'nope' }, 'not JSON'],
    ['a pull request that is no number', { pr: '7; x' }, 'no number'],
    ['a malformed repository', { repository: 'a/b/c' }, 'owner/name'],
    ['a malformed app ID', { appId: '0' }, 'app ID'],
    ['a strange check name', { name: 'a\nb' }, 'plain name'],
    ['a missing key', { key: '' }, 'no private key'],
    // A re-run of the publishing job alone keeps the judge's old outputs.
    [
      'an answer judged in an earlier attempt of the run',
      { attempt: '2' },
      'judged in attempt 1 of the run, but this is attempt 2: not published',
    ],
    ['no attempt of its own', { attempt: '' }, 'but this is attempt ?'],
  ])('refuses %s before any request', async (_name, over, reason) => {
    const { fetch, calls } = github();
    await expect(publish(input(over), fetch)).rejects.toThrow(reason);
    expect(calls).toEqual([]);
  });

  test('revokes the token when the check cannot be created', async () => {
    const { fetch, calls } = github({
      'POST /repos/owner/repo/check-runs': { status: 422, body: {} },
    });
    await expect(publish(input(), fetch)).rejects.toThrow('HTTP 422');
    expect(calls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: '/installation/token',
    });
  });

  test('refuses when the app is not installed', async () => {
    const { fetch } = github({
      'GET /repos/owner/repo/installation': { status: 404, body: {} },
    });
    await expect(publish(input(), fetch)).rejects.toThrow('not installed');
  });
});

test("imports only Node's own modules and the entry-point helper, which imports only Node's own", () => {
  const importsOf = (path: string) => {
    const text = readFileSync(join(import.meta.dirname, path), 'utf8');
    expect(text).not.toMatch(/\bimport\(/);
    expect(text).not.toMatch(/\brequire\(/);
    return [...text.matchAll(/^import[^;]*?from '([^']+)';/gms)].map(
      (match) => match[1],
    );
  };
  expect(
    importsOf('../review-gates-publish.ts').filter(
      (source) => !source!.startsWith('node:'),
    ),
  ).toEqual(['../factory/entry-point.ts']);
  const helper = importsOf('../../factory/entry-point.ts');
  expect(helper.length).toBeGreaterThan(0);
  for (const source of helper) expect(source).toMatch(/^node:/);
});
