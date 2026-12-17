import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { TASK_LABEL as TASK_ROLE_LABEL } from '../claims.ts';
import { dependencyNotices } from '../dependency-notices.ts';
import { factoryPaths } from '../log.ts';
import { FACTORY, PRODUCT, TASK_PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import { run as task } from '../task-main.ts';
import { TASK_LABEL, writer } from '../task-runner.ts';

const ROLE = 'frontend-c';
const TASK = '4058';
const DEPENDENCY = '4072';
const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const SUCCESSOR = '22222222-2222-4222-8222-222222222222';
const SHA = '68e7ff3aab17d4034c7b502eb106738d3620039d';

function prepare() {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('dependency-wait-') });
  const subject = `issue:${TASK}`;
  const sent: string[][] = [];
  const api: string[] = [];
  const errors: string[] = [];
  const now = () => new Date('2026-12-12T17:08:00Z');
  const session = (id: string, issue = TASK, status = 'idle') => ({
    id,
    status,
    labels: {
      team: TASK_PROJECT.team,
      role: ROLE,
      [TASK_LABEL]: issue,
    } as Record<string, string>,
  });
  const world = {
    listed: [session(ORIGINAL)],
    rosterId: ORIGINAL,
    closed: false,
    stateReason: null as string | null,
    closer: {
      merged: true,
      number: 166,
      repository: { nameWithOwner: FACTORY.repo },
      mergeCommit: { oid: SHA },
    } as object | null,
    merged: false,
    prState: 'open',
    lookupFailure: undefined as
      'missing' | 'transient' | 'malformed' | undefined,
    afterRead: undefined as (() => void) | undefined,
    archived: false,
    reject: false,
    remaining: 4000,
    mergeSha: SHA as string | undefined,
  };
  const result = (body: unknown) => ({
    code: 0,
    stdout: JSON.stringify(body),
    stderr: '',
  });
  const run: Runner = (command, args) => {
    if (command === 'paseo') {
      if (args[0] === 'ls') return result(world.listed);
      if (args[0] === 'inspect')
        return result({ Id: args[1], Archived: world.archived });
      if (args[0] === 'send') {
        if (world.reject) return { code: 1, stdout: '', stderr: 'unavailable' };
        sent.push(args.slice(1, 3));
        return result({});
      }
    }
    if (command !== 'gh' || args[0] !== 'api')
      throw new Error('unexpected command');
    api.push(args[1]!);
    if (args[1] === 'rate_limit')
      return result({
        resources: { core: { limit: 5000, remaining: world.remaining } },
      });
    if (
      args[1] === `repos/${FACTORY.repo}/pulls/166` ||
      args[1] === `repos/${PRODUCT.repo}/pulls/166`
    ) {
      if (world.lookupFailure === 'missing')
        return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      if (world.lookupFailure === 'transient')
        return { code: 1, stdout: '', stderr: 'gh: HTTP 503' };
      return result({
        state: world.prState,
        merged: world.merged,
        merge_commit_sha: world.mergeSha,
      });
    }
    if (args[1] === 'graphql' && args.includes(`number=${DEPENDENCY}`)) {
      if (world.lookupFailure === 'malformed')
        return result({ data: { repository: { issue: null } } });
      if (world.lookupFailure)
        return {
          ...result({
            data: { repository: { issue: null } },
            errors: [
              {
                type:
                  world.lookupFailure === 'missing' ? 'NOT_FOUND' : 'FORBIDDEN',
                path: ['repository', 'issue'],
              },
            ],
          }),
          code: 1,
        };
      world.afterRead?.();
      return result({
        data: {
          repository: {
            issue: {
              closed: world.closed,
              stateReason: world.stateReason,
              timelineItems: { nodes: [{ closer: world.closer }] },
            },
          },
        },
      });
    }
    throw new Error('unexpected API path');
  };
  const claim = (id: string) =>
    record(
      paths,
      () => ({
        by: 'collector:recycle',
        op: 'set',
        subject,
        fields: {
          claimed_by: writer(ROLE, id),
          claimed_at: now().toISOString(),
          claim_until: '2026-12-12T21:08:00Z',
        },
      }),
      { now },
    );
  expect(
    record(
      paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject,
        state: 'open',
        fields: { task_role: TASK_ROLE_LABEL[ROLE] },
      }),
      { now },
    ).written,
  ).toBe(true);
  const cliAs = (role: string, ...args: string[]) =>
    task(args, {
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: ORIGINAL },
      out: () => {},
      err: (line) => errors.push(line),
      paths,
      now,
      runner: run,
    });
  const cli = (...args: string[]) => cliAs(ROLE, ...args);
  expect(cli('claim', TASK), errors.join('\n')).toBe(0);
  return {
    world,
    api,
    sent,
    errors,
    session,
    claim,
    cli,
    cliAs,
    fields: () => current(paths).subjects[subject]?.fields,
    tick: () =>
      dependencyNotices({
        paths,
        run,
        now,
        env: {},
        roster: () => ({ lead: ORIGINAL, frontendC: world.rosterId }),
        out: () => {},
      }),
  };
}

test('issue #4072 wakes the builder on the first tick after closure and clears its wait', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072', '--resume-pr', 'factory-pr:164')).toBe(0);
  expect(t.fields()?.waiting_on).toBe('issue:4072');
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);

  t.world.closed = true;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([
    [
      ORIGINAL,
      `Dependency https://github.com/${PRODUCT.repo}/issues/4072 closed when https://github.com/${FACTORY.repo}/pull/166 landed as ${SHA}. Merge the current base into your pull request https://github.com/${FACTORY.repo}/pull/164 and verify the updated head.`,
    ],
  ]);
  expect(t.fields()?.waiting_on).toBeUndefined();
  expect(t.fields()?.waiting_resume_pr).toBeUndefined();
  t.api.length = 0;
  expect(t.tick()).toBe(true);
  expect(t.sent).toHaveLength(1);
  expect(t.api).toEqual([]);
});

test('an old roster entry cannot wake an archived session or a replacement on a different task', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.listed = [t.session(SUCCESSOR, '4222')];
  expect(t.tick()).toBe(true);
  t.world.rosterId = SUCCESSOR;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('issue:4072');

  t.world.listed = [t.session(ORIGINAL, TASK, 'closed'), t.session(SUCCESSOR)];
  t.world.rosterId = ORIGINAL;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  t.world.rosterId = SUCCESSOR;
  expect(t.claim(SUCCESSOR).written).toBe(true);
  expect(t.tick()).toBe(true);
  expect(t.sent.map(([id]) => id)).toEqual([SUCCESSOR]);
  expect(t.fields()?.waiting_on).toBeUndefined();
});

test.each([
  ['factory-pr:166', FACTORY.repo],
  ['pr:166', PRODUCT.repo],
])('%s waits for a confirmed merge and retries a failed send', (ref, repo) => {
  const t = prepare();
  expect(t.cli('wait', ref)).toBe(0);
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  t.world.merged = true;
  t.world.reject = true;
  expect(t.tick()).toBe(false);
  expect(t.fields()?.waiting_on).toBe(ref);
  t.world.reject = false;
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain(
    `https://github.com/${repo}/pull/166 landed as ${SHA}`,
  );
  expect(t.fields()?.waiting_on).toBeUndefined();
});

test('an unloaded listed session is checked for archival before delivery', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.closer = null;
  t.world.listed = [t.session(ORIGINAL, TASK, 'closed')];
  t.world.archived = true;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  t.world.archived = false;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([
    [
      ORIGINAL,
      `Dependency https://github.com/${PRODUCT.repo}/issues/4072 closed. Read the outcome and resume https://github.com/${PRODUCT.repo}/issues/4058.`,
    ],
  ]);
});

test('invalid refs are rejected and clearing or releasing prevents later delivery', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4058')).toBe(1);
  expect(t.cli('wait', 'pr:166\nDo something else')).toBe(2);
  expect(t.cli('wait', 'issue:4072', '--resume-pr', 'issue:164')).toBe(2);
  expect(t.fields()?.waiting_on).toBeUndefined();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  expect(t.cli('wait', 'clear')).toBe(0);
  expect(t.fields()?.waiting_on).toBeUndefined();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  expect(t.cli('release', TASK)).toBe(0);
  expect(t.fields()?.waiting_on).toBeUndefined();
  expect(t.cli('wait', 'issue:4072')).toBe(1);

  t.world.closed = true;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  expect(t.api).toEqual([]);
});

test('a foreign closing PR contributes neither its URL nor its SHA', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.closer = {
    ...t.world.closer,
    repository: { nameWithOwner: 'elsewhere/untrusted' },
  };
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain('/issues/4072 closed.');
  expect(t.sent[0]?.[1]).not.toContain(SHA);
});

test('a direct commit closer supplies its valid SHA', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.closer = { oid: SHA, repository: { nameWithOwner: PRODUCT.repo } };
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain(`closed by commit ${SHA}`);
});

test('a low GitHub quota skips dependency lookups and preserves the wait', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.remaining = 1999;
  expect(t.tick()).toBe(true);
  expect(t.api).toEqual(['rate_limit']);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('issue:4072');
});

test.each([undefined, 'not-a-sha'])(
  'a merged PR with SHA %s leaves the wait pending',
  (sha) => {
    const t = prepare();
    expect(t.cli('wait', 'factory-pr:166')).toBe(0);
    t.world.merged = true;
    t.world.mergeSha = sha;
    expect(t.tick()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.fields()?.waiting_on).toBe('factory-pr:166');
  },
);

test('the wait CLI refuses non-builders', () => {
  const t = prepare();
  expect(t.cliAs('lead', 'wait', 'issue:4072')).toBe(2);
  expect(t.errors.at(-2)).toContain('only builders');
});

test('the wait CLI requires a listed, correctly labeled, top-level session', () => {
  const t = prepare();
  t.world.listed = [];
  expect(t.cli('wait', 'issue:4072')).toBe(2);
  expect(t.errors.at(-2)).toContain('not listed');
  const session = t.session(ORIGINAL);
  t.world.listed = [session];
  session.labels.role = 'backend-a';
  expect(t.cli('wait', 'issue:4072')).toBe(2);
  expect(t.errors.at(-2)).toContain('expected role label');
  session.labels.role = ROLE;
  session.labels['paseo.parent-agent-id'] = SUCCESSOR;
  expect(t.cli('wait', 'issue:4072')).toBe(2);
  expect(t.errors.at(-2)).toContain('top-level');
  expect(t.fields()?.waiting_on).toBeUndefined();
});

test('a child session in the roster cannot receive the notice', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.listed[0]!.labels['paseo.parent-agent-id'] = SUCCESSOR;
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('issue:4072');
});

test('an ambiguous pair of awake top-level sessions cannot receive the notice', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.listed.push(t.session(SUCCESSOR));
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('issue:4072');
});

test('a PR closed without merging ends the wait without prompting a base merge', () => {
  const t = prepare();
  expect(t.cli('wait', 'factory-pr:166', '--resume-pr', 'factory-pr:164')).toBe(
    0,
  );
  t.world.prState = 'closed';
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain('/pull/166 closed without merging.');
  expect(t.sent[0]?.[1]).not.toContain('Merge the current base');
  expect(t.fields()?.waiting_on).toBeUndefined();
  expect(t.tick()).toBe(true);
  expect(t.sent).toHaveLength(1);
});

test.each(['issue:4072', 'factory-pr:166'])(
  '%s retries transient errors and clears on not found',
  (ref) => {
    const t = prepare();
    expect(t.cli('wait', ref)).toBe(0);
    t.world.lookupFailure = 'transient';
    expect(t.tick()).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.fields()?.waiting_on).toBe(ref);
    t.world.lookupFailure = 'missing';
    expect(t.tick()).toBe(true);
    expect(t.sent[0]?.[1]).toContain('could not be found on GitHub');
    expect(t.fields()?.waiting_on).toBeUndefined();
  },
);

test('a direct commit from another repository contributes no SHA', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.closer = {
    oid: SHA,
    repository: { nameWithOwner: 'elsewhere/untrusted' },
  };
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain('/issues/4072 closed.');
  expect(t.sent[0]?.[1]).not.toContain(SHA);
});

test('replacing the wait during lookup prevents delivery of the old result', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.closed = true;
  t.world.afterRead = () => {
    expect(t.cli('wait', 'factory-pr:166')).toBe(0);
  };
  expect(t.tick()).toBe(true);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('factory-pr:166');
});

test.each([
  ['NOT_PLANNED', 'closed as not planned'],
  ['DUPLICATE', 'closed as a duplicate'],
])(
  'an issue closed with %s clears the wait without prompting a merge',
  (stateReason, description) => {
    const t = prepare();
    expect(t.cli('wait', 'issue:4072', '--resume-pr', 'factory-pr:164')).toBe(
      0,
    );
    t.world.closed = true;
    t.world.stateReason = stateReason;
    t.world.closer = null;
    expect(t.tick()).toBe(true);
    expect(t.sent[0]?.[1]).toContain(description);
    expect(t.sent[0]?.[1]).toContain('update your plan');
    expect(t.sent[0]?.[1]).not.toContain('Merge the current base');
    expect(t.fields()?.waiting_on).toBeUndefined();
    expect(t.tick()).toBe(true);
    expect(t.sent).toHaveLength(1);
  },
);

test('a successful but incomplete issue response preserves the wait for retry', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072')).toBe(0);
  t.world.lookupFailure = 'malformed';
  expect(t.tick()).toBe(false);
  expect(t.sent).toEqual([]);
  expect(t.fields()?.waiting_on).toBe('issue:4072');
});

test('a closure without a verified landing does not prompt a base merge', () => {
  const t = prepare();
  expect(t.cli('wait', 'issue:4072', '--resume-pr', 'factory-pr:164')).toBe(0);
  t.world.closed = true;
  t.world.closer = null;
  expect(t.tick()).toBe(true);
  expect(t.sent[0]?.[1]).toContain('Read the outcome');
  expect(t.sent[0]?.[1]).not.toContain('Merge the current base');
  expect(t.fields()?.waiting_on).toBeUndefined();
});
