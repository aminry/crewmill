import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { factoryMerge, type Pull } from '../factory-merge.ts';
import { factoryPaths } from '../log.ts';
import { safetyGitHub } from '../main-safety-github.ts';
import {
  configuredQueueEngineForProject,
  createMergifyEngine,
  createNoneEngine,
  factoryQueueEngine,
  productQueueEngine,
  queueEngineFromConfig,
  queueNotices,
  type MergeQueueEngine,
  type PullRef,
  type QueueStatus,
} from '../merge-queue/index.ts';
import {
  factoryLandingQueue,
  productLandingQueue,
  resolveLandingQueue,
} from '../project-defaults.ts';
import { loadProjectSnapshot } from '../project-file.ts';
import { FACTORY, PRODUCT, type Project } from '../project.ts';
import type { Runner } from '../runner.ts';
import { pullKind, pullTrouble } from '../status.ts';
import type { SubjectState } from '../fold.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { projectFixture } from './project-fixture.ts';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const NOW = '2026-12-24T12:00:00Z';

const MERGIFY_CONFIG = {
  bot: 'mergify[bot]',
  branchPrefix: 'mergify/merge-queue/',
  variable: 'FACTORY_MERGE_QUEUE',
  value: 'mergify',
  freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
};

const ok = (stdout = '{}') => ({ code: 0, stdout, stderr: '' });
const fail = (stderr = 'HTTP 500', code = 1) => ({
  code,
  stdout: '',
  stderr,
});

function mergifyComment(payload: Record<string, unknown>) {
  return [
    '<!---',
    'DO NOT EDIT',
    '-*- Mergify Payload -*-',
    JSON.stringify(payload),
    '-*- Mergify Payload End -*-',
    '-->',
  ].join('\n');
}

describe('none merge-queue engine', () => {
  test('admits by running gh pr merge with --match-head-commit and retries server errors', () => {
    const calls: string[][] = [];
    const waits: number[] = [];
    let attempt = 0;
    const run: Runner = (_cmd, args) => {
      calls.push(args);
      attempt += 1;
      if (attempt === 1) return fail('HTTP 502 Bad Gateway');
      return ok('');
    };
    const engine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: ['CI result'],
      run,
    });

    expect(engine.kind).toBe('none');
    expect(engine.requiresCurrentBase).toBe(true);
    expect(engine.requiredChecks()).toEqual(['CI result']);
    expect(
      engine.isDraft({
        branch: 'mergify/merge-queue/main/pr-1',
        author: 'mergify[bot]',
      }),
    ).toBe(false);
    expect(engine.dequeue({ repo: 'owner/repo', number: 12 }, 'why')).toEqual({
      ok: true,
    });
    expect(engine.freeze(true)).toEqual({
      ok: false,
      error: 'the none engine does not support freezing direct merges',
    });
    expect(engine.freeze(false)).toEqual({ ok: true });
    expect(engine.freezeState()).toEqual({ kind: 'off' });
    expect(engine.mode()).toEqual({ kind: 'off' });

    const result = engine.admit({ repo: 'owner/repo', number: 12 }, HEAD, {
      wait: (ms) => waits.push(ms),
      recheck: () => ({ kind: 'continue' }),
    });
    expect(result).toEqual({ kind: 'landed' });
    expect(waits).toEqual([15_000]);
    expect(calls).toEqual([
      [
        'pr',
        'merge',
        '12',
        '--repo',
        'owner/repo',
        '--squash',
        '--match-head-commit',
        HEAD,
      ],
      [
        'pr',
        'merge',
        '12',
        '--repo',
        'owner/repo',
        '--squash',
        '--match-head-commit',
        HEAD,
      ],
    ]);
  });

  test('admit handles recheck landed, moved, client refusal, and exhausted server errors', () => {
    const serverRun: Runner = () => fail('GraphQL: Something went wrong');
    const engine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: [],
      run: serverRun,
    });

    expect(
      engine.admit({ repo: 'owner/repo', number: 1 }, HEAD, {
        wait: () => undefined,
        recheck: () => ({ kind: 'landed' }),
      }),
    ).toEqual({ kind: 'landed' });

    expect(
      engine.admit({ repo: 'owner/repo', number: 1 }, HEAD, {
        wait: () => undefined,
        recheck: () => ({ kind: 'moved', reason: 'its head moved' }),
      }),
    ).toEqual({ kind: 'moved', reason: 'its head moved' });

    expect(
      engine.admit({ repo: 'owner/repo', number: 1 }, HEAD, {
        wait: () => undefined,
        recheck: () => ({ kind: 'continue' }),
      }),
    ).toEqual({
      kind: 'failed',
      error: 'GraphQL: Something went wrong',
      serverError: true,
      tries: 3,
    });

    const refusedEngine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: [],
      run: () => fail('GraphQL: Pull Request is not mergeable'),
    });
    expect(
      refusedEngine.admit({ repo: 'owner/repo', number: 1 }, HEAD, {
        wait: () => undefined,
      }),
    ).toEqual({
      kind: 'failed',
      error: 'GraphQL: Pull Request is not mergeable',
      serverError: false,
      tries: 1,
    });
  });

  test('status and setup report direct-merge semantics', async () => {
    const engine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: ['CI result'],
    });
    expect(
      engine.status({ repo: 'owner/repo', number: 1, labels: ['queued'] }),
    ).toEqual({ kind: 'absent' });
    expect(
      engine.status({
        repo: 'owner/repo',
        number: 1,
        merged: true,
        mergedBy: 'mergify[bot]',
        mergeCommitSha: MERGE_SHA,
      }),
    ).toEqual({
      kind: 'landed',
      byEngine: false,
      head: undefined,
      sha: MERGE_SHA,
      mergedBy: 'mergify[bot]',
      mergedAt: undefined,
    });
    const detected = await engine.setup.detect();
    expect(detected.lines[0]).toContain('none');
    expect(engine.setup.plan({})).toEqual([]);
    const checks = await engine.setup.test();
    expect(checks).toHaveLength(1);
    expect(checks[0]!.ok).toBe(true);
  });

  test('admit refuses mismatched repo, invalid pull number, and malformed head without invoking gh', () => {
    const calls: string[][] = [];
    const engine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: [],
      run: (_cmd, args) => {
        calls.push(args);
        return ok('');
      },
    });

    expect(
      engine.admit({ repo: 'other/repo', number: 12 }, HEAD),
    ).toMatchObject({ kind: 'failed', serverError: false, tries: 0 });
    expect(engine.admit({ repo: 'owner/repo', number: 0 }, HEAD)).toMatchObject(
      { kind: 'failed', serverError: false, tries: 0 },
    );
    expect(
      engine.admit({ repo: 'owner/repo', number: 1.5 }, HEAD),
    ).toMatchObject({ kind: 'failed', serverError: false, tries: 0 });
    expect(
      engine.admit({ repo: 'owner/repo', number: 12 }, '--admin'),
    ).toMatchObject({ kind: 'failed', serverError: false, tries: 0 });
    expect(
      engine.admit({ repo: 'owner/repo', number: 12 }, 'not-a-sha'),
    ).toMatchObject({ kind: 'failed', serverError: false, tries: 0 });
    expect(calls).toEqual([]);
  });

  test('updateBranch returns unreadable when project is omitted', () => {
    const engine = createNoneEngine({
      repo: 'owner/repo',
      base: 'main',
      mergeMethod: 'squash',
      requiredChecks: [],
    });
    expect(
      engine.updateBranch!({
        base: BASE,
        branch: 'feat',
        head: HEAD,
        reviewed: [],
        current: () => true,
        retryable: () => false,
      }),
    ).toEqual({
      kind: 'unreadable',
      detail: 'no project configuration supplied for branch update',
    });
  });
});

describe('mergify merge-queue engine', () => {
  test('admit, requeue and dequeue post bare Mergify commands', () => {
    const posted: string[] = [];
    const run: Runner = (_cmd, args) => {
      const bodyArg = args.find((arg) => arg.startsWith('body='));
      if (bodyArg) posted.push(bodyArg.slice('body='.length));
      return ok(JSON.stringify({ id: 9000 + posted.length, created_at: NOW }));
    };
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: ['Factory CI result'],
      run,
    });

    expect(engine.kind).toBe('mergify');
    expect(engine.requiresCurrentBase).toBe(false);
    expect(engine.requiredChecks()).toEqual(['Factory CI result']);

    const pull: PullRef = { repo: 'owner/repo', number: 42 };
    expect(engine.admit(pull, HEAD)).toEqual({
      kind: 'queued',
      commentId: 9001,
      createdAt: NOW,
    });
    expect(engine.requeue!(pull)).toEqual({
      kind: 'queued',
      commentId: 9002,
      createdAt: NOW,
    });
    expect(engine.dequeue(pull, 'approval withdrawn')).toEqual({
      ok: true,
      commentId: 9003,
    });
    // Cleanup dequeue succeeds even when pull.head is empty (e.g. unreadable head on a queued fork PR).
    expect(
      engine.dequeue(
        { repo: 'owner/repo', number: 42, head: '' },
        'unreadable head',
      ),
    ).toEqual({
      ok: true,
      commentId: 9004,
    });
    expect(posted).toEqual([
      '@mergifyio queue',
      '@mergifyio requeue',
      '@mergifyio dequeue',
      '@mergifyio dequeue',
    ]);
  });

  test('isDraft checks branch prefix and requires bot login whenever author is present', () => {
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
    });

    expect(engine.isDraft({ branch: 'mergify/merge-queue/main/pr-1' })).toBe(
      true,
    );
    expect(
      engine.isDraft({
        branch: 'mergify/merge-queue/main/pr-1',
        author: 'mergify[bot]',
      }),
    ).toBe(true);
    expect(
      engine.isDraft({
        branch: 'mergify/merge-queue/main/pr-1',
        author: 'app/mergify',
      }),
    ).toBe(true);
    expect(
      engine.isDraft({
        branch: 'mergify/merge-queue/main/pr-1',
        author: 'attacker',
      }),
    ).toBe(false);
    expect(
      engine.isDraft({
        branch: 'mergify/merge-queue/main/pr-1',
        author: undefined,
      }),
    ).toBe(false);
    expect(
      engine.isDraft({ branch: 'backend-b/issue-87', author: 'mergify[bot]' }),
    ).toBe(false);
  });

  test('status inspects snapshots locally and queries GitHub events/comments when inspect is true', () => {
    const calls: string[] = [];
    const since = Date.parse('2026-12-24T12:00:00Z');
    const run: Runner = (_cmd, args) => {
      const path = args[args.length - 1] ?? '';
      calls.push(path);
      if (path.includes('/events')) {
        return ok(
          JSON.stringify([
            [
              {
                event: 'labeled',
                label: { name: 'queued' },
                actor: { login: 'mergify[bot]' },
                created_at: '2026-12-24T12:00:30Z',
              },
            ],
          ]),
        );
      }
      if (path.includes('/comments')) {
        return ok(
          JSON.stringify([
            [
              {
                id: 9010,
                user: { login: 'mergify[bot]' },
                updated_at: '2026-12-24T12:02:00Z',
                body: mergifyComment({
                  state: 'dequeued',
                  left_at: '2026-12-24T12:02:00Z',
                  dequeue_reason: { message: 'Checks failed' },
                }),
              },
            ],
          ]),
        );
      }
      return fail('unexpected call');
    };
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run,
    });

    // Local snapshot makes zero API calls.
    expect(
      engine.status({ repo: 'owner/repo', number: 1, hasDraft: true }),
    ).toEqual({ kind: 'checking' });
    expect(
      engine.status({ repo: 'owner/repo', number: 1, labels: ['queued'] }),
    ).toEqual({ kind: 'queued' });
    expect(
      engine.status({ repo: 'owner/repo', number: 1, labels: ['dequeued'] }),
    ).toEqual({ kind: 'left' });
    expect(
      engine.status({
        repo: 'owner/repo',
        number: 1,
        merged: true,
        mergedBy: 'mergify[bot]',
        mergeCommitSha: MERGE_SHA,
      }),
    ).toMatchObject({ kind: 'landed', byEngine: true, sha: MERGE_SHA });
    expect(
      engine.status({
        repo: 'owner/repo',
        number: 1,
        merged: true,
        mergedBy: 'human',
      }),
    ).toMatchObject({ kind: 'landed', byEngine: false });
    expect(calls).toEqual([]);

    // Live inspection reads events and confirms ack without reading comments when queued.
    expect(
      engine.status(
        { repo: 'owner/repo', number: 1, labels: ['queued'] },
        { inspect: true, since, acked: false },
      ),
    ).toEqual({ kind: 'queued', acked: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('/events');

    // Live inspection reads comments when not labelled queued and reports dequeue reason.
    expect(
      engine.status(
        { repo: 'owner/repo', number: 1, labels: [] },
        { inspect: true, since, afterCommentId: 9001, acked: true },
      ),
    ).toEqual({ kind: 'left', reason: 'Checks failed' });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('/comments');
  });

  test('freeze writes and removes the freeze variable, and setup reports mode', async () => {
    const vars: Record<string, { value: string; updated_at: string }> = {
      FACTORY_MERGE_QUEUE: { value: 'mergify', updated_at: NOW },
    };
    const run: Runner = (_cmd, args) => {
      const methodIdx = args.indexOf('--method');
      const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET';
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const nameMatch = /actions\/variables\/([^/?]+)$/.exec(path);
      const name = nameMatch ? decodeURIComponent(nameMatch[1]!) : undefined;
      if (method === 'GET' && name) {
        const entry = vars[name];
        if (!entry) return fail('HTTP 404 Not Found');
        return ok(JSON.stringify({ name, ...entry }));
      }
      if (method === 'PATCH' && name) {
        if (!vars[name]) return fail('HTTP 404 Not Found');
        vars[name] = { value: 'on', updated_at: NOW };
        return ok('');
      }
      if (method === 'POST' && path.endsWith('actions/variables')) {
        const nameField = args
          .find((arg) => arg.startsWith('name='))
          ?.slice('name='.length);
        const valueField = args
          .find((arg) => arg.startsWith('value='))
          ?.slice('value='.length);
        if (nameField)
          vars[nameField] = { value: valueField ?? '', updated_at: NOW };
        return ok('');
      }
      if (method === 'DELETE' && name) {
        delete vars[name];
        return ok('');
      }
      return fail('unexpected');
    };
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: ['CI'],
      run,
    });

    expect(engine.freezeState()).toEqual({ kind: 'off' });
    expect(engine.freeze(true)).toEqual({ ok: true });
    expect(engine.freezeState()).toEqual({ kind: 'on' });
    expect(engine.mode()).toEqual({
      kind: 'on',
      since: Date.parse(NOW),
      freeze: { kind: 'on' },
    });
    expect(engine.freeze(false)).toEqual({ ok: true });
    expect(engine.freezeState()).toEqual({ kind: 'off' });

    const detected = await engine.setup.detect();
    expect(detected.lines[0]).toContain('mergify');
    expect(engine.setup.plan({})).toEqual([]);
    const checks = await engine.setup.test();
    expect(checks[0]!.ok).toBe(true);
  });

  test('parseCommand recognizes bare Mergify commands and rejects prose', () => {
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
    });
    expect(engine.parseCommand!('@mergifyio queue')).toBe('queue');
    expect(engine.parseCommand!('  @mergifyio requeue  ')).toBe('requeue');
    expect(engine.parseCommand!('@mergify dequeue')).toBe('dequeue');
    expect(engine.parseCommand!('Please\n@mergifyio queue')).toBeNull();
  });

  test('refuses mismatched repo, invalid pull number, and malformed head on writes and live status', () => {
    const calls: string[][] = [];
    const engine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: (_cmd, args) => {
        calls.push(args);
        return ok('{}');
      },
    });

    expect(
      engine.admit({ repo: 'other/repo', number: 12 }, HEAD),
    ).toMatchObject({ kind: 'failed' });
    expect(
      engine.admit({ repo: 'owner/repo', number: -1 }, HEAD),
    ).toMatchObject({ kind: 'failed' });
    expect(
      engine.admit({ repo: 'owner/repo', number: 12 }, '--admin'),
    ).toMatchObject({ kind: 'failed' });
    expect(engine.requeue!({ repo: 'other/repo', number: 12 })).toMatchObject({
      kind: 'failed',
    });
    expect(
      engine.dequeue({ repo: 'other/repo', number: 12 }, 'why'),
    ).toMatchObject({ ok: false });
    expect(
      engine.dequeue({ repo: 'owner/repo', number: 0 }, 'why'),
    ).toMatchObject({ ok: false });
    expect(
      engine.status(
        { repo: 'other/repo', number: 12, labels: [] },
        { inspect: true, since: Date.parse(NOW) },
      ),
    ).toMatchObject({ kind: 'unreadable' });
    expect(
      engine.status(
        { repo: 'owner/repo', number: 0, labels: [] },
        { inspect: true, since: Date.parse(NOW) },
      ),
    ).toMatchObject({ kind: 'unreadable' });
    expect(calls).toEqual([]);
  });

  test('live status rejects missing/non-finite since, preserves acked on comment failure, and ignores non-bot actors', () => {
    const since = Date.parse('2026-12-24T12:00:00Z');
    const noCalls: string[][] = [];
    const idleEngine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: (_cmd, args) => {
        noCalls.push(args);
        return ok('[]');
      },
    });
    expect(
      idleEngine.status(
        { repo: 'owner/repo', number: 1, labels: [] },
        { inspect: true },
      ),
    ).toMatchObject({ kind: 'unreadable' });
    expect(
      idleEngine.status(
        { repo: 'owner/repo', number: 1, labels: [] },
        { inspect: true, since: Number.NaN },
      ),
    ).toMatchObject({ kind: 'unreadable' });
    expect(noCalls).toEqual([]);

    // Unreadable events fails closed.
    const eventsFail = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: () => fail('HTTP 500'),
    });
    expect(
      eventsFail.status(
        { repo: 'owner/repo', number: 1, labels: ['queued'] },
        { inspect: true, since, acked: false },
      ),
    ).toMatchObject({ kind: 'unreadable' });

    // Events succeeds (acked: true) and then comments fails -> preserves acked: true.
    const commentsFail = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: (_cmd, args) => {
        const path = args[args.length - 1] ?? '';
        if (path.includes('/events')) {
          return ok(
            JSON.stringify([
              [
                {
                  event: 'labeled',
                  label: { name: 'queued' },
                  actor: { login: 'mergify[bot]' },
                  created_at: '2026-12-24T12:00:10Z',
                },
              ],
            ]),
          );
        }
        return fail('HTTP 502');
      },
    });
    expect(
      commentsFail.status(
        { repo: 'owner/repo', number: 1, labels: [] },
        { inspect: true, since, acked: false },
      ),
    ).toMatchObject({ kind: 'unreadable', acked: true });

    // Non-bot label event and non-bot dequeue payload comment are ignored.
    const spoofed = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: (_cmd, args) => {
        const path = args[args.length - 1] ?? '';
        if (path.includes('/events')) {
          return ok(
            JSON.stringify([
              [
                {
                  event: 'labeled',
                  label: { name: 'queued' },
                  actor: { login: 'attacker' },
                  created_at: '2026-12-24T12:00:10Z',
                },
              ],
            ]),
          );
        }
        return ok(
          JSON.stringify([
            [
              {
                id: 9010,
                user: { login: 'attacker' },
                updated_at: '2026-12-24T12:02:00Z',
                body: mergifyComment({
                  state: 'dequeued',
                  left_at: '2026-12-24T12:02:00Z',
                  dequeue_reason: { message: 'Spoofed' },
                }),
              },
            ],
          ]),
        );
      },
    });
    expect(
      spoofed.status(
        { repo: 'owner/repo', number: 1, labels: [] },
        { inspect: true, since, acked: false },
      ),
    ).toEqual({ kind: 'absent', acked: false });
  });

  test('guards empty branchPrefix/bot and reports freeze errors when unconfigured or rejected by API', () => {
    const emptyEngine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: {
        bot: '',
        branchPrefix: '',
        variable: 'V',
        value: 'mergify',
      },
      requiredChecks: [],
    });
    expect(emptyEngine.isDraft({ branch: 'main' })).toBe(false);
    expect(emptyEngine.isDraft({ branch: 'main', author: '' })).toBe(false);
    expect(
      emptyEngine.status({
        repo: 'owner/repo',
        number: 1,
        merged: true,
        mergedBy: '',
      }),
    ).toMatchObject({ kind: 'landed', byEngine: false });
    expect(emptyEngine.freeze(true)).toMatchObject({ ok: false });
    expect(emptyEngine.freeze(false)).toMatchObject({ ok: false });

    const errorEngine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: () => fail('HTTP 403 Forbidden'),
    });
    expect(errorEngine.freeze(true)).toEqual({
      ok: false,
      error: 'HTTP 403 Forbidden',
    });
    expect(errorEngine.freeze(false)).toEqual({
      ok: false,
      error: 'HTTP 403 Forbidden',
    });

    const postFailEngine = createMergifyEngine({
      repo: 'owner/repo',
      base: 'main',
      config: MERGIFY_CONFIG,
      requiredChecks: [],
      run: (_cmd, args) =>
        args.includes('PATCH')
          ? fail('HTTP 404 Not Found')
          : fail('HTTP 422 Unprocessable Entity'),
    });
    expect(postFailEngine.freeze(true)).toEqual({
      ok: false,
      error: 'HTTP 422 Unprocessable Entity',
    });
  });
});

describe('merge job, status and main safety delegate to MergeQueueEngine', () => {
  test('factoryMerge admits through an injected custom engine while enforcing admission rules', () => {
    const admitted: { number: number; head: string }[] = [];
    const dequeued: { number: number; reason: string }[] = [];
    const draftChecks: string[] = [];

    const stubEngine: MergeQueueEngine = {
      kind: 'github',
      requiresCurrentBase: false,
      notices: queueNotices,
      admit(pull, head) {
        admitted.push({ number: pull.number, head });
        return { kind: 'queued' };
      },
      dequeue(pull, reason) {
        dequeued.push({ number: pull.number, reason });
        return { ok: true };
      },
      status(pull): QueueStatus {
        if (pull.labels?.includes('in-custom-queue'))
          return { kind: 'queued', acked: true };
        return { kind: 'absent', acked: false };
      },
      isDraft(ref) {
        if (ref.branch) draftChecks.push(ref.branch);
        return Boolean(ref.branch?.startsWith('custom-queue-draft/'));
      },
      requiredChecks: () => ['Factory CI result'],
      freeze: () => ({ ok: true }),
      freezeState: () => ({ kind: 'off' }),
      mode: () => ({
        kind: 'on',
        since: Date.parse('2026-12-20T00:00:00Z'),
        freeze: { kind: 'off' },
      }),
      setup: {
        detect: async () => ({ lines: [], facts: {} }),
        plan: () => [],
        test: async () => [],
      },
    };

    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-engine-'),
    });
    writeFileSync(join(paths.root, 'factory-merge.on'), '');

    const pulls: Pull[] = [
      {
        number: 10,
        state: 'open',
        draft: false,
        user: { login: 'queue-bot' },
        base: { ref: FACTORY.base },
        head: {
          ref: 'custom-queue-draft/pr-1',
          sha: HEAD,
          repo: { full_name: FACTORY.repo },
        },
        labels: [],
      },
      {
        number: 11,
        state: 'open',
        draft: false,
        user: { login: 'dev' },
        created_at: '2026-12-24T10:00:00Z',
        updated_at: '2026-12-24T10:00:00Z',
        base: { ref: FACTORY.base },
        head: {
          ref: 'backend-b/issue-11',
          sha: HEAD,
          repo: { full_name: FACTORY.repo },
        },
        mergeable: true,
        labels: [],
        title: 'Approved change',
        body: '',
      },
      {
        number: 12,
        state: 'open',
        draft: false,
        user: { login: 'dev' },
        created_at: '2026-12-24T10:01:00Z',
        updated_at: '2026-12-24T10:01:00Z',
        base: { ref: FACTORY.base },
        head: {
          ref: 'backend-b/issue-12',
          sha: HEAD,
          repo: { full_name: FACTORY.repo },
        },
        mergeable: true,
        labels: [{ name: 'in-custom-queue' }],
        title: 'Unapproved queued PR',
        body: '',
      },
    ];

    const project: Project = {
      ...FACTORY,
      reviewers: [FACTORY.reviewers[0]!],
      landing: undefined,
    };

    const run: Runner = (_cmd, args) => {
      const path = args[args.length - 1] ?? '';
      if (path === 'rate_limit')
        return ok(
          JSON.stringify({
            resources: {
              core: { remaining: 4000, limit: 5000 },
              graphql: { remaining: 4000, limit: 5000 },
            },
          }),
        );
      if (path.includes('/pulls?state=open')) return ok(JSON.stringify(pulls));
      if (path.includes('/pulls?state=closed')) return ok(JSON.stringify([]));
      if (path.endsWith('/pulls/11')) return ok(JSON.stringify(pulls[1]));
      if (path.includes('/issues/11/comments'))
        return ok(
          JSON.stringify([
            [
              {
                user: { login: project.reviewerLogin },
                body: `### G5 review of #11 at ${HEAD}\n\n**APPROVE.**\n`,
              },
            ],
          ]),
        );
      if (path.includes('/issues/12/comments')) return ok(JSON.stringify([[]]));
      if (path.includes('/check-runs')) {
        const check = project.requiredChecks[0]!;
        return ok(
          JSON.stringify({
            check_runs: [
              {
                id: 1,
                name: check.name,
                head_sha: HEAD,
                status: 'completed',
                conclusion: 'success',
                app: check.app,
              },
            ],
          }),
        );
      }
      if (path.includes('/compare/'))
        return ok(
          JSON.stringify({
            status: 'diverged',
            behind_by: 2,
            base_commit: { sha: BASE },
            merge_base_commit: { sha: BASE },
            files: [
              {
                filename: 'docs/notes/example.md',
                status: 'modified',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n-a\n+b',
              },
            ],
          }),
        );
      return fail(`unexpected call: ${args.join(' ')}`);
    };

    const result = factoryMerge({
      paths,
      run,
      now: new Date(NOW),
      write: true,
      project,
      engine: stubEngine,
      notifyDesk: () => true,
    });

    expect(result.failed).toBe(false);
    // Queue draft #10 was skipped via engine.isDraft.
    expect(draftChecks).toContain('custom-queue-draft/pr-1');
    // Approved PR #11 was admitted via engine.admit.
    expect(admitted).toEqual([{ number: 11, head: HEAD }]);
    // Unapproved PR #12 in the queue was dequeued via engine.dequeue (admission stayed in merge job).
    expect(dequeued).toHaveLength(1);
    expect(dequeued[0]!.number).toBe(12);
  });

  test('factoryMerge delegates direct merges and behind-base branch updates to the none engine', () => {
    const admitted: { number: number; head: string }[] = [];
    const updated: { branch: string; head: string }[] = [];
    const baseNone = createNoneEngine({
      repo: FACTORY.repo,
      base: FACTORY.base,
      mergeMethod: FACTORY.mergeMethod,
      requiredChecks: FACTORY.requiredChecks.map((check) => check.name),
    });
    const stubNone: MergeQueueEngine = {
      ...baseNone,
      admit(pull, head) {
        admitted.push({ number: pull.number, head });
        return { kind: 'landed' };
      },
      updateBranch(options) {
        updated.push({ branch: options.branch, head: options.head });
        return { kind: 'updated', head: MERGE_SHA, needsReview: false };
      },
    };

    const project: Project = {
      ...FACTORY,
      reviewers: [FACTORY.reviewers[0]!],
      landing: undefined,
    };

    const makePull = (number: number, branch: string): Pull => ({
      number,
      state: 'open',
      draft: false,
      user: { login: 'dev' },
      created_at: '2026-12-24T10:00:00Z',
      updated_at: '2026-12-24T10:00:00Z',
      base: { ref: FACTORY.base },
      head: { ref: branch, sha: HEAD, repo: { full_name: FACTORY.repo } },
      mergeable: true,
      labels: [],
      title: `PR ${number}`,
      body: '',
    });

    const makeRunner = (
      pull: Pull,
      comparisonStatus: 'ahead' | 'diverged',
    ): Runner => {
      return (_cmd, args) => {
        const path = args[args.length - 1] ?? '';
        if (path === 'rate_limit')
          return ok(
            JSON.stringify({
              resources: {
                core: { remaining: 4000, limit: 5000 },
                graphql: { remaining: 4000, limit: 5000 },
              },
            }),
          );
        if (path.includes('/pulls?state=open'))
          return ok(JSON.stringify([pull]));
        if (path.endsWith(`/pulls/${pull.number}`))
          return ok(JSON.stringify(pull));
        if (path.includes(`/issues/${pull.number}/comments`))
          return ok(
            JSON.stringify([
              [
                {
                  user: { login: project.reviewerLogin },
                  body: `### G5 review of #${pull.number} at ${HEAD}\n\n**APPROVE.**\n`,
                },
              ],
            ]),
          );
        if (path.includes('/check-runs')) {
          const check = project.requiredChecks[0]!;
          return ok(
            JSON.stringify({
              check_runs: [
                {
                  id: 1,
                  name: check.name,
                  head_sha: HEAD,
                  status: 'completed',
                  conclusion: 'success',
                  app: check.app,
                },
              ],
            }),
          );
        }
        if (path.includes('/compare/'))
          return ok(
            JSON.stringify({
              status: comparisonStatus,
              behind_by: comparisonStatus === 'ahead' ? 0 : 1,
              base_commit: { sha: BASE },
              merge_base_commit: { sha: BASE },
              files: [
                {
                  filename: 'docs/notes/example.md',
                  status: 'modified',
                  additions: 1,
                  deletions: 0,
                  patch: '@@ -1 +1 @@\n-a\n+b',
                },
              ],
            }),
          );
        if (path.includes('/actions/variables/FACTORY_CI_RUNNER'))
          return fail('HTTP 404');
        return fail(`unexpected call: ${args.join(' ')}`);
      };
    };

    // Up-to-date PR calls none.admit.
    const paths1 = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-none-admit-'),
    });
    writeFileSync(join(paths1.root, 'factory-merge.on'), '');
    const res1 = factoryMerge({
      paths: paths1,
      run: makeRunner(makePull(21, 'backend-b/issue-21'), 'ahead'),
      now: new Date(NOW),
      write: true,
      project,
      engine: stubNone,
    });
    expect(res1.failed).toBe(false);
    expect(res1.merged).toBe(21);
    expect(admitted).toEqual([{ number: 21, head: HEAD }]);

    // Behind-base PR calls none.updateBranch.
    const paths2 = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-none-update-'),
    });
    writeFileSync(join(paths2.root, 'factory-merge.on'), '');
    const res2 = factoryMerge({
      paths: paths2,
      run: makeRunner(makePull(22, 'backend-b/issue-22'), 'diverged'),
      now: new Date(NOW),
      write: true,
      project,
      engine: stubNone,
    });
    expect(res2.failed).toBe(false);
    expect(updated).toEqual([{ branch: 'backend-b/issue-22', head: HEAD }]);

    // Without updateBranch, a behind-base PR falls back to refusal without crashing.
    const paths3 = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-none-noupdate-'),
    });
    writeFileSync(join(paths3.root, 'factory-merge.on'), '');
    const noUpdateEngine: MergeQueueEngine = {
      ...baseNone,
      updateBranch: undefined,
    };
    const res3 = factoryMerge({
      paths: paths3,
      run: makeRunner(makePull(23, 'backend-b/issue-23'), 'diverged'),
      now: new Date(NOW),
      write: true,
      project,
      engine: noUpdateEngine,
    });
    expect(res3.failed).toBe(false);
    expect(res3.lines.some((line) => line.includes('#23'))).toBe(true);
  });

  test('factoryMerge treats checking as acknowledged and rolls back queue state when admit returns moved', () => {
    const desk: string[] = [];
    const checkingEngine: MergeQueueEngine = {
      kind: 'github',
      requiresCurrentBase: false,
      notices: queueNotices,
      admit: () => ({ kind: 'moved', reason: 'its head moved' }),
      dequeue: () => ({ ok: true }),
      status: (_pull, options) =>
        options?.inspect ? { kind: 'checking' } : { kind: 'queued' },
      isDraft: () => false,
      requiredChecks: () => ['Factory CI result'],
      freeze: () => ({ ok: true }),
      freezeState: () => ({ kind: 'off' }),
      mode: () => ({
        kind: 'on',
        since: Date.parse('2026-12-20T00:00:00Z'),
        freeze: { kind: 'off' },
      }),
      setup: {
        detect: async () => ({ lines: [], facts: {} }),
        plan: () => [],
        test: async () => [],
      },
    };

    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-checking-'),
    });
    writeFileSync(join(paths.root, 'factory-merge.on'), '');
    // Pre-seed PR #30 admitted 10 minutes ago (past ACK_MS) and unacked.
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({
        said: {},
        reviews: {},
        followups: {},
        told: {},
        refusals: {},
        pending: {},
        reviewHeads: {},
        unowned: {},
        queue: {
          [FACTORY.repo]: {
            '30': { head: HEAD, at: '2026-12-24T11:50:00Z' },
            '31': {
              head: HEAD,
              at: '2026-12-24T11:50:00Z',
              retryDue: true,
              reported: true,
            },
          },
        },
        dequeues: {},
        landedQueue: {},
        held: {},
        alerts: {},
        pendingNotices: {},
        auditSince: {},
      }),
    );

    const pull30: Pull = {
      number: 30,
      state: 'open',
      draft: false,
      user: { login: 'dev' },
      created_at: '2026-12-24T10:00:00Z',
      updated_at: '2026-12-24T10:00:00Z',
      base: { ref: FACTORY.base },
      head: {
        ref: 'backend-b/issue-30',
        sha: HEAD,
        repo: { full_name: FACTORY.repo },
      },
      mergeable: true,
      labels: [],
      title: 'Checking PR',
      body: '',
    };
    const pull31: Pull = {
      ...pull30,
      number: 31,
      head: {
        ref: 'backend-b/issue-31',
        sha: HEAD,
        repo: { full_name: FACTORY.repo },
      },
      title: 'Moved during admit',
    };
    const project: Project = {
      ...FACTORY,
      reviewers: [FACTORY.reviewers[0]!],
      landing: undefined,
    };

    const run: Runner = (_cmd, args) => {
      const path = args[args.length - 1] ?? '';
      if (path === 'rate_limit')
        return ok(
          JSON.stringify({
            resources: {
              core: { remaining: 4000, limit: 5000 },
              graphql: { remaining: 4000, limit: 5000 },
            },
          }),
        );
      if (path.includes('/pulls?state=open'))
        return ok(JSON.stringify([pull30, pull31]));
      if (path.includes('/pulls?state=closed')) return ok(JSON.stringify([]));
      if (path.endsWith('/pulls/31')) return ok(JSON.stringify(pull31));
      if (path.includes('/issues/30/comments'))
        return ok(
          JSON.stringify([
            [
              {
                user: { login: project.reviewerLogin },
                body: `### G5 review of #30 at ${HEAD}\n\n**APPROVE.**\n`,
              },
            ],
          ]),
        );
      if (path.includes('/issues/31/comments'))
        return ok(
          JSON.stringify([
            [
              {
                user: { login: project.reviewerLogin },
                body: `### G5 review of #31 at ${HEAD}\n\n**APPROVE.**\n`,
              },
            ],
          ]),
        );
      if (path.includes('/check-runs')) {
        const check = project.requiredChecks[0]!;
        return ok(
          JSON.stringify({
            check_runs: [
              {
                id: 1,
                name: check.name,
                head_sha: HEAD,
                status: 'completed',
                conclusion: 'success',
                app: check.app,
              },
            ],
          }),
        );
      }
      if (path.includes('/compare/'))
        return ok(
          JSON.stringify({
            status: 'ahead',
            behind_by: 0,
            base_commit: { sha: BASE },
            merge_base_commit: { sha: BASE },
            files: [
              {
                filename: 'docs/notes/example.md',
                status: 'modified',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n-a\n+b',
              },
            ],
          }),
        );
      return fail(`unexpected call: ${args.join(' ')}`);
    };

    // For PR #31, snapshot status is absent so it attempts admission.
    checkingEngine.status = (pull, options) => {
      if (pull.number === 30)
        return options?.inspect ? { kind: 'checking' } : { kind: 'queued' };
      return { kind: 'absent' };
    };

    const res = factoryMerge({
      paths,
      run,
      now: new Date(NOW),
      write: true,
      project,
      engine: checkingEngine,
      notifyDesk: (msg) => {
        desk.push(msg);
        return true;
      },
    });
    expect(res.failed).toBe(false);
    // PR #30 received `checking` -> marked acked, no unanswered desk alert!
    expect(desk).toEqual([]);
    const persisted = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as { queue: Record<string, Record<string, { acked?: boolean }>> };
    expect(persisted.queue[FACTORY.repo]?.['30']?.acked).toBe(true);
    // PR #31 returned `moved` from admit -> rolled back from state.queue!
    expect(persisted.queue[FACTORY.repo]?.['31']).toBeUndefined();
    expect(res.lines).toContain(
      `factory-merge: #31 at ${HEAD.slice(0, 8)}: not queued, its head moved`,
    );
  });

  test('status pullKind and pullTrouble delegate queue state to the engine', () => {
    const subject: SubjectState = {
      id: 'pr:99',
      kind: 'pr',
      title: 'Test PR',
      state: 'open',
      since: NOW,
      updated: NOW,
      sha: HEAD,
      role: null,
      eta: null,
      eta_by: null,
      fields: {
        draft: false,
        labels: ['queued'],
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
      },
      links: [],
      notes: 0,
    };
    const dequeuedSubject: SubjectState = {
      ...subject,
      fields: { ...subject.fields, labels: ['dequeued'] },
    };

    const mergify = createMergifyEngine({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      config: PRODUCT.mergeQueue,
      requiredChecks: PRODUCT.queueChecks,
    });
    const none = createNoneEngine({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      mergeMethod: 'squash',
      requiredChecks: PRODUCT.queueChecks,
    });

    expect(pullKind(subject, undefined, undefined, mergify)).toBe('queued');
    expect(pullKind(subject, undefined, undefined, none)).toBe('approved');
    expect(
      pullTrouble(dequeuedSubject, undefined, Date.now(), null, mergify),
    ).toBe('dequeued');
    expect(
      pullTrouble(dequeuedSubject, undefined, Date.now(), null, none),
    ).toBeNull();
  });

  test('main safety delegates landing and draft detection to the engine', () => {
    const pullResponse = {
      number: 55,
      title: 'Feature',
      body: '',
      user: { login: 'dev', type: 'User' },
      base: { ref: PRODUCT.base, repo: { full_name: PRODUCT.repo } },
      head: { ref: 'feat', sha: HEAD, repo: { full_name: PRODUCT.repo } },
      merged_at: NOW,
      merged_by: { login: 'mergify[bot]' },
      merge_commit_sha: MERGE_SHA,
    };
    const run: Runner = (_cmd, args) => {
      if (args.includes(`repos/${PRODUCT.repo}/pulls/55`))
        return ok(JSON.stringify(pullResponse));
      return fail('unexpected');
    };
    const commit = {
      sha: MERGE_SHA,
      tree: BASE,
      pull: 55,
      time: Date.parse(NOW),
    };

    const mergify = createMergifyEngine({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      config: PRODUCT.mergeQueue,
      requiredChecks: PRODUCT.queueChecks,
      run,
    });
    const none = createNoneEngine({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      mergeMethod: 'squash',
      requiredChecks: PRODUCT.queueChecks,
      run,
    });

    expect(safetyGitHub(run, '/tmp', mergify).pull(commit)?.number).toBe(55);
    expect(safetyGitHub(run, '/tmp', none).pull(commit)).toBeNull();
  });

  test('merge job, queue notices, status and main safety do not reference Mergify commands or branch prefixes directly', () => {
    const root = join(import.meta.dirname, '..');
    const files = [
      'factory-merge.ts',
      'watch-notify.ts',
      'pr-check-notices.ts',
      'queue-command.ts',
      'auto-queue.ts',
      'queue-members.ts',
      'status.ts',
      'second-session.ts',
      'collectors/github.ts',
      'collectors/pr-owner-repair.ts',
      'queue-runs.ts',
      'main-safety-github.ts',
      'main-revert.ts',
      'check-request.ts',
      'task-adopt.ts',
      'orphaned-pulls.ts',
      'task-idle.ts',
      'pr-recovery-state.ts',
      'task-main.ts',
      'pr-priority.ts',
      'workflow-refresh.ts',
    ];
    for (const file of files) {
      const content = readFileSync(join(root, file), 'utf8');
      expect(content, `${file} should not hardcode @mergifyio`).not.toContain(
        '@mergifyio',
      );
      expect(
        content,
        `${file} should not reference .mergeQueue.branchPrefix directly`,
      ).not.toContain('.mergeQueue.branchPrefix');
    }
    expect(
      readFileSync(join(root, 'queue-requeue.ts'), 'utf8'),
      'queue-requeue.ts should not reference .mergeQueue.branchPrefix directly',
    ).not.toContain('.mergeQueue.branchPrefix');
  });

  test('landing.queue selects the engine cleanly and fails closed for github until implemented', () => {
    expect(productQueueEngine().kind).toBe('mergify');
    expect(configuredQueueEngineForProject(FACTORY)).toBeUndefined();
    expect(factoryQueueEngine(FACTORY).kind).toBe('none');

    const noneEngine = queueEngineFromConfig({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      requiredChecks: PRODUCT.queueChecks,
      queue: { engine: 'none' },
    });
    expect(noneEngine.kind).toBe('none');

    const githubEngine = queueEngineFromConfig({
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      requiredChecks: PRODUCT.queueChecks,
      queue: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
    });
    expect(githubEngine.kind).toBe('github');
    expect(githubEngine.branchPrefix).toBe('gh-readonly-queue/');
    expect(
      githubEngine.isDraft({ branch: 'gh-readonly-queue/main/pr-1-abc' }),
    ).toBe(true);
    expect(
      githubEngine.isDraft({
        branch: 'gh-readonly-queue/main/pr-1-abc',
        author: 'someone',
      }),
    ).toBe(false);
    expect(githubEngine.mode()).toEqual({
      kind: 'unreadable',
      reason: 'the github merge-queue engine is not implemented yet',
    });
    expect(githubEngine.freezeState()).toEqual({
      kind: 'unreadable',
      reason: 'the github merge-queue engine is not implemented yet',
    });
    expect(
      githubEngine.admit({ repo: PRODUCT.repo, number: 1 }, HEAD),
    ).toMatchObject({
      kind: 'failed',
      error: 'the github merge-queue engine is not implemented yet',
    });

    const ghProject: Project = {
      ...FACTORY,
      landingQueue: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
    };
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('merge-queue-github-failclosed-'),
    });
    writeFileSync(join(paths.root, 'factory-merge.on'), '');
    const res = factoryMerge({
      paths,
      run: (_cmd, args) => {
        if (args[0] === 'api' && args[1] === 'rate_limit') {
          return ok(
            JSON.stringify({
              resources: { core: { limit: 5000, remaining: 5000 } },
            }),
          );
        }
        return fail('should not call gh');
      },
      write: true,
      project: ghProject,
      notify: () => true,
      notifyDesk: () => true,
      now: new Date(NOW),
    });
    expect(res.failed).toBe(true);
    expect(res.merged).toBeNull();
    expect(res.lines[0]).toContain(
      'the github merge-queue engine is not implemented yet: nothing is merged or queued this pass',
    );
  });

  test('resolves legacy Crewmill project file to the same engines and settings as before', () => {
    const repoRoot = join(import.meta.dirname, '../../..');
    const crewmillYaml = readFileSync(
      join(repoRoot, '.factory/project.yml'),
      'utf8',
    );
    const checkout = projectFixture(
      testTempDir('merge-queue-legacy-crewmill-'),
      crewmillYaml,
    );
    const { config: crewmillConfig, deprecations } =
      loadProjectSnapshot(checkout);
    expect(deprecations).toEqual([
      'product.mergeQueue and factory.mergeQueue are deprecated and will be removed in a future release; use landing.queue instead',
    ]);
    expect(resolveLandingQueue(crewmillConfig)).toEqual({
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    });
    expect(factoryLandingQueue(crewmillConfig)).toEqual({
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
      freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
    });
    expect(productLandingQueue(crewmillConfig)).toEqual({
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    });
    // Legacy shared-repo file with factory.mergeQueue only keeps the default
    // MERGE_QUEUE product setting instead of inheriting factory.mergeQueue.
    const factoryOnly = structuredClone(crewmillConfig);
    delete factoryOnly.product.mergeQueue;
    expect(productLandingQueue(factoryOnly)).toEqual({
      engine: 'mergify',
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    });
  });
});
