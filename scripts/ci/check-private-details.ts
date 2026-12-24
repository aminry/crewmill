import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import process from 'node:process';
import { gitEnvironment } from '../factory/project-bootstrap.ts';

const syntheticDomain =
  /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid)$/i;
const email = /\b[\w.%+-]+@((?:[\w-]+\.)+[a-z]{2,63})(?![\w-])/gi;
const ipv4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const unqualifiedUrlHost =
  /\b(?:https?|ssh):\/\/(?:[\w%-]+@)?([a-z][a-z\d-]*)(?=$|[\s\x22\x27\x60/?#]|:\d)/gi;
const dottedHost =
  /(?<![\w.-])((?:[a-z\d][a-z\d-]*\.)+[a-z][a-z\d-]*)(?![\w-])/gi;
const exampleTailnet = /^[^.]+\.example\.ts\.net$/i;

const ipv6 = /(?<![\da-f:])(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+/gi;

function privateIPv4(address: string) {
  if (isIP(address) !== 4) return false;
  // Universal cloud instance metadata endpoint (AWS IMDSv2), not a host IP.
  if (address === '169.254.169.254') return false;
  const [first = -1, second = -1] = address.split('.').map(Number);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

export function privateDetails(line: string, privateRepository?: string) {
  const kinds: string[] = [];
  if (/(?:^|[\\/])(?:users|home)[\\/][\w.-]+\b/i.test(line)) {
    kinds.push('absolute home path');
  }
  if (
    Array.from(line.matchAll(ipv4)).some(([address]) => privateIPv4(address)) ||
    Array.from(line.matchAll(ipv6)).some(([address]) => isIP(address) === 6)
  ) {
    kinds.push('private network address');
  }
  if (
    Array.from(line.matchAll(email)).some(
      ([address, domain]) =>
        !syntheticDomain.test(domain) &&
        !/^(?:git|x-access-token)@(?:ssh\.)?github\.com$/i.test(address) &&
        // GitHub noreply addresses exist to be published: they name only a
        // public login (docs/notes/going-public.md).
        !/^(?:\d+\+)?[a-z\d-]+(?:\[bot\])?@users\.noreply\.github\.com$/i.test(
          address,
        ) &&
        !/^noreply@github\.com$/i.test(address) &&
        // The merge queue's own signing address, a service's, not a person's.
        !/^commit-signer@mergify\.com$/i.test(address) &&
        !/^pw@web\.push\.apple\.com$/i.test(address),
    )
  ) {
    kinds.push('personal email');
  }
  if (
    Array.from(line.matchAll(unqualifiedUrlHost)).some(
      ([, host]) => host?.toLowerCase() !== 'localhost',
    ) ||
    Array.from(line.matchAll(dottedHost)).some((entry) => {
      const [match, host = ''] = entry;
      const index = entry.index ?? 0;
      if (/\.(?:internal|lan|corp|home\.arpa)$/i.test(host)) return true;
      if (/\.ts\.net$/i.test(host)) return !exampleTailnet.test(host);
      if (!/\.local$/i.test(host)) return false;
      const before = line.slice(0, index);
      const after = line.slice(index + match.length);
      return (
        /^(?::\d|\/|[\x22\x27\x60])/.test(after) ||
        /(?:[\x22\x27\x60/=]|\b(?:ssh|scp|ping|dig|host)\s+(?:[\w.-]+@)?)$/i.test(
          before,
        )
      );
    })
  ) {
    kinds.push('internal hostname');
  }
  if (
    /(?<![a-z\d])(?:account|project|tenant|organization|workspace)[_-]?id["']?\s*[:=]\s*["']?(?:\d{12}|[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/i.test(
      line,
    ) ||
    /\barn:[\w-]+:[^:\s]+:[^:\s]*:\d{12}:/i.test(line)
  ) {
    kinds.push('account or project identifier');
  }
  if (
    privateRepository &&
    line.toLowerCase().includes(privateRepository.toLowerCase())
  ) {
    kinds.push('private repository reference');
  }
  return kinds;
}

function git(cwd: string, args: string[], input?: string) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    env: gitEnvironment(),
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function scanTree(
  ref: string,
  cwd = process.cwd(),
  privateRepository?: string,
  // A release scan keeps the root project settings, which a release now ships.
  { release = false }: { release?: boolean } = {},
) {
  const tree = git(cwd, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    ref + '^{tree}',
  ])
    .toString()
    .trim();
  const entries = git(cwd, ['ls-tree', '-rz', '--full-tree', tree])
    .toString()
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [, type, oid] = entry.slice(0, tab).split(' ');
      return { type, oid, path: entry.slice(tab + 1) };
    })
    // The private repository's own CI skips its project settings, which name
    // the private repository until the cutover flips them; a release scan,
    // like the export, keeps them.
    .filter(
      ({ path }) =>
        release ||
        !privateRepository ||
        (path !== '.factory' && !path.startsWith('.factory/')),
    );
  const blobs = git(
    cwd,
    ['cat-file', '--batch'],
    entries
      .filter(({ type }) => type === 'blob')
      .map(({ oid }) => oid + '\n')
      .join(''),
  );
  let offset = 0;
  const findings = [];
  for (const [index, entry] of entries.entries()) {
    const pathKinds = privateDetails(entry.path, privateRepository);
    // A matching path can contain the very detail the check is meant to protect.
    const file = pathKinds.length
      ? `tree entry ${index + 1}`
      : JSON.stringify(entry.path);
    if (pathKinds.length)
      findings.push(`${file}: path (${pathKinds.join(', ')})`);
    if (entry.type !== 'blob') {
      findings.push(`${file}: Git link cannot be inspected`);
      continue;
    }
    const headerEnd = blobs.indexOf(10, offset);
    const [oid, type, sizeText] = blobs
      .toString('ascii', offset, headerEnd)
      .split(' ');
    const size = Number(sizeText);
    const contentEnd = headerEnd + 1 + size;
    if (
      headerEnd < 0 ||
      oid !== entry.oid ||
      type !== 'blob' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      blobs[contentEnd] !== 10
    ) {
      throw new Error('could not read a tracked blob');
    }
    const content = blobs.toString('utf8', headerEnd + 1, contentEnd);
    offset = contentEnd + 1;
    for (const [lineIndex, line] of content.split(/\r?\n/).entries()) {
      const kinds = privateDetails(line, privateRepository);
      if (kinds.length)
        findings.push(`${file}:${lineIndex + 1}: ${kinds.join(', ')}`);
    }
  }
  return findings;
}

// node check-private-details.ts [ref]: CI's scan (PRIVATE_SOURCE_REPOSITORY)
// node check-private-details.ts --release <private-repository> [ref]: the scan
// of a public release (docs/notes/going-public.md)
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const release = process.argv[2] === '--release';
  const privateRepository = release
    ? process.argv[3]
    : process.env.PRIVATE_SOURCE_REPOSITORY;
  if (release && !privateRepository?.includes('/')) {
    console.error(
      'usage: node scripts/ci/check-private-details.ts --release <owner>/<private-repository> [ref]',
    );
    process.exit(2);
  }
  const findings = scanTree(
    process.argv[release ? 4 : 2] ?? 'HEAD',
    process.cwd(),
    privateRepository,
    { release },
  );
  if (findings.length) {
    console.error(findings.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Private details check passed.');
  }
}
