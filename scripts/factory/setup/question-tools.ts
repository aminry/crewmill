// Paseo persists a session's --env on resume but has no per-session CLI flags.
// Its provider command also runs for probes and owner sessions, so require both
// the factory role and the marker set only at an unattended launch.
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { callerSessionId } from '../runtime/runtime.ts';
import { isAbsolute, join } from 'node:path';
import {
  CLAUDE_QUESTION,
  CODEX_QUESTIONS_OFF,
  isObject,
} from '../runtime/standalone/adapter.ts';
import {
  paseoProviderBase,
  paseoProviderSettings,
} from './user-mcp-servers.ts';

const flags = {
  claude: `--disallowed-tools ${CLAUDE_QUESTION}`,
  codex: `-c ${CODEX_QUESTIONS_OFF}`,
};
type Cli = keyof typeof flags;

export function questionWrapper(cli: Cli): string {
  return `#!/bin/sh
# Crewmill unattended sessions. Paseo calls this for owner sessions too.
if [ "$CREWMILL_UNATTENDED" = 1 ] && [ -n "$FACTORY_AGENT_ROLE" ] && [ "$FACTORY_AGENT_ROLE" != lead ]; then
  unset CREWMILL_UNATTENDED
  set -- ${flags[cli]} "$@"
fi
exec ${cli} "$@"
`;
}

const wrapperPath = (home: string, cli: Cli) => join(home, 'crewmill-' + cli);
const command = (home: string, cli: Cli) => ({
  mode: 'replace',
  argv: [wrapperPath(home, cli)],
});

export function wrapperWarnings(home: string, available: string[]): string[] {
  const settings = paseoProviderSettings(home);
  if ('unreadable' in settings)
    return ['warning: cannot check question wrappers: ' + settings.unreadable];
  const { providers } = settings;
  const lines: string[] = [];
  for (const id of available) {
    const resolved = paseoProviderBase(providers, id);
    if (!resolved || !('base' in resolved)) continue;
    const cli = resolved.base;
    if (cli !== 'claude' && cli !== 'codex') continue;
    const entry = providers[id];
    const configured = isObject(entry) ? entry.command : undefined;
    const path = wrapperPath(home, cli);
    let issue;
    if (
      configured !== undefined &&
      (!isObject(configured) ||
        configured.mode !== 'replace' ||
        !Array.isArray(configured.argv) ||
        configured.argv.length !== 1 ||
        configured.argv[0] !== path)
    )
      issue = 'bypassed';
    else if (!configured || !existsSync(path)) issue = 'missing';
    else {
      try {
        if (
          !(statSync(path).mode & 0o111) ||
          readFileSync(path, 'utf8') !== questionWrapper(cli)
        )
          issue = 'outdated';
      } catch {
        issue = 'unreadable';
      }
    }
    if (issue)
      lines.push(
        `warning: Paseo ${id} question wrapper ${issue}; check crewmill setup --paseo-questions`,
      );
  }
  return lines;
}

export async function installQuestionWrappers(
  home: string,
  confirm: (preview: string) => Promise<boolean>,
): Promise<void> {
  if (!isAbsolute(home)) throw new Error('Paseo home must be absolute');
  const path = join(home, 'config.json');
  const original = readFileSync(path, 'utf8');
  let config: unknown;
  try {
    config = JSON.parse(original);
  } catch {
    throw new Error('Paseo config.json must contain valid JSON');
  }
  if (!isObject(config)) throw new Error('invalid Paseo configuration');
  const agents = config.agents === undefined ? {} : config.agents;
  if (!isObject(agents)) throw new Error('invalid Paseo agents');
  const providers = agents.providers === undefined ? {} : agents.providers;
  if (!isObject(providers)) throw new Error('invalid Paseo providers');
  let changed = false;
  for (const cli of ['claude', 'codex'] as const) {
    const entry = providers[cli] === undefined ? {} : providers[cli];
    const desired = command(home, cli);
    if (
      !isObject(entry) ||
      (entry.command !== undefined &&
        JSON.stringify(entry.command) !== JSON.stringify(desired))
    ) {
      console.log(`Leaving the custom ${cli} provider command alone.`);
      continue;
    }
    const file = wrapperPath(home, cli);
    const preview = `Write ${file} and set agents.providers.${cli}.command in ${path} to ${JSON.stringify(desired)}\n${questionWrapper(cli)}`;
    if (!(await confirm(preview))) continue;
    if (readFileSync(path, 'utf8') !== original)
      throw new Error('Paseo config changed; run setup again');
    const temp = file + '.' + process.pid;
    writeFileSync(temp, questionWrapper(cli), { flag: 'wx', mode: 0o755 });
    renameSync(temp, file);
    providers[cli] = { ...entry, command: desired };
    changed = true;
  }
  if (readFileSync(path, 'utf8') !== original)
    throw new Error('Paseo config changed; run setup again');
  if (changed) {
    config.agents = { ...agents, providers };
    const temp = path + '.' + process.pid;
    writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temp, path);
    console.log('Reload Paseo before starting new sessions.');
  }
}

/** Only a person in an owner terminal can opt in, separately for each CLI. */
export async function setupQuestions(): Promise<number> {
  if (
    !process.stdin.isTTY ||
    callerSessionId(process.env) ||
    process.env.FACTORY_AGENT_ROLE
  ) {
    console.error('Run setup --paseo-questions in an owner terminal.');
    return 2;
  }
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    await installQuestionWrappers(
      process.env.PASEO_HOME || join(homedir(), '.paseo'),
      async (preview) => {
        console.log(preview);
        return (await terminal.question('Apply this change? [y/N] ')) === 'y';
      },
    );
    return 0;
  } finally {
    terminal.close();
  }
}
