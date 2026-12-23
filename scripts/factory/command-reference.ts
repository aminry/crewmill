import { readFileSync, writeFileSync } from 'node:fs';
import { commandRegistry } from './command-registry.ts';
import { isEntryPoint } from './entry-point.ts';

/** Replace only the generated section, keeping all of the surrounding prose. */
function section(source: string, start: string, end: string, lines: string[]) {
  const before = source.indexOf(start + '\n');
  const after = source.indexOf(end + '\n');
  if (
    before < 0 ||
    after <= before ||
    source.indexOf(start, before + start.length) >= 0 ||
    source.indexOf(end, after + end.length) >= 0
  )
    throw new Error('Missing or repeated command reference markers');
  return (
    source.slice(0, before + start.length + 1) +
    lines.join('\n') +
    '\n' +
    source.slice(after)
  );
}

export async function commandReference(write: boolean): Promise<string[]> {
  const registry = await commandRegistry();
  const lines = [...new Set(registry.values())].flatMap(
    (command) => command.usage,
  );
  const files = [
    {
      file: new URL('./README.md', import.meta.url),
      start: '<!-- BEGIN COMMAND REFERENCE -->',
      end: '<!-- END COMMAND REFERENCE -->',
      lines: ['', '```text', ...lines, '```', ''],
    },
    {
      file: new URL('./factory-main.ts', import.meta.url),
      start: '// BEGIN COMMAND REFERENCE',
      end: '// END COMMAND REFERENCE',
      lines: lines.map((line) => '//   ' + line),
    },
  ];
  const replacements = files.map((item) => {
    const old = readFileSync(item.file, 'utf8');
    const next = section(old, item.start, item.end, item.lines);
    return { file: item.file, old, next };
  });
  const stale: string[] = [];
  for (const { file, old, next } of replacements) {
    if (old !== next) {
      if (write) writeFileSync(file, next);
      else stale.push(file.pathname.split('/').at(-1)!);
    }
  }
  return stale;
}

if (isEntryPoint(import.meta.url)) {
  const [option, ...extra] = process.argv.slice(2);
  if (extra.length || (option !== '--write' && option !== '--check')) {
    process.stderr.write(
      'usage: node scripts/factory/command-reference.ts --write|--check\n',
    );
    process.exitCode = 2;
  } else {
    const stale = await commandReference(option === '--write');
    if (stale.length) {
      process.stderr.write(
        `Stale command reference in ${stale.join(', ')}. Run node scripts/factory/command-reference.ts --write.\n`,
      );
      process.exitCode = 1;
    }
  }
}
