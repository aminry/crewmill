import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import type { Roster } from '../product.ts';
import type { Runner } from '../runner.ts';
import { sendToRole } from '../send.ts';
import { PROJECT } from '../project.ts';

// Lead audit 2026-12-02: `paseo ls` leaves background agents out, and Platform
// and Backend A run as background sessions. The recycle job logged "would start
// a fresh platform session (none is live)" beside the running one, builder-starved
// never fired for Backend A, and `crewmill send` refused a live G5. Every
// listing the factory reads to find live sessions must ask for them.

const factory = join(import.meta.dirname, '..');

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory())
      return name === 'test' || name === 'node_modules' ? [] : sources(path);
    return /\.(?:ts|mjs|py|sh)$/.test(name) ? [path] : [];
  });
}

test('every paseo listing the factory runs includes the background agents', () => {
  const listings: string[] = [];
  const missing: string[] = [];
  for (const file of sources(factory)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\[\s*'ls'[^\]]*\]/g)) {
      listings.push(`${relative(factory, file)}: ${match[0]}`);
      if (!/--background|--all|'-a'/.test(match[0]))
        missing.push(`${relative(factory, file)}: ${match[0]}`);
    }
  }
  // The audit found 8 listings; a refactor that hides them would otherwise pass.
  expect(listings.length).toBeGreaterThanOrEqual(8);
  expect(missing).toEqual([]);
});

const G5 = '806fa54a-5385-4372-b19b-33a063f9a8da';
const roster: Roster = {
  lead: '9cf01db2-b5de-49f5-8044-3d6fb5e0b665',
  releaseManager: '1abb15a7-b538-4ac0-ab6b-720eddf70185',
  qualityReviewer: G5,
  securityReviewer: 'f5a58f7e-4bdb-434b-80a0-e4fcf2ce5af6',
  platform: '6ad8d43d-759d-4614-8a52-5edf7dea2abc',
};

test('crewmill send reaches a live background session', () => {
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'ls')
      return {
        code: 0,
        stdout: JSON.stringify(
          args.includes('--background')
            ? [
                {
                  id: G5,
                  status: 'running',
                  labels: { team: PROJECT.team, role: 'reviewer' },
                },
              ]
            : [],
        ),
        stderr: '',
      };
    return { code: 0, stdout: '', stderr: '' };
  };
  const out: string[] = [];
  const code = sendToRole(
    { run, roster, env: {}, out: (line) => out.push(line) },
    'g5',
    'hello',
  );
  expect(out.join('\n')).not.toContain('not sent');
  expect(code).toEqual({ code: 0 });
});
