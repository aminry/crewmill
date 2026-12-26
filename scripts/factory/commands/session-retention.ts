import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['session-retention'],
  job: true,
  usage: [
    "crewmill session-retention        delete this project's archived sessions older than sessions.retentionDays that nothing names, a batch per pass (session-retention.ts; FACTORY_SESSION_RETENTION=off|dry|on, off by default)",
  ],
  async run(rest) {
    if (rest.length) {
      process.stderr.write('usage: crewmill session-retention\n');
      return 2;
    }
    const { SESSION_RETENTION_MODES, SESSION_RETENTION_OFF, sessionRetention } =
      await import('../session-retention.ts');
    const mode = process.env.FACTORY_SESSION_RETENTION ?? 'off';
    if (!(SESSION_RETENTION_MODES as readonly string[]).includes(mode)) {
      process.stderr.write(
        'factory: FACTORY_SESSION_RETENTION is off, dry or on\n',
      );
      return 2;
    }
    if (mode === 'off') return 0;
    const paths = await commandPaths();
    const out = (line: string) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    if (existsSync(join(paths.root, SESSION_RETENTION_OFF))) {
      out(
        `session-retention: ${SESSION_RETENTION_OFF} is in the factory home; skipped`,
      );
      return 0;
    }
    const { FACTORY, PROJECT, PROJECT_CONFIG } = await import('../project.ts');
    const { openPullsRest } = await import('../collectors/github.ts');
    const { sessionRetentionDays } = await import('../project-operations.ts');
    const { readRoster } = await import('../product.ts');
    const { LockBusyError, withLock } = await import('../lock.ts');
    const { sharedRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { installationRoot, projectHome, readRegistry } =
      await import('../projects.ts');
    const { callerSessionId } = await import('../runtime/index.ts');

    // Deleting runs from the job or the owner's shell, outside any session, or
    // from the current lead's session; a dry pass only reads.
    const caller = callerSessionId(process.env);
    if (
      mode === 'on' &&
      (caller || process.env.FACTORY_AGENT_ROLE) &&
      !(
        caller &&
        process.env.FACTORY_AGENT_ROLE === 'lead' &&
        caller === readRoster()?.lead
      )
    ) {
      process.stderr.write(
        'factory: session-retention on runs from its job, the owner shell or the current lead session; use dry to see what it would delete\n',
      );
      return 2;
    }

    // Every project of the installation may name this project's sessions (a
    // seat's pull request or claim in another project's repository).
    const homes = [resolve(paths.root)];
    const installation = installationRoot(process.env);
    let registry;
    try {
      registry = readRegistry(installation);
    } catch (error) {
      out(
        `session-retention ${mode}: stopped, the project registry could not be read (${error instanceof Error ? error.message : String(error)}); nothing deleted`,
      );
      return 1;
    }
    for (const entry of registry?.projects ?? []) {
      const home = projectHome(installation, entry);
      if (!homes.includes(home)) homes.push(home);
    }
    try {
      const result = withLock(
        join(paths.root, 'session-retention.lock'),
        () =>
          sessionRetention({
            mode: mode as 'dry' | 'on',
            runtime: runtimeFor(realRunner, { root: sharedRoot(paths) }),
            team: PROJECT.team,
            days: sessionRetentionDays(PROJECT_CONFIG),
            homes,
            // One read of the factory repository's open pull requests a pass:
            // no project home holds their owners where that repository is no
            // project of the installation (issue 291).
            factoryPulls: () => openPullsRest(realRunner, FACTORY.repo),
            roster: () => readRoster(),
            now: () => new Date(),
            out,
          }),
        { timeoutMs: 1_000 },
      );
      return result.refused || result.failed ? 1 : 0;
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      out('session-retention: another pass is running; skipped');
      return 0;
    }
  },
} satisfies Command;
