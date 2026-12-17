import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { memoryFindings, readMemory, roleOf } from '../memory.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const file = (name: string, role?: string) => ({
  name,
  text: `---\nname: x\n${role ? `role: ${role}\n` : ''}description: d\nmetadata:\n  type: feedback\n---\n\nbody\n`,
});

describe('memory-check', () => {
  test('a folder that follows the rule has no findings', () => {
    expect(
      memoryFindings([
        file('platform-no-coauthor.md', 'platform'),
        file('g6-roster-rule.md', 'g6'),
        file('backend-a-notes.md', 'backend-a'),
        {
          name: 'MEMORY.md',
          text: '# Memory\n\n## platform\n- [x](platform-no-coauthor.md) - hook\n\n## g6\n- [y](g6-roster-rule.md) - hook\n',
        },
      ]),
    ).toEqual([]);
  });

  test('names without a role prefix, missing roles, typos and mismatches', () => {
    expect(
      memoryFindings([
        file('no-coauthor.md', 'platform'),
        file('platform-a.md'),
        file('platform-b.md', 'platfrom'),
        file('platform-c.md', 'rm'),
        file('backend-a-d.md', 'backend-b'),
      ]),
    ).toEqual([
      'no-coauthor.md: no role prefix in the name',
      'platform-a.md: no `role:` in the frontmatter',
      'platform-b.md: `role: platfrom` is not a roster role (a typo?)',
      'platform-c.md: named for platform but its frontmatter says rm',
      'backend-a-d.md: named for backend-a but its frontmatter says backend-b',
    ]);
  });

  test('one MEMORY.md with a section per role: a pointer under the wrong role, above any section, or with no prefix', () => {
    expect(
      memoryFindings([
        {
          name: 'MEMORY.md',
          text: [
            '- [a](platform-a.md) - above every section',
            '## platform',
            '- [b](rm-b.md) - wrong section',
            '- [c](plain.md) - no prefix',
            '- [d](platform-d.md) - fine',
            '## nobody',
            '## platform',
          ].join('\n'),
        },
      ]),
    ).toEqual([
      'MEMORY.md: platform-a.md is above any role section',
      'MEMORY.md: rm-b.md belongs to rm but is listed under platform',
      'MEMORY.md: plain.md has no role prefix in its name',
      'MEMORY.md: the heading "nobody" is not a roster role',
      'MEMORY.md: two sections for platform',
    ]);
  });

  test('a per-role index file is never read by Claude Code', () => {
    expect(memoryFindings([{ name: 'MEMORY.rm.md', text: '' }])).toEqual([
      'MEMORY.rm.md: Claude Code reads only MEMORY.md; keep one section per role in it',
    ]);
  });

  test('the role key has one spelling: top level, quoted or not', () => {
    expect(roleOf('---\nrole: "g5"\n---\n')).toBe('g5');
    expect(roleOf('---\nmetadata:\n  role: g5\n---\n')).toBeUndefined();
  });

  test('it reads a folder and changes nothing in it', () => {
    const dir = testTempDir('shop-memory-');
    writeFileSync(join(dir, 'a.md'), file('a.md').text);
    writeFileSync(join(dir, 'note.txt'), 'x');
    const before = readdirSync(dir).sort();
    const found = memoryFindings(readMemory(dir));
    expect(found.length).toBeGreaterThan(0);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(join(dir, 'a.md'), 'utf8')).toBe(file('a.md').text);
  });
});
