import { emptyState, foldLines } from '../fold.ts';
/**
 * End-to-end Chromium virtual-authenticator check for dashboard passkey answers
 * (G6 build condition V3):
 *
 * 1. Registers a real ES256 WebAuthn passkey on the simulated tailnet HTTPS origin
 *    for the initial trust root.
 * 2. Answers a routine choice ask with a note in the Inbox: an option button,
 *    Back, the option again, then "Confirm with passkey" (`credentials.get` + UV),
 *    confirming the card moves to Answered with the time, events.jsonl verifies
 *    cleanly from scratch in the fold, and the lead notice carries only slug +
 *    option ID; then answers another with the Other answer field.
 * 3. Turns UV off (`WebAuthn.setUserVerified(..., false)`) and confirms the server
 *    refuses the assertion and leaves the ask open.
 * 4. Replays an assertion made for another ask and confirms the server refuses it
 *    and leaves the target ask open.
 * 5. Opens the local listener (127.0.0.1) and confirms zero answer buttons, no
 *    Passkeys button, and a link from each open card to the tailnet card.
 * 6. Adds a second device through the Passkeys panel, confirmed with the first.
 * 7. Removes the first device through the panel, confirmed with the second.
 *
 * It fails on an uncaught exception in the page. Run locally with Playwright
 * Chromium installed:
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/check-passkey.ts
 */
import { PRODUCT_REPO, PROJECT } from '../project.ts';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { dirname, join } from 'node:path';
import { chromium } from '@playwright/test';
import { factoryPaths } from '../log.ts';
import { notifyDecision } from '../decision-notice.ts';
import {
  loadOwnerKeysFromGit,
  OWNER_KEYS_REL,
  shortFingerprint,
  type OwnerKey,
} from '../passkey.ts';
import { sharedScratchRoot } from '../scratch.ts';
import { current, writeSnapshot } from '../state.ts';
import { Answers } from './src/answers.ts';
import { bundleUi } from './src/bundle.ts';
import { fixtureChat, CHAT_VIEW } from './test/fixtures/chat.ts';
import { createDashboard } from './src/http.ts';
import { OwnerDevices } from './src/owner-devices.ts';
import { Store } from './src/store.ts';

const here = import.meta.dirname;
const RP_ID = 'mac.example.ts.net';
const OWNER_LOGIN = 'owner@example.com';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

// The first dashboard is standalone even when launched by a registered seat.
delete process.env.FACTORY_PROJECT_ID;
delete process.env.FACTORY_INSTALLATION_HOME;
const scratchRoot = process.env.FACTORY_SCRATCH || sharedScratchRoot();
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(join(scratchRoot, 'dash-passkey-e2e-'));
try {
  // Generate an ephemeral self-signed cert for mac.example.ts.net (test only).
  const keyPath = join(scratch, 'key.pem');
  const certPath = join(scratch, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      `/CN=${RP_ID}`,
      '-addext',
      `subjectAltName=DNS:${RP_ID}`,
    ],
    { stdio: 'pipe' },
  );

  const dataDir = join(scratch, 'data');
  mkdirSync(dataDir, { recursive: true });
  const paths = factoryPaths({ FACTORY_HOME: dataDir });
  assert(
    paths.root === dataDir,
    `refusing non-throwaway factory root: ${paths.root}`,
  );
  const now = Date.parse('2026-12-10T05:00:00Z');
  let designHead = 'c'.repeat(40);
  const approval = 'goal-41-' + 'd'.repeat(12);
  const question =
    'Approve goal #41 "One page" as planned in pull request #7 at ' +
    'd'.repeat(8) +
    ', and file its 1 task?';
  const events = [
    {
      v: 1,
      ts: '2026-12-10T04:50:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:fleet-routing',
      title: 'Enable fleet routing?',
      fields: {
        for: 'owner',
        question: 'Enable fleet routing?',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Enable now' },
          { id: '2', label: 'Keep off' },
        ],
        recommend: '1',
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:50:30Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:owner-msg-received',
      title: 'Read the update?',
      fields: {
        for: 'owner',
        question: 'Read the update?',
        answer_kind: 'ack',
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:51:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:second-ask',
      title: 'Second routine ask',
      fields: {
        for: 'owner',
        question: 'Second routine ask',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Yes' },
          { id: '2', label: 'No' },
        ],
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:52:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:third-ask',
      title: 'Third routine ask',
      fields: {
        for: 'owner',
        question: 'Third routine ask',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Approve A' },
          { id: '2', label: 'Approve B' },
        ],
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:53:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:other-choice',
      title: 'Choice ask answered with Other',
      fields: {
        for: 'owner',
        question: 'Choice ask answered with Other',
        summary: 'Confirm free-text Other answer works end to end.',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Option A' },
          { id: '2', label: 'Option B' },
        ],
        recommend: '1',
        recommend_why: 'Default safe choice.',
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:54:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:' + approval,
      title: question,
      fields: {
        for: 'owner',
        question,
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Approve' },
          { id: '2', label: 'Not yet' },
        ],
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:55:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:release',
      title: 'Deploy the release?',
      fields: {
        for: 'owner',
        question: 'Deploy the release?',
        approval: 'production',
        answer_kind: 'choice',
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'decline', label: 'Decline' },
        ],
      },
    },
  ];
  writeFileSync(
    paths.log,
    `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
  );
  writeSnapshot(paths, new Date(now));

  // Front the dashboard's tailnet HTTP port with an HTTPS proxy that mimics Tailscale Serve.
  let tailnetPort = 0;
  const proxy = createHttpsServer(
    {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    },
    (req, res) => {
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: tailnetPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: RP_ID,
            'tailscale-user-login': OWNER_LOGIN,
          },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      req.pipe(upstream);
    },
  );
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  const httpsPort = (proxy.address() as { port: number }).port;
  const origin = `https://${RP_ID}:${httpsPort}`;

  const remote = join(scratch, 'origin.git');
  const work = join(scratch, 'work');
  const git = (args: string[], cwd = work) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(['init', '--bare', '-b', 'main', remote], scratch);
  git(['clone', remote, work], scratch);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  const registryFile = join(work, OWNER_KEYS_REL);
  mkdirSync(dirname(registryFile), { recursive: true });
  const loadKeys = () => loadOwnerKeysFromGit({ repoDir: work });
  let opened = 0;
  let candidate = '';
  const ownerDevices = new OwnerDevices({
    origin,
    logs: () => new Map([[PRODUCT_REPO.toLowerCase(), paths]]),
    loadKeys,
    publish: async ({ registry, content, fingerprint, removal }) => {
      assert(
        registry.commit === git(['rev-parse', 'origin/main']),
        'PR starts at fetched main',
      );
      opened += 1;
      candidate = `owner-key/${fingerprint.slice(0, 16)}${removal ? '-remove' : ''}`;
      git(['switch', '-c', candidate, registry.commit]);
      writeFileSync(registryFile, content);
      git(['add', OWNER_KEYS_REL]);
      git(['commit', '-m', 'Review owner passkey change']);
      git(['push', 'origin', candidate]);
      return `https://github.com/example/factory/pull/${opened}`;
    },
  });
  const land = () => {
    git(['switch', 'main']);
    git(['merge', '--ff-only', candidate]);
    git(['push', 'origin', 'main']);
  };
  const notices: string[] = [];
  const answers = new Answers({
    currentGoal: (slug, text) =>
      slug === approval &&
      text === question &&
      designHead.startsWith(slug.slice(-12)),
    paths,
    origin,
    loadKeys,
    notifyResolved: (ask, event) =>
      notifyDecision(
        {
          roster: { lead: '12345678-1234-4234-8234-123456789abc' },
          env: {},
          out: () => undefined,
          run: (_command, args) => {
            if (args[0] === 'send') notices.push(args[2]!);
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify([
                {
                  id: '12345678-1234-4234-8234-123456789abc',
                  status: 'idle',
                  labels: { team: PROJECT.team, role: 'lead' },
                },
              ]),
            };
          },
        },
        ask,
        event,
      ),
    logRefusal: () => undefined,
  });
  const store = new Store({
    statePath: paths.state,
    logPath: paths.log,
    timeZone: 'UTC',
  });
  const options = {
    ownerDevices,
    access: {
      ownerLogin: OWNER_LOGIN,
      tailnetHost: RP_ID,
      localPort: 0,
    },
    publicDir: join(here, 'public'),
    bundle: await bundleUi(),
  };
  const dashboard = createDashboard({ ...options, store, answers });
  const ports = await dashboard.listen({ local: 0, tailnet: 0 });
  tailnetPort = ports.tailnet;

  const browser = await chromium.launch({
    args: [`--host-resolver-rules=MAP ${RP_ID} 127.0.0.1`],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send(
      'WebAuthn.addVirtualAuthenticator',
      {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      },
    );

    // 1. Seed the initial passkey by the same out-of-band trust root as the factory.
    await page.goto(`${origin}/`);
    const root = await page.evaluate(async (rpId): Promise<OwnerKey> => {
      const credential = (await navigator.credentials.create({
        publicKey: {
          rp: { name: document.title, id: rpId },
          user: {
            id: crypto.getRandomValues(new Uint8Array(16)),
            name: 'mac',
            displayName: 'mac',
          },
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: { userVerification: 'required' },
        },
      })) as PublicKeyCredential;
      const response = credential.response as AuthenticatorAttestationResponse;
      const spki = response.getPublicKey()!;
      const encode = (bytes: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(bytes)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      const fingerprint = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', spki)),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      return {
        device: 'mac',
        credential_id: encode(credential.rawId),
        public_key: encode(spki),
        fingerprint,
      };
    }, RP_ID);
    writeFileSync(registryFile, JSON.stringify([root], null, 2) + '\n');
    git(['add', OWNER_KEYS_REL]);
    git(['commit', '-m', 'Seed out-of-band owner passkey']);
    git(['push', 'origin', 'main']);
    assert(
      loadKeys().keys.length === 1,
      'trust root loaded from committed main',
    );

    const registeredKeys = loadKeys().keys;
    console.log('PASS 1: seeded an initial WebAuthn passkey on committed main');

    const counter = async () =>
      (await cdp.send('WebAuthn.getCredentials', { authenticatorId }))
        .credentials[0]!.signCount;

    const homes = ['planning', 'operations'].map((id) => {
      const home = join(scratch, 'batch-' + id);
      mkdirSync(home);
      const logs = factoryPaths({ FACTORY_HOME: home });
      assert(logs.root === home, 'batch fixture must use its own home');
      const questions = (
        id === 'planning'
          ? [
              ['release-date', 'Have you reviewed the release dates?'],
              ['design-notes', 'Have you read the design notes?'],
            ]
          : [['handoff', 'Have you seen the support handoff?']]
      ).map(([slug, title]) => ({
        ...events[1]!,
        subject: 'ask:' + slug,
        title: title!,
        fields: { ...events[1]!.fields, question: title! },
      }));
      writeFileSync(
        logs.log,
        questions.map((q) => JSON.stringify(q)).join('\n') + '\n',
      );
      writeSnapshot(logs, new Date(now), { ownerProject: id });
      const worker = new Answers({
        project: id,
        paths: logs,
        origin,
        loadKeys,
        logRefusal: () => undefined,
      });
      return {
        id,
        logs,
        questions,
        store: new Store({
          statePath: logs.state,
          logPath: logs.log,
          timeZone: 'UTC',
          project: id,
        }),
        answers: {
          origin,
          recordRefusal: () => undefined,
          issueChallenge: worker.issueChallenge.bind(worker),
          submitAnswer: worker.submitAnswer.bind(worker),
          prepare: (body: unknown) => worker.prepare(body),
          commit: (body: unknown) => worker.commit(body),
        },
      };
    });
    const multi = createDashboard({
      ...options,
      access: { ...options.access },
      projects: homes,
    });
    try {
      tailnetPort = (await multi.listen({ local: 0, tailnet: 0 })).tailnet;
      await page.goto(origin + '/?project=planning');
      await page.locator('article.ask').nth(2).waitFor();
      assert(
        (await page.locator('article.ask').count()) === 3,
        'every project sees all three questions',
      );
      await page.goto(origin + '/?project=operations');
      await page.locator('article.ask').nth(2).waitFor();
      const before = await counter();
      for (const home of homes)
        for (const item of home.questions) {
          await page
            .locator('article.ask')
            .filter({ hasText: item.title })
            .getByRole('button', { name: 'Acknowledge' })
            .click();
        }
      const review = page.getByRole('article', { name: 'Review answers' });
      await review.locator('.draft-answer').nth(2).waitFor();
      assert(
        (await review.locator('.draft-answer').count()) === 3,
        'three decisions on the review page',
      );
      assert((await counter()) === before, 'drafts must stay unsigned');
      if (process.env.FACTORY_SCREENSHOTS) {
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.evaluate(() => document.fonts.ready.then(() => true));
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
            'review fits the viewport',
          );
          await page.screenshot({
            path: join(
              process.env.FACTORY_SCREENSHOTS,
              'inbox-' + width + '.png',
            ),
            fullPage: true,
          });
        }
      }
      await review.getByRole('button', { name: /Confirm all/ }).click();
      await review
        .getByText('Recorded', { exact: true })
        .nth(2)
        .waitFor({ timeout: 30000 });
      assert(
        (await counter()) === before + 1,
        'three answers require exactly one passkey use',
      );
      for (const home of homes) {
        const lines = readFileSync(home.logs.log, 'utf8').trim().split('\n');
        const opened = lines.slice(0, home.questions.length);
        assert(
          lines.length === opened.length * 2,
          'each question has one resolve',
        );
        for (const line of lines.slice(opened.length)) {
          const event = JSON.parse(line);
          assert(
            event.fields.passkey.batch.items.length === 3,
            'each answer retains all three items',
          );
          const replay = emptyState();
          foldLines(replay, [...opened, line], {
            ownerProject: home.id,
            ownerKeys: registeredKeys,
            ownerOrigin: origin,
          });
          assert(
            replay.subjects[event.subject]?.state === 'resolved',
            'independent replay verifies the item',
          );
        }
      }
    } finally {
      await multi.close();
      tailnetPort = ports.tailnet;
      await page.goto(origin + '/');
    }

    console.log(
      'PASS: one WebAuthn approval recorded three independently verifiable answers across two projects',
    );
    // 2. Answer ask:fleet-routing through the 3-step confirm flow (option -> confirm -> back -> confirm -> passkey).
    const secretNote = 'Chromium e2e private note';
    const card = page.locator('main article.ask#ask-fleet-routing');
    await card.locator('.ask-note').fill(secretNote);
    await card.locator('button.option-btn[data-option-id="1"]').click();
    // Clicking an option opens the confirm step without answering yet.
    const confirmBox = page.getByRole('article', { name: 'Review answers' });
    await confirmBox.waitFor({ state: 'visible' });
    assert(
      (await confirmBox
        .locator('.ask-confirm-summary strong')
        .textContent()) === 'Enable now',
      'confirm step must name the chosen option',
    );
    assert(
      (await confirmBox.locator('.ask-confirm-note').textContent()) ===
        `Note: ${secretNote}`,
      'confirm step must display the entered note',
    );
    assert(
      current(paths, { ownerKeys: registeredKeys, ownerOrigin: origin })
        .subjects['ask:fleet-routing']!.state === 'open',
      'ask must remain open before clicking Confirm with passkey',
    );
    // Going back restores option buttons and preserves the note.
    await confirmBox.getByRole('button', { name: 'Back' }).click();
    await card.locator('.ask-controls').waitFor({ state: 'visible' });
    assert(
      (await card.locator('.ask-note').inputValue()) === secretNote,
      'going back must preserve the note',
    );
    // Choose again and confirm with passkey.
    await card.locator('button.option-btn[data-option-id="1"]').click();
    await confirmBox.waitFor({ state: 'visible' });
    await confirmBox.getByRole('button', { name: /Confirm all \(1\)/ }).click();
    const answeredRow = page.locator(
      '.answered-asks [data-key="answered:ask:fleet-routing"]',
    );
    await answeredRow.waitFor({ timeout: 10_000 });
    assert(
      (await card.count()) === 0,
      'answered card must leave Waiting on you without manual reload',
    );
    const answeredTime =
      (await answeredRow.locator('.when > time').textContent()) ?? '';
    const answeredText = (await answeredRow.textContent()) ?? '';
    assert(
      answeredText.includes('Enable now') && /\bP[SD]T$/.test(answeredTime),
      `answered row must include answer and Seattle time, got time=${answeredTime} text=${answeredText}`,
    );
    const folded = current(paths, {
      ownerKeys: registeredKeys,
      ownerOrigin: origin,
    });
    assert(
      folded.subjects['ask:fleet-routing']!.state === 'resolved',
      'ask:fleet-routing resolved in fold',
    );
    assert(
      folded.subjects['ask:fleet-routing']!.fields.answered_by === 'owner:mac',
      'answered_by is owner:mac',
    );
    assert(
      notices.length === 1 &&
        notices[0] === 'OWNER ANSWER: ask:fleet-routing option:1',
      `lead notice must contain only slug+option, got ${JSON.stringify(notices)}`,
    );
    assert(!notices[0]!.includes(secretNote), 'note leaked to lead notice');
    console.log(
      'PASS 2: real WebAuthn ES256 answer verified through confirm/back flow & moved to Answered in Seattle time',
    );

    // 2b. Answer ask:other-choice with the Other answer free-text field.
    const otherText = 'Defer until next week';
    const otherCard = page.locator('main article.ask#ask-other-choice');
    await otherCard.locator('#ask-other-other-choice').fill(otherText);
    await otherCard.getByRole('button', { name: 'Use other answer' }).click();
    const otherConfirm = page.getByRole('article', { name: 'Review answers' });
    await otherConfirm.waitFor({ state: 'visible' });
    assert(
      (await otherConfirm
        .locator('.ask-confirm-summary strong')
        .textContent()) === `Other: ${otherText}`,
      'confirm step must name Other answer text',
    );
    await otherConfirm
      .getByRole('button', { name: /Confirm all \(1\)/ })
      .click();
    const otherAnsweredRow = page.locator(
      '.answered-asks [data-key="answered:ask:other-choice"]',
    );
    await otherAnsweredRow.waitFor({ timeout: 10_000 });
    const otherRowTime =
      (await otherAnsweredRow.locator('.when > time').textContent()) ?? '';
    const otherRowText = (await otherAnsweredRow.textContent()) ?? '';
    assert(
      otherRowText.includes(`Other: ${otherText}`) &&
        /\bP[SD]T$/.test(otherRowTime),
      `answered row must show Other text and Seattle time, got time=${otherRowTime} text=${otherRowText}`,
    );
    const foldedOther = current(paths, {
      ownerKeys: registeredKeys,
      ownerOrigin: origin,
    });
    assert(
      foldedOther.subjects['ask:other-choice']!.fields.answer === 'other' &&
        foldedOther.subjects['ask:other-choice']!.fields.answer_text ===
          otherText,
      'other answer and answer_text verified in fold',
    );
    assert(
      notices[1] ===
        'OWNER ANSWER: ask:other-choice option:other (read with crewmill-task show ask:other-choice)',
      `lead notice for other must contain identifiers only, got ${JSON.stringify(notices[1])}`,
    );
    console.log(
      'PASS 2b: choice ask Other free-text answer verified & moved to Answered without reload',
    );

    // An acknowledgement can be confirmed on its own too.
    const message = page.locator('main article.ask#ask-owner-msg-received');
    const priorCount = await counter();
    const priorLog = readFileSync(paths.log, 'utf8');
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await message.getByRole('button', { name: 'Acknowledge' }).click();
      const review = page.getByRole('article', { name: 'Review answers' });
      const confirmOne = review.getByRole('button', {
        name: /Confirm all \(1\)/,
      });
      await confirmOne.waitFor();
      assert(
        await confirmOne.evaluate((button) => {
          const box = button.getBoundingClientRect();
          const center = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          return (
            box.top >= 0 &&
            box.bottom <= innerHeight &&
            box.left >= 0 &&
            box.right <= innerWidth &&
            button.contains(center)
          );
        }),
        'confirm one must be in view without scrolling at ' + width + 'px',
      );
      assert(
        readFileSync(paths.log, 'utf8') === priorLog,
        'acknowledgement must leave the log untouched until confirmation',
      );
      assert(
        (await counter()) === priorCount,
        'acknowledgement stays unsigned before confirmation',
      );
      if (width === 390) {
        const warning = page.waitForEvent('dialog');
        // A dismissed beforeunload never commits a navigation, so there is
        // no load event to wait for. Wait for the actual warning instead.
        await page.evaluate(() => {
          setTimeout(() => location.reload(), 0);
        });
        const dialog = await warning;
        assert(
          dialog.type() === 'beforeunload',
          'reload must warn before dropping a draft',
        );
        await dialog.dismiss();
        await confirmOne.waitFor();
        assert(
          (await counter()) === priorCount,
          'dismissing the warning must not sign',
        );
        await page.evaluate(() => {
          location.hash = 'activity';
        });
        await review.waitFor({ state: 'detached' });
        await page.evaluate(() => {
          location.hash = 'inbox';
        });
        await confirmOne.waitFor();
        assert(
          readFileSync(paths.log, 'utf8') === priorLog,
          'cancelled navigation keeps the draft unsigned',
        );
        await review.getByRole('button', { name: 'Back' }).click();
      } else {
        await confirmOne.click();
      }
    }
    await message.waitFor({ state: 'detached', timeout: 10000 });
    const signedMessage = current(paths, {
      ownerKeys: registeredKeys,
      ownerOrigin: origin,
    });
    assert(
      signedMessage.subjects['ask:owner-msg-received']!.fields.answer === 'ack',
      'one confirmation must record the signed owner acknowledgement',
    );
    assert(
      (await counter()) === priorCount + 1,
      'one acknowledgement must use exactly one passkey',
    );
    const ackEvent = JSON.parse(
      readFileSync(paths.log, 'utf8').trim().split('\n').at(-1)!,
    );
    assert(
      ackEvent.op === 'resolve' &&
        ackEvent.subject === 'ask:owner-msg-received' &&
        ackEvent.fields.passkey.batch.items.length === 1,
      'the log must hold the signed acknowledgement',
    );
    console.log(
      'PASS 2c: one confirmation and passkey acknowledged the owner message',
    );
    // The project and lead are disposable. Use the registered credential and real answer routes.
    let changed = false;
    const goal = { id: '41', title: 'One page', state: 'open' };
    await page.route('**/api/goals*', (route) =>
      route.fulfill({
        json: {
          goal,
          goals: [goal],
          repo: PRODUCT_REPO,
          roles: ['backend'],
          checkedAt: new Date().toISOString(),
          choices: [7],
          pull: 7,
          design: {
            head: designHead,
            problems: [],
            check: {
              errors: [],
              tasks: [
                {
                  key: 'page',
                  title: changed ? 'All settings' : 'One page',
                  role: 'backend',
                  size: 'M',
                  acceptance: ['Complete'],
                  depends: [],
                },
              ],
            },
          },
          ask: { slug: 'goal-41-' + designHead.slice(0, 12), state: 'open' },
          issues: [],
        },
      }),
    );
    const sent: string[] = [];
    await page.route('**/api/chat/challenge*', (route) =>
      route.fulfill({
        json: {
          nonce: 'scratch',
          preview: 'Proposed outcome',
          rpId: RP_ID,
          timeoutMs: 10000,
          allowCredentials: [root.credential_id],
          challenge: Buffer.alloc(32, 2).toString('base64url'),
        },
      }),
    );
    await page.route('**/api/chat/send*', (route) => {
      const payload = route.request().postDataJSON();
      if (!payload.assertion?.signature || payload.role !== 'lead')
        return route.abort();
      sent.push(payload.goal.kind);
      return route.fulfill({ json: { ok: true, issue: '41' } });
    });
    await page.evaluate(() => {
      location.hash = 'plan/goals';
    });
    const goals = page.locator('.goals-page');
    const clickGoal = (name: string) =>
      goals.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
    await clickGoal('New goal');
    await goals.locator('textarea').fill(goal.title);
    await clickGoal('Preview goal');
    await clickGoal('Confirm with passkey');
    await goals.locator('fieldset input').first().fill('All settings');
    await clickGoal('Request revision');
    await clickGoal('Check and preview revision');
    await clickGoal('Confirm with passkey');
    await goals
      .getByText(/Waiting for the lead to revise/)
      .waitFor({ timeout: 5000 });
    assert(
      sent.join(',') === 'create,revise',
      'goal entry and revision signed',
    );
    changed = true;
    const checkedHead = 'd'.repeat(40);
    designHead = 'e'.repeat(40);
    await clickGoal('Refresh');
    await goals
      .locator('code')
      .filter({ hasText: designHead })
      .waitFor({ timeout: 5000 });
    assert(
      (await goals.locator('article.ask').count()) === 0,
      'a pushed design hides an old ask',
    );
    designHead = checkedHead;
    await clickGoal('Refresh');
    await goals
      .locator('code')
      .filter({ hasText: designHead })
      .waitFor({ timeout: 5000 });
    await goals.getByLabel('I reviewed this head').check();
    const goalCard = goals.locator('article.ask');
    await goalCard.locator('.ask-note').fill('Reviewed the revision.');
    await goalCard.locator('button.option-btn[data-option-id="1"]').click();
    await goalCard
      .getByRole('button', { name: 'Confirm with passkey' })
      .click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('.goals-page')
          ?.textContent?.includes('Answered.') ||
        document
          .querySelector('.goals-page')
          ?.textContent?.includes('Waiting for lead'),
      undefined,
      { timeout: 8000 },
    );
    assert(
      current(paths, { ownerKeys: registeredKeys, ownerOrigin: origin })
        .subjects['ask:' + approval]?.state === 'resolved',
      'approval persisted with a verified passkey',
    );
    await page.unroute('**/api/goals*');
    await page.unroute('**/api/chat/challenge*');
    await page.unroute('**/api/chat/send*');
    await page.evaluate(() => {
      location.hash = 'inbox';
    });
    console.log('PASS: signed goal flow in Plan');

    // 3. UV off: server MUST refuse assertion and leave ask:second-ask open.
    await cdp.send('WebAuthn.setUserVerified', {
      authenticatorId,
      isUserVerified: false,
    });
    const uvResult = await page.evaluate(async () => {
      const chRes = await fetch('/api/ask/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ask: 'second-ask', answer: '1', note: '' }),
      });
      const ch = await chRes.json();
      const b64ToBytes = (s: string) => {
        const p = s.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(p + '='.repeat((4 - (p.length % 4)) % 4));
        return Uint8Array.from(bin, (c) => c.charCodeAt(0));
      };
      const bytesToB64 = (b: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(b)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/g, '');
      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge: b64ToBytes(ch.challenge),
          rpId: ch.rpId,
          userVerification: 'discouraged',
          allowCredentials: ch.allowCredentials.map((id: string) => ({
            type: 'public-key',
            id: b64ToBytes(id),
          })),
        },
      })) as PublicKeyCredential;
      const resp = cred.response as AuthenticatorAssertionResponse;
      const ans = await fetch('/api/ask/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ask: 'second-ask',
          answer: '1',
          note: '',
          nonce: ch.nonce,
          assertion: {
            credential_id: bytesToB64(cred.rawId),
            authenticator_data: bytesToB64(resp.authenticatorData),
            client_data_json: bytesToB64(resp.clientDataJSON),
            signature: bytesToB64(resp.signature),
          },
        }),
      });
      return { status: ans.status, body: await ans.json() };
    });
    assert(
      uvResult.status === 403,
      `expected 403 with UV off, got ${uvResult.status}`,
    );
    assert(
      current(paths, { ownerKeys: registeredKeys, ownerOrigin: origin })
        .subjects['ask:second-ask']!.state === 'open',
      'ask:second-ask must stay open when UV is off',
    );
    console.log('PASS 3: UV-off virtual authenticator assertion refused (403)');

    // 4. Assertion made for ask:second-ask replayed against ask:third-ask -> refused.
    await cdp.send('WebAuthn.setUserVerified', {
      authenticatorId,
      isUserVerified: true,
    });
    const replayResult = await page.evaluate(async () => {
      const b64ToBytes = (s: string) => {
        const p = s.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(p + '='.repeat((4 - (p.length % 4)) % 4));
        return Uint8Array.from(bin, (c) => c.charCodeAt(0));
      };
      const bytesToB64 = (b: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(b)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/g, '');
      const chSecond = await (
        await fetch('/api/ask/challenge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ask: 'second-ask', answer: '1', note: '' }),
        })
      ).json();
      const chThird = await (
        await fetch('/api/ask/challenge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ask: 'third-ask', answer: '1', note: '' }),
        })
      ).json();
      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge: b64ToBytes(chSecond.challenge),
          rpId: chSecond.rpId,
          userVerification: 'required',
          allowCredentials: chSecond.allowCredentials.map((id: string) => ({
            type: 'public-key',
            id: b64ToBytes(id),
          })),
        },
      })) as PublicKeyCredential;
      const resp = cred.response as AuthenticatorAssertionResponse;
      const ans = await fetch('/api/ask/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ask: 'third-ask',
          answer: '1',
          note: '',
          nonce: chThird.nonce,
          assertion: {
            credential_id: bytesToB64(cred.rawId),
            authenticator_data: bytesToB64(resp.authenticatorData),
            client_data_json: bytesToB64(resp.clientDataJSON),
            signature: bytesToB64(resp.signature),
          },
        }),
      });
      return { status: ans.status, body: await ans.json() };
    });
    assert(
      replayResult.status === 403,
      `expected 403 for cross-ask assertion, got ${replayResult.status}`,
    );
    assert(
      current(paths, { ownerKeys: registeredKeys, ownerOrigin: origin })
        .subjects['ask:third-ask']!.state === 'open',
      'ask:third-ask must stay open on cross-ask assertion',
    );
    console.log('PASS 4: assertion for another ask refused (403)');

    // 5. Local port has zero answer buttons/passkey controls and links each open card to tailnetOrigin.
    const localPage = await context.newPage();
    const localResponse = await localPage.goto(
      `http://127.0.0.1:${ports.local}/`,
    );
    assert(
      localResponse?.ok(),
      'local dashboard HTTP ' + localResponse?.status(),
    );
    await localPage.locator('main article.ask').first().waitFor();
    assert(
      (await localPage.locator('button[aria-label="Passkeys"]').count()) ===
        0 && (await localPage.locator('.passkeys').count()) === 0,
      'local port must have no Passkeys button or panel',
    );
    assert(
      (await localPage.locator('.ask-controls, .ask-note').count()) === 0,
      'local port must have no answer controls',
    );
    assert(
      (await localPage.locator('.option-btn').count()) === 0,
      'local port must have no .option-btn',
    );
    assert(
      (await localPage.locator('.ask-confirm').count()) === 0,
      'local port must have no .ask-confirm',
    );
    const localLink = localPage.locator('article#ask-second-ask a.button', {
      hasText: 'Answer with your passkey',
    });
    assert(
      (await localLink.count()) === 1 &&
        (await localLink.getAttribute('href')) === `${origin}/#ask-second-ask`,
      'local open card must link to the same card on configured tailnetOrigin',
    );
    console.log(
      'PASS 5: local port shows zero passkey controls and links open cards to configured tailnetOrigin',
    );

    const localRelease = localPage.locator('article#ask-release');
    await localRelease.getByText('Production change.').waitFor();
    assert(
      (await localRelease.locator('a.button').getAttribute('href')) ===
        `${origin}/#ask-release`,
      'local production link opens the same tailnet ask',
    );
    const release = page.locator('main article#ask-release');
    await release.getByText('Production change.').waitFor();
    await release.locator('[data-option-id="approve"]').click();
    await release.getByText('Confirm production change: Approve').waitFor();
    assert(
      current(paths).subjects['ask:release']?.state === 'open',
      'review alone cannot approve a production change',
    );
    await release.getByRole('button', { name: 'Confirm with passkey' }).click();
    await page
      .locator('.answered-asks [data-key="answered:ask:release"]')
      .waitFor({ timeout: 8000 });
    const resolved = current(paths, {
      ownerKeys: registeredKeys,
      ownerOrigin: origin,
    }).subjects['ask:release'];
    assert(
      resolved?.state === 'resolved' &&
        resolved.fields.answer === 'approve' &&
        resolved.fields.answered_by === 'owner:mac',
      'production answer verifies on replay',
    );
    console.log('PASS: individual production approval with a passkey');

    const panel = page.locator('dialog.panel[open] .passkeys');
    const openPanel = async () => {
      await page.click('.bar button[aria-label="Passkeys"]');
      // The panel lists the registered devices once it has read them.
      await panel
        .getByLabel('Device name')
        .and(page.locator(':enabled'))
        .waitFor();
    };
    const confirm = panel.getByRole('button', {
      name: 'Confirm with a registered passkey',
    });
    const status = panel.locator('.ask-status');
    await openPanel();
    await panel.getByLabel('Device name').fill('phone');
    await panel.getByRole('button', { name: 'Add a device' }).click();
    await confirm.waitFor();
    const additionStatus = (await status.textContent()) ?? '';
    assert(
      /^Add phone · (?:[0-9A-F]{4}-){3}[0-9A-F]{4}$/.test(additionStatus),
      'show the new device and fingerprint before confirmation',
    );
    assert(opened === 0, 'clicking Add a device must not open a PR');
    await confirm.click();
    const prLink = panel.getByRole('link', {
      name: 'Open factory pull request',
    });
    await prLink.waitFor();
    assert(
      (await prLink.getAttribute('href')) ===
        'https://github.com/example/factory/pull/1',
      'show the add PR link',
    );
    assert(
      loadKeys().keys.length === 1,
      'opening a PR does not enroll the device',
    );
    land();
    const joinedKeys = loadKeys().keys;
    assert(
      joinedKeys.length === 2 && joinedKeys[1]?.device === 'phone',
      'confirmed device becomes active on main',
    );
    assert(
      additionStatus.endsWith(shortFingerprint(joinedKeys[1].fingerprint)),
      'displayed fingerprint matches the committed key',
    );
    console.log(
      'PASS 6: add device with a real WebAuthn assertion and a reviewed-branch Git origin',
    );
    // Reopened, the panel reads the devices again: both are registered now.
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    await openPanel();
    const target = panel.getByLabel('Registered device');
    await target.and(page.locator(':enabled')).waitFor();
    await target.selectOption(root.fingerprint);
    const reason = panel.getByLabel('Reason for removal');
    await reason.selectOption('compromised');
    const warning = panel.locator('p.pen', {
      hasText: 'Compromise invalidates all answers',
    });
    assert(
      await warning.isVisible(),
      'compromise warns that signed decisions can reopen',
    );
    await reason.selectOption('removed');
    assert(
      !(await warning.isVisible()),
      'routine removal hides the compromise warning',
    );
    await panel.getByRole('button', { name: 'Remove a device' }).click();
    await confirm.waitFor();
    assert(
      (await status.textContent()) ===
        `Remove mac · ${shortFingerprint(root.fingerprint)}`,
      'show the exact removal target',
    );
    await confirm.click();
    await prLink.waitFor();
    assert(
      (await prLink.getAttribute('href')) ===
        'https://github.com/example/factory/pull/2',
      'show the removal PR link',
    );
    assert(
      loadKeys().keys.length === 2,
      'opening a PR does not revoke the device',
    );
    land();
    const remaining = loadKeys().keys;
    assert(
      remaining.length === 1 && remaining[0]?.device === 'phone',
      'removal leaves the other device active',
    );
    console.log(
      'PASS 7: remove the initial device with a real assertion from the added device',
    );
    // Give the composer two isolated projects on the test origin.
    const chatDashboard = createDashboard({
      ...options,
      projects: [
        {
          id: 'one',
          store: new Store({
            statePath: paths.state,
            logPath: paths.log,
            timeZone: 'UTC',
          }),
          chat: { ...fixtureChat(), origin },
        },
        {
          id: 'two',
          store: new Store({
            statePath: join(scratch, 'other-state.json'),
            logPath: join(scratch, 'other-events.jsonl'),
            timeZone: 'UTC',
          }),
          chat: { ...fixtureChat(), origin },
        },
      ],
    });
    try {
      tailnetPort = (await chatDashboard.listen({ local: 0, tailnet: 0 }))
        .tailnet;
      // The isolated HTTPS listener and the registered virtual credential
      // exercise the actual composer. A rotated lead must get a new review.
      await page.goto(origin + '/?project=one');
      let lead = CHAT_VIEW.session!.id;
      let challenges = 0;
      const challengeCount = () => challenges;
      let resume: (() => void) | undefined;
      let pending: Promise<void> | undefined;
      function delayRead() {
        pending = new Promise<void>((resolve) => {
          resume = resolve;
        });
      }
      await page.route('**/api/chat?*', async (route) => {
        await pending;
        await route.fulfill({
          json: {
            ...CHAT_VIEW,
            sendable: true,
            session: { ...CHAT_VIEW.session, id: lead },
            version: lead,
          },
        });
      });
      await page.route('**/api/chat/challenge*', (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        assert(
          new URL(request.url()).searchParams.get('project') === 'one' &&
            body.role === 'lead' &&
            body.session ===
              (challenges === 0 ? CHAT_VIEW.session!.id : lead) &&
            body.text === 'Scratch draft',
          'Preview must identify the original project, role, session and exact draft',
        );
        challenges++;
        if (challenges === 1) {
          lead = 'replacement';
          delayRead();
          return route.fulfill({
            status: 409,
            json: { error: 'Recipient changed' },
          });
        }
        return route.fulfill({
          json: {
            nonce: 'scratch',
            preview: 'Scratch draft',
            rpId: RP_ID,
            timeoutMs: 10000,
            allowCredentials: [root.credential_id],
            challenge: Buffer.alloc(32, 2).toString('base64url'),
          },
        });
      });
      await page.route('**/api/chat/send*', (route) => {
        const body = route.request().postDataJSON();
        assert(
          body.assertion?.signature &&
            body.session === lead &&
            body.role === 'lead' &&
            body.text === 'Scratch draft' &&
            new URL(route.request().url()).searchParams.get('project') ===
              'one',
          'Signed send must use the reviewed session and project',
        );
        delayRead();
        return route.fulfill({
          status: 503,
          json: { error: 'Process disconnected' },
        });
      });
      await page
        .getByRole('button', { name: 'Lead chat', exact: true })
        .click();
      const form = page.locator('.chat-form');
      const draft = form.locator('textarea');
      await draft.fill('Scratch draft');
      await form.locator('button').click();
      await form.getByText('Recipient changed').waitFor();
      assert(
        await form.locator('button').isDisabled(),
        '409 must hold send during roster refresh',
      );
      resume!();
      const review = page
        .locator('.chat-panel')
        .getByRole('button', { name: /Review draft/ });
      await review.waitFor({ timeout: 6500 });
      await draft.press('Control+Enter');
      assert(
        challengeCount() === 1 &&
          (await form.locator('button').isDisabled()) &&
          (await draft.inputValue()) === 'Scratch draft',
        'Roster change needs review and preserves draft',
      );
      await review.click();
      assert(
        await form.locator('button').isEnabled(),
        'Review enables a separate send',
      );
      await form.locator('button').click();
      await form.getByText('Process disconnected').waitFor({ timeout: 8000 });
      assert(
        await form.locator('button').isDisabled(),
        '503 must hold retry until readback',
      );
      resume!();
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>('.chat-form button')
            ?.disabled === false,
      );
      assert(
        (await draft.inputValue()) === 'Scratch draft' &&
          challengeCount() === 2,
        'Uncertain delivery preserves the text for verification',
      );
      if (
        await page.locator('.chat-panel').evaluate((el) => el.matches(':modal'))
      )
        await page.locator('.chat-panel [aria-label="Close"]').click();
      await page.getByLabel('Project', { exact: true }).selectOption('two');
      await page.waitForURL('**/?project=two');
      await page
        .getByRole('button', { name: 'Lead chat', exact: true })
        .click();
      await draft.waitFor();
      assert(
        (await draft.inputValue()) === '' && challengeCount() === 2,
        'Project switch cannot carry the draft to another lead',
      );
    } finally {
      tailnetPort = ports.tailnet;
      await chatDashboard.close();
    }
    assert(pageErrors.length === 0, `the page threw: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
    await dashboard.close();
    proxy.close();
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
