// Paseo persists a session's --env on resume but has no per-session CLI flags.
// Its provider command also runs for probes and owner sessions, so require both
// the factory role and the marker set only at an unattended launch.
import {
  existsSync,
  readFileSync,
  renameSync,
  lstatSync,
  linkSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { withLock } from '../lock.ts';
import { realRunner } from '../runner.ts';
import { probePaseo } from '../runtime/paseo.ts';
import { callerSessionId } from '../runtime/runtime.ts';
import { isAbsolute, join } from 'node:path';
import {
  CLAUDE_QUESTION,
  CODEX_QUESTIONS_OFF,
  isObject,
} from '../runtime/standalone/adapter.ts';
import {
  safeProviderLine,
  resolvePaseoHome,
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
    return [
      safeProviderLine(
        'warning: cannot check question wrappers: ' + settings.unreadable,
      ),
    ];
  const { providers } = settings;
  const lines: string[] = [];
  for (const id of available) {
    const resolved = paseoProviderBase(providers, id);
    if (!resolved) continue;
    if ('unknown' in resolved) {
      lines.push(
        safeProviderLine(
          `warning: cannot check Paseo ${id} question wrapper: ${resolved.unknown}`,
        ),
      );
      continue;
    }
    const cli = resolved.base;
    if (cli !== 'claude' && cli !== 'codex') continue;
    const configured = resolved.command;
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
        const stat = lstatSync(path);
        if (
          !stat.isFile() ||
          !(stat.mode & 0o100) ||
          readFileSync(path, 'utf8') !== questionWrapper(cli)
        )
          issue = 'outdated';
      } catch {
        issue = 'unreadable';
      }
    }
    if (issue)
      lines.push(
        safeProviderLine(
          `warning: Paseo ${id} question wrapper ${issue}; check crewmill setup --paseo-questions`,
        ),
      );
  }
  return lines;
}

function configText(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular Paseo config.json');
  return readFileSync(path, 'utf8');
}

/** Publish the config last and restore existing wrappers if any rename fails. */
function applyWrappers(
  home: string,
  original: string | undefined,
  files: Map<string, string>,
) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  withLock(join(home, '.crewmill-questions.lock'), () => {
    const config = join(home, 'config.json');
    const stage = mkdtempSync(join(home, '.crewmill-questions-'));
    const undo: Array<() => void> = [];
    try {
      const check = () => {
        if (configText(config) !== original)
          throw new Error('Paseo config changed; run setup again');
      };
      check();
      for (const [name, contents] of files) {
        const next = join(stage, name);
        writeFileSync(next, contents, { flag: 'wx', mode: 0o600 });
        chmodSync(next, name === 'config.json' ? 0o600 : 0o755);
      }
      for (const name of files.keys()) {
        const path = join(home, name);
        const next = join(stage, name);
        if (name === 'config.json') {
          check();
          if (original === undefined) linkSync(next, path);
          else renameSync(next, path);
          return;
        }
        const existing = lstatSync(path, { throwIfNoEntry: false });
        if (existing && !existing.isFile())
          throw new Error('Expected a regular wrapper file');
        const backup = next + '.old';
        if (existing) linkSync(path, backup);
        renameSync(next, path);
        undo.push(() =>
          existing ? renameSync(backup, path) : rmSync(path, { force: true }),
        );
      }
    } catch (error) {
      for (const restore of undo.reverse()) restore();
      throw error;
    } finally {
      rmSync(stage, { force: true, recursive: true });
    }
  });
}

export async function installQuestionWrappers(
  home: string,
  confirm: (preview: string) => Promise<boolean>,
): Promise<void> {
  if (!isAbsolute(home)) throw new Error('Paseo home must be absolute');
  const path = join(home, 'config.json');
  const original = configText(path);
  let config: unknown;
  try {
    config = original === undefined ? {} : JSON.parse(original);
  } catch {
    throw new Error('Paseo config.json must contain valid JSON');
  }
  if (!isObject(config)) throw new Error('invalid Paseo configuration');
  const agents = config.agents === undefined ? {} : config.agents;
  if (!isObject(agents)) throw new Error('invalid Paseo agents');
  const providers = agents.providers === undefined ? {} : agents.providers;
  if (!isObject(providers)) throw new Error('invalid Paseo providers');
  const files = new Map<string, string>();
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
    const preview = `Write ${safeProviderLine(file)} and set agents.providers.${cli}.command in ${safeProviderLine(path)} to ${safeProviderLine(JSON.stringify(desired))}\n${questionWrapper(cli)}`;
    if (!(await confirm(preview))) continue;
    files.set('crewmill-' + cli, questionWrapper(cli));
    providers[cli] = { ...entry, command: desired };
  }
  if (!files.size) return;
  config.agents = { ...agents, providers };
  files.set('config.json', JSON.stringify(config, null, 2) + '\n');
  applyWrappers(home, original, files);
  console.log('Reload Paseo before starting new sessions.');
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
      resolvePaseoHome(probePaseo(realRunner).home, process.env, homedir()),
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
