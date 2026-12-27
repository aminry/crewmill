// A passkey-only step from end to end: the lead session's `crewmill setup`
// refuses the owner's words for the default branch ruleset and links the
// dashboard's setup page; that page is served, and the owner's passkey on it
// runs the real `crewmill setup --only github-settings --owner-passkey -`,
// which writes the ruleset through a stand-in GitHub API.
//
// The factory runs from a scratch copy whose origin/main registers the test's
// passkey, as in setup-apply-e2e.test.ts. GitHub is a stand-in `gh` that keeps
// the repository's rulesets, labels and variables in files, so the step's
// verify reads back what its apply wrote.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { loadOwnerKeysFromGit } from '../../passkey.ts';
import { PRODUCT_REPO } from '../../project.ts';
import { stub } from '../../test/product-pin-fixture.ts';
import { loadSetupState } from '../../setup/state-file.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import { projectSetup } from '../src/setup-apply.ts';
import { Store } from '../src/store.ts';
import { writeFixture } from '../fixture.ts';
import { makeAssertion, makeKey, ORIGIN } from './passkey-fixture.ts';
import {
  scratchFactory,
  TAILNET_HOST as HOST,
  TAILNET_OWNER as OWNER,
  tailnetCall,
} from './setup-apply-fixture.ts';
import { bundle } from './bundle.ts';
import { setupHtml } from './page.tsx';

const key = makeKey('iphone', 'cred-apply-ruleset');
const LEAD = '33333333-3333-4333-8333-333333333333';

/**
 * A `gh` for one private, organization-owned repository with a valid project
 * file and no ruleset, labels or variables; its writes are kept in `$state`.
 */
const ghStub = (repo: string) => `state="$GH_STUB_STATE"
echo "$*" >> "$state/calls"
case "$*" in
  "--version") echo 'gh version 2.88.1 (2026-03-12)' ;;
  "auth status") printf "github.com\\n  ✓ Logged in to github.com account tester (keyring)\\n  - Active account: true\\n  - Token scopes: 'read:org', 'repo', 'workflow'\\n" ;;
  "api --method POST repos/${repo}/rulesets --input -")
    body=$(cat); printf '{"id":7,"source_type":"Repository",%s' "\${body#\\{}" > "$state/ruleset.json"; cat "$state/ruleset.json" ;;
  "api --method POST repos/${repo}/labels --input -")
    body=$(cat); printf '%s\\n' "$body" >> "$state/labels"; echo "$body" ;;
  "api --method POST repos/${repo}/actions/variables --input -")
    body=$(cat); printf '%s\\n' "$body" >> "$state/variables"; echo '{}' ;;
  *"--method"*) echo "unexpected gh write: $*" >&2; exit 1 ;;
  *"repos/${repo}/rulesets/7"*) cat "$state/ruleset.json" ;;
  *"repos/${repo}/rulesets"*)
    if [ -f "$state/ruleset.json" ]; then echo '[[{"id":7,"target":"branch","source_type":"Repository"}]]'; else echo '[[]]'; fi ;;
  *"repos/${repo}/labels"*)
    if [ -f "$state/labels" ]; then printf '[['; paste -sd, "$state/labels" | tr -d '\\n'; echo ']]'; else echo '[[]]'; fi ;;
  *"repos/${repo}/actions/variables"*)
    if [ -f "$state/variables" ]; then printf '{"total_count":1,"variables":['; paste -sd, "$state/variables" | tr -d '\\n'; echo ']}'; else echo '{"total_count":0,"variables":[]}'; fi ;;
  *"repos/${repo}/branches/main/protection"*) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
  *"repos/${repo}/branches/main"*) echo '{"name":"main","commit":{"sha":"${'a'.repeat(40)}"}}' ;;
  *"repos/${repo}"*) echo '{"full_name":"${repo}","default_branch":"main","owner":{"type":"Organization"},"visibility":"private","private":true,"permissions":{"admin":true,"push":true},"allow_squash_merge":true,"allow_merge_commit":false,"allow_rebase_merge":false}' ;;
  *) echo "gh: not available in this test: $*" >&2; exit 1 ;;
esac`;

let dashboard: Dashboard | undefined;
afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

describe('a passkey-only step from the lead session to the setup page', () => {
  test(
    'the lead’s words are refused with the setup page’s link, and the owner’s passkey there writes the ruleset',
    { timeout: 240_000 },
    async () => {
      const root = testTempDir('setup-apply-ruleset-e2e-');
      const factory = scratchFactory(root, [key.ownerKey]);
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const gh = join(root, 'gh');
      for (const dir of [home, gh]) mkdirSync(dir, { recursive: true });
      stub(bin, 'gh', ghStub(PRODUCT_REPO));
      stub(
        bin,
        'paseo',
        'echo "paseo: not available in this test" >&2; exit 1',
      );
      const dashboardConfig = join(root, 'dashboard.json');
      writeFileSync(
        dashboardConfig,
        JSON.stringify({ tailnet_host: HOST, tailnet_https_port: 8445 }),
      );
      // The owner's environment, as the dashboard's job runs it.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        FACTORY_HOME: home,
        FACTORY_SCRATCH: join(home, 'scratch'),
        FACTORY_DASHBOARD_CONFIG: dashboardConfig,
        GH_STUB_STATE: gh,
        PASEO_AGENT_ID: '',
        CREWMILL_SESSION_ID: '',
        FACTORY_AGENT_ROLE: '',
      };
      const script = join(factory, 'scripts', 'factory', 'factory.ts');
      const cwd = process.env.FACTORY_PRODUCT_DIR;
      const setupAs = (session: NodeJS.ProcessEnv, ...args: string[]) =>
        spawnSync(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            script,
            'setup',
            PRODUCT_REPO,
            ...args,
          ],
          {
            cwd,
            env: { ...env, ...session },
            encoding: 'utf8',
            timeout: 60_000,
          },
        );
      const writes = () =>
        readFileSync(join(gh, 'calls'), 'utf8')
          .split('\n')
          .filter((line) => line.includes('--method'));

      // The seated lead session's plan: the step writes the default branch
      // ruleset.
      writeFileSync(
        join(home, 'roster.md'),
        [
          '## Roster',
          '<!-- roster:begin -->',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          `| Lead | ${LEAD} | Claude |`,
          '<!-- roster:end -->',
          '',
        ].join('\n'),
      );
      const lead = { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' };
      const leadPlan = setupAs(
        lead,
        '--only',
        'github-settings',
        '--plan',
        '--json',
      );
      expect(leadPlan.stderr).toBe('');
      const planned = (
        JSON.parse(leadPlan.stdout) as {
          caller: string;
          steps: {
            id: string;
            digest: string;
            approval: { passkey: string | null } | null;
          }[];
        }
      ).steps[0]!;
      expect(planned).toMatchObject({
        id: 'github-settings',
        approval: { passkey: 'writes a repository ruleset' },
      });

      // The lead relays the owner's words: refused, linking the setup page.
      const refused = setupAs(
        lead,
        '--only',
        'github-settings',
        '--yes',
        '--approve',
        `github-settings=${planned.digest}`,
        '--owner-words',
        'Yes, apply the GitHub settings.',
      );
      expect(refused.status).toBe(2);
      const link = /on the dashboard's setup page, (\S+), or runs/.exec(
        refused.stderr,
      )?.[1];
      expect(link).toBe(`${ORIGIN}/setup`);
      expect(writes()).toEqual([]);
      expect(loadSetupState(home).approvals).toEqual([]);

      // The dashboard, as the installation serves it to the owner.
      const data = join(root, 'data');
      writeFixture(data);
      const { setup, setupApply } = projectSetup({
        script,
        repo: PRODUCT_REPO,
        env,
        cwd,
        origin: ORIGIN,
        loadKeys: () => loadOwnerKeysFromGit({ repoDir: factory }),
      });
      dashboard = createDashboard({
        projects: [
          {
            id: '',
            store: new Store({
              statePath: join(data, 'state.json'),
              logPath: join(data, 'events.jsonl'),
              timeZone: 'America/Los_Angeles',
            }),
            setup,
            ...(setupApply ? { setupApply } : {}),
          },
        ],
        access: { localPort: 0, ownerLogin: OWNER, tailnetHost: HOST },
        tailnetOrigin: ORIGIN,
        publicDir: join(import.meta.dirname, '../public'),
        bundle,
        pollMs: 60_000,
        heartbeatMs: 60_000,
      });
      const { tailnet } = await dashboard.listen({ local: 0, tailnet: 0 });

      // The link the refusal printed is a page the dashboard serves.
      const page = await tailnetCall(tailnet, new URL(link!).pathname);
      expect(page.status).toBe(200);
      await setup.refresh();
      const last = setup.status().last;
      if (!last?.ok) throw new Error(`the plan did not load: ${last?.error}`);
      const shownStep = last.plan.steps.find(
        (step) => step.id === 'github-settings',
      );
      // The page shows the same plan the lead's run was refused.
      expect(shownStep?.digest).toBe(planned.digest);
      const shown = setupHtml(
        JSON.parse((await tailnetCall(tailnet, '/api/setup')).body),
        true,
      );
      expect(shown).toContain(
        `data-step="github-settings" data-digest="${planned.digest}"`,
      );
      // It says why the lead was refused: only the owner's passkey makes it.
      expect(shown).toContain(
        'it writes a repository ruleset, so a session never makes these changes; only the owner’s passkey or their own shell does.',
      );

      // The owner presses Apply and touches their passkey.
      const challenge = await tailnetCall(
        tailnet,
        '/api/setup/apply/challenge',
        { step: 'github-settings', digest: planned.digest },
      );
      expect(challenge.status).toBe(200);
      const issued = JSON.parse(challenge.body) as {
        nonce: string;
        challenge: string;
      };
      const applied = await tailnetCall(tailnet, '/api/setup/apply', {
        step: 'github-settings',
        digest: planned.digest,
        nonce: issued.nonce,
        assertion: makeAssertion(key, issued.challenge),
      });
      expect(applied.status).toBe(202);
      await setupApply!.settled();
      const outcome = setupApply!.status().results['github-settings']!;
      expect(outcome).toMatchObject({ outcome: 'applied', device: 'iphone' });
      expect(outcome.output).toContain('  github-settings: done');

      // setup wrote the ruleset through GitHub, and recorded the passkey yes.
      expect(writes()).toContainEqual(
        `api --method POST repos/${PRODUCT_REPO}/rulesets --input -`,
      );
      const ruleset = JSON.parse(
        readFileSync(join(gh, 'ruleset.json'), 'utf8'),
      ) as { target: string; conditions: unknown };
      expect(ruleset).toMatchObject({
        target: 'branch',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } },
      });
      const state = loadSetupState(home);
      expect(state.completed).toEqual(['github-settings']);
      expect(state.approvals).toEqual([
        expect.objectContaining({
          step: 'github-settings',
          digest: planned.digest,
          by: 'owner:iphone',
          passkey: expect.objectContaining({
            device: 'iphone',
            nonce: issued.nonce,
            fingerprint: key.ownerKey.fingerprint,
          }),
        }),
      ]);
    },
  );
});
