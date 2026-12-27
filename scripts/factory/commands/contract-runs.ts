import { releaseDescriptor } from '../release-lock.ts';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['contract-runs'],
  usage: [
    "crewmill contract-runs [--write] [--lane queue|pulls]  run each other project's contract suite on the factory's merge-queue drafts, pull requests and base branch, and post a pass or fail status per project (runs only with --write and contract-runs.on in the factory home; contract-runs/tick.sh passes --write, which starts a pulls pass apart when one is due and runs the queue lane)",
  ],
  async run(rest) {
    const write = rest.includes('--write');
    const at = rest.indexOf('--lane');
    const named = at >= 0 ? rest[at + 1] : undefined;
    const known = rest.filter(
      (arg, index) =>
        arg === '--write' || (at >= 0 && (index === at || index === at + 1)),
    );
    if (
      known.length !== rest.length ||
      (at >= 0 && named !== 'queue' && named !== 'pulls')
    ) {
      process.stderr.write(
        'usage: crewmill contract-runs [--write] [--lane queue|pulls]\n',
      );
      return 2;
    }
    const lane = named as 'queue' | 'pulls' | undefined;
    const { FACTORY, PRODUCT } = await import('../project.ts');
    const {
      CONTRACT_RUNS_SWITCH,
      contractBuildEnv,
      contractRuns,
      contractTick,
      lockedPass,
    } = await import('../contract-runs.ts');
    const { spawn } = await import('node:child_process');
    const { existsSync, openSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { contractTargets } = await import('../contract-targets.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { readRoster } = await import('../product.ts');
    const { sendToRole } = await import('../send.ts');
    const { defaultScratchRoot, ensureScratchRoot } =
      await import('../scratch.ts');
    const { current } = await import('../state.ts');
    const { approvedAt } = await import('../workflow-refresh.ts');

    const paths = await commandPaths(false);
    // Only the factory's own project runs the factory's contract checks.
    if (PRODUCT.repo.toLowerCase() !== FACTORY.repo.toLowerCase()) return 0;
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    const checked = ensureScratchRoot(scratch, {
      uid: process.getuid!(),
      home: homedir(),
      repo: resolve(import.meta.dirname, '../../..'),
    });
    if ('refused' in checked) {
      process.stderr.write(
        `contract-runs: the scratch root is refused: ${checked.refused}\n`,
      );
      return 1;
    }
    // The factory's own checkout fetches with the installation's login.
    const origin = realRunner('git', [
      '-C',
      process.env.FACTORY_PRODUCT_DIR ?? '.',
      'remote',
      'get-url',
      'origin',
    ]).stdout.trim();
    const url = origin || `https://github.com/${FACTORY.repo}.git`;
    const out = (line: string) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    // The collector's state, read once a pass: an approved, ready pull
    // request runs before those awaiting review. Unreadable, it approves
    // none, which only orders the ready ones by their wait.
    let collected: ReturnType<typeof current> | null | undefined;
    const approved = (number: number, head: string) => {
      if (collected === undefined)
        try {
          collected = current(paths);
        } catch (error) {
          collected = null;
          out(
            `contract-runs: cannot read the collector's state, so no pull request runs as approved: ${(error as Error).message}`,
          );
        }
      return collected !== null && approvedAt(collected, number, head);
    };
    const { installationRoot } = await import('../projects.ts');
    const invoke = (pass: 'queue' | 'pulls') =>
      contractRuns({
        run: realRunner,
        root: paths.root,
        installation: installationRoot(),
        scratch,
        repo: FACTORY.repo,
        base: FACTORY.base,
        url,
        targets: contractTargets(realRunner, FACTORY.repo),
        write,
        lane: pass,
        approved,
        now: () => new Date(),
        out,
        buildEnv: (dir) => contractBuildEnv(dir, scratch),
        notifyLead: (message) => {
          const sent = sendToRole(
            {
              run: realRunner,
              roster: readRoster(),
              env: process.env,
              out: () => undefined,
            },
            'lead',
            message,
          );
          if (sent.code !== 0)
            out(
              `contract-runs: sending to the lead failed: ${sent.error ?? `exit ${sent.code}`}`,
            );
          return sent.code === 0;
        },
      });
    if (!write) {
      // Dry: say what each lane would run.
      if (lane) return invoke(lane) ? 0 : 1;
      return invoke('queue') && invoke('pulls') ? 0 : 1;
    }
    ensureRoot(paths);
    // A lane already running ends this one at once.
    const locked = (pass: 'queue' | 'pulls') =>
      lockedPass(paths.root, () => invoke(pass), out, { timeoutMs: 1 }, pass);
    if (lane) return locked(lane) ? 0 : 1;
    const startPulls = () => {
      try {
        const log = openSync(join(paths.root, 'contract-runs.log'), 'a');
        const child = spawn(
          process.execPath,
          [
            ...process.execArgv,
            resolve(import.meta.dirname, '../factory.ts'),
            'contract-runs',
            '--write',
            '--lane',
            'pulls',
          ],
          // Its own process group: launchd's end of this tick leaves it running.
          {
            detached: true,
            stdio: ['ignore', log, log, releaseDescriptor ?? 'ignore'],
            env:
              releaseDescriptor === undefined
                ? process.env
                : { ...process.env, FACTORY_RELEASE_FD: '3' },
          },
        );
        child.unref();
        return true;
      } catch {
        return false;
      }
    };
    return contractTick({
      root: paths.root,
      now: new Date(),
      writes: existsSync(join(paths.root, CONTRACT_RUNS_SWITCH)),
      startPulls,
      queuePass: () => locked('queue'),
      out,
    })
      ? 0
      : 1;
  },
} satisfies Command;
