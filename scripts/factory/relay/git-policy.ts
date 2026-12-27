// pre-receive runs before the relay changes a ref. Keep the quarantine
// readable to git push so it can send the proposed objects to the upstream.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function refuse(reason: string): never {
  console.error(reason);
  process.exit(1);
}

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
if (branch !== env.CREWMILL_BRANCH) {
  const { heldIssues, namesIssue } = await import('../claims.ts');
  const { current } = await import('../state.ts');
  const { factoryPaths } = await import('../log.ts');
  const state = current(factoryPaths());
  const writer =
    role +
    ':' +
    env.CREWMILL_SESSION_ID!.replaceAll('-', '').slice(0, 8).toLowerCase();
  const issues = heldIssues(state, writer, new Date());
  const allowed = Object.values(state.subjects).some(
    (pr) =>
      pr.kind === 'pr' &&
      pr.state !== 'closed' &&
      pr.state !== 'landed' &&
      pr.fields.branch === branch &&
      pr.fields.foreign_head === false &&
      issues.some((issue) => namesIssue(pr, issue.id, issue.fields.plan_id)),
  );
  if (!allowed)
    refuse(
      'expected the workspace branch or a claimed same-repository pull request head',
    );
}
// Reject before sending side effects upstream. receive-pack itself compares
// the old value after pre-receive, too late for this hook's upstream push.
const actual = spawnSync('git', ['show-ref', '--verify', '--hash', '--', ref], {
  cwd,
  env,
  encoding: 'utf8',
});
if (
  (actual.status !== 0 && !/^0+$/.test(old!)) ||
  (actual.status === 0 && actual.stdout.trim() !== old)
)
  refuse('the relay branch has changed');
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
    if (line.startsWith('remote:')) console.error(line);
  for (const line of (pushed.stdout ?? '').split('\n'))
    if (line.startsWith('!')) console.error(line);
  refuse('upstream rejected the push');
}
