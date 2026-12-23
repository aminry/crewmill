import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['ack'],
  usage: [
    'crewmill ack hw-battery host:<name> --until <utc> "<note>" | list | clear hw-battery host:<name>  (acknowledge a standing battery fault, with expiry)',
    'crewmill ack <kind> --until <utc> "<note>" | clear <kind>  (acknowledge a kind of the lead\'s alerts for at most 7 days: its lines are recorded, not sent)',
  ],
  async run(rest) {
    const { opsHookFailure } = await import('../ops-hook.ts');
    const { hardwareCommand, hardwareHook } =
      await import('../hardware-hook.ts');
    const { ackCommand } = await import('../watch-acks.ts');

    const paths = await commandPaths();
    // A kind of the lead's alerts is acknowledged here; the battery by host
    // in the hardware hook, whose list follows this one.
    const own = ackCommand(paths, new Date(), rest);
    if (own && rest[0] !== 'list') {
      (own.code === 0 ? process.stdout : process.stderr).write(own.out);
      return own.code;
    }
    if (own) {
      process.stdout.write(own.out);
      if (!hardwareHook) return 0;
    }
    const result = hardwareCommand(paths.root, new Date(), ['ack', ...rest]);
    if (result.code === 0) process.stdout.write(result.stdout);
    else
      process.stderr.write(
        result.stdout ||
          `${opsHookFailure('Hardware acknowledgement hook failed', result.refusal)}\n`,
      );
    return result.code;
  },
} satisfies Command;
