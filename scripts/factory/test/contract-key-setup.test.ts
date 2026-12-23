import { execFile } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

const script = join(import.meta.dirname, '../contract-key-setup.sh');
const run = promisify(execFile);

// A stand-in gh: it records each call's arguments, keeps what `secret set`
// reads on stdin and what the POST sends as the key, and answers the reads.
const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE/calls"
case "$1 $2" in
  'variable list') printf '%s\\n' "$FAKE_VARIABLE" ;;
  'variable set') printf '%s\\n' "$7" > "$FAKE/variable" ;;
  'secret set') cat > "$FAKE/secret" ;;
  api\\ *)
    if [[ $* == *'--method POST'* ]]; then
      for arg in "$@"; do
        if [[ $arg == key=@* ]]; then cp "\${arg#key=@}" "$FAKE/public"; echo "\${arg#key=@}" > "$FAKE/public-path"; fi
      done
      echo 'Added read-only deploy key 99.'
    elif [[ $* == *'--method DELETE'* ]]; then :
    else printf '11\\n12\\n'
    fi ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`;

async function setup(variable: string) {
  const fake = testTempDir('contract-key-setup-');
  const bin = join(fake, 'bin');
  await run('mkdir', [bin]);
  writeFileSync(join(bin, 'gh'), fakeGh);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(fake, 'calls'), '');
  const { code, stdout, stderr } = await run(
    'bash',
    [script, 'example-owner/sample.project', 'example-owner/factory'],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE: fake,
        FAKE_VARIABLE: variable,
      },
    },
  ).then(
    (result) => ({ code: 0, ...result }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
  const read = (name: string) => readFileSync(join(fake, name), 'utf8');
  return { code, stdout, stderr, read };
}

test('adds a read-only key, stores its private half unseen and lists the project', async () => {
  const { code, stdout, stderr, read } = await setup(
    '[{"repo":"example-owner/other","key":"CONTRACT_KEY_OTHER"}]',
  );
  expect(code).toBe(0);
  const secret = read('secret');
  expect(secret).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  expect(read('public')).toMatch(
    /^ssh-ed25519 \S+ Factory contract read \(example-owner\/factory\)\n$/,
  );
  // The private half reached only gh's stdin: no output and no argument has it.
  const body = secret.split('\n')[1]!;
  for (const text of [stdout, stderr, read('calls')])
    expect(text).not.toContain(body);
  // Nor does the key pair outlive the run.
  expect(existsSync(read('public-path').trim())).toBe(false);

  const title = 'Factory contract read (example-owner/factory)';
  expect(read('calls').trim().split('\n')).toEqual([
    'variable list -R example-owner/factory --json name,value --jq .[] | select(.name == "FACTORY_CONTRACT_PROJECTS") | .value',
    `api repos/example-owner/sample.project/keys --paginate --jq .[] | select(.title == "${title}") | .id`,
    expect.stringMatching(
      new RegExp(
        `^api repos/example-owner/sample\\.project/keys --method POST -f title=${title.replace(/[()]/g, '\\$&')} -F key=@\\S+/key\\.pub -F read_only=true --jq `,
      ),
    ),
    'secret set CONTRACT_KEY_EXAMPLE_OWNER_SAMPLE_PROJECT -R example-owner/factory',
    // The earlier keys go only once the secret holds the new one.
    'api repos/example-owner/sample.project/keys/11 --method DELETE',
    'api repos/example-owner/sample.project/keys/12 --method DELETE',
    expect.stringMatching(
      /^variable set FACTORY_CONTRACT_PROJECTS -R example-owner\/factory --body /,
    ),
  ]);
  expect(JSON.parse(read('variable'))).toEqual([
    { repo: 'example-owner/other', key: 'CONTRACT_KEY_OTHER' },
    {
      repo: 'example-owner/sample.project',
      key: 'CONTRACT_KEY_EXAMPLE_OWNER_SAMPLE_PROJECT',
    },
  ]);
});

test('starts the list when the variable is missing, and stops before any key on a malformed one', async () => {
  const { read } = await setup('');
  expect(JSON.parse(read('variable'))).toEqual([
    {
      repo: 'example-owner/sample.project',
      key: 'CONTRACT_KEY_EXAMPLE_OWNER_SAMPLE_PROJECT',
    },
  ]);

  const failed = await setup('{');
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain(
    '::error::FACTORY_CONTRACT_PROJECTS is not JSON.',
  );
  expect(failed.read('calls').trim().split('\n')).toEqual([
    expect.stringMatching(/^variable list /),
  ]);
});
