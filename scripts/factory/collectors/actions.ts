import type { Collector } from '../collect.ts';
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
      return collectWatchHook(
        invoke,
        'actions',
        context,
        [
          PRODUCT.repo,
          PRODUCT.workflows.staging,
          PRODUCT.workflows.productionSmoke,
        ],
        {
          seen: gates.map(([key]) => key),
          running: gates
            .filter(([, subject]) => subject.state === 'running')
            .map(([key]) => key),
        },
        /^(?:gate:[1-9]\d*|smoke:production)$(?![\s\S])/,
      );
    },
  };
}

export const actions = actionsCollector();
