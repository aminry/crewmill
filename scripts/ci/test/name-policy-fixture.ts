// A project-name policy for tests, naming only placeholder projects, so no test
// spells a real project's name. Each kind has one name.
import {
  compileNamePolicy,
  nameEntry,
  type NameKind,
  type NamePolicy,
  type NamePolicyFile,
} from '../project-names.ts';

export const TEST_SALT = '0123456789abcdef0123456789abcdef';

/** A placeholder project's full name, matched anywhere (`text`). */
export const NAME = 'Widget Works';
/** Its short name, matched in this case as a word of its own (`abbr`). */
export const SHORT = 'WW';
/** A placeholder name matched as a whole word (`word`). */
export const WORD = 'zorkle';
/** A placeholder name matched before `-` or `_` (`prefix`). */
export const PREFIX = 'ww';

export const TEST_NAMES: [NameKind, string][] = [
  ['text', NAME],
  ['abbr', SHORT],
  ['word', WORD],
  ['prefix', PREFIX],
];

export function testPolicyFile(
  names: [NameKind, string][] = TEST_NAMES,
): NamePolicyFile {
  return {
    salt: TEST_SALT,
    names: names.map(([kind, name]) => nameEntry(TEST_SALT, kind, name)),
    retiredNames: { flags: 'i', parts: ['soft', 'ware[ _-]?factory'] },
  };
}

export const TEST_POLICY: NamePolicy = compileNamePolicy(testPolicyFile());
