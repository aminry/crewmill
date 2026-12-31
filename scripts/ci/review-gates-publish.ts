// The publishing job of the review-gates workflow (.github/workflows/
// review-gates.yml, docs/plans/review-gates-check.md): the one step that holds
// the review-gates app's private key. It runs from a sparse checkout of main's
// tip and imports nothing but Node's own modules and the entry-point helper,
// which imports only Node's own, so no dependency shares a
// process with the key. It trusts the judging job's answer only after checking
// its shape, that it was judged in this same attempt of the run (a re-run of
// this job alone keeps the judging job's old outputs), that the commit
// which judged is still main's tip and that the judged head is still the open
// pull request's head into the base, then mints
// an installation token scoped to this repository and checks write, creates
// the `Review gates` check run on the judged head, and revokes the token.
import { createSign } from 'node:crypto';
// The one repository module it loads, which imports only Node's own.
import { isEntryPoint } from '../factory/entry-point.ts';

const SHA = /^[0-9a-f]{40}$/;
const NUMBER = /^[1-9]\d{0,8}$/;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const APP_ID = /^[1-9]\d{0,9}$/;
const ATTEMPT = /^[1-9]\d{0,5}$/;
/** GitHub caps a check run's title and summary well above these. */
const TITLE_LIMIT = 200;
const SUMMARY_LIMIT = 4000;
const ERROR_MESSAGE_LIMIT = 512;
const USER_RATE_LIMIT = /\b(?:for user(?:\s+ID\s+\d+)?|user rate limit)\b/i;
const PRIMARY_INSTALLATION_RATE_LIMIT =
  /^API rate limit exceeded for installation(?: ID \d+)?(?:\.(?:\s|$)|$)/i;
const SECONDARY_RATE_LIMIT = /^You have exceeded a secondary rate limit\b/i;

/**
 * Returns a fixed, sanitized rate-limit reason for a GitHub HTTP 403 JSON
 * rate-limit error body, or null for any other status or body so permission
 * 403 errors stay distinct and untrusted text is never echoed.
 */
export function rateLimitReason(status: number, body: unknown): string | null {
  if (
    status !== 403 ||
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body)
  )
    return null;
  const raw = (body as { message?: unknown }).message;
  if (typeof raw !== 'string') return null;
  const message = raw.slice(0, ERROR_MESSAGE_LIMIT).trim();
  if (!message || USER_RATE_LIMIT.test(message)) return null;
  if (PRIMARY_INSTALLATION_RATE_LIMIT.test(message))
    return 'API rate limit exceeded for installation';
  if (SECONDARY_RATE_LIMIT.test(message))
    return 'You have exceeded a secondary rate limit';
  return null;
}

/** The judging job's answer, as review-gates-check.ts prints it. */
export interface Judged {
  head: string;
  conclusion: 'success' | 'failure';
  title: string;
  summary: string;
  carry?: string;
  judged: string;
  /** The run attempt that judged (GITHUB_RUN_ATTEMPT). */
  attempt: string;
}

/** The judging job's answer, or why it is refused. */
export function parseJudged(text: string): Judged | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'the answer is not JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'the answer is not an object';
  const answer = value as Record<string, unknown>;
  const keys = Object.keys(answer).sort().join(',');
  if (
    keys !== 'attempt,conclusion,head,judged,summary,title' &&
    keys !== 'attempt,carry,conclusion,head,judged,summary,title'
  )
    return `the answer has the fields ${keys}`;
  const { head, conclusion, title, summary, judged, attempt } = answer;
  if (typeof head !== 'string' || !SHA.test(head))
    return 'the head is not a commit id';
  if (typeof judged !== 'string' || !SHA.test(judged))
    return 'the judging commit is not a commit id';
  if (conclusion !== 'success' && conclusion !== 'failure')
    return 'the conclusion is neither success nor failure';
  if (
    typeof title !== 'string' ||
    title.length === 0 ||
    title.length > TITLE_LIMIT ||
    /[\r\n]/.test(title)
  )
    return 'the title is not one bounded line';
  if (typeof summary !== 'string' || summary.length > SUMMARY_LIMIT)
    return 'the summary is not bounded text';
  if (typeof attempt !== 'string' || !ATTEMPT.test(attempt))
    return 'the run attempt is not a number';
  const carry = answer.carry;
  if (carry !== undefined) {
    if (conclusion !== 'failure' || typeof carry !== 'string')
      return 'invalid carry decision';
    const [version, pr, target, g5, g6, ...extra] = carry.split(' ');
    if (
      version !== 'review-carry-v1' ||
      !pr ||
      !NUMBER.test(pr) ||
      target !== head ||
      extra.length !== 0 ||
      (g5 === '-') === (g6 === '-')
    )
      return 'invalid carry decision';
    const source = g5 === '-' ? g6 : g5;
    if (!source || !SHA.test(source) || source === head)
      return 'invalid carry decision';
  }
  return {
    head,
    conclusion,
    title,
    summary,
    judged,
    attempt,
    ...(carry ? { carry } : {}),
  };
}

const base64url = (data: string | Buffer) =>
  Buffer.from(data).toString('base64url');

/** A JSON Web Token for the app, valid for nine minutes from a minute ago. */
export function appJwt(appId: string, key: string, now = Date.now()): string {
  const at = Math.floor(now / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({ iat: at - 60, exp: at + 540, iss: appId }),
  )}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key);
  return `${unsigned}.${base64url(signature)}`;
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

export interface PublishInput {
  /** The judging job's answer. */
  answer: string;
  /** The pull request's number, the check's `external_id`. */
  pr: string;
  repository: string;
  /** The base branch whose tip must be the judging commit. */
  base: string;
  /** The check run's name. */
  name: string;
  appId: string;
  key: string;
  /** This job's run attempt (GITHUB_RUN_ATTEMPT), which must be the judge's. */
  attempt: string;
  /** The workflow's own token, which reads contents and pull requests only. */
  token: string;
  api: string;
}

/** Publishes the check, or throws with why it did not. */
export async function publish(
  input: PublishInput,
  fetch: Fetch,
): Promise<string> {
  const judged = parseJudged(input.answer);
  if (typeof judged === 'string') throw new Error(judged);
  if (!NUMBER.test(input.pr)) throw new Error('the pull request is no number');
  if (judged.carry && judged.carry.split(' ')[1] !== input.pr)
    throw new Error('carry decision for another pull request');
  if (!REPOSITORY.test(input.repository))
    throw new Error('the repository is no owner/name');
  if (!APP_ID.test(input.appId)) throw new Error('the app ID is no number');
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(input.base))
    throw new Error('the base is no branch name');
  if (!/^[A-Za-z][A-Za-z0-9 ._-]{0,99}$/.test(input.name))
    throw new Error('the check name is not a plain name');
  if (!input.key.includes('PRIVATE KEY')) throw new Error('no private key');
  // A re-run of this job alone, up to 30 days later and still at main, would
  // publish an old judgement of pull request state that has changed since.
  if (judged.attempt !== input.attempt)
    throw new Error(
      `judged in attempt ${judged.attempt} of the run, but this is attempt ${input.attempt || '?'}: not published`,
    );
  const call = async (
    method: string,
    path: string,
    auth: string,
    body?: unknown,
  ) => {
    const response = await fetch(`${input.api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: auth,
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let parsed: unknown = null;
    if (response.status !== 204) {
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
    }
    return {
      status: response.status,
      body: parsed,
    };
  };
  const readStatus = (response: { status: number; body: unknown }) => {
    const reason = rateLimitReason(response.status, response.body);
    return reason
      ? `HTTP ${response.status}: ${reason}`
      : `HTTP ${response.status}`;
  };
  const tip = await call(
    'GET',
    `/repos/${input.repository}/git/ref/heads/${input.base}`,
    `Bearer ${input.token}`,
  );
  const tipSha = (tip.body as { object?: { sha?: unknown } } | null)?.object
    ?.sha;
  if (tip.status !== 200 || typeof tipSha !== 'string' || !SHA.test(tipSha))
    throw new Error(`could not read ${input.base}'s tip (${readStatus(tip)})`);
  if (tipSha !== judged.judged)
    throw new Error(
      `${judged.judged.slice(0, 8)} judged, but ${input.base} is at ${tipSha.slice(0, 8)}: not published`,
    );
  // A push or a change of base since the judging read has a run of its own,
  // and a check on a head the pull request has left would say nothing true.
  const pull = await call(
    'GET',
    `/repos/${input.repository}/pulls/${input.pr}`,
    `Bearer ${input.token}`,
  );
  const now = pull.body as {
    state?: unknown;
    head?: { sha?: unknown } | null;
    base?: { ref?: unknown } | null;
  } | null;
  if (pull.status !== 200 || typeof now?.head?.sha !== 'string')
    throw new Error(
      `could not read pull request ${input.pr} (${readStatus(pull)})`,
    );
  if (
    now.state !== 'open' ||
    now.head.sha !== judged.head ||
    now.base?.ref !== input.base
  )
    throw new Error(
      `pull request ${input.pr} is no longer open at ${judged.head.slice(0, 8)} into ${input.base}: not published`,
    );
  const jwt = `Bearer ${appJwt(input.appId, input.key)}`;
  const installation = await call(
    'GET',
    `/repos/${input.repository}/installation`,
    jwt,
  );
  const id = (installation.body as { id?: unknown } | null)?.id;
  if (installation.status !== 200 || !Number.isSafeInteger(id))
    throw new Error(
      `the app is not installed on ${input.repository} (HTTP ${installation.status})`,
    );
  const minted = await call(
    'POST',
    `/app/installations/${String(id)}/access_tokens`,
    jwt,
    {
      repositories: [input.repository.split('/')[1]],
      permissions: { checks: 'write' },
    },
  );
  const scoped = (minted.body as { token?: unknown } | null)?.token;
  if (minted.status !== 201 || typeof scoped !== 'string' || !scoped)
    throw new Error(`could not mint a token (HTTP ${minted.status})`);
  try {
    const created = await call(
      'POST',
      `/repos/${input.repository}/check-runs`,
      `Bearer ${scoped}`,
      {
        name: input.name,
        head_sha: judged.head,
        external_id: input.pr,
        status: 'completed',
        conclusion: judged.conclusion,
        output: {
          title: judged.title,
          summary: judged.summary || judged.title,
          ...(judged.carry ? { text: judged.carry } : {}),
        },
      },
    );
    const run = (created.body as { id?: unknown } | null)?.id;
    if (created.status !== 201 || !Number.isSafeInteger(run))
      throw new Error(`could not create the check (HTTP ${created.status})`);
    return `${input.name}: ${judged.conclusion} on ${judged.head} (check run ${String(run)})`;
  } finally {
    await call('DELETE', '/installation/token', `Bearer ${scoped}`).catch(
      () => undefined,
    );
  }
}

if (isEntryPoint(import.meta.url)) {
  const env = process.env;
  publish(
    {
      answer: env.ANSWER ?? '',
      pr: env.PR ?? '',
      repository: env.GITHUB_REPOSITORY ?? '',
      base: env.BASE ?? '',
      name: env.CHECK_NAME ?? '',
      appId: env.APP_ID ?? '',
      key: env.APP_KEY ?? '',
      attempt: env.GITHUB_RUN_ATTEMPT ?? '',
      token: env.GITHUB_TOKEN ?? '',
      api: env.GITHUB_API_URL ?? 'https://api.github.com',
    },
    globalThis.fetch as unknown as Fetch,
  ).then(
    (line) => process.stdout.write(`${line}\n`),
    (error: unknown) => {
      process.stderr.write(
        `review-gates-publish: ${(error as Error).message}\n`,
      );
      process.exitCode = 1;
    },
  );
}
