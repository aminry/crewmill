import { describe, expect, test } from 'vitest';
import {
  FORK_RELEASE,
  forkHold,
  forkReleaseBody,
  releaseFork,
} from '../fork-release.ts';
import { FACTORY, G6_NAME } from '../project.ts';
import type { Runner } from '../runner.ts';

const HEAD = 'a'.repeat(40);
const LATER = 'b'.repeat(40);
const REPO = FACTORY.repo;
const login = FACTORY.reviewerLogin;
const approve = (head = HEAD) => ({ login, body: `g6-approved ${head}` });

describe('a fork head is cleared to run on the installation', () => {
  test('only with G6 approving exactly it, and the lead releasing it', () => {
    const hold = (comments: { login?: string; body: string }[]) =>
      forkHold(FACTORY, G6_NAME, 7, HEAD, comments);
    expect(hold([])).toContain('waiting for G6');
    expect(hold([approve()])).toContain("waiting for the lead's release");
    expect(hold([approve(), { login, body: forkReleaseBody(HEAD) }])).toBe(
      null,
    );
    expect(
      hold([approve(LATER), { login, body: forkReleaseBody(HEAD) }]),
    ).toContain('waiting for G6');
    expect(
      hold([approve(), { login: 'someone', body: forkReleaseBody(HEAD) }]),
    ).toContain("waiting for the lead's release");
    // The marker is the first line, exactly.
    expect(FORK_RELEASE.test(`quote:\nfork-released ${HEAD}`)).toBe(false);
  });
});

describe('crewmill fork-release', () => {
  const world = (
    overrides: {
      fork?: string | null;
      head?: string;
      comments?: unknown[];
      post?: number;
    } = {},
  ) => {
    const posts: string[][] = [];
    const run: Runner = (command, args) => {
      if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/7`)
        return {
          code: 0,
          stdout: JSON.stringify({
            state: 'open',
            head: {
              sha: overrides.head ?? HEAD,
              repo:
                overrides.fork === null
                  ? null
                  : { full_name: overrides.fork ?? 'someone/fork' },
            },
          }),
          stderr: '',
        };
      if (args.includes('--slurp'))
        return {
          code: 0,
          stdout: JSON.stringify([
            overrides.comments ?? [
              { user: { login }, body: `g6-approved ${HEAD}` },
            ],
          ]),
          stderr: '',
        };
      if (args.includes('POST')) {
        posts.push(args);
        return { code: overrides.post ?? 0, stdout: '{}', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected ${command}` };
    };
    const err: string[] = [];
    const release = (lead = true, args = [`${REPO}#7`, '--head', HEAD]) =>
      releaseFork(args, {
        run,
        project: FACTORY,
        g6: G6_NAME,
        lead,
        out: () => {},
        err: (line) => err.push(line),
      });
    return { release, posts, err };
  };

  test('posts the release for an approved fork head', () => {
    const w = world();
    expect(w.release()).toBe(0);
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]).toContain(`body=${forkReleaseBody(HEAD)}`);
  });

  test("is the lead's only", () => {
    const w = world();
    expect(w.release(false)).toBe(2);
    expect(w.posts).toEqual([]);
    expect(w.err.join('\n')).toContain("is the lead's");
  });

  test.each([
    ['a branch of the repository', { fork: REPO }, 'not a fork'],
    ['a head that moved', { head: LATER }, 'not open at'],
    ['a head G6 has not approved', { comments: [] }, 'waiting for G6'],
  ])('refuses %s', (_, overrides, message) => {
    const w = world(overrides);
    expect(w.release()).toBe(1);
    expect(w.posts).toEqual([]);
    expect(w.err.join('\n')).toContain(message);
  });

  test('a head already released is no error and posts nothing again', () => {
    const w = world({
      comments: [
        { user: { login }, body: `g6-approved ${HEAD}` },
        { user: { login }, body: forkReleaseBody(HEAD) },
      ],
    });
    expect(w.release()).toBe(0);
    expect(w.posts).toEqual([]);
  });

  test('a release GitHub does not take fails', () => {
    const w = world({ post: 1 });
    expect(w.release()).toBe(1);
    expect(w.err.join('\n')).toContain('could not post the release');
  });

  test('a fork whose repository is gone cannot be released, and says so', () => {
    const w = world({ fork: null });
    expect(w.release()).toBe(1);
    expect(w.posts).toEqual([]);
    expect(w.err.join('\n')).toContain("the fork's repository is gone");
  });

  test('a hold names the new verdict and release every new head needs', () => {
    expect(forkHold(FACTORY, G6_NAME, 7, HEAD, [approve(LATER)])).toContain(
      'each new head needs its own G6 verdict and release',
    );
  });

  test('refuses another repository and a malformed target', () => {
    const w = world();
    expect(w.release(true, ['acme/other#7', '--head', HEAD])).toBe(1);
    expect(w.release(true, [`${REPO}#7`])).toBe(2);
    expect(w.posts).toEqual([]);
  });
});
