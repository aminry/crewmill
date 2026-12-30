import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  bindScratch,
  durable,
  provision,
  saveStopped,
} from '../factory/container-recovery.ts';

const home = mkdtempSync(
  join(realpathSync(process.env.RUNNER_TEMP!), 'recovery-'),
);
const engine = (...words: string[]) =>
  execFileSync('podman', words, { encoding: 'utf8' }).trim();
assert.equal(engine('info', '--format', '{{.Host.Security.Rootless}}'), 'true');
const image =
  'sha256:' +
  engine(
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    'localhost/recovery-fixture',
  );
const name = 'cm-' + randomUUID();
const generation = randomUUID();
const cwd = join(home, 'checkout');
mkdirSync(cwd);
provision(home, name, generation);
const source = durable(home, name, generation);
provision(home, name, 'sibling');
const target = join(home, 'scratch');
const id = engine(
  'create',
  '--name',
  name,
  '--label',
  'crewmill.session=' + name,
  '--label',
  'crewmill.generation=' + generation,
  '--userns=keep-id',
  '--network=none',
  '--cap-drop=all',
  '--workdir',
  cwd,
  '--volume',
  source + ':' + target + ':nosuid,nodev,noexec,rw',
  '--volume',
  cwd + ':' + cwd + ':rw',
  image,
  'sleep',
  'infinity',
);
try {
  const owner = { home, name, generation, cwd, id, image, session: 'fixture' };
  bindScratch(owner);
  engine('start', id);
  engine(
    'exec',
    id,
    'sh',
    '-ec',
    `
 test ! -e "$1/container-scratch"
 test "$(stat -c %a "$2")" = 700
 test "$(stat -c %u "$2")" = "$(id -u)"
 for flag in nodev nosuid noexec; do findmnt -n -o OPTIONS -T "$2" | tr , '\n' | grep -Fx "$flag"; done
 git init -q -b unpublished
 echo local > work
 git add work
 git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm local
 git checkout -q --detach
 echo detached > work
 git add work
 git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm detached
 echo dirty > work
 echo new > extra
 echo proof > "$2/evidence"
 `,
    'fixture',
    home,
    target,
  );
  engine('kill', id);
  engine('wait', id);
  assert.equal(readFileSync(join(source, 'evidence'), 'utf8'), 'proof\n');
  const out = saveStopped(owner, (_, words) => ({
    code: 0,
    stdout: engine(...words),
    stderr: '',
  }));
  const restored = join(home, 'restored');
  execFileSync('git', ['clone', '-q', join(out, 'history.bundle'), restored]);
  assert.equal(readFileSync(join(restored, 'work'), 'utf8'), 'detached\n');
  assert.equal(
    execFileSync('git', ['-C', restored, 'show', 'origin/unpublished:work'], {
      encoding: 'utf8',
    }),
    'local\n',
  );
  const data = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  for (const [path, value] of [
    ['checkout/work', 'dirty'],
    ['checkout/extra', 'new'],
    ['scratch/evidence', 'proof'],
  ]) {
    const file = data.files.find((row: { path: string }) => row.path === path);
    assert.equal(
      readFileSync(join(out, 'blobs', file.blob), 'utf8'),
      value + '\n',
    );
  }
} finally {
  engine('rm', '-f', id);
  rmSync(home, { recursive: true });
}
