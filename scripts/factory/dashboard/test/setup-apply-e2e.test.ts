// Apply on the setup page from end to end: the dashboard's routes, the plan
// read with the real `crewmill setup --plan --json`, the owner's passkey, and
// the real `crewmill setup --only <step> --owner-passkey -` run it starts,
// which checks the passkey again against the owner keys on factory
// origin/main and makes the step's changes.
//
// The factory runs from a scratch copy whose origin/main registers the test's
// passkey, so the setup run verifies it the way an installation does, against
// a fresh fetch, with no way in for a test key. GitHub is a stand-in `gh` that
// refuses every call and Paseo a stand-in that starts the lead session.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { loadOwnerKeysFromGit } from '../../passkey.ts';
import { PRODUCT_REPO, TASK_PROJECT } from '../../project.ts';
import { stub } from '../../test/product-pin-fixture.ts';
import { readRoster } from '../../product.ts';
import { rosterPath } from '../../seat-state.ts';
import { loadSetupState } from '../../setup/state-file.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import { planCommand, readSetupPlan } from '../src/setup-plan.ts';
import { projectSetup } from '../src/setup-apply.ts';
import { Store } from '../src/store.ts';
import { writeFixture } from '../fixture.ts';
import { makeAssertion, makeKey, ORIGIN } from './passkey-fixture.ts';
import {
  PASEO_LEAD_STUB,
  scratchFactory,
  STARTED_LEAD,
  TAILNET_HOST as HOST,
  TAILNET_OWNER as OWNER,
  tailnetCall,
} from './setup-apply-fixture.ts';
import { bundle } from './bundle.ts';
import { setupHtml } from './page.tsx';

const key = makeKey('iphone', 'cred-apply-e2e');

let dashboard: Dashboard | undefined;
afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

describe('Apply from the setup page to a real setup run', () => {
  test.each([false, true])(
    'the owner’s passkey on the shown plan of the lead step starts and seats the lead, and setup records the yes (draft %s)',
    { timeout: 240_000 },
    async (withDraft) => {
      const root = testTempDir('setup-apply-e2e-');
      const factory = scratchFactory(root, [key.ownerKey]);
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const paseo = join(root, 'paseo');
      for (const dir of [home, paseo]) mkdirSync(dir, { recursive: true });
      stub(bin, 'paseo', PASEO_LEAD_STUB);
      stub(bin, 'gh', 'echo "gh: not available in this test" >&2; exit 1');
      const dashboardConfig = join(root, 'dashboard.json');
      writeFileSync(
        dashboardConfig,
        JSON.stringify({ tailnet_host: HOST, tailnet_https_port: 8445 }),
      );
      // The lead's route, as an earlier run of setup kept it.
      writeFileSync(
        join(home, 'setup-state.json'),
        JSON.stringify({
          version: 1,
          answers: { repo: PRODUCT_REPO, 'lead.model': 'opus' },
          completed: [],
          approvals: [],
        }),
      );
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        FACTORY_HOME: home,
        FACTORY_SCRATCH: join(home, 'scratch'),
        FACTORY_DASHBOARD_CONFIG: dashboardConfig,
        PASEO_STUB_STATE: paseo,
      };
      const data = join(root, 'data');
      writeFixture(data);
      const { setup, setupApply } = projectSetup({
        script: join(factory, 'scripts', 'factory', 'factory.ts'),
        repo: PRODUCT_REPO,
        env,
        cwd: process.env.FACTORY_PRODUCT_DIR,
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

      // The page a refusal links to is served, and reads the real plan.
      const page = await tailnetCall(tailnet, '/setup');
      expect(page.status).toBe(200);
      await setup.refresh();
      const last = setup.status().last;
      if (!last?.ok) throw new Error(`the plan did not load: ${last?.error}`);
      const lead = last.plan.steps.find((step) => step.id === 'lead');
      expect(lead?.digest).toMatch(/^[0-9a-f]{16}$/);
      expect(lead?.approval?.digest).toBe(lead?.digest);
      const digest = lead!.digest!;
      const shown = await tailnetCall(tailnet, '/api/setup');
      expect(setupHtml(JSON.parse(shown.body), true)).toContain(
        `data-step="lead" data-digest="${digest}"`,
      );

      let signedDigest = digest;
      if (withDraft) {
        const draft = {
          repository: PRODUCT_REPO,
          step: 'lead',
          answers: { 'lead.model': 'opus' },
        };
        const invalid = await tailnetCall(tailnet, '/api/setup/preview', {
          ...draft,
          answers: { 'lead.model': false },
        });
        expect(invalid.status).toBe(422);
        expect(JSON.parse(invalid.body).field).toBe('lead.model');
        const before = readFileSync(join(home, 'setup-state.json'), 'utf8');
        const preview = await tailnetCall(tailnet, '/api/setup/preview', draft);
        expect(preview.status).toBe(200);
        const rendered = JSON.parse(preview.body).step;
        expect(rendered.questions).toContainEqual(
          expect.objectContaining({ id: 'lead.model', answer: 'opus' }),
        );
        expect(rendered.previews).toEqual(
          JSON.parse(preview.body).plan.steps[0].previews,
        );
        expect(rendered.apply.offer.digest).toBe(
          JSON.parse(preview.body).plan.steps[0].digest,
        );
        // Read the same scratch installation through the terminal command
        // before any owner signature can update its state.
        const terminal = await planCommand({
          script: join(factory, 'scripts', 'factory', 'factory.ts'),
          repo: PRODUCT_REPO,
          env,
          cwd: process.env.FACTORY_PRODUCT_DIR,
        })(draft);
        expect(terminal.code).toBe(0);
        const cli = readSetupPlan(terminal.stdout).steps[0]!;
        expect(rendered.previews).toEqual(cli.previews);
        expect(rendered.apply.offer.digest).toBe(cli.digest);
        signedDigest = JSON.parse(preview.body).plan.steps[0].digest;
        expect(signedDigest).toMatch(/^[0-9a-f]{16}$/);
        expect(signedDigest).not.toBe(digest);
        expect(readFileSync(join(home, 'setup-state.json'), 'utf8')).toBe(
          before,
        );
        expect(
          (
            await tailnetCall(tailnet, '/api/setup/preview', {
              ...draft,
              repository: 'Other/Shop',
            })
          ).status,
        ).toBe(400);
      }

      // The owner presses Apply and touches their passkey.
      const challenge = await tailnetCall(
        tailnet,
        '/api/setup/apply/challenge',
        {
          step: 'lead',
          digest: signedDigest,
        },
      );
      expect(challenge.status).toBe(200);
      const issued = JSON.parse(challenge.body) as {
        nonce: string;
        challenge: string;
      };
      const applied = await tailnetCall(tailnet, '/api/setup/apply', {
        step: 'lead',
        digest: signedDigest,
        nonce: issued.nonce,
        assertion: makeAssertion(key, issued.challenge),
      });
      expect(applied.status).toBe(202);
      await setupApply!.settled();
      const outcome = setupApply!.status().results.lead!;
      expect(outcome.output).toContain('  lead: done');
      expect(outcome).toMatchObject({ outcome: 'applied', device: 'iphone' });

      // setup made the lead step's changes, and only that step's.
      const calls = readFileSync(join(paseo, 'calls'), 'utf8')
        .split('\x1e')
        .filter(Boolean)
        .map((one) => one.split('\0').slice(0, -1));
      expect(calls.filter(([verb]) => verb === 'run')).toEqual([
        expect.arrayContaining([
          'run',
          '--no-wait',
          '--title',
          `${TASK_PROJECT.name} lead`,
        ]),
      ]);
      expect(readRoster(rosterPath(home))?.lead).toBe(STARTED_LEAD);
      const state = loadSetupState(home);
      expect(state.completed).toEqual(['lead']);
      expect(state.approvals).toEqual([
        expect.objectContaining({
          step: 'lead',
          digest: signedDigest,
          by: 'owner:iphone',
          passkey: expect.objectContaining({
            device: 'iphone',
            nonce: issued.nonce,
            fingerprint: key.ownerKey.fingerprint,
          }),
        }),
      ]);

      // The outcome is on the page once the plan is read again.
      await setup.refresh();
      const after = JSON.parse((await tailnetCall(tailnet, '/api/setup')).body);
      expect(setupHtml(after, true)).toContain(
        'class="setup-result" data-outcome="applied"',
      );

      // The same passkey answer again is refused, by the page and by setup.
      const replay = await tailnetCall(tailnet, '/api/setup/apply', {
        step: 'lead',
        digest: signedDigest,
        nonce: issued.nonce,
        assertion: makeAssertion(key, issued.challenge),
      });
      expect(replay.status).toBe(400);
    },
  );
});
