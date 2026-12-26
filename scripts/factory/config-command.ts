import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { capWarnings } from './cap-warnings.ts';
import { withLock } from './lock.ts';
import { ensureRoot, refuseRealFactoryHome, type Paths } from './log.ts';
import { readRoster } from './product.ts';
import {
  OPERATIONS_PATH,
  PROJECT_DEFAULTS,
  PROJECT_DEPRECATIONS,
  PROJECT_WARNINGS,
} from './project.ts';
import {
  commitOperations,
  effectiveProjectConfig,
  LEGACY_CAP_MESSAGE,
  mergeOperations,
  operatingSettings,
  OPERATIONS_SUBJECT,
  operationsPatch,
  readOperations,
  reviewSessionSettings,
  stageOperations,
} from './project-operations.ts';
import type { ProjectFile } from './project-types.ts';
import { rosterPath, validReason } from './seat-state.ts';
import { projectCapsOf } from './session-caps.ts';
import { recordBatch, type Draft } from './state.ts';

/** The registry caps below these settings' session limits (cap-warnings.ts). */
function sessionCapWarnings(config: ProjectFile, env: NodeJS.ProcessEnv) {
  return capWarnings(
    env.FACTORY_PROJECT_ID,
    {
      maxBuilderSessions: config.task.maxBuilderSessions,
      reviewSessions: reviewSessionSettings(config.review),
    },
    projectCapsOf(env),
  );
}

function readPatch(file: string) {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Cannot read a JSON operating settings patch');
  }
  return operationsPatch(value);
}

export function configCommand(
  paths: Paths,
  args: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
) {
  const [action, fileFlag, file, reasonFlag, reason] = args;
  try {
    if (action === 'show' && args.length === 1) {
      const overrides = readOperations(OPERATIONS_PATH, paths.log);
      const config = effectiveProjectConfig(PROJECT_DEFAULTS, overrides);
      const deprecated =
        config.task.maxBuilderSessionsWithoutAccount ||
        Object.hasOwn(overrides, 'maxBuilderSessionsWithoutAccount');
      const warnings = [
        ...(deprecated ? [LEGACY_CAP_MESSAGE] : []),
        ...PROJECT_DEPRECATIONS,
        ...PROJECT_WARNINGS,
        ...sessionCapWarnings(config, env),
      ];
      out(
        JSON.stringify(
          {
            ...operatingSettings(config, overrides),
            ...(warnings.length ? { warnings } : {}),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    if (
      action !== 'apply' ||
      fileFlag !== '--file' ||
      !file ||
      reasonFlag !== '--reason' ||
      !validReason(reason) ||
      args.length !== 5
    )
      throw new Error(
        'Usage: crewmill config show | apply --file <patch.json> --reason <reason>',
      );

    const caller = env.PASEO_AGENT_ID;
    if (!leadOrOwner(env, paths))
      throw new Error('Use the owner shell or current lead session');

    const patch = readPatch(file);
    const root = dirname(OPERATIONS_PATH);
    refuseRealFactoryHome(root);
    // The registry home already exists for a multi-project installation.
    // A single-project installation may take its first settings here.
    if (root === paths.root) ensureRoot(paths);

    return withLock(OPERATIONS_PATH + '.lock', () => {
      const previous = readOperations(OPERATIONS_PATH, paths.log);
      const next = mergeOperations(previous, patch);
      const oldSettings = operatingSettings(
        effectiveProjectConfig(PROJECT_DEFAULTS, previous),
        previous,
      );
      const nextConfig = effectiveProjectConfig(PROJECT_DEFAULTS, next);
      const newSettings = operatingSettings(nextConfig, next);
      const warn = () => {
        for (const line of sessionCapWarnings(nextConfig, env))
          out('warning: ' + line);
      };
      if (isDeepStrictEqual(previous, next)) {
        out('Operating settings already match');
        warn();
        return 0;
      }

      const changed = Object.entries(newSettings).flatMap(([key, value]) =>
        key === 'routingTarget' ||
        isDeepStrictEqual(value, Reflect.get(oldSettings, key))
          ? []
          : [key],
      );
      if (
        !changed.includes('routingPolicy') &&
        !isDeepStrictEqual(newSettings.routingTarget, oldSettings.routingTarget)
      )
        changed.push('routingPolicy');

      const id = randomUUID();
      const draft: Draft = {
        by: 'collector:config',
        op: 'set',
        subject: OPERATIONS_SUBJECT,
        title: 'Factory operating settings changed',
        note: reason.trim(),
        fields: {
          operationId: id,
          operator: caller ? 'lead:' + caller : 'shell:' + userInfo().username,
          old: oldSettings,
          new: newSettings,
          changed,
          reason: reason.trim(),
        },
      };
      // Allow room for the event version, timestamp and newline(s).
      const bytes = Buffer.byteLength(JSON.stringify(draft)) + 128;
      if (bytes > 1024 * 1024)
        throw new Error('Operating settings update is too large');
      const result = recordBatch(paths, () => ({
        drafts: [draft],
        beforeWrite: () => {
          const offset =
            statSync(paths.log, { throwIfNoEntry: false })?.size ?? 0;
          stageOperations(OPERATIONS_PATH, previous, {
            id,
            offset,
            bytes,
            next,
          });
          return undefined;
        },
      }));
      if (!result.written) throw new Error(result.reason);
      commitOperations(OPERATIONS_PATH, next);
      out('Recorded operating settings for the next tick');
      warn();
      return 0;
    });
  } catch (error) {
    out('crewmill config: ' + (error as Error).message);
    return 2;
  }
}

/** Whether the caller is the owner's shell (no agent identity) or the project's current lead session. */
export function leadOrOwner(
  env: NodeJS.ProcessEnv,
  paths: { root: string },
): boolean {
  const caller = env.PASEO_AGENT_ID;
  if (!caller && !env.FACTORY_AGENT_ROLE) return true;
  return Boolean(
    caller &&
    env.FACTORY_AGENT_ROLE === 'lead' &&
    caller === readRoster(rosterPath(paths.root))?.lead,
  );
}
