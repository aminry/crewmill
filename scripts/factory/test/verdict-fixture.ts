import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { verdicts } from '../factory-merge.ts';
import type { Roster } from '../product.ts';
import { FACTORY, PRODUCT_REPO, PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { postVerdict } from '../verdict.ts';
import type { RecoverPull } from '../pr-recovery.ts';

export const HEAD = 'a'.repeat(40);
export const OLD = 'b'.repeat(40);
export const NUMBER = 91;
export const ID = 3_500_000_001;
export const BOUND_OWNER = 'session-platform';
export const SECOND = 'session-platform-2';
export const roster: Roster = {
  lead: 'session-lead',
  qualityReviewer: 'session-g5',
  securityReviewer: 'session-g6',
  platform: BOUND_OWNER,
  realtime: 'session-realtime',
};
export const DETAILS = 'Findings\n\n- Looked at the exact diff.\n';

export function setup(
  options: {
    repo?: string;
    role?: 'g5' | 'g6';
    actor?: string;
    state?: string;
    owner?: string;
    comment?: 'failed' | 'invalid' | 'wrong-login';
    labelFails?: boolean;
    sendFails?: boolean;
    hasLabel?: boolean;
    /** The platform seat also runs a second session. */
    second?: boolean;
    afterPost?: { head?: string; state?: string; hasLabel?: boolean };
    recover?: RecoverPull;
    /** The head's repository, a fork's when it is not `repo`. */
    headRepo?: string;
  } = {},
) {
  const repo = options.repo ?? PRODUCT_REPO;
  const reviewer = options.role ?? 'g5';
  const base = `repos/${repo}`;
  const url = `https://github.com/${repo}/pull/${NUMBER}#issuecomment-${ID}`;
  const file = join(testTempDir('factory-verdict-'), 'review.md');
  writeFileSync(file, DETAILS);
  const calls: string[][] = [];
  const err: string[] = [];
  const comments: string[] = [];
  const labels = options.hasLabel ? ['g6-approved'] : [];
  let head = HEAD;
  let state = options.state ?? 'open';
  const success = (value?: unknown) => ({
    code: 0,
    stdout: JSON.stringify(value ?? ''),
    stderr: '',
  });
  const failure = { code: 1, stdout: '', stderr: 'request failed' };
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh' && args[1] === `${base}/pulls/${NUMBER}`)
      return success({
        head: { sha: head, repo: { full_name: options.headRepo ?? repo } },
        base: { repo: { full_name: repo } },
        state,
        body: `<!-- factory-owner: ${options.owner ?? BOUND_OWNER} -->\n<!-- factory-owner-role: realtime -->`,
        labels: labels.map((name) => ({ name })),
      });
    if (command === 'gh' && args[3] === `${base}/issues/${NUMBER}/comments`) {
      expect(args.slice(0, 3)).toEqual(['api', '--method', 'POST']);
      expect(args[4]).toBe('-f');
      if (options.comment === 'failed') return failure;
      comments.push(args[5]!.slice('body='.length));
      if (options.afterPost) {
        head = options.afterPost.head ?? head;
        state = options.afterPost.state ?? state;
        if (options.afterPost.hasLabel !== undefined)
          labels.splice(
            0,
            labels.length,
            ...(options.afterPost.hasLabel ? ['g6-approved'] : []),
          );
      }
      return success({
        id: ID,
        html_url: options.comment === 'invalid' ? `${url}\ninjected line` : url,
        user: {
          login:
            options.comment === 'wrong-login'
              ? 'someone-else'
              : FACTORY.reviewerLogin,
        },
      });
    }
    if (command === 'gh' && args[3] === `${base}/issues/${NUMBER}/labels`) {
      expect(args.slice(0, 3)).toEqual(['api', '--method', 'POST']);
      expect(args.slice(4)).toEqual(['-f', 'labels[]=g6-approved']);
      if (options.labelFails) return failure;
      labels.push('g6-approved');
      return success();
    }
    if (
      command === 'gh' &&
      args[3] === `${base}/issues/${NUMBER}/labels/g6-approved`
    ) {
      expect(args.slice(0, 3)).toEqual(['api', '--method', 'DELETE']);
      if (options.labelFails) return failure;
      labels.splice(labels.indexOf('g6-approved'), 1);
      return success();
    }
    if (command === 'paseo' && args[0] === 'ls')
      return success([
        ...(options.second
          ? [
              {
                id: SECOND,
                labels: { role: 'platform-2', team: PROJECT.team },
                status: 'idle',
              },
            ]
          : []),
        {
          id: BOUND_OWNER,
          labels: { role: 'platform', team: PROJECT.team },
          status: 'idle',
        },
        { id: roster.lead, labels: { team: PROJECT.team }, status: 'idle' },
        {
          id: roster.qualityReviewer,
          labels: { role: 'reviewer', team: PROJECT.team },
          status: 'idle',
        },
      ]);
    if (command === 'paseo' && args[0] === 'send')
      return options.sendFails ? failure : success();
    throw new Error(`unexpected call ${command} ${args.slice(0, 4).join(' ')}`);
  };
  const verdict = (word: string, ...args: string[]) =>
    postVerdict(
      [
        `${repo}#${NUMBER}`,
        '--as',
        reviewer,
        word,
        '--body-file',
        file,
        ...args,
      ],
      {
        run,
        roster: options.second ? { ...roster, platform2: SECOND } : roster,
        env: { PASEO_AGENT_ID: options.actor ?? `session-${reviewer}` },
        out: (line) => calls.push(['out', line]),
        err: (line) => err.push(line),
        recover: options.recover,
      },
    );
  const factoryVerdict = (name: string) =>
    verdicts(
      FACTORY,
      NUMBER,
      comments.map((body) => ({ login: FACTORY.reviewerLogin, body })),
    ).get(name);
  return { verdict, factoryVerdict, calls, comments, labels, url, err };
}
