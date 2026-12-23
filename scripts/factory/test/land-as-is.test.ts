import { describe, expect, test } from 'vitest';
import {
  foldInCount,
  pendingFoldIns,
  releaseComment,
  releases,
} from '../fold-in-hold.ts';
import { landAsIs } from '../land-as-is.ts';
import { PRODUCT, PRODUCT_REPO } from '../project.ts';
import { reviewsOnHead } from '../review-facts.ts';
import type { Runner } from '../runner.ts';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const NUMBER = 4130;
const approval = (head: string, findings: string) =>
  `### G5 review of #${NUMBER} at ${head}\n\n**APPROVE**\n\n## Findings\n\n${findings}`;
const FOLD_INS =
  '1. [new] [fold-in] src/a.ts:12 rename the helper\n2. [repeat] **[fold-in]** src/b.ts:3 drop the dead branch\n3. [new] [optional] src/c.ts:9 a shorter name\n';

describe('reading fold-in items and releases', () => {
  test('counts only finding lines with the [fold-in] disposition', () => {
    expect(foldInCount(FOLD_INS)).toBe(2);
    expect(
      foldInCount(
        '1. [new] [follow-up] src/a.ts:1 later\nThe [fold-in] tag means small.\n- [miss] [fold-in] src/d.ts:4 missed\n',
      ),
    ).toBe(1);
  });

  test('a release names its exact head on its first line and in its marker', () => {
    const body = releaseComment(HEAD, 'The rename waits for the next change.');
    expect(body).toBe(
      `land-as-is ${HEAD}: fold-ins deferred\n\nThe rename waits for the next change.\n\n<!-- factory-land-as-is: ${HEAD} -->`,
    );
    expect(releases(body, HEAD)).toBe(true);
    expect(releases(body, OLD)).toBe(false);
    expect(releases(`Quoted:\n\n${body}`, HEAD)).toBe(false);
    expect(releases(`land-as-is ${HEAD}: fold-ins deferred`, HEAD)).toBe(false);
  });

  test("the collector's reviews carry the count, and the release only from the trusted login", () => {
    const comments = (release: string, login = PRODUCT.owner) => [
      {
        author: PRODUCT.owner,
        body: approval(HEAD, FOLD_INS),
        id: 1,
        createdAt: '2026-12-12T08:00:00Z',
      },
      {
        author: login,
        body: releaseComment(release),
        id: 2,
        createdAt: '2026-12-12T08:01:00Z',
      },
    ];
    const held = reviewsOnHead(NUMBER, HEAD, PRODUCT.owner, comments(OLD));
    expect(held).toMatchObject([{ reviewer: 'G5', foldIns: 2 }]);
    expect(pendingFoldIns(held, HEAD)).toHaveLength(1);
    const other = reviewsOnHead(
      NUMBER,
      HEAD,
      PRODUCT.owner,
      comments(HEAD, 'someone-else'),
    );
    expect(pendingFoldIns(other, HEAD)).toHaveLength(1);
    const released = reviewsOnHead(NUMBER, HEAD, PRODUCT.owner, comments(HEAD));
    expect(released).toMatchObject([{ foldIns: 2, foldInsDeferred: true }]);
    expect(pendingFoldIns(released, HEAD)).toEqual([]);
  });
});

describe('crewmill land-as-is', () => {
  function world(
    options: { head?: string; state?: string; comments?: string[] } = {},
  ) {
    const posted: string[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const run: Runner = (command, args) => {
      expect(command).toBe('gh');
      const path = args.find((arg) => arg.startsWith('repos/'))!;
      if (path === `repos/${PRODUCT_REPO}/pulls/${NUMBER}`)
        return {
          code: 0,
          stdout: JSON.stringify({
            state: options.state ?? 'open',
            head: { sha: options.head ?? HEAD },
          }),
          stderr: '',
        };
      if (path.startsWith(`repos/${PRODUCT_REPO}/issues/${NUMBER}/comments?`))
        return {
          code: 0,
          stdout: JSON.stringify(
            (options.comments ?? [approval(HEAD, FOLD_INS)]).map(
              (body, index) => ({
                body,
                id: index + 1,
                user: { login: PRODUCT.owner },
                created_at: '2026-12-12T08:00:00Z',
              }),
            ),
          ),
          stderr: '',
        };
      if (
        args.includes('POST') &&
        path === `repos/${PRODUCT_REPO}/issues/${NUMBER}/comments`
      ) {
        posted.push(args.at(-1)!.slice('body='.length));
        return {
          code: 0,
          stdout: JSON.stringify({ html_url: 'https://github.com/x/1' }),
          stderr: '',
        };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    const call = (args: string[], lead = true) =>
      landAsIs(args, {
        run,
        lead,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
    return { call, posted, out, err };
  }
  const target = `${PRODUCT_REPO}#${NUMBER}`;

  test('the lead releases the exact head, and the comment is the one the readers accept', () => {
    const w = world();
    expect(w.call([target, '--head', HEAD, '--reason', 'Deferred.'])).toBe(0);
    expect(w.posted).toEqual([releaseComment(HEAD, 'Deferred.')]);
    expect(w.out).toEqual([
      `Released ${target} at ${HEAD} with its fold-in items deferred: https://github.com/x/1`,
    ]);
  });

  test('anyone but the lead is refused, and nothing is posted', () => {
    const w = world();
    expect(w.call([target, '--head', HEAD], false)).toBe(2);
    expect(w.posted).toEqual([]);
    expect(w.err[0]).toMatch(/is the lead's decision/);
  });

  test.each([
    ['a head that moved', { head: OLD }, /the head of .* is b{40}, not a{40}/],
    ['a closed pull request', { state: 'closed' }, /is not open/],
    [
      'a head with no fold-in approval',
      { comments: [approval(HEAD, '1. [new] [optional] src/a.ts:1 x\n')] },
      /nothing to release/,
    ],
  ])('%s is refused', (_case, options, message) => {
    const w = world(options);
    expect(w.call([target, '--head', HEAD])).toBe(1);
    expect(w.posted).toEqual([]);
    expect(w.err[0]).toMatch(message);
  });

  test('a fold-in approval posted after a release needs a release of its own', () => {
    const w = world({
      comments: [
        approval(HEAD, FOLD_INS),
        releaseComment(HEAD),
        approval(HEAD, '1. [new] [fold-in] src/e.ts:2 one more\n'),
      ],
    });
    expect(w.call([target, '--head', HEAD])).toBe(0);
    expect(w.posted).toEqual([releaseComment(HEAD)]);
  });

  test('a head already released is not released twice', () => {
    const w = world({
      comments: [approval(HEAD, FOLD_INS), releaseComment(HEAD)],
    });
    expect(w.call([target, '--head', HEAD])).toBe(0);
    expect(w.posted).toEqual([]);
    expect(w.out).toEqual([`${target} at ${HEAD} is already released`]);
  });

  test.each([
    [[target]],
    [[target, '--head', 'abc']],
    [['other/repo#1', '--head', HEAD]],
    [[target, '--head', HEAD, '--reason', 'two\nlines']],
  ])('bad arguments %j are a usage error', (args) => {
    const w = world();
    expect(w.call(args)).toBe(2);
    expect(w.posted).toEqual([]);
  });
});
