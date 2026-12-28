import type { FactoryState } from '../fold.ts';
import { join } from 'node:path';
import process from 'node:process';
import type { PaseoAgent } from '../roster.ts';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['pr-check-notices'],
  usage: ['crewmill pr-check-notices'],
  async run(rest) {
    const { PROJECT } = await import('../project.ts');
    const { readRoster } = await import('../product.ts');
    const { prCheckNotices } = await import('../pr-check-notices.ts');
    const { contractHome, readContracts } =
      await import('../contract-notices.ts');
    const { budgetRulings } = await import('../budget-rulings.ts');
    const { tellLiveBuilder } = await import('../mergify-landed.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot, sharedRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { readStoppedRoles } = await import('../seat-state.ts');
    const { taskOf } = await import('../task-runner.ts');
    const { BUILDER_ROLES, ROLE_LABEL, sendBehavior, sendToRole } =
      await import('../send.ts');
    const { readReviews } = await import('../review-request.ts');
    const { current } = await import('../state.ts');

    const paths = await commandPaths();
    if (rest.length > 0) return 2;
    ensureRoot(paths);
    const ok = withLock(join(paths.root, 'pr-check-notices.lock'), () => {
      const roster = readRoster();
      const stopped = readStoppedRoles(paths.root);
      const owners = new Set(
        [...BUILDER_ROLES].flatMap((role) => {
          const id = roster?.[role];
          const label = ROLE_LABEL[role];
          return id && label && !stopped.has(label) ? [id] : [];
        }),
      );
      const sleepers = new Map<string, { role: string; issue: string }>();
      const wakeIssue = (
        state: FactoryState,
        role: string,
        agent: Pick<PaseoAgent, 'id' | 'labels'>,
        now: Date,
      ) => {
        const { issue, claimed } = taskOf(state, role, agent, now);
        const linked = state.subjects[`issue:${issue}`];
        return claimed &&
          linked?.state === 'open' &&
          !linked.fields.desk_handoff
          ? issue
          : null;
      };
      const runtime = runtimeFor(realRunner, {
        root: sharedRoot(paths),
        env: process.env,
      });
      let state: FactoryState | undefined;
      let unreadable = false;
      try {
        const agents = runtime.list() as PaseoAgent[];
        const now = new Date();
        for (const agent of agents) {
          if (agent.status !== 'closed' || !owners.has(agent.id)) continue;
          const key = [...BUILDER_ROLES].find(
            (role) => roster?.[role] === agent.id,
          );
          const role = key && ROLE_LABEL[key];
          if (
            !role ||
            agent.labels?.role !== role ||
            agent.labels.team !== PROJECT.team
          )
            continue;
          state ??= current(paths);
          const issue = wakeIssue(state, role, agent, now);
          if (issue) sleepers.set(agent.id, { role, issue });
        }
      } catch {
        sleepers.clear();
        // Keep the existing live-owner check notices when sleep state is unreadable.
      }
      const noticed = prCheckNotices({
        paths,
        run: realRunner,
        contracts: readContracts(contractHome(paths)),
        stateFile: join(paths.root, 'pr-check-notices.json'),
        owners,
        sleepers,
        reviews: () => readReviews(paths),
        collected: (number) => {
          if (unreadable) return undefined;
          try {
            state ??= current(paths);
            if (state.collectors.github?.ok === false) return undefined;
            return state.subjects[`pr:${number}`];
          } catch {
            unreadable = true;
            return undefined;
          }
        },
        notify: (owner, message, reload) => {
          const freshRoster = readRoster();
          const role = [...BUILDER_ROLES].find(
            (key) => freshRoster?.[key] === owner,
          );
          const label = role && ROLE_LABEL[role];
          if (!label || readStoppedRoles(paths.root).has(label))
            return 'absent';
          const sleeper = sleepers.get(owner);
          const canReload =
            reload &&
            sleeper?.role === label &&
            wakeIssue(current(paths), label, { id: owner }, new Date()) ===
              sleeper.issue;
          return tellLiveBuilder(
            realRunner,
            freshRoster,
            owner,
            message,
            sendBehavior(process.env),
            { reloadUnarchived: canReload, runtime },
          );
        },
        notifyLead: (message) =>
          sendToRole(
            {
              run: realRunner,
              runtime,
              roster: readRoster(),
              env: process.env,
              out: (line) => process.stdout.write(`${line}\n`),
            },
            'lead',
            message,
          ).code === 0,
        out: (line) => process.stdout.write(`${line}\n`),
      });
      // Then the budget rulings of the heads it found green (issue 505, item 4).
      let ruled: boolean;
      try {
        ruled = budgetRulings({
          run: realRunner,
          deliveries: join(paths.root, 'pr-check-notices.json'),
          stateFile: join(paths.root, 'budget-rulings.json'),
          now: new Date(),
          out: (line) => process.stdout.write(`${line}\n`),
        });
      } catch {
        ruled = false;
        process.stdout.write('budget-rulings: the pass failed\n');
      }
      return noticed && ruled;
    });
    return ok ? 0 : 1;
  },
} satisfies Command;
