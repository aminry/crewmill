import { resolve } from 'node:path';
import type { CollectorResult, Context, Observation } from '../collect.ts';
import { hookRecord, isRecord, type RunWatchHook } from '../watch-hook.ts';

function validObservation(
  value: unknown,
  subject: RegExp,
): value is Observation {
  return (
    isRecord(value) &&
    typeof value.subject === 'string' &&
    subject.test(value.subject) &&
    typeof value.state === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.sha === undefined || typeof value.sha === 'string') &&
    (value.links === undefined ||
      (Array.isArray(value.links) &&
        value.links.every((link) => typeof link === 'string'))) &&
    isRecord(value.fields)
  );
}

export function collectWatchHook(
  invoke: RunWatchHook,
  id: string,
  context: Context,
  args: readonly string[],
  state: unknown,
  subject: RegExp,
): CollectorResult {
  const answer = invoke(
    id,
    [resolve(context.paths.root), context.now.toISOString(), ...args],
    JSON.stringify(state),
  );
  if (!answer) return { observations: [] };
  const result = answer.code === 0 ? hookRecord(answer.stdout) : null;
  if (
    !result ||
    typeof result.calls !== 'number' ||
    !Number.isSafeInteger(result.calls) ||
    result.calls < 0
  )
    return { observations: [], skipped: `${id} hook failed` };
  const { calls } = result;
  if (typeof result.error === 'string' && result.error)
    return { observations: [], calls, skipped: result.error.slice(0, 300) };
  if (
    !Array.isArray(result.observations) ||
    !result.observations.every((item) => validObservation(item, subject))
  )
    return { observations: [], skipped: `${id} hook failed`, calls };
  return { observations: result.observations, calls };
}
