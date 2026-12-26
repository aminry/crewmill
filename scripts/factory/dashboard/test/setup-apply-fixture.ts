// The real-command fixture for Apply on the setup page: a scratch copy of the
// factory whose origin/main registers test passkeys, a `paseo` stand-in that
// starts the lead, and requests to the dashboard's tailnet listener.
import { execFileSync } from 'node:child_process';
import { cpSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { OWNER_KEYS_REL, type OwnerKey } from '../../passkey.ts';
import { PROJECT } from '../../project.ts';
import { ORIGIN } from './passkey-fixture.ts';

export const TAILNET_HOST = 'mac.example.ts.net';
export const TAILNET_OWNER = 'owner@example.com';
/** The lead session the `paseo` stand-in starts. */
export const STARTED_LEAD = 'cccccccc-1100-4400-8800-cccccccccccc';
const repoRoot = resolve(import.meta.dirname, '../../../..');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  }).trim();

/**
 * A copy of this factory in its own repository, whose origin/main registers
 * only the test's passkey. A separate clone: a worktree would share its refs.
 */
export function scratchFactory(root: string, keys: readonly OwnerKey[]) {
  const work = join(root, 'factory');
  const origin = join(root, 'origin.git');
  cpSync(join(repoRoot, 'scripts'), join(work, 'scripts'), {
    recursive: true,
    filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
  });
  // The files at the root the commands read (.nvmrc, package.json, the lock).
  for (const file of readdirSync(repoRoot, { withFileTypes: true }))
    if (file.isFile() && file.name !== '.git')
      cpSync(join(repoRoot, file.name), join(work, file.name));
  symlinkSync(join(repoRoot, 'node_modules'), join(work, 'node_modules'));
  writeFileSync(
    join(work, OWNER_KEYS_REL),
    `${JSON.stringify(keys, null, 2)}\n`,
  );
  git(root, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(root, 'init', '--quiet', '-b', 'main', work);
  writeFileSync(join(work, '.git', 'info', 'exclude'), 'node_modules\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'factory');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '--quiet', 'origin', 'main');
  git(work, 'fetch', '--quiet', 'origin');
  return work;
}

/** A `paseo` that reports one Claude account and starts the lead session once. */
export const PASEO_LEAD_STUB = `state="$PASEO_STUB_STATE"
printf '%s\\0' "$@" >> "$state/calls"; printf '\\036' >> "$state/calls"
case "$1 $2" in
  "--version ") echo '0.19.2' ;;
  "provider models") echo '[{"id":"claude-opus-5-5"}]' ;;
  "status --json") echo '{"pid":4242,"daemonVersion":"0.19.2","localDaemon":"running","providers":[{"provider":"claude","available":true,"error":null}]}' ;;
  "ls --json") if [ -f "$state/listing" ]; then cat "$state/listing"; else echo '[]'; fi ;;
  "workspace create") echo '{"workspaceId":"wks_0a1b","cwd":"'"$6"'"}' ;;
  "run --no-wait") echo '[{"id":"${STARTED_LEAD}","name":"lead","provider":"claude/claude-opus-5-5","status":"running","labels":{"team":"${PROJECT.team}","role":"lead","phase":"2"},"workspaceId":"wks_0a1b"}]' > "$state/listing"
    echo '{"agentId":"${STARTED_LEAD}"}' ;;
  *) echo "unexpected paseo call: $*" >&2; exit 1 ;;
esac`;

/** A request to the tailnet listener as `tailscale serve` passes the owner's on, JSON for a POST. */
export function tailnetCall(
  port: number,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Host: TAILNET_HOST,
          'Tailscale-User-Login': TAILNET_OWNER,
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/json', Origin: ORIGIN }),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => done({ status: res.statusCode!, body: text }));
      },
    );
    req.on('error', fail);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
