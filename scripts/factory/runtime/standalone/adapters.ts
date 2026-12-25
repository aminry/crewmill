// The provider CLIs the standalone runtime runs, by the provider their
// reviewed entries name (model-routes.ts), and the providers it has no
// adapter for yet.
import type { ProviderAdapter } from './adapter.ts';
import { antigravityAdapter } from './antigravity.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';

export const STANDALONE_ADAPTERS: Readonly<Record<string, ProviderAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

/**
 * Providers a user may run that this runtime has no adapter for: the Gemini
 * CLI (`gemini`) is not Antigravity, which the factory's Gemini entries run on.
 */
export const NO_ADAPTER_YET = ['gemini'];
