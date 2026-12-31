import { spawn } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { createSign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Runner } from '../runner.ts';
import { publisherProblem } from './publisher.ts';
import { register, convert, verifySettings, appSettings } from './manifest.ts';
import {
  PublisherRefusal,
  ensure,
  preflight,
  sameOwner,
  readApi,
} from './publisher-preflight.ts';

type Plan = ReturnType<typeof preflight>;
type App = Awaited<ReturnType<typeof convert>>;
type Github = (
  path: string,
  authorization: string,
  method?: string,
) => Promise<unknown>;

export async function github(
  path: string,
  authorization: string,
  method = 'GET',
) {
  const response = await fetch('https://api.github.com/' + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + authorization,
      Accept: 'application/vnd.github+json',
    },
  });
  ensure(
    response.ok,
    'GitHub refused an authenticated App or installation request.',
  );
  if (method === 'DELETE') return null;
  return response.json();
}

function minimal(permissions: Record<string, string>, events: unknown) {
  return (
    isDeepStrictEqual(permissions, { checks: 'write', metadata: 'read' }) &&
    isDeepStrictEqual(events, [])
  );
}

function jwt(app: App) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const data =
    encode({ alg: 'RS256', typ: 'JWT' }) +
    '.' +
    encode({ iat: now - 60, exp: now + 300, iss: String(app.id) });
  return (
    data +
    '.' +
    createSign('RSA-SHA256').update(data).sign(app.pem, 'base64url')
  );
}

export function identity(app: App, plan: Plan) {
  verifySettings(app);
  ensure(
    Number.isSafeInteger(app.id) &&
      app.id > 0 &&
      app.slug === plan.slug &&
      sameOwner(app.owner, plan.owner) &&
      minimal(app.permissions, app.events),
    'App identity, permissions or subscriptions differ from approval.',
  );
}

export async function installation(
  api: Github,
  auth: string,
  app: App,
  plan: Plan,
) {
  const current = await api('app', auth);
  ensure(current && typeof current === 'object' && 'id' in current);
  identity(current as App, plan);
  ensure(current.id === app.id, 'App ID changed after conversion.');
  const installs = await api('app/installations?per_page=100', auth);
  ensure(
    Array.isArray(installs) && installs.length === 1,
    'Expected exactly one installation.',
  );
  const install = installs[0];
  ensure(
    install.app_id === app.id &&
      sameOwner(install.account, plan.owner) &&
      install.target_type === plan.owner.type &&
      install.repository_selection === 'selected' &&
      install.suspended_at === null &&
      Number.isSafeInteger(install.id) &&
      minimal(install.permissions, install.events),
    'Installation identity, selection, status or grants differ from approval.',
  );
  const result = await api(
    'app/installations/' + install.id + '/access_tokens',
    auth,
    'POST',
  );
  ensure(
    result &&
      typeof result === 'object' &&
      'token' in result &&
      typeof result.token === 'string' &&
      result.token.length > 0,
    'GitHub returned no probe token.',
  );
  try {
    const selected = await api(
      'installation/repositories?per_page=100',
      result.token,
    );
    ensure(
      selected &&
        typeof selected === 'object' &&
        'total_count' in selected &&
        'repositories' in selected &&
        Array.isArray(selected.repositories) &&
        selected.total_count === 1 &&
        selected.repositories.length === 1 &&
        selected.repositories[0].id === plan.id &&
        selected.repositories[0].full_name === plan.repo,
      'Installation must include exactly the approved repository.',
    );
  } finally {
    await api('installation/token', result.token, 'DELETE');
  }
}

function clearKey(app: App | undefined) {
  if (!app) return;
  if (Buffer.isBuffer(app.pem)) app.pem.fill(0);
  app.pem = '';
}

const clientSecretCheck =
  'Leave the generated client secret in place. The command discards its copy and nothing in the publisher uses it. Stop if you see a second or unrecognized client secret.';

export function recovery(stage: string) {
  if (stage === 'uploaded')
    return 'Check the environment key metadata and App ID. Finish missing pins manually and resume with doctor --publisher on fresh heads. Never replace the uploaded key.';
  if (stage === 'installation')
    return `The App is registered. The environment key was not written and the in-memory copy was cleared. ${clientSecretCheck} If the environment key is missing, remove the unused App before starting over.`;
  if (stage === 'registered')
    return `Inspect the App. ${clientSecretCheck} Check environment key metadata. If the private key is missing, remove the unused App. If present, keep it and finish the ID and probes manually.`;
  return 'Stop. Run doctor --publisher and inspect existing registrations before any new attempt.';
}

// Keep the terminal responsive to SIGINT while gh is encrypting or
// uploading. Await process exit even when interrupted. A server-side write
// can outlive the client and its exit status cannot settle that question.
export async function uploadKey(
  args: string[],
  key: Buffer,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  return new Promise<boolean>((resolve) => {
    const child = spawn('gh', args, {
      env: {
        ...process.env,
        GH_HOST: 'github.com',
        GH_DEBUG: '',
        GH_PROMPT_DISABLED: '1',
      },
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 90000,
      signal,
    });
    let failed = false;
    child.on('error', () => {
      failed = true;
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => resolve(code === 0 && !failed));
    child.stdin.end(key);
  });
}

function uploadRecovery(run: Runner, repo: string) {
  try {
    const result = readApi(
      run,
      'repos/' + repo + '/environments/review-gates/secrets',
    );
    if (
      result.total_count === result.secrets.length &&
      result.secrets.some((s) => s.name === 'REVIEW_GATES_APP_KEY')
    )
      return 'Upload result was uncertain. GitHub now lists the key. Keep it, verify the App and finish the App ID and pins manually. Resume with doctor --publisher.';
    if (result.total_count === 0 && result.secrets.length === 0)
      return 'Upload result unknown. Key missing on readback. Inspect the installed App and recheck the environment before manual recovery. Never retry the upload automatically.';
  } catch {
    // A read failure proves neither presence nor absence.
  }
  return 'Upload result unknown. Check the installed App and environment key metadata manually before any further write.';
}

// A synchronous gh read can leave SIGINT waiting for the poll phase.
// The first immediate may run in this turn's check phase. A second forces
// a poll before control returns to either environment write.
async function beforeWrite(signal?: AbortSignal) {
  await setImmediate();
  await setImmediate();
  signal?.throwIfAborted();
}

export async function firstApp(
  run: Runner,
  [repo, passing, failing]: string[],
  ask: (message: string) => Promise<string>,
  out: (line: string) => void,
  flow = { register, convert, github, jwt, uploadKey },
  checkpoint: (id: number, stage: string) => void,
  signal?: AbortSignal,
) {
  let stage = 'initial';
  let step = 'publisher diagnosis';
  let app: App | undefined;
  try {
    ensure(
      repo &&
        passing &&
        failing &&
        /^[a-f0-9]{40}$/.test(passing) &&
        /^[a-f0-9]{40}$/.test(failing) &&
        passing !== failing,
      'Supply two distinct disposable head SHAs.',
    );
    if (!publisherProblem(run, repo, passing, failing)) {
      out('Reuse the verified publisher.');
      return 0;
    }
    step = 'main protection checks';
    const plan = preflight(run, repo);
    ensure(plan.placeholder === 1, 'Existing App pin. Repair manually.');
    const env = 'repos/' + repo + '/environments/review-gates';
    const settings = appSettings(plan.owner) + plan.slug;
    out(
      `Review main ${plan.sha}. Private ${plan.slug} for ${plan.owner.type} ${plan.owner.login} (${plan.owner.id}), Checks write and Metadata read only. Install only on ${repo} (${plan.id}). Create review-gates secret REVIEW_GATES_APP_KEY and variable REVIEW_GATES_APP_ID.`,
    );
    ensure(
      (await ask(
        'Confirm no prior registration or installation and approve by typing register followed by the repository: ',
      )) ===
        'register ' + repo,
      'Registration was declined.',
    );
    ensure(
      isDeepStrictEqual(plan, preflight(run, repo)),
      'Main or settings changed after approval.',
    );
    try {
      checkpoint(plan.id, 'registration');
    } catch {
      out('Cannot reserve registration. Inspect the existing checkpoint.');
      out(recovery('registered'));
      return 1;
    }
    stage = 'registered';
    step = 'manifest registration or conversion';
    app = await flow.convert(
      await flow.register(
        plan.owner,
        plan.slug,
        (url) =>
          out(
            'Open this private link once in the signed-in private window: ' +
              url,
          ),
        signal,
      ),
    );
    step = 'App verification';
    identity(app, plan);
    out(
      `App ${app.id}. Open ${settings}. ${clientSecretCheck} Verify private visibility, inactive webhook, no callback URLs, OAuth on install and device flow disabled. Stop if unreadable.`,
    );
    ensure(
      (await ask('Type verified followed by the App ID: ')) ===
        'verified ' + app.id,
      'App settings and the single generated client secret were not confirmed.',
    );
    out(
      `Install via https://github.com/apps/${plan.slug}/installations/new on only ${repo}. Refuse any user authorization.`,
    );
    stage = 'installation';
    ensure(
      (await ask('Type upload followed by the repository: ')) ===
        'upload ' + repo,
      'Upload was declined.',
    );
    signal?.throwIfAborted();
    step = 'installation verification';
    const auth = flow.jwt(app);
    ensure(
      isDeepStrictEqual(plan, preflight(run, repo, app.id)),
      'Protection or repository drift.',
    );
    // GitHub omits some settings from GET /app. Check the machine-readable
    // grants immediately after the owner has verified the remaining fields.
    await installation(flow.github, auth, app, plan);
    ensure(
      readApi(run, 'repos/' + repo + '/commits/main').sha === plan.sha,
      'Main moved before upload.',
    );
    // The final main read uses a synchronous runner. Deliver queued
    // terminal interrupts before letting gh see any input.
    await beforeWrite(signal);
    const key = app.pem;
    ensure(Buffer.isBuffer(key));
    try {
      step = 'environment key upload';
      stage = 'writing';
      const ok = await flow.uploadKey(
        [
          'secret',
          'set',
          'REVIEW_GATES_APP_KEY',
          '--repo',
          'github.com/' + repo,
          '--env',
          'review-gates',
        ],
        key,
        signal,
      );
      ensure(
        ok && !signal?.aborted,
        'Environment key upload failed or was interrupted.',
      );
    } finally {
      clearKey(app);
    }
    stage = 'uploaded';
    step = 'environment readback';
    checkpoint(plan.id, stage);
    ensure(
      readApi(run, env + '/secrets/REVIEW_GATES_APP_KEY').name ===
        'REVIEW_GATES_APP_KEY',
      'Environment key metadata missing after upload.',
    );
    await beforeWrite(signal);
    ensure(
      run('gh', [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'POST',
        env + '/variables',
        '-f',
        'name=REVIEW_GATES_APP_ID',
        '-f',
        'value=' + app.id,
      ]).code === 0,
      'App ID variable creation failed.',
    );
    const variable = readApi(run, env + '/variables/REVIEW_GATES_APP_ID');
    ensure(
      variable.value === String(app.id),
      'The environment variable does not match the App ID.',
    );
    out(
      `Set factory.gateCheck.app.id to ${app.id} on protected main by reviewed PR. Keep slug ${plan.slug}. Run fresh passing and failing checks. Keep landing off.`,
    );
    ensure(
      (await ask('Type verify when both finish: ')) === 'verify',
      'Owner stopped before the two probes.',
    );
    step = 'final protection and check verification';
    const final = preflight(run, repo, app.id, true);
    ensure(
      final.placeholder === app.id &&
        final.slug === plan.slug &&
        final.id === plan.id &&
        sameOwner(final.owner, plan.owner),
      'Project App pin, owner or repository changed.',
    );
    ensure(
      !publisherProblem(run, repo, passing, failing),
      'Check the pins and both check sources.',
    );
    ensure(
      isDeepStrictEqual(final, preflight(run, repo, app.id, true)),
      'Main changed during final verification.',
    );
    out('Publisher verified on both heads.');
    return 0;
  } catch (error) {
    clearKey(app);
    out(
      signal?.aborted
        ? 'Owner interrupted setup.'
        : error instanceof PublisherRefusal
          ? error.message
          : 'Stopped during ' + step + '. Inspect GitHub before continuing.',
    );
    out(stage === 'writing' ? uploadRecovery(run, repo!) : recovery(stage));
    return 1;
  } finally {
    clearKey(app);
  }
}
