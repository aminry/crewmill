// The provider CLIs the standalone runtime runs, by provider: the runtime,
// the supervisor and the job installers (`project-cli.ts runtime-tools`) all
// read this one list. Claude Code is the first adapter (claude.ts).
import { claudeAdapter, type ProviderAdapter } from './claude.ts';

export const STANDALONE_ADAPTERS: Readonly<Record<string, ProviderAdapter>> = {
  claude: claudeAdapter,
};
