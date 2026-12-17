import { expect, test, vi } from 'vitest';
import { releaseHold, releaseQueueLines, type CIRun } from '../release-ci.ts';
import type { Runner } from '../runner.ts';

const project = { repo: 'owner/repo', base: 'main', workflow: 'ci.yml' };
// Recorded API timestamps from the first job of a hotfix release.
const created = '2026-12-16T13:25:57Z';
const release: CIRun = {
  id: 49807386455,
  path: '.github/workflows/ci.yml',
  event: 'workflow_dispatch',
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  display_title: 'Full CI',
  status: 'queued',
  conclusion: null,
  created_at: created,
  updated_at: created,
};

test('blocks both queued and running releases, and blocks a freeze before the run exists', () => {
  expect(releaseHold([release], false)).toContain(String(release.id));
  expect(releaseHold([{ ...release, status: 'in_progress' }], false)).toContain(
    String(release.id),
  );
  expect(releaseHold([], true)).toBe('Mergify release freeze');
  expect(releaseHold(null, false)).toBe('release priority could not be read');
  expect(releaseHold([], null)).toBe('release priority could not be read');
  expect(
    releaseHold(
      [
        { ...release, status: 'completed', conclusion: 'success' },
        { ...release, display_title: 'Nightly full CI' },
        { ...release, display_title: 'Main CI safety net' },
        { ...release, event: 'push' },
      ],
      false,
    ),
  ).toBeNull();
});

test('attributes an incident job queued for over ten minutes to the jobs holding the registered release runners', () => {
  const unassigned = {
    id: 153455018131,
    created_at: created,
    status: 'queued',
    runner_id: null,
    runner_name: null,
  };
  const safety = {
    ...release,
    id: 49789952510,
    display_title: 'Main CI safety net',
  };
  const push = { ...release, id: 49807009712, event: 'push' };
  const nightly = { ...release, id: 49816315313, event: 'schedule' };
  const branchRun = { ...release, id: 49816315314, head_branch: 'test-branch' };
  const active = [safety, push, nightly, branchRun];
  const read = vi.fn<Runner>((_, args) => {
    const path = args[1]!.split('/actions/')[1]!;
    const label = ['self-hosted', 'Linux', 'X64', 'example-release'].map(
      (name) => ({ name }),
    );
    const data =
      path === 'variables/RELEASE_CI_RUNNER'
        ? { value: '["self-hosted","linux","x64","example-release"]' }
        : path === 'runners?per_page=100&page=1'
          ? {
              total_count: 101,
              runners: [
                { id: 12, busy: true, labels: label },
                { id: 13, busy: true, labels: label },
                { id: 15, busy: true, labels: label },
                { id: 16, busy: true, labels: [{ name: 'other' }] },
              ],
            }
          : path === 'runners?per_page=100&page=2'
            ? {
                total_count: 101,
                runners: [{ id: 14, busy: true, labels: label }],
              }
            : path === 'runs?status=in_progress&per_page=100'
              ? { workflow_runs: active }
              : path.includes(String(release.id))
                ? {
                    jobs: [
                      unassigned,
                      { ...unassigned, id: 2, runner_id: 11 },
                      { ...unassigned, id: 3, status: 'in_progress' },
                      {
                        ...unassigned,
                        id: 4,
                        created_at: '2026-12-16T14:10:00Z',
                      },
                    ],
                  }
                : {
                    jobs: [
                      {
                        id: 40,
                        runner_id:
                          active.findIndex(({ id }) =>
                            path.includes(String(id)),
                          ) + 12,
                        status: 'in_progress',
                        labels: ['some-other-lane'],
                      },
                    ],
                  };
    return { code: 0, stdout: JSON.stringify(data), stderr: '' };
  });
  expect(
    releaseQueueLines(
      read,
      project,
      [release],
      new Date('2026-12-16T13:35:57Z'),
    ),
  ).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(
    releaseQueueLines(
      read,
      project,
      [release],
      new Date('2026-12-16T14:15:00Z'),
    ),
  ).toEqual([
    'ACTION release-runner-wait job:153455018131 queued 49 release run:49807386455, release pool holders: safety-net run:49789952510 job:40 runner:12, main-push run:49807009712 job:40 runner:13, nightly run:49816315313 job:40 runner:14, other run:49816315314 job:40 runner:15',
  ]);
});
