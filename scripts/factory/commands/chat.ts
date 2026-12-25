import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['chat'],
  usage: [
    "crewmill chat [<role>] [--history <n>]  talk to a role's standalone session (the lead by default): each line is sent, its turns show as they stream",
  ],
  async run(rest) {
    const { runChat } = await import('../chat.ts');
    const { realRunner } = await import('../runner.ts');
    let history = 20;
    const words = [...rest];
    const at = words.indexOf('--history');
    if (at >= 0) {
      const value = Number(words[at + 1]);
      if (!Number.isInteger(value) || value < 0) {
        process.stderr.write('usage: crewmill chat [<role>] [--history <n>]\n');
        return 2;
      }
      history = value;
      words.splice(at, 2);
    }
    if (words.length > 1 || words.some((word) => word.startsWith('-'))) {
      process.stderr.write('usage: crewmill chat [<role>] [--history <n>]\n');
      return 2;
    }
    const paths = await commandPaths();
    // Ctrl-C leaves as Ctrl-D does: nothing is in flight on this side.
    process.on('SIGINT', () => process.exit(0));
    return runChat({
      role: words[0] ?? 'lead',
      history,
      paths,
      env: process.env,
      run: realRunner,
      input: process.stdin,
      write: (text) => process.stdout.write(text),
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
  },
} satisfies Command;
