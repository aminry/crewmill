import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { stopped } from './branch-stop.ts';

const mode = process.env.FACTORY_BRANCH_SWEEP ?? 'off';
const remote = process.env.FACTORY_BRANCH_REMOTE ?? 'off';
if (
  !['off', 'dry', 'on'].includes(mode) ||
  !['off', 'owner-approved'].includes(remote)
)
  throw new Error('invalid branch sweep settings');
const home = process.env.FACTORY_HOME;
const installationHome = process.env.FACTORY_INSTALLATION_HOME;
if (mode !== 'off' && !home)
  throw new Error('branch sweep requires a project home');
if (mode !== 'off' && home && !stopped(home, installationHome)) {
  const { sweepBranches } = await import('./branch-sweep.ts');
  const { realRunner } = await import('./runner.ts');
  const { factoryPaths } = await import('./log.ts');
  const { productWorktreeRepository } = await import('./product.ts');
  const { PRODUCT_REPO } = await import('./project.ts');
  const { withLock } = await import('./lock.ts');
  const { callerSessionId } = await import('./runtime/runtime.ts');
  if (factoryPaths().root !== home) throw new Error('project home mismatch');
  if (
    mode === 'on' &&
    (callerSessionId(process.env) || process.env.FACTORY_AGENT_ROLE)
  )
    throw new Error('branch sweep requires the job or owner shell');
  withLock(join(home, 'branch-sweep.lock'), () => {
    if (stopped(home, installationHome)) return;
    sweepBranches({
      home,
      installationHome,
      repo: productWorktreeRepository(),
      slug: PRODUCT_REPO,
      now: Date.now(),
      armed: mode === 'on',
      remote: remote === 'owner-approved',
      keep: (process.env.FACTORY_BRANCH_KEEP ?? '')
        .split(',')
        .map((name) => name.trim()),
      run: realRunner,
      log: (line) => {
        writeSync(1, new Date().toISOString() + ' branch-sweep ' + line + '\n');
      },
    });
  });
}
