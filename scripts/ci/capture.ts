import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isEntryPoint } from '../factory/entry-point.ts';

const ui = 'scripts/factory/dashboard/ui';
const limit = 8 * 1024 * 1024;

// Materialize only ordinary UI blobs. Avoid checkout filters, archive
// substitutions, links, package scripts and the candidate's test harness.
export function extractUi(repo: string, revision: string, target: string) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Invalid revision');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      maxBuffer: limit,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const entries = git('ls-tree', '-rz', revision + ':' + ui)
    .toString()
    .split('\0');
  if (entries.length > 1001) throw new Error('Too many UI files');
  let remaining = limit;
  for (const entry of entries.slice(0, -1)) {
    const match = /^100(644|755) blob ([a-f0-9]{40})\t([\w./-]+)$/.exec(entry);
    if (
      !match ||
      match[3]!
        .split('/')
        .some((part) => !part || part === '.' || part === '..')
    )
      throw new Error('Unsafe UI entry');
    const bytes = git('cat-file', 'blob', match[2]!);
    remaining -= bytes.length;
    if (remaining < 0) throw new Error('UI too large');
    const file = join(target, match[3]!);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
  }
}

export function captureArgs(source: string, name: string) {
  return [
    'run',
    '--rm',
    '--name',
    name,
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=1000:1000',
    '--memory=2g',
    '--pids-limit=256',
    '--tmpfs=/tmp:rw,nosuid,nodev,size=512m',
    '--mount',
    'type=bind,source=' +
      source +
      ',target=/app/scripts/factory/dashboard/candidate-ui,readonly',
    'capture',
  ];
}

// The browser can report only a boolean and one bounded PNG. Even a
// compromised container cannot choose a pathname, log line or revision.
export function readCapture(stdout: Buffer) {
  const result = JSON.parse(stdout.toString());
  if (typeof result?.visible !== 'boolean' || typeof result.png !== 'string')
    throw new Error('Bad result');
  const png = Buffer.from(result.png, 'base64');
  if (
    png.length < 24 ||
    !png
      .subarray(0, 16)
      .equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')) ||
    png.readUInt32BE(16) !== 1440 ||
    png.readUInt32BE(20) !== 900
  )
    throw new Error('Bad screenshot');
  return {
    png,
    status: result.visible ? 'Inbox ask visible' : 'Inbox ask missing',
    exit: result.visible ? 0 : 1,
  };
}

function revisionAt(ref: 'HEAD' | 'FETCH_HEAD') {
  return execFileSync('git', ['rev-parse', ref], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function capture() {
  const {
    PR,
    SIDE,
    HEAD_SHA,
    BASE_SHA,
    GITHUB_SHA,
    GITHUB_RUN_ATTEMPT,
    RUNNER_TEMP,
    GITHUB_REPOSITORY,
  } = process.env;
  if (
    !RUNNER_TEMP ||
    !GITHUB_REPOSITORY ||
    !PR ||
    !/^[1-9]\d*$/.test(PR) ||
    !BASE_SHA ||
    !/^[a-f0-9]{40}$/.test(BASE_SHA) ||
    !HEAD_SHA ||
    !/^[a-f0-9]{40}$/.test(HEAD_SHA) ||
    !GITHUB_SHA ||
    (SIDE !== 'base' && SIDE !== 'head') ||
    revisionAt('HEAD') !== GITHUB_SHA
  )
    throw new Error('Invalid capture inputs');
  const revision = SIDE === 'base' ? BASE_SHA : HEAD_SHA;
  const source = mkdtempSync(join(RUNNER_TEMP, 'source-'));
  const output = join(RUNNER_TEMP, 'capture');
  mkdirSync(output);
  const receipt = {
    pr: PR,
    base: BASE_SHA,
    harness: GITHUB_SHA,
    head: HEAD_SHA,
    revision,
    side: SIDE,
    attempt: GITHUB_RUN_ATTEMPT,
    command: 'node scripts/ci/capture-inbox.ts',
    scenario: 'tonight/inbox',
    viewport: [1440, 900],
  };
  let status = 'revision unavailable';
  let exit = 2;
  try {
    if (SIDE === 'head' || BASE_SHA !== GITHUB_SHA) {
      execFileSync(
        'git',
        [
          'fetch',
          '--no-tags',
          '--depth=1',
          'https://github.com/' + GITHUB_REPOSITORY + '.git',
          SIDE === 'base' ? BASE_SHA : 'refs/pull/' + PR + '/head',
        ],
        { stdio: 'ignore' },
      );
      if (revisionAt('FETCH_HEAD') !== revision)
        throw new Error('Revision moved');
    }
    status = 'UI extraction failed';
    extractUi('.', revision, source);
    chmodSync(source, 0o755);
    status = 'browser capture failed';
    const name = 'capture-' + randomUUID();
    const run = spawnSync('docker', captureArgs(source, name), {
      timeout: 90000,
      maxBuffer: limit,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (run.error || run.status !== 0) {
      // Killing the client on timeout or maxBuffer need not stop the daemon's container.
      spawnSync('docker', ['rm', '-f', name], {
        stdio: 'ignore',
        timeout: 15000,
      });
      throw new Error('Browser failed');
    }
    const result = readCapture(run.stdout);
    writeFileSync(join(output, 'inbox.png'), result.png);
    status = result.status;
    exit = result.exit;
  } catch {
    // Never relay candidate-controlled diagnostics to the Actions command stream.
  }
  const record = JSON.stringify({ ...receipt, status, exit });
  writeFileSync(join(output, 'result.json'), record);
  console.log(record);
  process.exitCode = exit;
}

if (isEntryPoint(import.meta.url)) capture();
