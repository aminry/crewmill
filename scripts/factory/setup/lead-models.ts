import { homedir } from 'node:os';
import type { Runner } from '../runner.ts';
import type { RuntimeKind } from '../runtime/runtime.ts';
import { probeRuntimes, standaloneRuns } from './probes.ts';
import { MODEL_ENTRIES } from '../model-routes.ts';

export function liveModels(
  kind: RuntimeKind,
  run: Runner,
  env: NodeJS.ProcessEnv,
  home = env.HOME ?? homedir(),
  withoutCatalog: string[] = [],
) {
  const probe = probeRuntimes(run, env, home);
  const providers =
    kind === 'paseo'
      ? probe.paseo.providers
      : probe.clis.flatMap((cli) =>
          standaloneRuns(cli) && cli.provider ? [cli.provider] : [],
        );
  const entries = new Set<string>();
  for (const provider of new Set(providers)) {
    const template = Object.values(MODEL_ENTRIES).find(
      (entry) => entry.provider === provider,
    );
    if (!template && provider !== 'gemini') continue;
    if (
      kind === 'standalone' &&
      (provider === 'claude' || provider === 'gemini')
    ) {
      withoutCatalog.push(provider);
      continue;
    }
    try {
      const [command, ...args] =
        kind === 'paseo'
          ? ['paseo', 'provider', 'models', provider, '--json']
          : provider === 'codex'
            ? ['codex', 'debug', 'models']
            : provider === 'antigravity'
              ? ['agy', 'models']
              : [];
      const result = run(command!, args, { timeoutMs: 15000 });
      if (result.code !== 0) continue;
      const raw =
        command === 'agy'
          ? result.stdout
              .split('\n')
              .filter((line) => line.includes('\t'))
              .map((line) => line.split('\t')[0])
          : JSON.parse(result.stdout);
      const rows = Array.isArray(raw) ? raw : raw?.models;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const model =
          typeof row === 'string' ? row : (row?.id ?? row?.slug ?? row?.name);
        if (
          typeof model === 'string' &&
          /^[a-zA-Z0-9][\w./:+-]*$/.test(model) &&
          row?.visibility !== 'hide'
        )
          entries.add(provider + '/' + model);
      }
    } catch {
      // A provider with no readable catalog cannot confirm a model.
    }
  }
  return entries;
}

export function liveEntry(id: string) {
  const provider = id.split('/')[0]!;
  const template = Object.values(MODEL_ENTRIES).find(
    (entry) => entry.provider === provider,
  );
  return {
    provider,
    model: id.slice(provider.length + 1),
    thinking: 'high',
    mode: template?.mode ?? 'default',
  };
}
