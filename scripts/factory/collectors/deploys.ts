import { join, resolve } from 'node:path';
import type { Collector } from '../collect.ts';
import type { SubjectState } from '../fold.ts';
import { programDirectory } from '../product.ts';
import { PRODUCT } from '../project.ts';
import { runWatchHook, type RunWatchHook } from '../watch-hook.ts';
import { collectWatchHook } from './watch-hook.ts';

function ledgerPath(env: NodeJS.ProcessEnv) {
  if (env.FACTORY_LEDGER) return env.FACTORY_LEDGER;
  const program = programDirectory(env);
  return program ? join(program, PRODUCT.ledger) : null;
}

function deployment(subject: SubjectState | undefined) {
  if (!subject) return undefined;
  const { sha, fields } = subject;
  return {
    sha,
    finished: typeof fields.finished === 'string' ? fields.finished : undefined,
  };
}

export function deploysCollector(
  invoke: RunWatchHook = runWatchHook,
): Collector {
  return {
    name: 'deploys',
    collect(context) {
      const path = ledgerPath(context.env);
      return collectWatchHook(
        invoke,
        'deploys-and-health',
        context,
        [
          PRODUCT.health?.production ?? '',
          PRODUCT.health?.staging ?? '',
          ...(path ? [resolve(path)] : []),
        ],
        {
          production: deployment(context.state.subjects['deploy:production']),
          staging: deployment(context.state.subjects['deploy:staging']),
        },
        /^deploy:(?:[0-9][0-9a-z]*|production|staging)$(?![\s\S])/,
      );
    },
  };
}

export const deploys = deploysCollector();
