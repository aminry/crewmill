import { checkRange } from '../../ci/check-commit-identities.ts';
// pre-receive runs before the relay changes a ref. Keep the quarantine
// readable to git push so it can send the proposed objects to the upstream.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { takeLock, processStart } from '../lock.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { hostOf } from '../runtime/runtime.ts';

const outcome = process.env.CREWMILL_RESULT!;

function refuse(reason: string, category = 'push refused'): never {
  try {
    writeFileSync(outcome, category);
  } catch {
    /* Preserve the fixed refusal even if the diagnostic cannot be stored. */
  }
  // The hook wrapper discards the interpreter's stderr, including syntax
  // errors before this module starts. Only deliberate answers go to stdout.
  console.log(reason);
  process.exit(1);
}

async function authorizeAndPush() {
  writeFileSync(outcome, 'policy failed', { mode: 0o600 });
  const updates = readFileSync(0, 'utf8').trimEnd().split('\n');
  if (updates.length !== 1) refuse('push one branch at a time');
  const [old, next, ref] = updates[0]!.split(' ');
  if (!ref?.startsWith('refs/heads/')) refuse('only branches may be pushed');
  if (!next || /^0+$/.test(next)) refuse('branch deletion is refused');

  // A hook inherits the bare repository and quarantine. The project config
  // and claim store must instead be read as in a fresh task command.
  const env = { ...process.env };
  const cwd = process.cwd();
  // Local transports pass this on to the receiver, which has its own quarantine.
  delete env.GIT_QUARANTINE_PATH;
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) delete process.env[key];
  process.chdir(env.CREWMILL_CHECKOUT!);
  const { PRODUCT, isBuilderRole } = await import('../project.ts');
  const role = env.FACTORY_AGENT_ROLE!;
  if (!isBuilderRole(role) || env.CREWMILL_REVIEW === '1')
    refuse('only builders can push');
  const branch = ref.slice('refs/heads/'.length);
  if (branch === PRODUCT.base) refuse('cannot push the base branch');
  // Never hold the refresh lock waiting for the client to send a pack.
  // The service process owns this lock through receive-pack's ref transaction.
  const pid = Number(env.CREWMILL_RECEIVER);
  try {
    takeLock(join(cwd, 'relay.lock'), {
      self: { pid, start: processStart(pid) },
      timeoutMs: 60000,
    });
  } catch {
    refuse('repository busy', 'repository busy');
  }
  if (branch !== env.CREWMILL_BRANCH) {
    const { claimedHeads } = await import('../claims.ts');
    const { current } = await import('../state.ts');
    const { factoryPaths } = await import('../log.ts');
    const state = current(factoryPaths());
    const heads = claimedHeads(
      state,
      role,
      env.CREWMILL_SESSION_ID!,
      new Date(),
    );
    if (!heads.has(branch))
      refuse(
        'expected the workspace branch or a claimed same-repository pull request head',
      );
  }
  // Reject before sending side effects upstream. receive-pack itself compares
  // the old value after pre-receive, too late for this hook's upstream push.
  const actual = spawnSync(
    'git',
    ['show-ref', '--verify', '--hash', '--', ref],
    {
      cwd,
      env,
      encoding: 'utf8',
    },
  );
  if (
    (actual.status !== 0 && !/^0+$/.test(old!)) ||
    (actual.status === 0 && actual.stdout.trim() !== old)
  )
    refuse('the relay branch has changed');
  // Read incoming objects in quarantine before contacting the upstream.
  // receive-pack validates branch tip types only after pre-receive.
  const type = spawnSync(
    'git',
    ['--no-replace-objects', 'cat-file', '-t', '--', next],
    { cwd, env, encoding: 'utf8' },
  );
  if (type.status !== 0 || type.stdout.trim() !== 'commit')
    refuse(next + ': push a commit as the branch tip');
  const bases = ['refs/heads/' + PRODUCT.base];
  if (!/^0+$/.test(old!)) bases.push(old!);
  let findings: string[];
  try {
    findings = checkRange(bases, next, cwd, env);
  } catch {
    refuse(
      next + ': cannot read commit identities. Check the history and retry.',
    );
  }
  if (findings.length)
    refuse(
      [
        next + ': commit identity check failed',
        ...findings,
        'Set user.email to your GitHub noreply address and rewrite flagged commits with git commit --amend --no-edit --reset-author (rebase earlier commits).',
      ].join('\n'),
    );
  // The token might have been retired, or replaced on a resumed turn, while
  // the client prepared its pack. Compare the same hash again at the write.
  const live = createSessionStore({ home: env.CREWMILL_GIT_HOME! }).read(
    env.CREWMILL_SESSION_ID!,
  );
  if (
    live.status === 'archived' ||
    !live.turn ||
    live.turn.exitedAt ||
    live.turn.stopping?.killedAt ||
    live.turn.relayTokenHash !== env.CREWMILL_GIT_TURN ||
    hostOf(live) !== env.CREWMILL_GIT_HOST ||
    live.labels.review ||
    (live.env.FACTORY_AGENT_ROLE ?? live.role) !== role ||
    live.env.FACTORY_PROJECT_ID !== env.FACTORY_PROJECT_ID ||
    (live.workspaceId ?? '') !== env.CREWMILL_GIT_WORKSPACE
  )
    refuse('builder turn no longer active');
  writeFileSync(outcome, 'push outcome unknown');
  const pushed = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--force-with-lease=' + ref + ':' + old,
      '--',
      'origin',
      next + ':' + ref,
    ],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // Return the upstream's diagnostic, leaving its login URL and installation
  // paths on the installation. A porcelain status line names the ref and reason.
  if (pushed.status !== 0) {
    for (const line of (pushed.stderr ?? '').split('\n'))
      if (line.startsWith('remote:')) console.log(line);
    for (const line of (pushed.stdout ?? '').split('\n'))
      if (line.startsWith('!')) console.log(line);
    if (pushed.stdout?.split('\n').some((row) => row.startsWith('!')))
      refuse('upstream rejected the push', 'upstream rejected the push');
    refuse(
      'upstream communication failed: push outcome unknown, check before retrying',
      'push outcome unknown',
    );
  }
  rmSync(outcome);
}
// Only deliberate refusals reach the Git sideband. Unexpected errors can
// include repository paths, session details or the installation's environment.
try {
  await authorizeAndPush();
} catch {
  refuse('policy failed', 'policy failed');
}
