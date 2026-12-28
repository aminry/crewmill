import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { AttributedLanding, SafetyRevertResult } from '../main-revert.ts';
import {
  fullRunDispatchable,
  type Commit,
  type Run,
  type SafetyGitHub,
} from '../main-safety-github.ts';
import {
  mainSafetyAlerts,
  mainSafetyLine,
  mainSafetyTick,
} from '../main-safety.ts';
import { fixState, withHeavyRuns } from '../heavy-runs.ts';
import { PRODUCT, PROJECT } from '../project.ts';
import type { MainSafetySettings } from '../project-types.ts';
import { notifyRoutes } from '../watch-notify.ts';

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
  const releases: Run[] = [];
  const commits: Commit[] = [
    { sha: sha(1), tree: sha(101), time: start - 300_000 },
  ];
  const replayCommits: string[] = [];
  const replayRuns: { id: number; forRun: number; sha: string; at: number }[] =
    [];
  const replaySha = (id: number) =>
    replayRuns.find((entry) => entry.id === id)?.sha;
  const github: SafetyGitHub = {
    fullRuns: vi.fn(() => [...runs]),
    releaseRuns: vi.fn(() => [...releases]),
    covers: vi.fn(() => true),
    startFull: vi.fn(() => true),
    canStartFull: vi.fn(() => true),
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
      base: { ref: 'main', repo: { full_name: PRODUCT.repo } },
      head: {
        ref: 'frontend-a/example',
        sha: commit.sha,
        repo: { full_name: PRODUCT.repo },
      },
    })),
    failures: vi.fn(() => [spec]),
    openIssues: vi.fn(() => []),
    comment: vi.fn(() => true),
    hasComment: vi.fn(() => false),
    startReplay: vi.fn((id, replayTarget, files) => {
      expect(files).toEqual([spec]);
      replayCommits.push(replayTarget);
      replayRuns.push({
        id: 300 + replayRuns.length + 1,
        forRun: id,
        sha: replayTarget,
        at: now,
      });
      return true;
    }),
    replay: vi.fn((id, replayTarget, after, exclude, passingAfter = after) => {
      const match = [...replayRuns]
        .reverse()
        .find(
          (entry) =>
            entry.forRun === id &&
            entry.sha === replayTarget &&
            !exclude?.includes(entry.id) &&
            entry.at >= Math.min(after, passingAfter),
        );
      if (!match) return undefined;
      return {
        ...completed(match.id, 4, 'success', match.at),
        display_title: `Main CI safety replay at ${replayTarget} for ${id}`,
      };
    }),
    touchingLandings: vi.fn(() => []),
    outcomes: vi.fn<SafetyGitHub['outcomes']>((id) => {
      const target = replaySha(id);
      return [target && +target.slice(-1) >= 3 ? 'failed' : 'passed'];
    }),
  };
  const notify = vi.fn<Parameters<typeof mainSafetyTick>[0]['notify']>(
    () => true,
  );
  const revert = vi.fn<
    (landing: AttributedLanding, passedLater: boolean) => SafetyRevertResult
  >(() => ({ done: false, lines: [] }));
  const held = new Set<number>();
  const tick = (
    releaseHold = (): string | null => null,
    options?: {
      fixes?: Parameters<typeof mainSafetyTick>[0]['fixes'];
      personCancelled?: (id: number) => boolean;
      settings?: MainSafetySettings;
      withRevert?: boolean;
      fullRunHold?: (head: string | undefined) => string | null;
    },
  ) =>
    mainSafetyTick({
      paths,
      now: new Date(now),
      github,
      fixes: options?.fixes,
      personCancelled: options?.personCancelled,
      settings: options?.settings,
      releaseHold,
      fullRunHold: options?.fullRunHold,
      held: (id) => held.has(id),
      revert: options?.withRevert ? revert : undefined,
      notify,
      owner: () => 'frontend-a',
      out: () => {},
    });
  const advance = (
    minutes = 4,
    options?: {
      settings?: MainSafetySettings;
      withRevert?: boolean;
      fixes?: Parameters<typeof mainSafetyTick>[0]['fixes'];
    },
  ) => {
    now += minutes * 60_000;
    tick(() => null, options);
  };
  const add = (number: number) =>
    commits.push({
      sha: sha(number),
      tree: sha(number + 100),
      pull: number + 1000,
      time: start - 30_000 + number,
    });
  return {
    paths,
    notify,
    revert,
    github,
    runs,
    releases,
    tick,
    advance,
    add,
    replayCommits,
    replaySha,
    held,
  };
}

describe('main CI safety net', () => {
  test('a red run that failed only on the Actions budget or artifact quota is held in that incident (issue 4952)', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    h.held.add(202);
    // Its tests passed, and their reports were refused.
    vi.mocked(h.github.failures).mockImplementation((id) =>
      id === 202 ? [] : [spec],
    );
    h.tick();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.github.failures).not.toHaveBeenCalled();
    expect(h.github.startReplay).not.toHaveBeenCalled();
    // A later red run with a failure of its own is traced as before.
    h.add(3);
    h.runs.unshift(completed(203, 3, 'failure', start + 20_000));
    h.advance();
    expect(h.github.startReplay).toHaveBeenCalledOnce();
  });

  test('a project whose CI takes no safety-net dispatch gets no safety net', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    vi.mocked(h.github.canStartFull).mockReturnValue(false);
    h.tick();
    h.advance();

    expect(h.github.fullRuns).not.toHaveBeenCalled();
    expect(h.github.startFull).not.toHaveBeenCalled();
  });

  test('a due safety net waits while release priority is active', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    h.tick(() => 'release run 49807386455 is active');

    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('a nightly the other job dispatched moments ago holds it, and its wait keeps that nightly back', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    // GitHub does not list the nightly yet: only the shared record has it.
    withHeavyRuns(h.paths.root, (heavy) => heavy.dispatched('nightly', start));
    h.tick();
    expect(h.github.startFull).not.toHaveBeenCalled();
    withHeavyRuns(h.paths.root, (heavy) =>
      expect(heavy.hold('nightly', start + 60_000)).toBe(
        'a due main CI safety net waits to go first',
      ),
    );
  });

  test('a dispatched safety net is recorded before it is sent, so a nightly about to start waits for it', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    withHeavyRuns(h.paths.root, (heavy) => heavy.waiting('safety-net', start));
    let recorded: string | null = null;
    vi.mocked(h.github.startFull).mockImplementation(() => {
      recorded = withHeavyRuns(h.paths.root, (heavy) =>
        heavy.hold('nightly', start + 60_000),
      );
      return true;
    });
    h.tick();
    expect(h.github.startFull).toHaveBeenCalledOnce();
    expect(recorded).toContain('main CI safety net was dispatched at');
  });

  test('a replay does not wait for a nightly', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    h.tick(() => null, {
      fullRunHold: () => 'nightly full CI run 49816315313 is active',
    });
    expect(h.github.startReplay).toHaveBeenCalledOnce();
  });

  test('a due safety net waits while another heavy full run is active', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    h.tick(() => null, {
      fullRunHold: () => 'nightly full CI run 49816315313 is active',
    });

    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('a due safety net asks about the head of the base it would test', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 30 * 60_000);
    h.add(2);
    h.add(3);
    const fullRunHold = vi.fn((head: string | undefined) =>
      head === sha(3) ? `push run 10900408548 is queued for ${head}` : null,
    );
    h.tick(() => null, { fullRunHold });

    expect(fullRunHold).toHaveBeenCalledWith(sha(3));
    expect(h.github.startFull).not.toHaveBeenCalled();
  });

  test('is not due with no landing even long after the due window', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
    h.tick();

    expect(h.github.startFull).not.toHaveBeenCalled();
  });

  test('is due by time once dueMinutes pass with at least one landing', () => {
    const h = harness();
    h.runs[0] = completed(201, 1, 'success', start - 29 * 60_000);
    h.add(2);
    vi.mocked(h.github.skipped).mockReturnValue([]);
    h.tick();
    expect(h.github.startFull).not.toHaveBeenCalled();

    h.advance(4);
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  describe('a green release Full CI (process review 2026-12-22 pm, recommendation 3)', () => {
    const release = (id: number, commit: number, at: number): Run => ({
      ...completed(id, commit, 'success', at),
      display_title: 'Full CI',
      head_branch: 'release-25-rc3',
    });

    test('on the base head is a green full run: no safety net is due for that commit', () => {
      const h = harness();
      h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
      h.add(2);
      h.add(3);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      h.releases.push(release(250, 3, start - 60_000));
      h.tick();
      expect(h.github.startFull).not.toHaveBeenCalled();
    });

    test('on a commit that is not in the base history counts nothing', () => {
      const h = harness();
      h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
      h.add(2);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      h.releases.push(release(250, 9, start - 60_000));
      h.tick();
      expect(h.github.startFull).toHaveBeenCalledOnce();
    });

    test('still leaves landings after it to the next safety net', () => {
      const h = harness();
      h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
      h.add(2);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      h.releases.push(release(250, 2, start - 6 * 3_600_000 + 60_000));
      h.add(3);
      h.tick();
      expect(h.github.startFull).toHaveBeenCalledOnce();
    });

    test('that skipped a lane the safety net passed counts nothing', () => {
      const h = harness();
      h.runs[0] = completed(201, 1, 'success', start - 6 * 3_600_000);
      h.add(2);
      h.add(3);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      vi.mocked(h.github.covers).mockReturnValue(false);
      h.releases.push(release(250, 3, start - 60_000));
      h.tick();
      expect(h.github.covers).toHaveBeenCalledWith(250, 201);
      expect(h.github.startFull).toHaveBeenCalledOnce();
    });

    test('on an older commit than a newer safety net tested counts nothing, even created later', () => {
      const h = harness();
      h.add(2);
      h.add(3);
      // A green safety net tested 3; a release candidate on 2 passed after it.
      h.runs[0] = completed(201, 3, 'success', start - 20 * 60_000);
      h.releases.push(release(250, 2, start - 60_000));
      h.add(4);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      // Two landings after the release's commit would make a run due; one
      // after the safety net's does not.
      h.tick(() => null, {
        settings: { dueMinutes: 30, dueLandings: 2, revert: false },
      });
      expect(h.github.covers).not.toHaveBeenCalled();
      // The latest full run stays the safety net on 3.
      expect(h.github.startFull).not.toHaveBeenCalled();
    });

    test('does not cancel a safety net still running on an older commit', () => {
      const h = harness();
      h.runs[0] = {
        ...completed(201, 1, 'success', start - 60_000),
        status: 'in_progress',
        conclusion: null,
      };
      h.add(2);
      vi.mocked(h.github.skipped).mockReturnValue([]);
      h.releases.push(release(250, 2, start - 30_000));
      h.tick();
      expect(h.github.cancelFull).not.toHaveBeenCalled();
    });
  });

  test('respects configured dueMinutes and dueLandings knobs', () => {
    const h = harness();
    const settings: MainSafetySettings = {
      dueMinutes: 15,
      dueLandings: 3,
      revert: true,
    };
    h.runs[0] = completed(201, 1, 'success', start - 10 * 60_000);
    vi.mocked(h.github.skipped).mockReturnValue([]);
    h.add(2);
    h.add(3);
    h.tick(() => null, { settings });
    expect(h.github.startFull).not.toHaveBeenCalled();

    h.add(4);
    h.advance(3, { settings });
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

  test('five landings of any kind dispatch before the clock, staying serialized while a full run is active', () => {
    const h = harness();
    vi.mocked(h.github.skipped).mockReturnValue([]);
    for (let number = 2; number <= 5; number++) h.add(number);
    h.tick();
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.add(6);
    h.runs[0] = {
      ...completed(201, 1, 'success', start - 45 * 60_000),
      status: 'in_progress',
      conclusion: null,
    };
    h.advance();
    expect(h.github.startFull).not.toHaveBeenCalled();
    expect(h.github.cancelFull).not.toHaveBeenCalled();
    h.runs[0]!.status = 'completed';
    h.runs[0]!.conclusion = 'success';
    h.advance();
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('a person cancelling waits the configured period from completion even with enough landings', () => {
    const h = harness();
    h.runs.unshift({
      ...completed(202, 1, 'cancelled', start - 3600000),
      updated_at: new Date(start - 60000).toISOString(),
    });
    for (let i = 2; i <= 7; i++) h.add(i);
    h.tick(() => null, { personCancelled: () => true });
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance(30);
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('a hold survives cancellation and makes the safety net due as the last fix lands', () => {
    const h = harness();
    h.runs.unshift(completed(202, 1, 'cancelled', start - 10000));
    withHeavyRuns(
      h.paths.root,
      (heavy) =>
        (heavy.record.fixHold = {
          reason: 'replay',
          until: start + 3600000,
          pulls: [91],
        }),
    );
    h.tick(() => null, {
      fixes: () => ({
        hold: { reason: 'replay', until: start + 3600000, pulls: [91] },
      }),
    });
    expect(h.github.startFull).not.toHaveBeenCalled();
    expect(mainSafetyLine(h.paths.root, new Date(start))).toContain('#91');
    h.runs.shift();
    const pending = fixState(h.paths.root).fixHold;
    withHeavyRuns(
      h.paths.root,
      (heavy) =>
        (heavy.record.fixHold = { ...pending!, landed: true, released: true }),
    );
    h.advance(4, { fixes: () => ({ due: true }) });
    expect(h.github.startFull).toHaveBeenCalledOnce();
  });

  test('expiry after a partial landing survives a refused dispatch, even 95 minutes later', () => {
    const h = harness();
    h.github.startFull = vi.fn(() => false);
    const hold = {
      reason: 'replay',
      until: start + 60000,
      pulls: [93],
      landed: true,
    };
    withHeavyRuns(h.paths.root, (heavy) => (heavy.record.fixHold = hold));
    h.tick(() => null, { fixes: () => ({ hold }) });
    const options = {
      fixes: () => ({ due: Boolean(fixState(h.paths.root).fixHold) }),
    };
    h.advance(35, options);
    expect(h.github.startFull).toHaveBeenCalledTimes(1);
    expect(fixState(h.paths.root).fixHold).toEqual(hold);
    h.advance(60, options);
    expect(h.github.startFull).toHaveBeenCalledTimes(2);
    h.github.startFull = vi.fn(() => true);
    h.advance(35, options);
    expect(h.github.startFull).toHaveBeenCalledOnce();
    expect(fixState(h.paths.root).fixHold).toBeUndefined();
  });
  test('one unreadable tick during a wait does not by itself rerun the same SHA', () => {
    const h = harness();
    const hold = { reason: 'replay', until: start + 3600000, pulls: [93] };
    withHeavyRuns(h.paths.root, (heavy) => (heavy.record.fixHold = hold));
    h.tick(() => null, { fixes: () => ({ hold }) });
    h.advance(4, { fixes: () => ({}) });
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance(4, { fixes: () => ({ hold }) });
    expect(mainSafetyLine(h.paths.root, new Date(start + 8 * 60000))).toContain(
      '#93',
    );
  });
  test('a just-finished failure gives the lead time even when the normal landing cadence is due', () => {
    const h = harness();
    for (let i = 2; i <= 6; i++) h.add(i);
    h.tick(() => null, { fixes: () => ({ pause: start + 30 * 60_000 }) });
    expect(h.github.startFull).not.toHaveBeenCalled();
    h.advance(31, { fixes: () => ({}) });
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
        `#1003 at ${sha(3)}. Investigate and open a fix or revert naming this commit within 60 minutes.`,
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
      h.replaySha(id) === sha(3) ? 'failed' : 'passed',
    ]);
    h.tick();
    for (let n = 0; n < 4; n++) h.advance();
    expect(h.notify.mock.calls.map(([role]) => role)).toEqual([
      'frontend-a',
      'lead',
    ]);
  });

  test('two failed replay setups alert the lead once and produce no attribution', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    const replay = vi.mocked(h.github.replay).getMockImplementation()!;
    vi.mocked(h.github.replay).mockImplementation((...args) => {
      const found = replay(...args);
      return found && { ...found, conclusion: 'failure' };
    });
    h.tick();
    h.advance();
    expect(h.github.startReplay).toHaveBeenCalledTimes(2);
    expect(mainSafetyAlerts(h.paths.root, new Date(start + 3_600_000))).toEqual(
      [],
    );
    expect(h.notify).not.toHaveBeenCalled();
    h.advance();
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'lead',
      expect.stringContaining('targeted replay was inconclusive'),
    );
    expect(existsSync(h.paths.log)).toBe(false);
    const alert = mainSafetyAlerts(h.paths.root, new Date(start + 3_600_000));
    expect(alert).toEqual([
      expect.stringContaining(
        'main-safety-replay-failed run:202 consecutive-failures 2',
      ),
    ]);
    const lead = 'b7654321-b765-b765-b765-b76543217654';
    const sent: string[][] = [];
    for (const hours of [1, 2, 3]) {
      notifyRoutes(
        mainSafetyAlerts(h.paths.root, new Date(start + 3_600_000)),
        {
          run: (_command, args) => {
            if (args[0] === 'ls')
              return {
                code: 0,
                stdout: JSON.stringify([
                  {
                    id: lead,
                    status: 'idle',
                    labels: { team: PROJECT.team, role: 'lead' },
                  },
                ]),
                stderr: '',
              };
            sent.push(args);
            return { code: 0, stdout: '', stderr: '' };
          },
          now: new Date(start + hours * 3_600_000),
          stateFile: join(h.paths.root, 'notified.json'),
          jobFile: join(h.paths.root, 'job.json'),
          roster: { lead } as never,
          out: () => {},
        },
      );
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.join(' ')).toContain(
      'INCIDENT main-safety-replay-failed run:202',
    );
  });

  test('a usable replay resets the consecutive-failure count', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    vi.mocked(h.github.outcomes)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(['passed'])
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(['failed']);
    h.tick();
    for (let n = 0; n < 4; n++) h.advance();
    expect(h.github.outcomes).toHaveBeenCalledTimes(4);
    expect(mainSafetyAlerts(h.paths.root, new Date(start + 3_600_000))).toEqual(
      [],
    );
  });

  test('queues an attributed landing for revert and clears it once done', () => {
    const h = harness();
    for (const number of [2, 3, 4]) h.add(number);
    h.runs.unshift(completed(202, 4, 'failure', start + 10_000));
    const options = { withRevert: true };
    h.tick(() => null, options);
    for (let n = 0; n < 7; n++) h.advance(4, options);

    expect(h.revert).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 202,
        sha: sha(3),
        pull: 1003,
      }),
      false,
    );
    const callsBeforeDone = h.revert.mock.calls.length;
    h.revert.mockReturnValueOnce({
      done: true,
      lines: ['ACTION main-revert run:202 opened-pr:999 0'],
    });
    h.advance(4, options);
    expect(h.revert).toHaveBeenCalledTimes(callsBeforeDone + 1);
    h.advance(4, options);
    expect(h.revert).toHaveBeenCalledTimes(callsBeforeDone + 1);
  });

  test('starts the revert backstop at attribution even when the builder notice is refused', () => {
    const h = harness();
    for (const number of [2, 3, 4]) h.add(number);
    h.runs.unshift(completed(202, 4, 'failure', start + 10_000));
    h.notify.mockReturnValue(false);
    const options = { withRevert: true };
    h.tick(() => null, options);
    for (let n = 0; n < 7; n++) h.advance(4, options);
    const event = JSON.parse(readFileSync(h.paths.log, 'utf8').trim());
    expect(h.revert).toHaveBeenCalledWith(
      expect.objectContaining({ sha: sha(3), since: Date.parse(event.ts) }),
      false,
    );
    expect(h.notify).toHaveBeenCalled();
  });

  test('does not queue or invoke automatic revert when revert is off', () => {
    const h = harness();
    for (const number of [2, 3, 4]) h.add(number);
    h.runs.unshift(completed(202, 4, 'failure', start + 10_000));
    vi.mocked(h.github.openIssues).mockReturnValue([
      {
        number: 77,
        title: 'boards',
        body: 'boards.spec.ts',
        labels: ['flaky'],
      },
    ]);
    const options = {
      settings: { dueMinutes: 30, dueLandings: 5, revert: false },
      withRevert: true,
    };
    h.tick(() => null, options);
    for (let n = 0; n < 12; n++) h.advance(4, options);

    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.revert).not.toHaveBeenCalled();
    expect(h.github.comment).toHaveBeenCalledExactlyOnceWith(
      77,
      expect.stringContaining('No revert is opened automatically.'),
    );
  });

  test('does not re-queue a completed revert when report retries an issue comment', () => {
    const h = harness();
    for (const number of [2, 3, 4]) h.add(number);
    h.runs.unshift(completed(202, 4, 'failure', start + 10_000));
    vi.mocked(h.github.openIssues).mockReturnValue([
      {
        number: 77,
        title: 'boards',
        body: 'boards.spec.ts',
        labels: ['flaky'],
      },
    ]);
    vi.mocked(h.github.comment)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    h.revert.mockReturnValue({ done: true, lines: [] });
    const options = { withRevert: true };
    h.tick(() => null, options);
    for (let n = 0; n < 9; n++) h.advance(4, options);

    expect(h.github.comment).toHaveBeenCalledTimes(2);
    expect(h.revert).toHaveBeenCalledOnce();
  });

  test('ignores a stale incident replay run and reports inconclusive only after retries miss', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    // Return a replay titled for an earlier incident (199) at sha(1).
    vi.mocked(h.github.replay).mockReturnValue({
      ...completed(901, 2, 'success', start),
      display_title: `Main CI safety replay at ${sha(1)} for 199`,
    });
    h.tick(); // dispatches attempt 1
    expect(h.github.startReplay).toHaveBeenCalledTimes(1);
    h.advance(4); // stale run ignored, < RETRY_MS
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.github.startReplay).toHaveBeenCalledTimes(1);

    h.advance(8); // >= RETRY_MS -> attempt 2
    expect(h.github.startReplay).toHaveBeenCalledTimes(2);
    expect(h.notify).not.toHaveBeenCalled();

    h.advance(12); // >= RETRY_MS -> attempt 3
    expect(h.github.startReplay).toHaveBeenCalledTimes(3);
    expect(h.notify).not.toHaveBeenCalled();

    h.advance(12); // >= RETRY_MS after attempt 3 -> missing run is inconclusive
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'lead',
      expect.stringContaining(
        `The targeted replay was inconclusive at ${sha(1)}.`,
      ),
    );
  });

  test('does not report inconclusive while the matching replay is still unfinished', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start + 10_000));
    vi.mocked(h.github.replay).mockReturnValue({
      ...completed(902, 2, 'success', start),
      display_title: `Main CI safety replay at ${sha(1)} for 202`,
      status: 'in_progress',
      conclusion: null,
    });
    h.tick();
    for (let i = 0; i < 6; i++) h.advance(10);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.github.startReplay).toHaveBeenCalledOnce();
  });

  test('consumes an already-finished passing base replay without dispatching or waiting on release hold', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start - 30_000));
    vi.mocked(h.github.touchingLandings).mockReturnValue([sha(2)]);
    vi.mocked(h.github.replay).mockImplementation(
      (id, target, _after, exclude, passingAfter) => {
        if (
          id === 202 &&
          target === sha(1) &&
          !exclude?.includes(700) &&
          (passingAfter ?? 0) <= start - 20_000
        )
          return {
            ...completed(700, 2, 'success', start - 20_000),
            display_title: `Main CI safety replay at ${sha(1)} for 202`,
          };
        return undefined;
      },
    );
    vi.mocked(h.github.outcomes).mockImplementation((id) =>
      id === 700 ? ['passed'] : null,
    );

    h.tick(() => 'release run active');

    expect(h.github.startReplay).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'frontend-a',
      expect.stringContaining(`#1002 at ${sha(2)}`),
      session,
    );
  });

  test('skips a pre-dispatch success run with unreadable outcomes instead of failing an active replay', () => {
    const h = harness();
    h.add(2);
    h.runs.unshift(completed(202, 2, 'failure', start - 30_000));
    vi.mocked(h.github.touchingLandings).mockReturnValue([sha(2)]);
    let activeDone = false;
    vi.mocked(h.github.replay).mockImplementation(
      (id, target, after, exclude, passingAfter = after) => {
        if (id !== 202 || target !== sha(1)) return undefined;
        // Earlier pre-dispatch run with conclusion=success but missing log outcomes.
        if (!exclude?.includes(701) && passingAfter <= start - 20_000)
          return {
            ...completed(701, 2, 'success', start - 20_000),
            display_title: `Main CI safety replay at ${sha(1)} for 202`,
          };
        // Newly dispatched attempt after start.
        if (
          after <= start + 60_000 &&
          !exclude?.includes(702) &&
          h.replayCommits.length > 0
        )
          return {
            ...completed(702, 2, 'success', start + 1_000),
            display_title: `Main CI safety replay at ${sha(1)} for 202`,
            status: activeDone ? 'completed' : 'in_progress',
            conclusion: activeDone ? 'success' : null,
          };
        return undefined;
      },
    );
    vi.mocked(h.github.outcomes).mockImplementation((id) =>
      id === 702 ? ['passed'] : null,
    );

    // Tick 1 skips unusable 701 (recording it in usedReplays) and dispatches 702.
    h.tick();
    expect(h.github.startReplay).toHaveBeenCalledOnce();
    expect(h.notify).not.toHaveBeenCalled();

    // Tick 2 sees 702 still in_progress and waits without failing inconclusive.
    h.advance();
    expect(h.notify).not.toHaveBeenCalled();

    // Tick 3 sees 702 completed with valid outcomes and attributes #1002.
    activeDone = true;
    h.advance();
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'frontend-a',
      expect.stringContaining(`#1002 at ${sha(2)}`),
      session,
    );
  });

  test('rejects a non-replay display_title and forwards consumed run IDs on subsequent replays', () => {
    const h = harness();
    h.add(3);
    h.runs.unshift(completed(202, 3, 'failure', start + 10_000));
    h.tick();
    // Return a non-replay title first: must be ignored, not consumed.
    vi.mocked(h.github.replay).mockReturnValueOnce({
      ...completed(999, 3, 'success', start + 20_000),
      display_title: 'Main CI safety net',
    });
    h.advance();
    expect(h.notify).not.toHaveBeenCalled();

    // Let the normal replay flow finish (4 replays: sha(1), sha(3), sha(1), sha(3)).
    for (let n = 0; n < 5; n++) h.advance();
    expect(h.notify).toHaveBeenCalledOnce();
    // The second replay of sha(1) must forward the first replay's consumed ID in exclude.
    const sha1ReplayCalls = vi
      .mocked(h.github.replay)
      .mock.calls.filter(
        ([, target, after]) =>
          target === sha(1) && after !== Number.POSITIVE_INFINITY,
      );
    expect(
      sha1ReplayCalls.some(
        ([, , , exclude]) => Array.isArray(exclude) && exclude.includes(301),
      ),
    ).toBe(true);
  });
});

describe('fullRunDispatchable', () => {
  const dispatchable = `on:
  push:
  workflow_dispatch:
    inputs:
      mainSafetyNet: { type: boolean }
      real-stack: { type: boolean }
`;
  test.each([
    ['a dispatch with both inputs', dispatchable, true],
    ['no dispatch trigger', 'on:\n  push:\n  pull_request:\n', false],
    ['a dispatch without inputs', 'on:\n  workflow_dispatch:\n', false],
    [
      'a dispatch missing one input',
      'on:\n  workflow_dispatch:\n    inputs:\n      mainSafetyNet: {}\n',
      false,
    ],
    ['an event list', 'on: [push, workflow_dispatch]\n', false],
    ['unparseable text', 'on: [push\n', true],
  ])('%s', (_name, text, expected) => {
    expect(fullRunDispatchable(text)).toBe(expected);
  });

  test("this repository's own CI takes no safety-net dispatch", () => {
    const ci = readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/ci.yml'),
      'utf8',
    );
    expect(fullRunDispatchable(ci)).toBe(false);
  });
});

test('the status line names an open release window that holds the safety net', () => {
  const root = testTempDir('main-safety-window-');
  const at = new Date('2026-12-22T20:00:00Z');
  expect(mainSafetyLine(root, at)).toBe(
    'Full CI on main: no safety-net run recorded',
  );
  const file = join(root, 'release-window.json');
  writeFileSync(
    file,
    JSON.stringify({
      name: 'release-25',
      expires: new Date(at.getTime() + 3_600_000).toISOString(),
    }),
  );
  utimesSync(file, at, at);
  expect(mainSafetyLine(root, at)).toBe(
    'Full CI on main: no safety-net run recorded; held: release window release-25 open until 2026-12-22T21:00:00.000Z',
  );
});
