import { homedir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import type { Command } from '../command-registry.ts';

const USAGE =
  'usage: crewmill contract local [--project <id>] [--ref <factory ref>]\n';

/**
 * The words and the `--name <value>` (or `--name=<value>`) options, each
 * option at most once; null when one is unknown or has no value. The project
 * routing (project-select.ts) puts `--project` first.
 */
function parse(args: readonly string[], names: readonly string[]) {
  const words: string[] = [];
  const found: Record<string, string> = {};
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (!arg.startsWith('-')) {
      words.push(arg);
      continue;
    }
    const name = names.find(
      (one) => arg === `--${one}` || arg.startsWith(`--${one}=`),
    );
    if (!name || name in found) return null;
    const value = arg.includes('=')
      ? arg.slice(arg.indexOf('=') + 1)
      : args[++at];
    if (!value || value.startsWith('-')) return null;
    found[name] = value;
  }
  return { words, options: found };
}

export default {
  names: ['contract'],
  usage: [
    "crewmill contract local [--project <id>] [--ref <factory ref>]  run each other enabled project's contract suite, or one, against a factory commit (default: this checkout's HEAD) from fresh clones in the scratch root, printing a line per project with its log; posts nothing, and keeps a failed suite's clones",
  ],
  async run(rest) {
    const parsed = parse(rest, ['project', 'ref']);
    const given =
      parsed?.words.length === 1 && parsed.words[0] === 'local'
        ? parsed.options
        : null;
    if (!given) {
      process.stderr.write(USAGE);
      return 2;
    }
    const { FACTORY } = await import('../project.ts');
    const { contractBuildEnv } = await import('../contract-runs.ts');
    const { contractLocal } = await import('../contract-local.ts');
    const { installationTargets } = await import('../contract-targets.ts');
    const { realRunner } = await import('../runner.ts');
    const { gitEnvironment } = await import('../project-bootstrap.ts');
    const { defaultScratchRoot, ensureScratchRoot } =
      await import('../scratch.ts');
    const err = (line: string) => process.stderr.write(`${line}\n`);

    const top = realRunner('git', ['rev-parse', '--show-toplevel']);
    const checkout = top.stdout.trim();
    if (top.code || !checkout) {
      err('contract local: run it in a checkout of the factory');
      return 2;
    }
    const all = installationTargets(realRunner, FACTORY.repo);
    const targets = given.project
      ? all.filter(({ id }) => id === given.project)
      : all;
    if (given.project && !targets.length) {
      err(
        `contract local: ${given.project} is not another enabled project of this installation${all.length ? ` (those are ${all.map(({ id }) => id).join(', ')})` : ''}`,
      );
      return 2;
    }
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    const checked = ensureScratchRoot(scratch, {
      uid: process.getuid!(),
      home: homedir(),
      // The factory code that runs: the checkout under test may be a clone
      // in the scratch root, since nothing here deletes outside its run.
      repo: resolve(import.meta.dirname, '../../..'),
    });
    if ('refused' in checked) {
      err(`contract local: the scratch root is refused: ${checked.refused}`);
      return 1;
    }
    return contractLocal({
      run: realRunner,
      scratch: checked.root,
      checkout,
      ref: given.ref ?? 'HEAD',
      targets,
      out: (line) => process.stdout.write(`${line}\n`),
      err,
      buildEnv: (dir) => contractBuildEnv(dir, checked.root),
      gitEnv: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0' },
    });
  },
} satisfies Command;
