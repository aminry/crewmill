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

  test('runs the declared hook with the pull request, head, branch and a state folder', () => {
    const { paths, gate } = fixture();
    answer('planning\n{"state":"failed","runs":[7,8]}\n');
    expect(gate(12, HEAD, 'builder/issue')).toEqual({
      state: 'failed',
      runs: [7, 8],
    });
    expect(runOpsHook).toHaveBeenCalledExactlyOnceWith(
      hook,
      expect.anything(),
      ['12', HEAD, 'builder/issue', join(paths.root, 'queue-gate')],
      expect.objectContaining({ factoryHome: paths.root }),
    );
  });

  test('tells the hook to stop a head that will not be queued', () => {
    const { paths, gate } = fixture();
    answer('{"state":"pending","runs":[]}');
    gate(12, HEAD, 'builder/issue', true);
    expect(runOpsHook).toHaveBeenCalledExactlyOnceWith(
      hook,
      expect.anything(),
      ['12', HEAD, 'builder/issue', join(paths.root, 'queue-gate'), 'stop'],
      expect.anything(),
    );
  });

  test('the off switch passes without running the hook', () => {
    const { paths, gate, out } = fixture();
    writeFileSync(join(paths.root, QUEUE_GATE_OFF), '');
    expect(gate(12, HEAD, 'builder/issue')).toEqual({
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
    gate(12, HEAD, 'builder/issue', true);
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
          gate(12, HEAD, 'builder/issue');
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

  test('a failure says when the hook timed out', () => {
    const { gate } = fixture();
    vi.mocked(runOpsHook).mockReturnValue({
      code: 1,
      stdout: '',
      stderr: '',
      spawnError: 'ETIMEDOUT',
    });
    expect(() => gate(12, HEAD, 'builder/issue')).toThrow(
      'hook failed: timed out after 90 s',
    );
  });

  test('a failed hook is an error, never a pass', () => {
    const { gate } = fixture();
    answer('{"state":"passed","runs":[]}', 1);
    expect(() => gate(12, HEAD, 'builder/issue')).toThrow('hook failed');
  });

  test.each([
    '',
    'passed',
    'null',
    '{"state":"green","runs":[]}',
    '{"state":"passed"}',
    '{"state":"failed","runs":["text of a pull request"]}',
    '{"state":"failed","runs":[0]}',
    `{"state":"failed","runs":[${Array(21).fill(1).join(',')}]}`,
  ])('refuses the answer %j', (stdout) => {
    expect(() => parseQueueGate(stdout)).toThrow();
  });
});
