import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Command } from '../command-registry.ts';

export default {
  names: ['doctor'],
  usage: [
    'crewmill doctor --first-app <owner/repo> <passing-sha> <failing-sha>  register the first Review gates App in an owner terminal',
    'crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>  verify the existing Review gates App before setup',
    "crewmill doctor --auto             the watch job's repair pass: every 10 minutes, with watch.repairs (watchRepairs in config apply) dry it logs the lead-safe repairs it would make to repairs.log in the project home, and on it applies them, logs each one and tells the lead; off does nothing",
    "crewmill doctor [--fix] [--dry-run]  preview repairs with --dry-run, confirm each with --fix (owner-only repairs require an owner shell), or run every setup step's detect and verify, changing nothing: GitHub settings, launchd jobs, the product checkout, the registered owner passkey fingerprints from origin/main and the unverified owner resolves in events.jsonl, and an alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved",
  ],
  async run(rest) {
    // The watch job runs this every 2 minutes: the pass loads the doctor
    // only when it is due.
    if (rest.length === 1 && rest[0] === '--auto') {
      const { realAutoRepairPass } = await import('../auto-repairs.ts');
      return realAutoRepairPass();
    }
    if (rest[0] === '--first-app') {
      if (
        rest.length !== 4 ||
        !(await ownerTerminal(
          process.env,
          process.stdin.isTTY,
          process.stdout.isTTY,
        ))
      ) {
        console.error(
          'Run crewmill doctor --first-app <owner/repo> <passing-sha> <failing-sha> from an owner terminal.',
        );
        return 2;
      }
      const { createInterface } = await import('node:readline/promises');
      const { firstApp } = await import('../setup/first-app.ts');
      const { realRunner } = await import('../runner.ts');
      const terminal = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const cancel = new AbortController();
      const interrupt = () => cancel.abort();
      terminal.on('SIGINT', interrupt);
      process.on('SIGINT', interrupt);
      try {
        const env = {
          ...process.env,
          GH_HOST: 'github.com',
          GH_DEBUG: '',
          GH_PROMPT_DISABLED: '1',
        };
        return await firstApp(
          (cmd, args, options) => realRunner(cmd, args, { ...options, env }),
          rest.slice(1),
          (prompt) => terminal.question(prompt, { signal: cancel.signal }),
          console.log,
          undefined,
          publisherCheckpoint,
          cancel.signal,
        );
      } finally {
        process.off('SIGINT', interrupt);
        terminal.close();
      }
    }
    if (rest[0] === '--publisher') {
      const { publisherDoctor } = await import('../setup/publisher.ts');
      const { realRunner } = await import('../runner.ts');
      return publisherDoctor(realRunner, rest.slice(1), console.log);
    }
    if (rest[0] === '--repository-boundary') {
      const { readRoster } = await import('../product.ts');
      const { commandPaths } = await import('../command-registry.ts');
      const { boundaryCommand } = await import('../repository-boundary.ts');
      const { realRunner } = await import('../runner.ts');
      return boundaryCommand(
        await commandPaths(),
        realRunner,
        rest.slice(1),
        process.env,
        () => readRoster()?.lead,
        (line) => console.log(line),
      );
    }
    const { doctorCommand } = await import('../setup/cli.ts');
    return doctorCommand(rest);
  },
} satisfies Command;

export async function ownerTerminal(
  env: NodeJS.ProcessEnv,
  input: boolean,
  output: boolean,
) {
  const { callerSessionId } = await import('../runtime/runtime.ts');
  return Boolean(
    input && output && !callerSessionId(env) && !env.FACTORY_AGENT_ROLE,
  );
}

export function publisherCheckpoint(
  id: number,
  stage: string,
  home = homedir(),
) {
  const folder = join(home, '.local', 'state', 'crewmill', 'publisher');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, id + '.' + stage), stage, {
    flag: 'wx',
    mode: 0o600,
  });
}
