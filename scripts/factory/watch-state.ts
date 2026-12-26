// The watch's lines that the factory's own state answers. Both the watch and
// the status report show them; this module keeps the watch from loading the
// status report's readers.
import { queuedWaitingLines } from './approved-waiting.ts';
import { readCollectSchedule } from './collect-schedule.ts';
import { sharedRoot, type Paths } from './log.ts';
import { mergeFreezeSeen } from './merge-freeze.ts';
import { localScheduler } from './platform/index.ts';
import {
  installationJobPrefix,
  NOTICE_SETTINGS,
  REVIEW_SESSION_LIMITS,
} from './project.ts';
import { autocompactRoles, watchLines } from './resets/watch.ts';
import { reviewsEnabled } from './review-request.ts';
import { rosterRefusalLines } from './roster.ts';
import { realRunner } from './runner.ts';
import { readStoppedRoles } from './seat-state.ts';
import type { FactoryState } from './fold.ts';
import { collectTickCeilingMs } from './watch-jobs.ts';
import { appProductLines } from './watch-probes.ts';

/** The watch's lines the state answers: nothing is read from GitHub or sent. */
export function stateWatchLines(
  paths: Paths,
  state: FactoryState,
  now: Date,
  persistRestartHold = false,
) {
  const beats = Object.values(state.collectors)
    .map((beat) => Date.parse(beat.ts))
    .filter((ts) => Number.isFinite(ts));
  const oldestBeatMs = beats.length ? Math.min(...beats) : undefined;
  return [
    ...watchLines(
      state,
      now,
      autocompactRoles(paths.root),
      readStoppedRoles(paths.root),
      reviewsEnabled(paths),
      mergeFreezeSeen(paths.root, now),
      () =>
        collectTickCeilingMs(
          {
            run: realRunner,
            scheduler: localScheduler(realRunner),
            root: paths.root,
            now,
          },
          installationJobPrefix(sharedRoot(paths)),
          NOTICE_SETTINGS.collectorStaleRestartHoldMin,
          {
            kind: 'collect',
            lastActivityMs: oldestBeatMs,
            persist: persistRestartHold,
          },
        ),
      REVIEW_SESSION_LIMITS,
      readCollectSchedule(paths.root),
    ),
    ...queuedWaitingLines(paths.root, state, now),
    ...appProductLines(sharedRoot(paths)),
    ...rosterRefusalLines(paths.root, now),
  ];
}
