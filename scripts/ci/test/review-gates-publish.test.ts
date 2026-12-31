import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  extractReviewGatesTarget,
  isInstallationRateLimitText,
  isStrictInstallationRateLimitLog,
} from '../../factory/installation-rate-limit.ts';
import {
  appJwt,
  type Fetch,
  parseJudged,
  publish,
  type PublishInput,
  rateLimitReason,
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

  test.each([
    [
      'primary installation rate limit with ID',
      'API rate limit exceeded for installation ID 98765432. If you reach out to GitHub Support for help, please include the request ID ABCD:1234 and secret ghs_leakToken -----BEGIN PRIVATE KEY-----',
      'API rate limit exceeded for installation',
    ],
    [
      'primary installation rate limit without ID',
      'API rate limit exceeded for installation. If you reach out to GitHub Support for help, please include the request ID EF01:5678.',
      'API rate limit exceeded for installation',
    ],
    [
      'secondary rate limit',
      'You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub Support for help, please include the request ID 9999:AAAA.',
      'You have exceeded a secondary rate limit',
    ],
    [
      'secondary rate limit content-creation variant',
      'You have exceeded a secondary rate limit and have been temporarily blocked from content creation. Please retry your request again later.',
      'You have exceeded a secondary rate limit',
    ],
  ])(
    'includes a bounded sanitized reason on HTTP 403 %s for base tip and pull reads',
    async (_label, message, expectedReason) => {
      const tipCase = github({
        'GET /repos/owner/repo/git/ref/heads/main': {
          status: 403,
          body: {
            message,
            documentation_url: 'https://docs.github.com/rest',
          },
        },
      });
      const tipError = await publish(input(), tipCase.fetch).catch(
        (error: unknown) => error as Error,
      );
      expect(tipError).toBeInstanceOf(Error);
      expect((tipError as Error).message).toBe(
        `could not read main's tip (HTTP 403: ${expectedReason})`,
      );
      expect((tipError as Error).message).not.toContain('98765432');
      expect((tipError as Error).message).not.toContain('ghs_leakToken');
      expect((tipError as Error).message).not.toContain('PRIVATE KEY');
      expect((tipError as Error).message).not.toContain('request ID');
      expect(tipCase.calls).toHaveLength(1);
      expect(isInstallationRateLimitText((tipError as Error).message)).toBe(
        true,
      );
      const tipStderr = `review-gates-publish: ${(tipError as Error).message}`;
      expect(isInstallationRateLimitText(tipStderr)).toBe(true);
      expect(
        isStrictInstallationRateLimitLog(
          [
            '2026-12-31T18:00:00.000Z Run node scripts/ci/review-gates-publish.ts',
            `2026-12-31T18:00:01.000Z ${tipStderr}`,
            '2026-12-31T18:00:01.010Z ##[error]Process completed with exit code 1.',
          ].join('\n'),
        ),
      ).toBe(true);

      const pullCase = github({
        'GET /repos/owner/repo/pulls/7': {
          status: 403,
          body: {
            message,
            documentation_url: 'https://docs.github.com/rest',
          },
        },
      });
      const pullError = await publish(input(), pullCase.fetch).catch(
        (error: unknown) => error as Error,
      );
      expect(pullError).toBeInstanceOf(Error);
      expect((pullError as Error).message).toBe(
        `could not read pull request 7 (HTTP 403: ${expectedReason})`,
      );
      expect(pullCase.calls).toHaveLength(2);
      expect(isInstallationRateLimitText((pullError as Error).message)).toBe(
        true,
      );
      const pullStderr = `review-gates-publish: ${(pullError as Error).message}`;
      expect(isInstallationRateLimitText(pullStderr)).toBe(true);
      expect(extractReviewGatesTarget(pullStderr)).toEqual({ prNumber: 7 });
      expect(
        isStrictInstallationRateLimitLog(
          [
            '2026-12-31T18:00:00.000Z Run node scripts/ci/review-gates-publish.ts',
            `2026-12-31T18:00:01.000Z ${pullStderr}`,
            '2026-12-31T18:00:01.010Z ##[error]Process completed with exit code 1.',
          ].join('\n'),
        ),
      ).toBe(true);
    },
  );

  test.each([
    [
      'integration permission error',
      { message: 'Resource not accessible by integration' },
    ],
    [
      'admin permission error',
      { message: 'Must have admin rights to Repository.' },
    ],
    [
      'user-ID rate limit',
      { message: 'API rate limit exceeded for user ID 42.' },
    ],
    ['user rate limit', { message: 'API rate limit exceeded for user.' }],
    ['IP rate limit', { message: 'API rate limit exceeded for 203.0.113.1.' }],
    ['unattributed rate limit', { message: 'API rate limit exceeded.' }],
    [
      'secondary rate limit naming a user ID',
      { message: 'You have exceeded a secondary rate limit for user ID 1.' },
    ],
    [
      'embedded rate-limit text in another message',
      {
        message:
          'Permission denied: API rate limit exceeded for installation ID 1.',
      },
    ],
    [
      'malformed installation ID',
      { message: 'API rate limit exceeded for installation ID abc.' },
    ],
    [
      'plural installations',
      { message: 'API rate limit exceeded for installations.' },
    ],
    ['empty JSON object', {}],
    ['null body', null],
    ['array body', ['API rate limit exceeded for installation.']],
    ['non-string message', { message: 403 }],
  ])(
    'keeps non-rate-limit HTTP 403 (%s) distinct and unrecognized as an installation rate limit',
    async (_label, body) => {
      const tipCase = github({
        'GET /repos/owner/repo/git/ref/heads/main': { status: 403, body },
      });
      const tipError = await publish(input(), tipCase.fetch).catch(
        (error: unknown) => error as Error,
      );
      expect(tipError).toBeInstanceOf(Error);
      expect((tipError as Error).message).toBe(
        "could not read main's tip (HTTP 403)",
      );
      expect(tipCase.calls).toHaveLength(1);
      expect(isInstallationRateLimitText((tipError as Error).message)).toBe(
        false,
      );
      const tipStderr = `review-gates-publish: ${(tipError as Error).message}`;
      expect(isInstallationRateLimitText(tipStderr)).toBe(false);
      expect(
        isStrictInstallationRateLimitLog(
          [
            '2026-12-31T18:00:00.000Z Run node scripts/ci/review-gates-publish.ts',
            `2026-12-31T18:00:01.000Z ${tipStderr}`,
            '2026-12-31T18:00:01.010Z ##[error]Process completed with exit code 1.',
          ].join('\n'),
        ),
      ).toBe(false);

      const pullCase = github({
        'GET /repos/owner/repo/pulls/7': { status: 403, body },
      });
      const pullError = await publish(input(), pullCase.fetch).catch(
        (error: unknown) => error as Error,
      );
      expect(pullError).toBeInstanceOf(Error);
      expect((pullError as Error).message).toBe(
        'could not read pull request 7 (HTTP 403)',
      );
      expect(pullCase.calls).toHaveLength(2);
      expect(isInstallationRateLimitText((pullError as Error).message)).toBe(
        false,
      );
      const pullStderr = `review-gates-publish: ${(pullError as Error).message}`;
      expect(isInstallationRateLimitText(pullStderr)).toBe(false);
    },
  );

  test('ignores rate-limit body text on non-403 statuses and does not apply it to app-key writes', async () => {
    for (const status of [200, 404, 429, 500]) {
      const { fetch } = github({
        'GET /repos/owner/repo/git/ref/heads/main': {
          status,
          body: { message: 'API rate limit exceeded for installation ID 7.' },
        },
      });
      const err = await publish(input(), fetch).catch(
        (error: unknown) => error as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        `could not read main's tip (HTTP ${status})`,
      );
      expect(isInstallationRateLimitText((err as Error).message)).toBe(false);
    }

    const checkRuns = github({
      'POST /repos/owner/repo/check-runs': {
        status: 403,
        body: { message: 'API rate limit exceeded for installation ID 7.' },
      },
    });
    const checkErr = await publish(input(), checkRuns.fetch).catch(
      (error: unknown) => error as Error,
    );
    expect((checkErr as Error).message).toBe(
      'could not create the check (HTTP 403)',
    );
    expect(checkRuns.calls.at(-1)).toMatchObject({
      method: 'DELETE',
      url: '/installation/token',
    });
  });

  test('handles real HTTP 403 JSON and non-JSON responses over fetch without leaking untrusted bodies', async () => {
    let mode: 'primary' | 'secondary' | 'permission' | 'html' = 'primary';
    const server = createServer((req, res) => {
      if (req.url === '/repos/owner/repo/git/ref/heads/main') {
        if (mode === 'html') {
          res.writeHead(403, { 'content-type': 'text/html' });
          res.end('<html><body>secret-proxy-token-xyz</body></html>');
          return;
        }
        res.writeHead(403, { 'content-type': 'application/json' });
        const message =
          mode === 'primary'
            ? 'API rate limit exceeded for installation ID 445566.'
            : mode === 'secondary'
              ? 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'
              : 'Resource not accessible by integration';
        res.end(JSON.stringify({ message }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const api = `http://127.0.0.1:${port}`;
    try {
      const realFetch = globalThis.fetch as unknown as Fetch;
      mode = 'primary';
      const primaryErr = await publish(input({ api }), realFetch).catch(
        (error: unknown) => error as Error,
      );
      expect((primaryErr as Error).message).toBe(
        "could not read main's tip (HTTP 403: API rate limit exceeded for installation)",
      );
      expect(isInstallationRateLimitText((primaryErr as Error).message)).toBe(
        true,
      );

      mode = 'secondary';
      const secondaryErr = await publish(input({ api }), realFetch).catch(
        (error: unknown) => error as Error,
      );
      expect((secondaryErr as Error).message).toBe(
        "could not read main's tip (HTTP 403: You have exceeded a secondary rate limit)",
      );
      expect(isInstallationRateLimitText((secondaryErr as Error).message)).toBe(
        true,
      );

      mode = 'permission';
      const permissionErr = await publish(input({ api }), realFetch).catch(
        (error: unknown) => error as Error,
      );
      expect((permissionErr as Error).message).toBe(
        "could not read main's tip (HTTP 403)",
      );
      expect(
        isInstallationRateLimitText((permissionErr as Error).message),
      ).toBe(false);

      mode = 'html';
      const htmlErr = await publish(input({ api }), realFetch).catch(
        (error: unknown) => error as Error,
      );
      expect((htmlErr as Error).message).toBe(
        "could not read main's tip (HTTP 403)",
      );
      expect((htmlErr as Error).message).not.toContain('secret-proxy-token');
      expect(isInstallationRateLimitText((htmlErr as Error).message)).toBe(
        false,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('rateLimitReason', () => {
  test('bounds inspection on oversized untrusted message strings', () => {
    const huge =
      'API rate limit exceeded for installation. ' + 'x'.repeat(100_000);
    expect(rateLimitReason(403, { message: huge })).toBe(
      'API rate limit exceeded for installation',
    );
    const late = 'x'.repeat(1000) + 'API rate limit exceeded for installation.';
    expect(rateLimitReason(403, { message: late })).toBeNull();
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
