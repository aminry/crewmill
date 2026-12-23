import { expect, test } from 'vitest';
import { FORK_LINK, forkLinkBody, linkFork } from '../fork-link.ts';
import type { Runner } from '../runner.ts';

const REPO = 'acme/factory';
const ISSUES = 'acme/tracker';
const LOGIN = 'factory-bot';

function world(
  options: {
    head?: { full_name: string } | null;
    state?: string;
    issue?: { state?: string; pull_request?: unknown } | null;
    comments?: { body: string; user: { login: string } }[];
    postFails?: boolean;
  } = {},
) {
  const posts: string[][] = [];
  const reads: string[] = [];
  const run: Runner = (_, args) => {
    const path = args.find((arg) => arg.startsWith('repos/'))!;
    if (args.includes('POST')) {
      posts.push(args);
      return options.postFails
        ? { code: 1, stdout: '', stderr: 'HTTP 403' }
        : { code: 0, stdout: '{}', stderr: '' };
    }
    reads.push(path);
    const ok = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    if (path === `repos/${REPO}/pulls/80`)
      return ok({
        state: options.state ?? 'open',
        head: {
          repo:
            options.head === undefined
              ? { full_name: 'someone/fork' }
              : options.head,
        },
      });
    if (path === `repos/${ISSUES}/issues/12`)
      return options.issue === null
        ? { code: 1, stdout: '', stderr: 'HTTP 404' }
        : ok(options.issue ?? { state: 'open' });
    if (path.startsWith(`repos/${REPO}/issues/80/comments`))
      return ok([options.comments ?? []]);
    return { code: 1, stdout: '', stderr: `unexpected ${path}` };
  };
  const out: string[] = [];
  const err: string[] = [];
  const link = (args: string[], lead = true) =>
    linkFork(args, {
      run,
      project: {
        repo: REPO,
        reviewerLogin: LOGIN,
        landing: { issueRepo: ISSUES } as never,
      },
      lead,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
  return { link, posts, reads, out, err };
}

test("links an open fork to an open issue of the landing's issue repository", () => {
  const w = world();
  expect(w.link([`${REPO}#80`, '12'])).toBe(0);
  expect(w.posts).toEqual([
    [
      'api',
      '--method',
      'POST',
      `repos/${REPO}/issues/80/comments`,
      '-f',
      `body=${forkLinkBody(12)}`,
    ],
  ]);
  expect(forkLinkBody(12).split('\n')[0]).toBe(`${FORK_LINK} 12`);
  // A fork GitHub no longer has is still a fork.
  expect(world({ head: null }).link([`${REPO}#80`, '12'])).toBe(0);
});

test('only the lead or the owner links, with a usage refusal first', () => {
  for (const args of [[], [`${REPO}#80`], [`${REPO}#80`, 'x'], ['80', '12']]) {
    const w = world();
    expect(w.link(args)).toBe(2);
    expect(w.err[0]).toMatch(/^usage:/);
  }
  const w = world();
  expect(w.link([`${REPO}#80`, '12'], false)).toBe(2);
  expect(w.err).toEqual([
    'crewmill fork-link: only the lead or the owner links a fork',
  ]);
  expect(w.reads).toEqual([]);
  expect(w.posts).toEqual([]);
});

test.each([
  [
    'another repository',
    world(),
    ['other/repo#80', '12'],
    'forks land only in',
  ],
  [
    'a branch of the repository',
    world({ head: { full_name: REPO.toUpperCase() } }),
    [`${REPO}#80`, '12'],
    'is not from a fork',
  ],
  [
    'a closed fork',
    world({ state: 'closed' }),
    [`${REPO}#80`, '12'],
    'is not open',
  ],
  [
    'a closed issue',
    world({ issue: { state: 'closed' } }),
    [`${REPO}#80`, '12'],
    'is not an open issue',
  ],
  [
    'a pull request in place of an issue',
    world({ issue: { state: 'open', pull_request: {} } }),
    [`${REPO}#80`, '12'],
    'is not an open issue',
  ],
  [
    'an issue GitHub does not have',
    world({ issue: null }),
    [`${REPO}#80`, '12'],
    'HTTP 404',
  ],
  [
    'a refused post',
    world({ postFails: true }),
    [`${REPO}#80`, '12'],
    'could not comment',
  ],
])('refuses %s', (_, w, args, reason) => {
  expect(w.link(args)).toBe(1);
  expect(w.err.join('\n')).toContain(reason);
  if (reason !== 'could not comment') expect(w.posts).toEqual([]);
});

test('a link already there is not posted again; one by anybody else is no link', () => {
  const linked = world({
    comments: [{ user: { login: LOGIN }, body: forkLinkBody(12) }],
  });
  expect(linked.link([`${REPO}#80`, '12'])).toBe(0);
  expect(linked.posts).toEqual([]);
  expect(linked.out).toEqual([`#80 is already linked to issue 12`]);
  const forged = world({
    comments: [{ user: { login: 'someone' }, body: forkLinkBody(12) }],
  });
  expect(forged.link([`${REPO}#80`, '12'])).toBe(0);
  expect(forged.posts).toHaveLength(1);
});
