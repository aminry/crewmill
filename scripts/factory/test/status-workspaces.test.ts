import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { statusLines } from '../status.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { readWorkspaceSweepWaiting } from '../workspace-sweep.ts';
import { world, input } from './status-fixture.ts';

describe('finished workspaces the sweep left waiting (issue 4904)', () => {
  test('shows the count and the top three reasons, the quick lane included, from the sweep state', () => {
    const root = testTempDir('status-sweep-');
    expect(readWorkspaceSweepWaiting(root)).toBeNull();
    expect(
      statusLines(input({ state: world(), workspaceSweep: null })),
    ).toContain('Finished workspaces waiting: no workspace sweep report yet');

    writeFileSync(
      join(root, 'workspace-sweep.json'),
      JSON.stringify({
        armed: true,
        waiting: {
          at: '2026-12-10T08:14:00.000Z',
          workspaces: {
            wks_a: 'changed in the last 48 h',
            wks_b: 'changed in the last 48 h',
            wks_c: 'changed in the last 48 h',
            wks_d: 'listed for the next quick pass',
            wks_e: 'listed for the next quick pass',
            wks_f: 'worktree is locked',
            wks_g: 'a process left running in it has it open',
            wks_h: 7,
          },
        },
      }),
    );
    const waiting = readWorkspaceSweepWaiting(root);
    expect(waiting).toEqual({
      at: '2026-12-10T08:14:00.000Z',
      count: 7,
      reasons: [
        ['changed in the last 48 h', 3],
        ['listed for the next quick pass', 2],
        ['a process left running in it has it open', 1],
        ['worktree is locked', 1],
      ],
      review: [],
    });
    expect(
      statusLines(input({ state: world(), workspaceSweep: waiting })),
    ).toContain(
      'Finished workspaces waiting: 7 at 08:14Z (changed in the last 48 h 3, listed for the next quick pass 2, a process left running in it has it open 1, 1 other reason)',
    );
    expect(
      statusLines(input({ state: world(), workspaceSweep: waiting })).join(
        '\n',
      ),
    ).not.toContain('Finished workspaces to review');

    // Kept with no pull request holding HEAD: named one by one, five at most.
    writeFileSync(
      join(root, 'workspace-sweep.json'),
      JSON.stringify({
        waiting: {
          at: '2026-12-10T08:14:00.000Z',
          workspaces: {
            wks_a: 'changed in the last 48 h',
            wks_d1: 'detached HEAD is not on origin or a merged/closed PR',
            ...Object.fromEntries(
              ['wks_n1', 'wks_n2', 'wks_n3', 'wks_n4', 'wks_n5', 'wks_n6'].map(
                (id) => [id, 'HEAD is not on origin or a merged/closed PR'],
              ),
            ),
          },
        },
      }),
    );
    const review = readWorkspaceSweepWaiting(root);
    expect(review?.review).toEqual([
      ['detached HEAD', ['wks_d1']],
      [
        'no pull request',
        ['wks_n1', 'wks_n2', 'wks_n3', 'wks_n4', 'wks_n5', 'wks_n6'],
      ],
    ]);
    expect(
      statusLines(input({ state: world(), workspaceSweep: review })),
    ).toContain(
      'Finished workspaces to review: detached HEAD 1 (wks_d1); no pull request 6 (wks_n1, wks_n2, wks_n3, wks_n4, wks_n5, 1 more) (workspace-sweep.log says why)',
    );

    // No line at all when the caller has no sweep to read.
    expect(statusLines(input({ state: world() })).join('\n')).not.toContain(
      'Finished workspaces waiting',
    );
  });
});
