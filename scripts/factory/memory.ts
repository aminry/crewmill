// crewmill memory-check (step5-design.md section 4): every agent shares one
// memory folder, and on 2026-12-01 they overwrote each other's files. The
// rule: a memory file's name starts with its writer's role (`platform-...`)
// and its frontmatter says `role: <role>` (one spelling), and each role keeps
// its own index, `MEMORY.<role>.md`. This only reports: nothing is moved,
// renamed or deleted.
import { PRODUCT } from './project.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROLES } from './schema.ts';

export interface MemoryFile {
  name: string;
  text: string;
}

/** The `role:` frontmatter value (top level, one spelling), or undefined. */
export function roleOf(text: string): string | undefined {
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  return /^role:\s*(\S+)\s*$/m.exec(front)?.[1]?.replace(/^["']|["']$/g, '');
}

const prefixOf = (name: string) =>
  [...ROLES]
    .sort((a, b) => b.length - a.length)
    .find((role) => name.startsWith(`${role}-`));

/** What is wrong with the folder, one line each; empty when it follows the rule. */
export function memoryFindings(files: MemoryFile[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    if (/^MEMORY\.[a-z0-9-]+\.md$/.test(file.name)) {
      // Claude Code loads only MEMORY.md as the index: another index is never read.
      findings.push(
        `${file.name}: Claude Code reads only MEMORY.md; keep one section per role in it`,
      );
      continue;
    }
    if (file.name === 'MEMORY.md') {
      findings.push(...indexFindings(file.text));
      continue;
    }
    if (!file.name.endsWith('.md')) continue;
    const prefix = prefixOf(file.name);
    const role = roleOf(file.text);
    if (!prefix) findings.push(`${file.name}: no role prefix in the name`);
    if (role === undefined) {
      findings.push(`${file.name}: no \`role:\` in the frontmatter`);
    } else if (!(ROLES as readonly string[]).includes(role)) {
      findings.push(
        `${file.name}: \`role: ${role}\` is not a roster role (a typo?)`,
      );
    } else if (prefix && role !== prefix) {
      findings.push(
        `${file.name}: named for ${prefix} but its frontmatter says ${role}`,
      );
    }
  }
  return findings;
}

/**
 * One MEMORY.md per folder, a `## <role>` section per role, each role editing
 * only its own section (RM ruling, 2026-12-01): every pointer line sits under
 * the heading of the role its file's name starts with.
 */
export function indexFindings(text: string): string[] {
  const findings: string[] = [];
  const headings = new Set<string>();
  let section: string | undefined;
  for (const line of text.split('\n')) {
    const heading = /^##\s+(\S+)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      if (!(ROLES as readonly string[]).includes(section))
        findings.push(
          `MEMORY.md: the heading "${section}" is not a roster role`,
        );
      else if (headings.has(section))
        findings.push(`MEMORY.md: two sections for ${section}`);
      headings.add(section);
      continue;
    }
    const pointer = /^- \[[^\]]*\]\(([^)]+\.md)\)/.exec(line)?.[1];
    if (!pointer) continue;
    const owner = prefixOf(pointer);
    if (!owner)
      findings.push(`MEMORY.md: ${pointer} has no role prefix in its name`);
    else if (section === undefined)
      findings.push(`MEMORY.md: ${pointer} is above any role section`);
    else if (section !== owner)
      findings.push(
        `MEMORY.md: ${pointer} belongs to ${owner} but is listed under ${section}`,
      );
  }
  return findings;
}

export function defaultMemoryDir(env: NodeJS.ProcessEnv = process.env) {
  return env.FACTORY_MEMORY_DIR ?? join(homedir(), PRODUCT.memoryDir);
}

export function readMemory(dir: string): MemoryFile[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}
