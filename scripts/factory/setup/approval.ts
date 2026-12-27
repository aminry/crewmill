// Approval steps in lead-led setup (docs/plans/easy-setup-and-runtimes.md,
// "Lead-led setup"). A step whose changes touch GitHub repository settings,
// install or switch launchd jobs, or start paid sessions applies from an agent
// session only once the owner has said yes to its exact plan: the lead records
// the owner's words against the plan's digest (`--approve <step>=<digest>
// --owner-words <words>`) in the run that makes the changes, and the setup
// state keeps the record with its time and when it was used. Every session runs with the owner's login, so this
// guard is the recorded yes, not a permission: an owner who wants a hard guard
// runs approval steps from their own shell, which needs no record.
// The owner can also say yes with a passkey on the dashboard's setup page
// (`--owner-passkey`, passkey-approval.ts): that record carries the signed
// assertion in place of words, so it proves itself whoever started the run.
import { createHash } from 'node:crypto';
import { callerSessionId } from '../runtime/runtime.ts';
import type { Change, SetupStep } from './step.ts';

/** Who runs setup: the owner's shell, the project's seated lead, or another session. */
export type SetupCaller =
  | { kind: 'owner' }
  | { kind: 'lead'; session: string }
  | { kind: 'session'; role?: string; session?: string };

/**
 * The caller from the session environment the factory gives every session:
 * no session identity is the owner's shell, and the lead is the session the
 * roster seats as lead. Anything else, an unreadable roster included, is a
 * session that may not apply an approval step.
 */
export function callerFrom(
  env: NodeJS.ProcessEnv,
  rosterLead: () => string | undefined,
): SetupCaller {
  const session = callerSessionId(env);
  const role = env.FACTORY_AGENT_ROLE || undefined;
  if (!session && !role) return { kind: 'owner' };
  if (session && role === 'lead') {
    let lead: string | undefined;
    try {
      lead = rosterLead();
    } catch {
      lead = undefined;
    }
    if (lead === session) return { kind: 'lead', session };
  }
  return {
    kind: 'session',
    ...(role ? { role } : {}),
    ...(session ? { session } : {}),
  };
}

/** One owner yes, as the setup state keeps it. */
export interface OwnerApproval {
  /** The step it approves. */
  step: string;
  /** The digest of the exact plan the owner was shown (`planDigest`). */
  digest: string;
  /** The owner's words, as the lead quotes them; absent for a passkey yes. */
  words?: string;
  /** The owner's passkey yes from the dashboard; absent for words. */
  passkey?: ApprovalPasskey;
  /** When the yes was recorded, as an ISO time. */
  at: string;
  /** The lead session that recorded it, or `owner:<device>` for a passkey yes. */
  by: string;
  /** When the approved changes were made (or tried, when apply stopped). */
  appliedAt?: string;
}

/**
 * A passkey yes as the setup state keeps it: the device and key that signed,
 * the challenge's public parameters and the WebAuthn assertion, enough to
 * verify it again against the owner keys.
 */
export interface ApprovalPasskey {
  device: string;
  /** The key's SHA-256 fingerprint, as owner-keys.json lists it. */
  fingerprint: string;
  /** The project's lowercase `owner/repo` the challenge signed. */
  repository: string;
  origin: string;
  nonce: string;
  expires_at: string;
  credential_id: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
}

const PASSKEY_FIELDS: Record<keyof ApprovalPasskey, RegExp> = {
  device: /^[a-z0-9][a-z0-9-]{0,31}$/,
  fingerprint: /^[0-9a-f]{64}$/,
  repository: /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/,
  origin: /^https:\/\/[^\s/]+$/,
  nonce: /^[A-Za-z0-9_-]{1,128}$/,
  expires_at: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
  credential_id: /^[A-Za-z0-9_-]{1,256}$/,
  authenticator_data: /^[A-Za-z0-9_-]{1,512}$/,
  client_data_json: /^[A-Za-z0-9_-]{1,512}$/,
  signature: /^[A-Za-z0-9_-]{1,256}$/,
};

/** Whether a value read from the setup state is a passkey yes's record. */
export function isApprovalPasskey(value: unknown): value is ApprovalPasskey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(PASSKEY_FIELDS) as (keyof ApprovalPasskey)[];
  return (
    Object.keys(record).length === fields.length &&
    fields.every(
      (field) =>
        typeof record[field] === 'string' &&
        PASSKEY_FIELDS[field].test(record[field]),
    )
  );
}

/** An approval given on the command line, before it is recorded. */
export interface GivenApproval {
  step: string;
  digest: string;
}

export const STEP_ID = /^[a-z][a-z0-9-]*$/;
export const DIGEST = /^[0-9a-f]{16}$/;
export const MAX_OWNER_WORDS = 2000;

/**
 * The exit status of a run refused because the plan is no longer the one the
 * owner said yes to: show the owner the new preview.
 */
export const STALE_PLAN = 3;

/**
 * The digest of a plan: the first 16 hex digits of the SHA-256 of its change
 * records as JSON, which is exactly what the preview prints and apply makes.
 */
export function planDigest(changes: readonly Change[]): string {
  return createHash('sha256')
    .update(JSON.stringify(changes))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Why a step's changes need the owner's yes, or undefined when they do not.
 * A step declares it; a launchd agent loaded by any step needs it too.
 */
export function approvalReason(
  step: SetupStep,
  changes: readonly Change[] | null,
): string | undefined {
  if (step.id === 'hosts' && changes?.length === 0) return undefined;
  if (step.approval) return step.approval;
  if (changes?.some((change) => change.kind === 'launchd'))
    return 'installs or switches launchd jobs';
  return undefined;
}

const PASSKEY_ONLY_PATHS: readonly [RegExp, string][] = [
  [/^repos\/[^/]+\/[^/]+\/rulesets(\/|$)/, 'writes a repository ruleset'],
  [/^orgs\/[^/]+\/rulesets(\/|$)/, 'writes an organization ruleset'],
  [
    /^repos\/[^/]+\/[^/]+\/branches\/.+\/protection(\/|$)/,
    'writes a branch protection',
  ],
  [
    /^repos\/[^/]+\/[^/]+\/environments\/[^/]+\/secrets(\/|$)/,
    'stores an environment secret',
  ],
  [/^repos\/[^/]+\/[^/]+\/actions\/secrets(\/|$)/, 'stores an Actions secret'],
  [/^orgs\/[^/]+\/actions\/secrets(\/|$)/, 'stores an Actions secret'],
  [
    /^(repos\/[^/]+\/[^/]+|orgs\/[^/]+)\/dependabot\/secrets(\/|$)/,
    'stores a Dependabot secret',
  ],
  [
    /^(repos\/[^/]+\/[^/]+|orgs\/[^/]+)\/codespaces\/secrets(\/|$)/,
    'stores a Codespaces secret',
  ],
];

/** GraphQL mutations that write a ruleset or a branch protection. */
const PASSKEY_ONLY_MUTATIONS: readonly [RegExp, string][] = [
  [
    /\b(create|update|delete)RepositoryRuleset\b/,
    'writes a repository ruleset',
  ],
  [
    /\b(create|update|delete)BranchProtectionRule\b/,
    'writes a branch protection',
  ],
];

/** Why a GitHub API path is passkey-only, or undefined. */
function pathPasskeyReason(path: string): string | undefined {
  const normal = path
    .split(/[?#]/)[0]!
    // An absolute URL, as `gh api` takes one, on GitHub or GitHub Enterprise.
    .replace(/^https?:\/\/[^/]+\/(api\/v3\/)?/i, '')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
  return PASSKEY_ONLY_PATHS.find(([pattern]) => pattern.test(normal))?.[1];
}

/**
 * Why a change is passkey-only, or undefined: it writes a ruleset or a branch
 * protection, or stores an Actions, environment, Dependabot or Codespaces
 * secret, through the API or
 * the GitHub CLI (an API path, relative or absolute, or a GraphQL mutation
 * among its arguments). A step that makes such a change must make it in one
 * of these forms, which this recognizes; a script that calls GitHub itself is
 * not seen here. A session could write a recorded yes for these itself, so
 * from a session only the owner's passkey yes on the dashboard's setup page
 * (`--owner-passkey`) applies them, never the owner's words.
 */
export function passkeyReason(change: Change): string | undefined {
  if (change.kind === 'github') return pathPasskeyReason(change.path);
  if (change.kind !== 'command') return undefined;
  if (change.command.split('/').at(-1) !== 'gh') return undefined;
  const [verb, action] = change.args;
  if (verb === 'secret' && action !== 'list') return 'stores an Actions secret';
  if (verb === 'api')
    for (const arg of change.args.slice(1)) {
      const reason =
        pathPasskeyReason(arg) ??
        PASSKEY_ONLY_MUTATIONS.find(([pattern]) => pattern.test(arg))?.[1];
      if (reason) return reason;
    }
  return undefined;
}

/** Why a plan is passkey-only, every distinct reason joined, or undefined. */
export function planPasskeyReason(
  changes: readonly Change[] | null,
): string | undefined {
  const reasons = [
    ...new Set(
      (changes ?? []).flatMap((change) => passkeyReason(change) ?? []),
    ),
  ];
  return reasons.length ? reasons.join(' and ') : undefined;
}

/** Why there is no setup page to link while the dashboard has no tailnet origin. */
export const NO_DASHBOARD_ORIGIN =
  "set the dashboard's tailnet origin first: scripts/factory/dashboard/README.md";

/**
 * The dashboard's setup page, where the owner applies a passkey-only step
 * with their passkey, or undefined while the dashboard has no tailnet origin.
 * `project` is the registry id, which the page needs only when the
 * installation serves several projects (as every dashboard page).
 */
export function setupPageUrl(
  origin: string | undefined,
  project: string | undefined,
): string | undefined {
  if (!origin) return undefined;
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return `${new URL('/setup', origin).toString()}${query}`;
}

/** Why the owner's words are refused, or undefined. */
export function ownerWordsRefusal(words: string): string | undefined {
  if (words.trim() === '') return '--owner-words needs the owner’s words';
  if (words.length > MAX_OWNER_WORDS)
    return `--owner-words is at most ${MAX_OWNER_WORDS} characters`;
  return undefined;
}

/** Whether a value read from the setup state is an approval record. */
export function isOwnerApproval(value: unknown): value is OwnerApproval {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const known = new Set([
    'step',
    'digest',
    'words',
    'passkey',
    'at',
    'by',
    'appliedAt',
  ]);
  // Words from the lead, or the owner's passkey: one of them, never both.
  const words =
    typeof record.words === 'string' &&
    ownerWordsRefusal(record.words) === undefined;
  const passkey =
    isApprovalPasskey(record.passkey) &&
    record.by === `owner:${record.passkey.device}`;
  return (
    Object.keys(record).every((key) => known.has(key)) &&
    typeof record.step === 'string' &&
    STEP_ID.test(record.step) &&
    typeof record.digest === 'string' &&
    DIGEST.test(record.digest) &&
    (record.words === undefined) !== (record.passkey === undefined) &&
    (words || passkey) &&
    isTime(record.at) &&
    typeof record.by === 'string' &&
    record.by !== '' &&
    (record.appliedAt === undefined || isTime(record.appliedAt))
  );
}

const isTime = (value: unknown) =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value) &&
  !Number.isNaN(Date.parse(value));
