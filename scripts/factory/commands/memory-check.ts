import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['memory-check'],
  usage: [
    'crewmill memory-check [dir]       report memory files that break the role-prefix rule (changes nothing)',
  ],
  async run(rest) {
    const { defaultMemoryDir, memoryFindings, readMemory } =
      await import('../memory.ts');

    await commandPaths();
    const findings = memoryFindings(readMemory(rest[0] ?? defaultMemoryDir()));
    for (const finding of findings) process.stdout.write(`${finding}\n`);
    process.stdout.write(
      `memory-check: ${findings.length} finding${findings.length === 1 ? '' : 's'} (report only)\n`,
    );
    return 0;
  },
} satisfies Command;
