// Setup and doctor run between turns. A grant never creates a session and
// cannot pass the command relay's turn check. Keep only its hash on disk so
// the installer and a separately scheduled relay can share it.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withLock } from '../lock.ts';
import { writeWhole } from '../runtime/standalone/store.ts';
import { relayTokenHash } from './protocol.ts';

function grant(home: string, host: string, project: string) {
  return join(
    home,
    'relay',
    'probes',
    relayTokenHash(JSON.stringify([host, project])),
  );
}

type Grant = { hash: string; until: number };

function activeGrants(file: string): Grant[] {
  if (!existsSync(file)) return [];
  // A relay upgrading from the single-grant format may still see one object.
  const saved: Grant | Grant[] = JSON.parse(readFileSync(file, 'utf8'));
  const grants = Array.isArray(saved) ? saved : [saved];
  const now = Date.now();
  return grants.filter(
    ({ until }) => Number.isSafeInteger(until) && now < until,
  );
}

export function issueGitProbe(home: string, host: string, project: string) {
  const token = randomBytes(32).toString('base64url');
  mkdirSync(join(home, 'relay', 'probes'), { recursive: true, mode: 0o700 });
  const file = grant(home, host, project);
  withLock(file + '.lock', () => {
    const grants = activeGrants(file);
    grants.push({ hash: relayTokenHash(token), until: Date.now() + 60000 });
    writeWhole(file, JSON.stringify(grants));
  });
  return token;
}

export function permitsHead(
  home: string,
  host: string,
  project: string,
  token: string,
) {
  try {
    const hash = relayTokenHash(token);
    return activeGrants(grant(home, host, project)).some(
      (one) => one.hash === hash,
    );
  } catch {
    return false;
  }
}

// Advertise one protocol-v0 ref and close. Even a modified client that
// sends a want line never has a connection to an upload-pack process.
export async function advertiseHead(cwd: string, env: NodeJS.ProcessEnv) {
  const { stdout } = await promisify(execFile)(
    'git',
    ['ls-remote', '--exit-code', 'origin', 'HEAD'],
    {
      cwd,
      env,
      timeout: 30000,
      maxBuffer: 4096,
    },
  );
  const oid = /^([0-9a-f]{40})\tHEAD\n?$/.exec(stdout)?.[1];
  if (!oid) throw Error('no upstream HEAD');
  const ref = oid + ' HEAD\0agent=crewmill\n';
  return (4 + ref.length).toString(16).padStart(4, '0') + ref + '0000';
}

// Workspace creation precedes the first turn. Each concurrent fetch has its
// own short-lived, read-only grant, independent of the HEAD-only probe.
function fetchGrant(
  home: string,
  host: string,
  project: string,
  token: string,
) {
  return join(
    home,
    'relay',
    'fetches',
    relayTokenHash(JSON.stringify([host, project, token])),
  );
}
export function issueFetchGrant(home: string, host: string, project: string) {
  const token = randomBytes(32).toString('base64url');
  const file = fetchGrant(home, host, project, token);
  mkdirSync(join(home, 'relay', 'fetches'), { recursive: true, mode: 0o700 });
  writeWhole(file, String(Date.now() + 120000));
  return { token, revoke: () => rmSync(file, { force: true }) };
}
export function permitsFetch(
  home: string,
  host: string,
  project: string,
  token: string,
) {
  try {
    return (
      Date.now() <
      Number(readFileSync(fetchGrant(home, host, project, token), 'utf8'))
    );
  } catch {
    return false;
  }
}
