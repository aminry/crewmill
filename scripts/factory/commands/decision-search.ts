import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['decision-search'],
  usage: [
    'crewmill decision-search <words...>  find the ten newest matching desk answers locally (owner or lead)',
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../lead-check.ts');
    const { readRoster } = await import('../product.ts');
    const { rosterPath } = await import('../seat-state.ts');
    const paths = await commandPaths(false);
    if (
      !leadOrOwner(process.env, () => readRoster(rosterPath(paths.root))?.lead)
    ) {
      process.stderr.write('Use the owner shell or current lead session\n');
      return 2;
    }
    const words = rest.join(' ').trim().toLowerCase();
    if (!words || rest.some((word) => word.startsWith('--'))) {
      process.stderr.write('Usage: crewmill decision-search <words...>\n');
      return 2;
    }
    const { searchDecisions } = await import('../decision-search.ts');
    const results = searchDecisions(paths, words.split(/\s+/));
    for (const result of results) {
      // Escape terminal controls, including C1 and bidirectional overrides.
      const line = JSON.stringify(result).replace(
        /[\u007f-\u009f\p{Cf}\u2028\u2029]/gu,
        (char) =>
          char
            .split('')
            .map(
              (unit) =>
                '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'),
            )
            .join(''),
      );
      process.stdout.write(line + '\n');
    }
    return 0;
  },
} satisfies Command;
