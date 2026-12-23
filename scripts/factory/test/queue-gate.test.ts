import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { runOpsHook } from '../ops-hook.ts';
import { OPS_HOOKS } from '../project.ts';
import {
  parseQueueGate,
  projectQueueGate,
  QUEUE_GATE_OFF,
  stderrStatuses,
} from '../queue-gate.ts';
import { judgeQueueGateFailures, sendQueueGateAlerts } from '../queue-wait.ts';

vi.mock('../ops-hook.ts', async (original) => ({
  ...(await original<typeof import('../ops-hook.ts')>()),
  runOpsHook: vi.fn(),
}));

const HEAD = 'a'.repeat(40);
const hook = {
  id: 'queue-gate',
  source: 'product' as const,
  entrypoint: 'scripts/ops/queue-gate/gate.ts',
};
const answer = (stdout: string, code = 0) =>
  vi.mocked(runOpsHook).mockReturnValue({ code, stdout });

beforeEach(() => {
  vi.mocked(runOpsHook).mockReset();
  delete OPS_HOOKS.queueGate;
});

function fixture() {
  OPS_HOOKS.queueGate = hook;
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-gate-') });
  const out = vi.fn<(line: string) => void>();
  return { paths, out, gate: projectQueueGate(paths, out)! };
}

describe('project queue gate', () => {
  test('is absent for a project that declares none', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-gate-') });
    expect(projectQueueGate(paths, vi.fn())).toBeUndefined();
  });

  test('runs the declared hook with the pull request, head, branch, a state folder and the base last', () => {
    const { paths, gate } = fixture();
    answer('planning\n{"state":"failed","runs":[7,8]}\n');
    expect(gate(12, HEAD, 'builder/issue', false, 'main')).toEqual({
      state: 'failed',
      runs: [7, 8],
    });
    expect(runOpsHook).toHaveBeenCalledExactlyOnceWith(
      hook,
      expect.anything(),
      ['12', HEAD, 'builder/issue', join(paths.root, 'queue-gate'), 'main'],
      expect.objectContaining({ factoryHome: paths.root }),
    );
  });

  test('tells the hook to stop a head that will not be queued', () => {
    const { paths, gate } = fixture();
    answer('{"state":"pending","runs":[]}');
    gate(12, HEAD, 'builder/issue', true, 'release/25');
    expect(runOpsHook).toHaveBeenCalledExactlyOnceWith(
      hook,
      expect.anything(),
      [
        '12',
        HEAD,
        'builder/issue',
        join(paths.root, 'queue-gate'),
        'stop',
        'release/25',
      ],
      expect.anything(),
    );
  });

  test('the off switch passes without running the hook', () => {
    const { paths, gate, out } = fixture();
    writeFileSync(join(paths.root, QUEUE_GATE_OFF), '');
    expect(gate(12, HEAD, 'builder/issue', false, 'main')).toEqual({
      state: 'passed',
      runs: [],
    });
    expect(runOpsHook).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('off'));
  });

  test('the off switch still stops what runs', () => {
    const { paths, gate } = fixture();
    writeFileSync(join(paths.root, QUEUE_GATE_OFF), '');
    answer('{"state":"pending","runs":[]}');
    gate(12, HEAD, 'builder/issue', true, 'release/25');
    expect(runOpsHook).toHaveBeenCalledOnce();
  });

  test.each([
    ['a failed hook', 1, '', 'hook failed: exit 1'],
    ['an unreadable answer', 0, 'QUOTED pull request title', 'invalid result'],
  ])(
    'the lead hears of %s without any text the hook wrote',
    (_case, code, stdout, said) => {
      const { paths, gate } = fixture();
      vi.mocked(runOpsHook).mockReturnValue({
        code,
        stdout,
        stderr: 'planning\nQUOTED pull request title\n',
      });
      for (let pass = 1; pass <= 5; pass++) {
        let failure = '';
        try {
          gate(12, HEAD, 'builder/issue', false, 'main');
        } catch (error) {
          failure = (error as Error).message;
        }
        judgeQueueGateFailures(paths, failure);
      }
      const sent: string[] = [];
      sendQueueGateAlerts(paths, (message) => sent.push(message) > 0);
      expect(sent).toEqual([expect.stringContaining(said)]);
      expect(sent[0]).not.toContain('QUOTED');
    },
  );

  // The local log says what GitHub answered, in fixed words only, and the
  // lead's alert still says nothing the hook wrote.
  test('the local log keeps the HTTP status the hook reported, and no other text', () => {
    const { gate, out } = fixture();
    vi.mocked(runOpsHook).mockReturnValue({
      code: 0,
      stdout: '{"state":"pending","runs":[]}',
      stderr:
        'queue gate: could not read the pull request body of x: gh api repos/o/r/pulls?head=o%3AQUOTED failed: gh: HTTP 502: Bad Gateway (https://api.github.com/repos/o/r/pulls?head=o%3AQUOTED)\n',
    });
    expect(gate(12, HEAD, 'builder/issue', false, 'main').state).toBe(
      'pending',
    );
    expect(out.mock.calls).toEqual([
      ['#12: the queue gate hook reported HTTP 502'],
    ]);
  });

  test('a hook that fails on a quota logs it, and the lead hears only the exit', () => {
    const { paths, gate, out } = fixture();
    vi.mocked(runOpsHook).mockReturnValue({
      code: 1,
      stdout: '',
      stderr:
        'Error: gh api QUOTED failed: gh: API rate limit exceeded for user ID 1. (HTTP 403)\n    at output (gate.ts:1)\n',
    });
    for (let pass = 1; pass <= 5; pass++) {
      let failure = '';
      try {
        gate(12, HEAD, 'builder/issue', false, 'main');
      } catch (error) {
        failure = (error as Error).message;
      }
      expect(failure).toBe('the queue gate hook failed: exit 1');
      judgeQueueGateFailures(paths, failure);
    }
    expect(out).toHaveBeenLastCalledWith(
      '#12: the queue gate hook reported rate limit, HTTP 403',
    );
    expect(JSON.stringify(out.mock.calls)).not.toContain('QUOTED');
    const sent: string[] = [];
    sendQueueGateAlerts(paths, (message) => sent.push(message) > 0);
    expect(sent).toEqual([expect.not.stringMatching(/HTTP|rate limit|QUOTED/)]);
  });

  test('a hook stderr without a status logs nothing', () => {
    const { gate, out } = fixture();
    vi.mocked(runOpsHook).mockReturnValue({
      code: 0,
      stdout: '{"state":"passed","runs":[]}',
      stderr: 'planning\nQUOTED pull request title (HTTP 5021)\n',
    });
    gate(12, HEAD, 'builder/issue', false, 'main');
    expect(out).not.toHaveBeenCalled();
  });

  test('statuses are fixed words, at most four, from the end of stderr', () => {
    expect(stderrStatuses('')).toEqual([]);
    expect(
      stderrStatuses(
        'HTTP 404 then (HTTP 502) twice HTTP 502, HTTP 401: and HTTP 403 and HTTP 429\n',
      ),
    ).toEqual(['HTTP 502', 'HTTP 401', 'HTTP 403', 'HTTP 429']);
    expect(stderrStatuses(`HTTP 500 ${'x'.repeat(20_000)} HTTP 503`)).toEqual([
      'HTTP 503',
    ]);
    expect(stderrStatuses('You have exceeded a secondary Rate Limit')).toEqual([
      'rate limit',
    ]);
    // A status seen early that ends the call again is kept, as the last.
    expect(
      stderrStatuses(
        'retry: HTTP 502 / HTTP 401 / HTTP 403 / HTTP 429 / HTTP 404 / Error: gh: Bad Gateway (HTTP 502)',
      ),
    ).toEqual(['HTTP 403', 'HTTP 429', 'HTTP 404', 'HTTP 502']);
    expect(
      stderrStatuses('rate limit (HTTP 403) then HTTP 500, rate limit again'),
    ).toEqual(['HTTP 403', 'HTTP 500', 'rate limit']);
  });

  test('a failure says when the hook timed out', () => {
    const { gate } = fixture();
    vi.mocked(runOpsHook).mockReturnValue({
      code: 1,
      stdout: '',
      stderr: '',
      spawnError: 'ETIMEDOUT',
    });
    expect(() => gate(12, HEAD, 'builder/issue', false, 'main')).toThrow(
      'hook failed: timed out after 90 s',
    );
  });

  test('a failed hook is an error, never a pass', () => {
    const { gate } = fixture();
    answer('{"state":"passed","runs":[]}', 1);
    expect(() => gate(12, HEAD, 'builder/issue', false, 'main')).toThrow(
      'hook failed',
    );
  });

  test.each(['capacity', 'running', 'fault'] as const)(
    'accepts optional waiting=%s on a pending result',
    (waiting) => {
      expect(
        parseQueueGate(JSON.stringify({ state: 'pending', runs: [], waiting })),
      ).toEqual({ state: 'pending', runs: [], waiting });
    },
  );

  test.each(['no-online-runner', 'pool_offline_2', 'a'])(
    'accepts optional reason=%s on a pending fault result',
    (reason) => {
      expect(
        parseQueueGate(
          JSON.stringify({
            state: 'pending',
            runs: [],
            waiting: 'fault',
            reason,
          }),
        ),
      ).toEqual({ state: 'pending', runs: [], waiting: 'fault', reason });
    },
  );

  test.each([
    '',
    'passed',
    'null',
    '[]',
    '{"state":"green","runs":[]}',
    '{"state":"passed"}',
    '{"state":"failed","runs":["text of a pull request"]}',
    '{"state":"failed","runs":[0]}',
    `{"state":"failed","runs":[${Array(21).fill(1).join(',')}]}`,
    '{"state":"pending","runs":[],"waiting":"QUOTED pull request text"}',
    '{"state":"pending","runs":[],"waiting":""}',
    '{"state":"pending","runs":[],"waiting":null}',
    '{"state":"passed","runs":[],"waiting":"capacity"}',
    '{"state":"failed","runs":[1],"waiting":"fault"}',
    '{"state":"pending","runs":[],"waiting":"fault","reason":"QUOTED pull request text"}',
    '{"state":"pending","runs":[],"waiting":"fault","reason":"no online runner"}',
    '{"state":"pending","runs":[],"waiting":"fault","reason":""}',
    '{"state":"pending","runs":[],"waiting":"fault","reason":null}',
    '{"state":"pending","runs":[],"waiting":"fault","reason":42}',
    `{"state":"pending","runs":[],"waiting":"fault","reason":"${'a'.repeat(65)}"}`,
    '{"state":"pending","runs":[],"waiting":"capacity","reason":"no-online-runner"}',
    '{"state":"pending","runs":[],"waiting":"running","reason":"no-online-runner"}',
    '{"state":"pending","runs":[],"reason":"no-online-runner"}',
    '{"state":"passed","runs":[],"reason":"no-online-runner"}',
    '{"state":"failed","runs":[1],"reason":"no-online-runner"}',
  ])('refuses the answer %j', (stdout) => {
    expect(() => parseQueueGate(stdout)).toThrow('invalid result');
  });
});
