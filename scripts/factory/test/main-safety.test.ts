import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  type Commit,
  type Run,
  type SafetyGitHub,
} from '../main-safety-github.ts';
import { mainSafetyLine, mainSafetyTick } from '../main-safety.ts';

const start = Date.parse('2026-12-11T08:00:00Z');
const session = 'a1234567-a123-a123-a123-a12345678912';
const sha = (n: number) => n.toString(16).padStart(40, '0');
const completed = (
  id: number,
  commit: number,
  conclusion: string,
  at: number,
): Run => ({
  id,
  head_sha: sha(commit),
  conclusion,
  status: 'completed',
  created_at: new Date(at).toISOString(),
  display_title: 'Main CI safety net',
  head_branch: 'main',
  event: 'workflow_dispatch',
});
const spec = {
  suite: 'e2e',
  file: 'apps/web/e2e/local/boards.spec.ts',
  project: 'local-webkit',
};

function harness() {
  const root = testTempDir('main-safety-');
  const paths = {
    root,
    log: join(root, 'events.jsonl'),
    lock: join(root, 'events.lock'),
    state: join(root, 'state.json'),
  };
  let now = start;
  const runs = [completed(201, 1, 'success', start - 60_000)];
  const commits: Commit[] = [
    { sha: sha(1), tree: sha(101), time: start - 300_000 },
  ];
  const replayCommits: string[] = [];
  const github: SafetyGitHub = {
    fullRuns: vi.fn(() => [...runs]),
    startFull: vi.fn(() => true),
    cancelFull: vi.fn(() => true),
    history: vi.fn(() => commits),
    skipped: vi.fn(() => ['browser', 'visual']),
    pull: vi.fn((commit) => ({
      number: commit.pull!,
      title: 'landing',
      merged_at: new Date(now).toISOString(),
      merged_by: { login: 'mergify[bot]' },
      merge_commit_sha: commit.sha,
      body: `<!-- factory-owner: ${session} -->\n<!-- factory-owner-role: frontend-a -->`,
      user: { login: 'builder', type: 'User' },
      base: { ref: 'main', repo: { full_name: 'o/r' } },
      head: {
        ref: 'frontend-a/example',
        sha: commit.sha,
        repo: { full_name: 'o/r' },
      },
    })),
    failures: vi.fn(() => [spec]),
    openIssues: vi.fn(() => []),
    comment: vi.fn(() => true),
    hasComment: vi.fn(() => false),
    startReplay: vi.fn((_, sha, files) => {
      expect(files).toEqual([spec]);
      replayCommits.push(sha);
      return true;
    }),
    replay: vi.fn((_, sha, after) =>
      completed(+sha.slice(-1) + 300, 4, 'success', after),
    ),
    outcomes: vi.fn<SafetyGitHub['outcomes']>((id) => [
      id >= 303 ? 'failed' : 'passed',
    ]),
  };
  const notify = vi.fn<Parameters<typeof mainSafetyTick>[0]['notify']>(
    () => true,
  );
  const tick = (releaseHold = (): string | null => null) =>
    mainSafetyTick({
      paths,
      now: new Date(now),
      github,
      releaseHold,
      notify,
      owner: () => 'frontend-a',
      out: () => {},
    });
  const advance = () => {
    now += 4 * 60_000;
    tick();
  };
  const add = (number: number) =>
    commits.push({
      sha: sha(number),
      tree: sha(number + 100),
      pull: number + 1000,
      time: start - 30_000 + number,
    });
  return { paths, notify, github, runs, tick, advance, add, replayCommits };
}

describe('main CI safety net', () => {
  test('a due safety net waits while release priority is active', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
    h.tick(() => 'release run 49807386455 is active');

    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('defers a targeted safety replay that would use the release pool', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    h.tick(() => 'Mergify release freeze');
    expect(h.github.startReplay).not.toHaveBeenCalled();
    h.advance();
    expect(h.github.startReplay).toHaveBeenCalledOnce();
  });

  test('replaces an overdue old-main net and cancels it only after seeing the replacement', () => {
    const h = harness();
    h.runs[0] = {
      ...completed(201, 1, 'success', start - 6 * 3_600_000),
      status: 'in_progress',
      conclusion: null,
    };
    h.add(2);

    h.tick();
    expect(h.github.startFull).toHaveBeenCalledOnce();
    expect(h.github.cancelFull).not.toHaveBeenCalled();

    h.runs.push({
      ...completed(202, 2, 'success', start),
      status: 'queued',
      conclusion: null,
    });
    h.runs.push({
      ...completed(200, 2, 'success', start),
      status: 'queued',
      conclusion: null,
    });
    h.advance();
    expect(h.github.cancelFull).toHaveBeenCalledExactlyOnceWith(201);
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('the pause file prevents all network calls and state writes', () => {
    const h = harness();
    writeFileSync(join(h.paths.root, 'main-safety.off'), '');
    h.tick();

    for (const operation of Object.values(h.github))
      expect(operation).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(existsSync(h.paths.log)).toBe(false);
    expect(existsSync(join(h.paths.root, 'main-safety.json'))).toBe(false);
  });

  test('a failed history refresh leaves a red run eligible for replay', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    vi.mocked(h.github.history).mockImplementationOnce(() => {
      throw new Error('Cannot refresh product main');
    });

    expect(h.tick).toThrow('Cannot refresh product main');
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.github.startFull).not.toHaveBeenCalled();
    expect(h.github.startReplay).not.toHaveBeenCalled();
    expect(existsSync(h.paths.log)).toBe(false);
    h.advance();
    expect(h.replayCommits).toEqual([sha(1)]);
  });

  test('clock and selective landing triggers on the same tick dispatch one full run', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
    for (let number = 2; number <= 11; number++) h.add(number);
    h.tick();
    h.tick();
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
    expect(mainSafetyLine(h.paths.root)).toContain(
      '10 landings since (10 confirmed selective)',
    );
  });

  test('ten selective landings dispatch before the clock, including landings while a full run is active', () => {
    const h = harness();
    for (let number = 2; number <= 10; number++) h.add(number);
    h.tick();
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.add(11);
    h.runs[0]!.status = 'in_progress';
    h.advance();
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.runs[0]!.status = 'completed';
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('a cancelled run does not satisfy the full-check cadence', () => {
    const h = harness();
    h.runs.unshift(completed(202, 1, 'cancelled', start - 10_000));
    h.tick();
    expect(h.github.startFull).toHaveBeenCalledOnce();
    expect(mainSafetyLine(h.paths.root)).toContain('run 202 cancelled');
    expect(existsSync(h.paths.log)).toBe(false);
  });

  test('a full green run resets the landing count and never records a catch', () => {
    const h = harness();
    h.add(2);
    h.tick();
    expect(mainSafetyLine(h.paths.root)).toContain('1 landings since');
    h.runs.unshift(completed(202, 2, 'success', start + 10_000));
    h.advance();
    expect(mainSafetyLine(h.paths.root)).toContain('run 202 passed');
    expect(mainSafetyLine(h.paths.root)).toContain('0 landings since');
    expect(existsSync(h.paths.log)).toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
  });

  test('bisects landings and notifies the exact owner session once', () => {
    const h = harness();
    for (const number of [2, 3, 4]) h.add(number);
    h.runs.unshift(completed(202, 4, 'failure', start + 10_000));
    h.tick();
    for (let n = 0; n < 7; n++) h.advance();
    // The culprit's parent and then the culprit are replayed a second time.
    expect(h.replayCommits).toEqual([
      sha(1),
      sha(4),
      sha(2),
      sha(3),
      sha(2),
      sha(3),
    ]);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'frontend-a',
      expect.stringContaining(
        `#1003 at ${sha(3)}. Investigate and open a fix or revert naming this commit within 15 minutes.`,
      ),
      session,
    );
    const log = readFileSync(h.paths.log, 'utf8').trim().split('\n');
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toMatchObject({
      subject: 'incident:ci-selection-miss-202',
      sha: sha(3),
      fields: {
        full_run: 202,
        pull_request: 1003,
        failing_specs: [spec],
        skipped_lanes: ['browser', 'visual'],
      },
    });
  });

  test('routes a confirmed landing to the lead when its builder session is gone', () => {
    const h = harness();
    h.add(3);
    h.runs.unshift(completed(202, 3, 'failure', start + 10_000));
    h.notify.mockImplementation((role) => (role === 'lead' ? true : 'absent'));
    vi.mocked(h.github.outcomes).mockImplementation((id) => [
      id === 303 ? 'failed' : 'passed',
    ]);
    h.tick();
    for (let n = 0; n < 4; n++) h.advance();
    expect(h.notify.mock.calls.map(([role]) => role)).toEqual([
      'frontend-a',
      'lead',
    ]);
  });

  test('a failed replay setup only alerts the lead and produces no catch', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    vi.mocked(h.github.replay).mockReturnValue(
      completed(301, 2, 'failure', start + 10_000),
    );
    h.tick();
    h.advance();
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'lead',
      expect.stringContaining('targeted replay was inconclusive'),
    );
    expect(existsSync(h.paths.log)).toBe(false);
  });
});
