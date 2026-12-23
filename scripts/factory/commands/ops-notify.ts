import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['ops-notify'],
  usage: ['crewmill ops-notify <lead|platform> "<message>"'],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { sendToRole } = await import('../send.ts');

    await commandPaths();
    const [role, message] = rest;
    if (
      (role !== 'lead' && role !== 'platform') ||
      !message ||
      rest.length !== 2
    )
      return 2;
    return sendToRole(
      {
        run: realRunner,
        roster: readRoster(),
        env: process.env,
        out: () => undefined,
      },
      role,
      message,
    ).code;
  },
} satisfies Command;
