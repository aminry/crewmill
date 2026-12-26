import { homedir } from 'node:os';
import type { Runner } from '../runner.ts';
import type { RuntimeKind } from '../runtime/runtime.ts';
import { probePaseo, paseoCatalog, OPTION_ID } from '../runtime/paseo.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';
import { MODEL } from '../runtime/standalone/adapter.ts';
import { PROVIDER_CLIS, probeProviderCli, standaloneRuns } from './probes.ts';
import { MODEL_ENTRIES, KNOWN_ACCOUNTS, accountOf } from '../model-routes.ts';

export function liveModels(
  kind: RuntimeKind,
  run: Runner,
  env: NodeJS.ProcessEnv,
  home = env.HOME ?? homedir(),
  withoutCatalog: string[] = [],
) {
  const providers =
    kind === 'paseo'
      ? probePaseo(run).providers
      : PROVIDER_CLIS.map((cli) =>
          probeProviderCli(cli, run, env, home),
        ).flatMap((cli) =>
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
      let rows;
      if (kind === 'paseo') rows = paseoCatalog(run, provider);
      else if (provider === 'codex') {
        const result = run('codex', ['debug', 'models'], { timeoutMs: 15000 });
        if (result.code !== 0) continue;
        rows = JSON.parse(result.stdout)?.models;
      } else if (provider === 'antigravity') {
        const result = run('agy', ['models'], { timeoutMs: 15000 });
        if (result.code !== 0) continue;
        rows = result.stdout
          .split('\n')
          .filter((line) => line.includes('\t'))
          .map((line) => line.split('\t')[0]);
      }
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const model =
          typeof row === 'string' ? row : (row?.id ?? row?.slug ?? row?.name);
        if (
          typeof model === 'string' &&
          (kind === 'paseo' ? OPTION_ID : MODEL).test(model) &&
          KNOWN_ACCOUNTS.includes(accountOf(provider, model)) &&
          row?.visibility !== 'hide' &&
          (kind === 'paseo' ||
            STANDALONE_ADAPTERS[provider]?.entryRefusal(
              liveEntry(provider + '/' + model),
            ) === null)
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
