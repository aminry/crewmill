// The task block check for CI: `node scripts/factory/goal/check-plan.ts
// [--roles a,b] [--if-present] <plan.md>...` prints each error as
// `<file>:<line>: <message>` (and as a GitHub annotation inside Actions) and
// exits 1 when any plan fails. `--if-present` passes a plan with no
// crewmill-tasks block, for a directory of plans written before goal mode.
// The installation's `crewmill goal check` runs the same checks and adds the
// project's roles and the estimated cost.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { isEntryPoint } from '../entry-point.ts';
import { checkPlan, TASK_FENCE } from './plan.ts';

export function checkPlanFiles(
  args: readonly string[],
  out: (line: string) => void,
  annotate: boolean,
): number {
  let roles: string[] | undefined;
  let ifPresent = false;
  const files: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--if-present') ifPresent = true;
    else if (arg === '--roles' && args[at + 1] !== undefined)
      roles = args[++at]!.split(',').filter(Boolean);
    else if (arg.startsWith('-')) {
      out(`check-plan: unknown option ${arg}`);
      return 2;
    } else files.push(arg);
  }
  if (!files.length) {
    out(
      'usage: check-plan.ts [--roles <role,...>] [--if-present] <plan.md>...',
    );
    return 2;
  }
  let failed = 0;
  let skipped = 0;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      out(`${file}: cannot be read: ${(error as Error).message}`);
      failed += 1;
      continue;
    }
    const result = checkPlan(text, roles ? { roles } : {});
    // An oversized plan was not read, so it may hold a block: it fails.
    if (!result.block && !result.oversized && ifPresent) {
      skipped += 1;
      continue;
    }
    if (!result.errors.length) {
      out(`${file}: ${result.tasks.length} tasks, valid`);
      continue;
    }
    failed += 1;
    for (const error of result.errors) {
      out(`${file}:${error.line}: ${error.message}`);
      if (annotate)
        out(
          `::error file=${file},line=${error.line}::${error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`,
        );
    }
  }
  if (skipped)
    out(
      `${skipped} plan${skipped === 1 ? '' : 's'} with no ${TASK_FENCE} block skipped`,
    );
  return failed ? 1 : 0;
}

if (isEntryPoint(import.meta.url))
  process.exitCode = checkPlanFiles(
    process.argv.slice(2),
    (line) => process.stdout.write(`${line}\n`),
    process.env.GITHUB_ACTIONS === 'true',
  );
