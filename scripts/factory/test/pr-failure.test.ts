import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { needsFix } from '../pr-failure.ts';
import type { Runner } from '../runner.ts';

const head = 'a'.repeat(40);
const now = new Date('2026-12-25T10:00:00Z');
const paths = factoryPaths({ FACTORY_HOME: testTempDir('fix-') });
const facts = vi.hoisted(() => ({
  base: 'green',
  diagnosis: 'regression',
  pending: false,
  reason: 'Checks failed',
  comment: '',
  queued: false,
}));
vi.mock('../main-health-state.ts', async (original) => ({
  ...(await original<object>()),
  readHealth: () => ({ status: facts.base }),
}));
vi.mock('../main-revert.ts', async (original) => ({
  ...(await original<object>()),
  classify: () => facts.diagnosis,
}));
vi.mock('../factory-merge.ts', async (original) => ({
  ...(await original<object>()),
  admittedDrop: () => ({ at: '2026-12-25T08:00:00Z', reason: facts.reason }),
}));
vi.mock('../mergify-landed.ts', async (original) => ({
  ...(await original<object>()),
  issueComments: () => [
    { author: PRODUCT.owner, at: '2026-12-25T08:02:00Z', body: facts.comment },
  ],
}));
vi.mock('../mergify-left.ts', async (original) => ({
  ...(await original<object>()),
  latestEntry: () => null,
}));
vi.mock('../pr-recovery.ts', async (original) => ({
  ...(await original<object>()),
  verifiedProductDequeue: () => false,
}));
vi.mock('../pr-check-notices.ts', async (original) => ({
  ...(await original<object>()),
  currentDraftNotice: () => ({
    result: 'red',
    runId: 33,
    pendingRun: facts.pending ? 42 : undefined,
  }),
}));

function verify(cause: 'draft-red' | 'dequeue') {
  const run: Runner = (_tool, args) => {
    const pull = {
      number: 5,
      state: 'open',
      head: { sha: head, ref: 'feature', repo: { full_name: PRODUCT.repo } },
      base: { ref: PRODUCT.base },
      draft: cause === 'draft-red',
      labels: [{ name: facts.queued ? 'queued' : 'dequeued' }],
      body: '',
    };
    const runs = {
      total_count: 1,
      workflow_runs: [{ status: facts.pending ? 'in_progress' : 'completed' }],
    };
    return {
      code: 0,
      stdout: JSON.stringify(args[1]?.includes('actions/runs') ? runs : pull),
      stderr: '',
    };
  };
  return needsFix(paths, now, run, 5, head, 'feature', cause);
}

test.each(['draft-red', 'dequeue'] as const)(
  '%s waits for reruns, main and flaky work',
  (cause) => {
    expect(verify(cause)).toBe(true);
    facts.pending = true;
    expect(verify(cause)).toBe(false);
    facts.pending = false;
    facts.base = 'red';
    expect(verify(cause)).toBe(false);
    facts.base = 'green';
    facts.diagnosis = 'known-flake';
    facts.comment = 'Matches flaky issue #12';
    expect(verify(cause)).toBe(false);
    facts.comment = '';
    facts.diagnosis = 'regression';
    facts.queued = true;
    expect(verify(cause)).toBe(false);
    facts.queued = false;
  },
);
