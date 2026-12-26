import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['capacity'],
  usage: [
    "crewmill capacity                 each provider account's usage limit (limited until when, or free) and the entry each role would start on now (changes nothing)",
    'crewmill capacity --collect',
    "crewmill capacity --clear <account>  the lead or owner: ignore the account's limit errors seen before now (after switching the account it signs in with)",
  ],
  async run(rest) {
    const { PROJECT, REPORT_ONLY_ROLES } = await import('../project.ts');
    const { installationProjectTeams } = await import('../project-command.ts');
    const { readRoster } = await import('../product.ts');
    const { recordedLimits } = await import('../limit-resume.ts');
    const { capacityLines } = await import('../router.ts');
    const { readProviders } = await import('../runtime-providers.ts');
    const {
      factorySessions,
      inactiveCapacityRoles,
      clearAccount,
      mergeAccounts,
      readAccounts,
      readCleared,
    } = await import('../capacity.ts');
    const { collectUsage, readUsage, readUsageHistory } =
      await import('../usage.ts');
    const { ensureRoot, sharedRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { readStoppedRoles, rosterPath } = await import('../seat-state.ts');
    const { ROUTES } = await import('../recycle.ts');
    const { sendToRole } = await import('../send.ts');
    const { reviewsEnabled } = await import('../review-request.ts');
    const { current } = await import('../state.ts');

    const paths = await commandPaths();
    if (rest.length === 1 && rest[0] === '--collect') {
      ensureRoot(paths);
      ensureRoot({ ...paths, root: sharedRoot(paths) });
      const out = (line: string) => process.stdout.write(`${line}\n`);
      collectUsage(
        sharedRoot(paths),
        realRunner,
        () => new Date(),
        (line) =>
          sendToRole(
            {
              run: realRunner,
              roster: readRoster(rosterPath(paths.root)),
              env: process.env,
              out,
            },
            'lead',
            line,
          ).code === 0,
        out,
        () => {
          // Inside the usage lock: as short a wait as the usage poll's.
          const teams = installationProjectTeams({
            team: PROJECT.team,
            standing: [...REPORT_ONLY_ROLES],
          });
          try {
            const listed = runtimeFor(realRunner, {
              root: sharedRoot(paths),
              env: process.env,
            }).list({ timeoutMs: 15_000 });
            return factorySessions(listed, teams);
          } catch {
            return null;
          }
        },
      );
      return 0;
    }
    if (rest.length === 2 && rest[0] === '--clear') {
      const { leadOrOwner } = await import('../lead-check.ts');
      const { readRoster } = await import('../product.ts');
      const { rosterPath } = await import('../seat-state.ts');
      if (
        !leadOrOwner(
          process.env,
          () => readRoster(rosterPath(paths.root))?.lead,
        )
      ) {
        process.stderr.write(
          'crewmill capacity --clear: Use the owner shell or current lead session\n',
        );
        return 1;
      }
      const { KNOWN_ACCOUNTS } = await import('../model-routes.ts');
      const account = rest[1]!;
      if (!(KNOWN_ACCOUNTS as readonly string[]).includes(account)) {
        process.stderr.write(
          `crewmill capacity --clear: not an account: ${account} (one of ${KNOWN_ACCOUNTS.join(', ')})\n`,
        );
        return 2;
      }
      ensureRoot({ ...paths, root: sharedRoot(paths) });
      const at = clearAccount(sharedRoot(paths), account, new Date());
      process.stdout.write(
        `${account}: limit errors seen before ${at} no longer limit it\n`,
      );
      return 0;
    }
    if (rest.length > 0) return 2;
    // Read-only view of the quota snapshot and Paseo's reported limit errors.
    const now = new Date();
    const accounts = mergeAccounts(
      readAccounts(sharedRoot(paths)),
      recordedLimits(process.env, now),
      now,
      readCleared(sharedRoot(paths)),
    );
    for (const line of capacityLines(
      ROUTES,
      accounts,
      now,
      readUsage(sharedRoot(paths), now),
      inactiveCapacityRoles(
        readStoppedRoles(paths.root),
        reviewsEnabled(paths),
      ),
      readUsageHistory(sharedRoot(paths), now),
      current(paths),
      readProviders(sharedRoot(paths), now),
    ))
      process.stdout.write(`${line}\n`);
    return 0;
  },
} satisfies Command;
