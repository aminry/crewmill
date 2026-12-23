import type { Collector, CollectorResult, Observation } from '../collect.ts';
import { PRODUCT } from '../project.ts';
import { runWatchHook, type RunWatchHook } from '../watch-hook.ts';
import { collectWatchHook } from './watch-hook.ts';

export function actionsCollector(
  invoke: RunWatchHook = runWatchHook,
): Collector {
  return {
    name: 'actions',
    collect(context) {
      const gates = Object.entries(context.state.subjects).filter(
        ([, subject]) => subject.kind === 'gate',
      );
      return landingFields(
        collectWatchHook(
          invoke,
          'actions',
          context,
          [
            PRODUCT.repo,
            PRODUCT.workflows.staging ?? '',
            PRODUCT.workflows.productionSmoke ?? '',
          ],
          {
            seen: gates.map(([key]) => key),
            running: gates
              .filter(([, subject]) => subject.state === 'running')
              .map(([key]) => key),
          },
          /^(?:gate:[1-9]\d*|smoke:production|landing:health)$(?![\s\S])/,
        ),
      );
    },
  };
}

const REASON = /^[a-z][a-z0-9-]{0,39}$(?![\s\S])/;
const RUN = /^[1-9]\d{0,19}$(?![\s\S])/;
const ISO =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$(?![\s\S])/;

/** An ISO time that names a real calendar date and clock time, not one `Date.parse` rolls over. */
function realTime(value: unknown): value is string {
  const match = typeof value === 'string' ? ISO.exec(value) : null;
  if (!match || !Number.isFinite(Date.parse(value as string))) return false;
  const [year, month, day, hour, minute, second = '0'] = match
    .slice(1)
    .map((part) => (part === undefined ? undefined : Number(part)));
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return (
    date.getUTCMonth() === month! - 1 &&
    date.getUTCDate() === day &&
    hour! < 24 &&
    minute! < 60 &&
    Number(second) < 60
  );
}

/**
 * The landing job's health keeps only what the watch may print, under names
 * only a collector writes: the hook's `reason` as `landing_reason`, its `run`
 * and its `since` as `failing_since`. Anything else the hook sent is dropped
 * from the observation, a state other than `ok` or `failed` drops it whole,
 * and only the last report in one answer counts.
 */
function landingFields(result: CollectorResult): CollectorResult {
  let last = -1;
  result.observations.forEach((observation, index) => {
    if (observation.subject === 'landing:health') last = index;
  });
  const observations: Observation[] = [];
  result.observations.forEach((observation, index) => {
    if (observation.subject !== 'landing:health') {
      observations.push(observation);
      return;
    }
    if (index !== last) return;
    if (observation.state !== 'ok' && observation.state !== 'failed') return;
    const { reason, run, since } = observation.fields ?? {};
    observations.push({
      subject: observation.subject,
      state: observation.state,
      fields: {
        landing_reason:
          typeof reason === 'string' && REASON.test(reason) ? reason : null,
        run:
          (typeof run === 'string' || typeof run === 'number') &&
          RUN.test(String(run))
            ? String(run)
            : null,
        failing_since: realTime(since) ? since : null,
      },
    });
  });
  return { ...result, observations };
}

export const actions = actionsCollector();
