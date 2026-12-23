import process from 'node:process';
import { commandPaths } from './command-registry.ts';

export async function runQueueCommand(
  rest: string[],
  verb: 'queue' | 'requeue',
) {
  const { queueCommand } = await import('./queue-command.ts');
  const { projectQueueGate } = await import('./queue-gate.ts');
  const { realRunner } = await import('./runner.ts');

  const paths = await commandPaths(false);
  const out = (line: string) => process.stdout.write(`${line}\n`);
  return queueCommand(verb, rest, {
    paths,
    run: realRunner,
    out,
    err: (line) => process.stderr.write(`${line}\n`),
    gate: projectQueueGate(paths, out),
  });
}
