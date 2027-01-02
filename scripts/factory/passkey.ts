// WebAuthn passkey verification and canonical challenge hashing for owner
// answers on the factory dashboard (G6 access model + V1-V5).
//
// Uses only node:crypto (zero external dependencies). Both the dashboard server
// and the event fold share this module so an owner resolve event in events.jsonl
// is independently re-verifiable from a clean checkout against origin/main's
// committed scripts/factory/owner-keys.json.
import { REPO } from './projects.ts';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
  type KeyObject,
} from 'node:crypto';
import { resolve } from 'node:path';

/** Device slug allowed in owner-keys.json and in `by: "owner:<device>"`. */
export const OWNER_DEVICE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Strict URL-safe base64 without padding. */
export const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Full 64-char lowercase hex SHA-256 digest. */
const HEX64 = /^[0-9a-f]{64}$/;

/** UTC ISO timestamp to the second (matches schema.ts). */
const UTC_TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** Relative path of the registered owner keys file in the factory repository. */
export const OWNER_KEYS_REL = 'scripts/factory/owner-keys.json';
export const OWNER_KEYS_BASE = 'main';

/** Default factory repo root (two levels above scripts/factory/). */
export const FACTORY_ROOT = resolve(import.meta.dirname, '../..');

export interface OwnerKey {
  /** Short device identifier, e.g. "iphone" or "mac". */
  device: string;
  /** Base64url-encoded WebAuthn credential ID. */
  credential_id: string;
  /** Base64url-encoded SPKI DER public key (ECDSA P-256 / ES256). */
  public_key: string;
  /** Lowercase hex SHA-256 fingerprint of the SPKI DER bytes. */
  fingerprint: string;
  /** Optional UTC timestamp when the key was added. */
  added_at?: string;
}

export interface WebAuthnAssertion {
  credential_id: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
}

// V3 hashes the ordered list once. Every resolve carries all signed items.
// This lets a project replay just its own log even if a sibling refused.
export const MAX_BATCH = 12;
export const MAX_BATCH_BYTES = 48 * 1024;
export interface AnswerBatch {
  v: 3;
  origin: string;
  nonce: string;
  expires_at: string;
  items: (AskChallengePayload & { project: string })[];
}

/**
 * The passkey metadata stored in `fields.passkey` on an `owner:<device>`
 * resolve event in events.jsonl. Every field is public WebAuthn assertion data
 * or the public challenge parameters needed for independent fold replay.
 */
export interface PasskeyField extends WebAuthnAssertion {
  batch?: AnswerBatch;
  origin: string;
  nonce: string;
  expires_at: string;
  /** Repository signed by version 2 challenges. Absent on legacy records. */
  repository?: string;
  /** Product issue on which this answer will be posted. */
  issue?: string;
}

export interface AskOptionBound {
  id: string;
  label: string;
}

/**
 * Exact structure hashed with SHA-256(canonicalJson(payload)) to produce the
 * 32-byte WebAuthn challenge (G6 ruling A).
 */
export interface AskChallengePayload {
  approval?: 'production';
  v: 1 | 2;
  repository?: string;
  ask: string;
  /** 1-based log line of the event that opened (or last reopened) this ask. */
  instance: number;
  question: string;
  /** Every option in display order (empty for text/ack asks). */
  options: AskOptionBound[];
  answer_kind: 'choice' | 'text' | 'ack';
  /** Option ID (or "other") for choice, exact text for text, literal "ack" for ack. */
  answer: string;
  /** Free-text answer when answer_kind === 'choice' and answer === 'other'. */
  answer_text?: string;
  /** Optional owner note, always present ("" when empty), exact characters. */
  note: string;
  /** Configured dashboard tailnet HTTPS origin (never derived from Host/Origin). */
  origin: string;
  /** One-use server nonce (base64url). */
  nonce: string;
  /** Challenge expiry as a UTC ISO timestamp. */
  expires_at: string;
  issue?: string;
}

/** Strict base64url decoder: rejects padding, non-base64url chars, and non-canonical trailing bits. */
export function decodeBase64Url(text: string): Buffer | null {
  if (typeof text !== 'string' || text.length === 0 || !BASE64URL.test(text))
    return null;
  if (text.length % 4 === 1) return null;
  const buf = Buffer.from(text, 'base64url');
  if (buf.toString('base64url') !== text) return null;
  return buf;
}

/** Encode bytes as unpadded base64url. */
export function encodeBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

/** Generate a 32-byte random base64url nonce (43 chars; never matches 40-char token patterns). */
export function randomNonce(): string {
  return encodeBase64Url(randomBytes(32));
}

/** SHA-256 hex fingerprint of a DER-encoded SPKI public key. */
export function keyFingerprint(spkiDer: Buffer | Uint8Array): string {
  return createHash('sha256').update(spkiDer).digest('hex');
}

/** Human-readable 16-hex grouped fingerprint for UI confirmation and `crewmill doctor`. */
export function shortFingerprint(hex: string): string {
  const clean = hex.slice(0, 16).toUpperCase();
  return clean.replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * Validate a strict HTTPS origin string (e.g. `https://mac.example.ts.net:8445`).
 * Returns the normalized origin and lowercase hostname, or null if invalid.
 */
export function parseHttpsOrigin(
  raw: string,
): { origin: string; hostname: string } | null {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  if (url.pathname !== '/' || url.search || url.hash) return null;
  if (url.origin !== raw) return null;
  return { origin: url.origin, hostname: url.hostname.toLowerCase() };
}

/**
 * Deterministic canonical JSON (G6 ruling A):
 * sorted object keys (UTF-16 code unit order), no whitespace, UTF-8.
 * Shared by the dashboard server and the event fold.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value))
      throw new Error('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (kind === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = obj[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported value type ${kind}`);
}

/** The 32-byte WebAuthn challenge digest for an ask answer payload. */
export function challengeBytes(
  payload: AskChallengePayload | AnswerBatch,
): Buffer {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest();
}

/** Parse and validate an ES256 (EC prime256v1) SPKI DER public key. */
function parseEs256Key(base64urlSpki: string): {
  key: KeyObject;
  der: Buffer;
} | null {
  const der = decodeBase64Url(base64urlSpki);
  if (!der || der.length < 32 || der.length > 512) return null;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ec') return null;
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
  return { key, der };
}

/** Decode the exact public key entry covered by an enrollment assertion. */
export function parseOwnerKey(raw: unknown): OwnerKey {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Owner key entry must be an object.');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.device !== 'string' || !OWNER_DEVICE.test(obj.device))
    throw new Error('Invalid owner key device name.');
  if (
    typeof obj.credential_id !== 'string' ||
    obj.credential_id.length > 256 ||
    !decodeBase64Url(obj.credential_id)
  )
    throw new Error('Invalid owner credential_id.');
  const keyInfo =
    typeof obj.public_key === 'string' && parseEs256Key(obj.public_key);
  if (!keyInfo)
    throw new Error('Owner public_key is not an ES256 (P-256) SPKI key.');
  if (obj.fingerprint !== keyFingerprint(keyInfo.der))
    throw new Error('Owner key fingerprint does not match key.');
  if (
    obj.added_at !== undefined &&
    (typeof obj.added_at !== 'string' || !UTC_TS.test(obj.added_at))
  )
    throw new Error('Invalid owner key added_at.');
  return {
    device: obj.device,
    credential_id: obj.credential_id,
    public_key: obj.public_key as string,
    fingerprint: obj.fingerprint as string,
    ...(obj.added_at ? { added_at: obj.added_at } : {}),
  };
}

export function isFingerprint(raw: unknown): raw is string {
  return typeof raw === 'string' && HEX64.test(raw);
}

export interface OwnerLogPrefix {
  bytes: number;
  sha256: string;
}

export type RevocationReason = 'removed' | 'compromised';

type OwnerRevocationCheckpoint =
  | { log_prefix: OwnerLogPrefix }
  | { log_prefixes: Record<string, OwnerLogPrefix> };

export type OwnerKeyRevocation = OwnerRevocationCheckpoint & {
  revoked_fingerprint: string;
  reason: RevocationReason;
};

export type RevokedOwnerKey = OwnerRevocationCheckpoint & {
  key: OwnerKey;
  reason: RevocationReason;
};

export type OwnerKeyChange = OwnerKey | OwnerKeyRevocation;

export interface KeyConfirmation {
  nonce: string;
  expires_at: string;
  registry_sha256: string;
}

export type ConfirmedOwnerKeyChange = OwnerKeyChange & {
  confirmation: KeyConfirmation;
};

export function ownerRegistryDigest(entries: readonly unknown[]): string {
  return createHash('sha256')
    .update(canonicalJson(entries), 'utf8')
    .digest('hex');
}

function parseKeyConfirmation(
  raw: unknown,
  previous: readonly unknown[],
): KeyConfirmation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Owner key change needs a confirmation.');
  const { nonce, expires_at, registry_sha256 } = raw as Record<string, unknown>;
  if (
    typeof nonce !== 'string' ||
    nonce.length !== 43 ||
    decodeBase64Url(nonce)?.length !== 32 ||
    typeof expires_at !== 'string' ||
    !UTC_TS.test(expires_at) ||
    !Number.isFinite(Date.parse(expires_at)) ||
    registry_sha256 !== ownerRegistryDigest(previous)
  )
    throw new Error(
      'Owner key confirmation does not match the preceding registry.',
    );
  return { nonce, expires_at, registry_sha256 };
}

function parseLogPrefix(raw: unknown): OwnerLogPrefix {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Owner key revocation needs a signed log prefix.');
  const { bytes, sha256 } = raw as Record<string, unknown>;
  if (
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    !isFingerprint(sha256)
  )
    throw new Error('Invalid owner key revocation log prefix.');
  return { bytes, sha256 };
}

export function isRepository(raw: unknown): raw is string {
  return typeof raw === 'string' && raw === raw.toLowerCase() && REPO.test(raw);
}

function parseRevocationCheckpoint(
  entry: Record<string, unknown>,
): OwnerRevocationCheckpoint {
  if (!('log_prefixes' in entry))
    return { log_prefix: parseLogPrefix(entry.log_prefix) };
  const prefixes = entry.log_prefixes;
  if (!prefixes || typeof prefixes !== 'object' || Array.isArray(prefixes))
    throw new Error('Owner key revocation needs signed log prefixes.');
  const entries = Object.entries(prefixes);
  if (!entries.length || entries.some(([repo]) => !isRepository(repo)))
    throw new Error(
      'Owner key revocation has invalid checkpoint repositories.',
    );
  return {
    log_prefixes: Object.fromEntries(
      entries.map(([repo, prefix]) => [repo, parseLogPrefix(prefix)]),
    ),
  };
}

export interface OwnerKeyChain {
  signer_fingerprint: string;
  origin: string;
  assertion: WebAuthnAssertion;
}

export function ownerKeyChallenge(change: ConfirmedOwnerKeyChange): Buffer {
  return createHash('sha256').update(canonicalJson(change), 'utf8').digest();
}

export function readAssertion(raw: unknown): WebAuthnAssertion | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  const { credential_id, authenticator_data, client_data_json, signature } =
    obj;
  if (
    typeof credential_id !== 'string' ||
    credential_id.length > 256 ||
    !decodeBase64Url(credential_id) ||
    typeof authenticator_data !== 'string' ||
    authenticator_data.length > 512 ||
    !decodeBase64Url(authenticator_data) ||
    typeof client_data_json !== 'string' ||
    client_data_json.length > 512 ||
    !decodeBase64Url(client_data_json) ||
    typeof signature !== 'string' ||
    signature.length > 256 ||
    !decodeBase64Url(signature)
  )
    return;
  return { credential_id, authenticator_data, client_data_json, signature };
}

/** Replay the append-only registry. Only the first key is an out-of-band trust root. */
export function parseOwnerKeys(raw: string): OwnerKey[] {
  return parseOwnerRegistry(raw).keys;
}

export function parseOwnerRegistry(raw: string): {
  keys: OwnerKey[];
  revoked: RevokedOwnerKey[];
} {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed))
    throw new Error('owner-keys.json must be a JSON array');
  const active = new Map<string, OwnerKey>();
  const revoked: RevokedOwnerKey[] = [];
  const seenIds = new Set<string>();
  const seenFingerprints = new Set<string>();
  for (const [i, item] of parsed.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error(`owner-keys.json[${i}] must be an object`);
    const obj = item as Record<string, unknown>;
    if ('revoked_fingerprint' in obj) {
      const fingerprint = obj.revoked_fingerprint;
      const key = isFingerprint(fingerprint)
        ? active.get(fingerprint)
        : undefined;
      if (!key)
        throw new Error(`owner-keys.json[${i}] must revoke an active key`);
      const { reason } = obj;
      if (reason !== 'removed' && reason !== 'compromised')
        throw new Error('Invalid owner key revocation reason.');
      const checkpoint = parseRevocationCheckpoint(obj);
      const eligible = [...active.values()].filter(
        (entry) => entry.fingerprint !== key.fingerprint,
      );
      requireOwnerKeyChain(
        { revoked_fingerprint: key.fingerprint, reason, ...checkpoint },
        obj,
        parsed.slice(0, i),
        eligible,
      );
      active.delete(key.fingerprint);
      revoked.push({ key, reason, ...checkpoint });
      continue;
    }
    const key = parseOwnerKey(obj);
    if (seenIds.has(key.credential_id))
      throw new Error(`owner-keys.json[${i}] repeats credential_id`);
    if (seenFingerprints.has(key.fingerprint))
      throw new Error(`owner-keys.json[${i}] repeats fingerprint`);
    if (i > 0)
      requireOwnerKeyChain(key, obj, parsed.slice(0, i), [...active.values()]);
    else if ('chained_by' in obj || 'confirmation' in obj)
      throw new Error('The first owner key must be the trust root.');
    seenIds.add(key.credential_id);
    seenFingerprints.add(key.fingerprint);
    active.set(key.fingerprint, key);
  }
  return { keys: [...active.values()], revoked };
}

function requireOwnerKeyChain(
  change: OwnerKeyChange,
  entry: Record<string, unknown>,
  previous: readonly unknown[],
  eligible: OwnerKey[],
) {
  const raw = entry.chained_by;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Owner key change needs a chained_by assertion.');
  const confirmation = parseKeyConfirmation(entry.confirmation, previous);
  const { signer_fingerprint, origin, assertion } = raw as Record<
    string,
    unknown
  >;
  const signer = eligible.find((key) => key.fingerprint === signer_fingerprint);
  const originInfo = typeof origin === 'string' && parseHttpsOrigin(origin);
  const proof = readAssertion(assertion);
  const signed = { ...change, confirmation };
  if (
    !signer ||
    !originInfo ||
    !proof ||
    canonicalJson(entry) !==
      canonicalJson({
        ...signed,
        chained_by: { signer_fingerprint, origin, assertion: proof },
      }) ||
    !verifyWebAuthnAssertion(
      proof,
      ownerKeyChallenge(signed),
      [signer],
      originInfo,
    ).ok
  )
    throw new Error(
      'Owner key change lacks a valid assertion from an eligible earlier key.',
    );
}

export interface LoadKeysOptions {
  /** Factory git repository root (defaults to FACTORY_ROOT). */
  repoDir?: string;
  /** Skip `git fetch` (only for tests that set up a local origin/main ref). */
  skipFetch?: boolean;
  /** Git ref to read the committed blob from (defaults to `origin/main`). */
  ref?: string;
  /** Command runner override for tests. */
  exec?: (file: string, args: string[], cwd: string) => string;
}

export interface LoadedOwnerKeys {
  keys: OwnerKey[];
  fetched: boolean;
  registry?: { raw: string; commit: string; tree: string };
  revoked?: RevokedOwnerKey[];
  error?: string;
}

const defaultGitExec = (file: string, args: string[], cwd: string) =>
  execFileSync(file, args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

type OwnerRegistryRead = {
  commit: string;
  registry: NonNullable<LoadedOwnerKeys['registry']>;
} & (
  | { keys: OwnerKey[]; revoked: RevokedOwnerKey[]; error?: undefined }
  | { error: string }
);

// The last registry each repository gave in this process, by the runner that
// read it. A commit's blob cannot change, so a later load at the same commit
// needs only the run that resolves the ref: a watch pass reads the state, and
// so the registry, more than once.
const registryReads = new WeakMap<
  NonNullable<LoadKeysOptions['exec']>,
  Map<string, OwnerRegistryRead>
>();

/**
 * Load registered owner passkeys from factory `origin/main`'s committed blob
 * after a fresh fetch (G6 condition 4 & V2). NEVER reads a working-tree file.
 * If the fetch fails (e.g. offline), falls back to the last fetched `origin/main`
 * blob; if that blob cannot be read or fails validation, fails closed (`keys: []`).
 * The blob is read and checked once per commit in a process.
 */
export function loadOwnerKeysFromGit(
  options: LoadKeysOptions = {},
): LoadedOwnerKeys {
  const repoDir = options.repoDir ?? FACTORY_ROOT;
  const ref = options.ref ?? `origin/${OWNER_KEYS_BASE}`;
  const exec = options.exec ?? defaultGitExec;
  let fetched = false;
  if (!options.skipFetch) {
    try {
      exec(
        'git',
        ['fetch', '--no-tags', '--quiet', 'origin', OWNER_KEYS_BASE],
        repoDir,
      );
      fetched = true;
    } catch {
      fetched = false;
    }
  }
  const failed = (error: unknown): LoadedOwnerKeys => ({
    keys: [],
    fetched,
    error: `could not read ${ref}:${OWNER_KEYS_REL}: ${(error as Error).message}`,
  });
  let commit: string;
  try {
    commit = exec('git', ['rev-parse', '--verify', ref], repoDir).trim();
  } catch (error) {
    return failed(error);
  }
  let reads = registryReads.get(exec);
  if (!reads) registryReads.set(exec, (reads = new Map()));
  const place = resolve(repoDir);
  let read = reads.get(place);
  if (read?.commit !== commit) {
    let registry: OwnerRegistryRead['registry'];
    try {
      const tree = exec(
        'git',
        ['rev-parse', '--verify', `${commit}^{tree}`],
        repoDir,
      ).trim();
      const raw = exec('git', ['show', `${commit}:${OWNER_KEYS_REL}`], repoDir);
      registry = { raw, commit, tree };
    } catch (error) {
      // Not kept: a read that failed can pass once the objects are there.
      return failed(error);
    }
    try {
      read = { commit, registry, ...parseOwnerRegistry(registry.raw) };
    } catch (error) {
      read = { commit, registry, error: (error as Error).message };
    }
    reads.set(place, read);
  }
  if (read.error !== undefined) return { keys: [], fetched, error: read.error };
  return {
    keys: [...read.keys],
    revoked: [...read.revoked],
    fetched,
    registry: { ...read.registry },
  };
}

/** Build the canonical challenge payload strictly from an ask subject's fold state. */
export function buildAskChallengePayload(input: {
  approval?: unknown;
  repository?: string;
  ask: string;
  instance: number;
  question: string;
  options: readonly AskOptionBound[];
  answer_kind: 'choice' | 'text' | 'ack';
  answer: string;
  answer_text?: string;
  note: string;
  origin: string;
  nonce: string;
  expires_at: string;
  issue?: string;
}): AskChallengePayload {
  return {
    v: input.repository === undefined ? 1 : 2,
    ...(input.repository === undefined ? {} : { repository: input.repository }),
    ...(input.approval === 'production'
      ? { approval: 'production' as const }
      : {}),
    ask: input.ask,
    instance: input.instance,
    question: input.question,
    options:
      input.answer_kind === 'choice'
        ? input.options.map((o) => ({ id: o.id, label: o.label }))
        : [],
    answer_kind: input.answer_kind,
    answer: input.answer,
    ...(input.answer_text !== undefined
      ? { answer_text: input.answer_text }
      : {}),
    note: input.note,
    origin: input.origin,
    nonce: input.nonce,
    expires_at: input.expires_at,
    ...(input.issue ? { issue: input.issue } : {}),
  };
}

/** Validate the shape of `fields.passkey` on an `owner:<device>` resolve event. */
function exactBatchFields(value: object, allowed: readonly string[]) {
  return (
    !Array.isArray(value) &&
    Object.keys(value).every((k) => allowed.includes(k))
  );
}

function validBatchItem(item: AnswerBatch['items'][number]) {
  if (
    !item ||
    item.v !== 2 ||
    !exactBatchFields(item, [
      'v',
      'project',
      'repository',
      'ask',
      'instance',
      'question',
      'options',
      'answer_kind',
      'answer',
      'answer_text',
      'note',
      'origin',
      'nonce',
      'expires_at',
      'issue',
    ])
  )
    return false;
  if (
    !isRepository(item.repository) ||
    typeof item.project !== 'string' ||
    !/^(?:[a-z][a-z0-9-]{0,30})?$/.test(item.project) ||
    typeof item.ask !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.ask) ||
    !Number.isSafeInteger(item.instance) ||
    item.instance < 1 ||
    typeof item.question !== 'string' ||
    !item.question.trim() ||
    !Array.isArray(item.options) ||
    typeof item.answer !== 'string' ||
    !item.answer.trim() ||
    typeof item.note !== 'string' ||
    (item.issue !== undefined &&
      (typeof item.issue !== 'string' || !/^[1-9]\d{0,6}$/.test(item.issue))) ||
    (item.answer_text !== undefined &&
      (typeof item.answer_text !== 'string' || !item.answer_text.trim()))
  )
    return false;

  if (item.answer_kind !== 'choice')
    return (
      !item.options.length &&
      item.answer_text === undefined &&
      (item.answer_kind === 'text' ||
        (item.answer_kind === 'ack' && item.answer === 'ack'))
    );
  const ids = new Set<string>();
  if (item.options.length < 2) return false;
  for (const opt of item.options) {
    if (
      !opt ||
      !exactBatchFields(opt, ['id', 'label']) ||
      typeof opt.id !== 'string' ||
      !/^[\w-]{1,16}$/.test(opt.id) ||
      ids.has(opt.id) ||
      typeof opt.label !== 'string' ||
      !opt.label.trim()
    )
      return false;
    ids.add(opt.id);
  }
  return ids.has(item.answer)
    ? item.answer_text === undefined
    : item.answer === 'other' && item.answer_text !== undefined;
}

export function passkeyFieldProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return 'an owner resolve needs `fields.passkey`';
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    'credential_id',
    'authenticator_data',
    'client_data_json',
    'signature',
    'origin',
    'nonce',
    'expires_at',
    'repository',
    'batch',
    'issue',
  ]);
  for (const key of Object.keys(obj))
    if (!allowed.has(key)) return `unknown passkey field "${key}"`;
  const b64Fields: [string, number][] = [
    ['credential_id', 256],
    ['authenticator_data', 512],
    ['client_data_json', 512],
    ['signature', 256],
    ['nonce', 128],
  ];
  for (const [name, max] of b64Fields) {
    const val = obj[name];
    if (
      typeof val !== 'string' ||
      val.length === 0 ||
      val.length > max ||
      !decodeBase64Url(val)
    )
      return `passkey.${name} must be valid base64url (<= ${max} chars)`;
  }
  if (obj.repository !== undefined && !isRepository(obj.repository))
    return 'passkey.repository must be a lowercase owner/repo';
  if (
    obj.issue !== undefined &&
    (typeof obj.issue !== 'string' || !/^[1-9]\d{0,6}$/.test(obj.issue))
  )
    return 'passkey.issue must be a product issue number';
  if (typeof obj.origin !== 'string' || !parseHttpsOrigin(obj.origin))
    return 'passkey.origin must be a valid https origin';
  if (
    typeof obj.expires_at !== 'string' ||
    !UTC_TS.test(obj.expires_at) ||
    Number.isNaN(Date.parse(obj.expires_at))
  )
    return 'passkey.expires_at must be a UTC timestamp';
  if (obj.batch !== undefined) {
    const batch = obj.batch as AnswerBatch;
    if (
      !batch ||
      !exactBatchFields(batch, [
        'v',
        'origin',
        'nonce',
        'expires_at',
        'items',
      ]) ||
      batch.v !== 3 ||
      batch.origin !== obj.origin ||
      batch.nonce !== obj.nonce ||
      batch.expires_at !== obj.expires_at ||
      !Array.isArray(batch.items) ||
      !batch.items.length ||
      batch.items.length > MAX_BATCH
    )
      return 'invalid answer batch';

    if (Buffer.byteLength(JSON.stringify(batch)) > MAX_BATCH_BYTES)
      return 'signed list is too large';
    const seen = new Set<string>();
    for (const item of batch.items) {
      if (
        !validBatchItem(item) ||
        item.origin !== batch.origin ||
        item.nonce !== batch.nonce ||
        item.expires_at !== batch.expires_at
      )
        return 'invalid batch item';
      const key = JSON.stringify([item.project, item.ask]);
      if (seen.has(key)) return 'duplicate batch item';
      seen.add(key);
    }
  }
  return undefined;
}

export type VerifyResult =
  { ok: true; key: OwnerKey } | { ok: false; reason: string };

export interface VerifyOptions {
  /** Trusted registration of the log being checked, empty for a standalone log. */
  expectedProject?: string;
  /** Exact configured origin (`https://<tailnet_host>[:port]`); required on server. */
  expectedOrigin?: string;
  /** Expected RP ID (defaults to expectedOrigin's hostname or payload.origin's hostname). */
  expectedRpId?: string;
}

/**
 * Verify a WebAuthn ES256 assertion against the recomputed challenge payload
 * and registered owner keys (G6 V1).
 */
export function verifyPasskeyAssertion(
  assertion: WebAuthnAssertion & { batch?: AnswerBatch },
  payload: AskChallengePayload,
  keys: readonly OwnerKey[],
  options: VerifyOptions = {},
): VerifyResult {
  if (!Number.isSafeInteger(payload.instance) || payload.instance < 1)
    return { ok: false, reason: 'ask instance is missing or invalid' };

  const batch = assertion.batch;
  if (batch) {
    if (batch.v !== 3)
      return { ok: false, reason: 'unsupported answer batch version' };
    if (
      !Array.isArray(batch.items) ||
      !batch.items.length ||
      batch.items.length > MAX_BATCH
    )
      return { ok: false, reason: 'invalid batch size' };
    if (
      batch.origin !== payload.origin ||
      batch.nonce !== payload.nonce ||
      batch.expires_at !== payload.expires_at
    )
      return { ok: false, reason: 'batch parameters do not match answer' };
    const project = options.expectedProject ?? '';
    if (
      !batch.items.some(
        (item) =>
          canonicalJson(item) === canonicalJson({ ...payload, project }),
      )
    )
      return { ok: false, reason: 'answer does not match signed batch' };
  }
  const parsedPayloadOrigin = parseHttpsOrigin(payload.origin);
  if (!parsedPayloadOrigin)
    return { ok: false, reason: 'payload origin is not a valid https origin' };
  if (options.expectedOrigin !== undefined) {
    const parsedExpected = parseHttpsOrigin(options.expectedOrigin);
    if (!parsedExpected || payload.origin !== parsedExpected.origin)
      return {
        ok: false,
        reason: 'payload origin does not match configured origin',
      };
  }

  return verifyWebAuthnAssertion(
    assertion,
    challengeBytes(batch ?? payload),
    keys,
    {
      origin: parsedPayloadOrigin.origin,
      hostname:
        options.expectedRpId?.toLowerCase() ?? parsedPayloadOrigin.hostname,
    },
  );
}

/** Verify the assertion shared by ask answers and owner key changes. */
export function verifyWebAuthnAssertion(
  assertion: WebAuthnAssertion,
  wantChallenge: Buffer,
  keys: readonly OwnerKey[],
  expected: { origin: string; hostname: string },
): VerifyResult {
  // 1. Credential ID must match a registered key in owner-keys.json.
  const matched = keys.find(
    (entry) => entry.credential_id === assertion.credential_id,
  );
  if (!matched)
    return { ok: false, reason: 'passkey credential is not registered' };

  const keyInfo = parseEs256Key(matched.public_key);
  if (!keyInfo || keyFingerprint(keyInfo.der) !== matched.fingerprint)
    return { ok: false, reason: 'registered passkey public key is invalid' };

  // 2. Decode and parse clientDataJSON.
  const clientDataRaw = decodeBase64Url(assertion.client_data_json);
  if (!clientDataRaw)
    return { ok: false, reason: 'client_data_json is not valid base64url' };
  let clientData: Record<string, unknown>;
  try {
    const parsed = JSON.parse(clientDataRaw.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { ok: false, reason: 'clientDataJSON is not a JSON object' };
    clientData = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'clientDataJSON is not valid JSON' };
  }

  // 3. clientData.type must be "webauthn.get".
  if (clientData.type !== 'webauthn.get')
    return { ok: false, reason: 'clientDataJSON type is not webauthn.get' };

  // 4. crossOrigin must not be true (and if present must be false).
  if (clientData.crossOrigin !== undefined && clientData.crossOrigin !== false)
    return { ok: false, reason: 'cross-origin passkey assertions are refused' };

  // 5. clientData.origin must exactly equal the expected origin.
  if (clientData.origin !== expected.origin)
    return { ok: false, reason: 'clientDataJSON origin mismatch' };

  // 6. clientData.challenge must equal the recomputed SHA-256(canonicalJson(payload)).
  if (typeof clientData.challenge !== 'string')
    return { ok: false, reason: 'clientDataJSON challenge is missing' };
  const gotChallenge = decodeBase64Url(clientData.challenge);
  if (
    !gotChallenge ||
    gotChallenge.length !== wantChallenge.length ||
    !timingSafeEqual(gotChallenge, wantChallenge)
  )
    return { ok: false, reason: 'clientDataJSON challenge mismatch' };

  // 7. Decode authenticatorData (minimum 37 bytes: 32 rpIdHash + 1 flags + 4 signCount).
  const authData = decodeBase64Url(assertion.authenticator_data);
  if (!authData || authData.length < 37)
    return { ok: false, reason: 'authenticatorData is missing or truncated' };

  // 8. RP ID hash (bytes 0..31) must match SHA-256(expectedRpId).
  const wantRpIdHash = createHash('sha256')
    .update(expected.hostname, 'utf8')
    .digest();
  const gotRpIdHash = authData.subarray(0, 32);
  if (!timingSafeEqual(gotRpIdHash, wantRpIdHash))
    return { ok: false, reason: 'authenticatorData RP ID hash mismatch' };

  // 9. Flags byte (offset 32): UP (0x01) and UV (0x04) must both be set.
  const flags = authData[32]!;
  if ((flags & 0x01) === 0)
    return { ok: false, reason: 'authenticatorData UP flag is not set' };
  if ((flags & 0x04) === 0)
    return { ok: false, reason: 'authenticatorData UV flag is not set' };

  // 10. Sign count (bytes 33..36): intentionally NOT required to increase.
  // Synced passkeys (e.g. iCloud Keychain) always report a sign count of 0
  // (G6 V1).

  // 11. ES256 (ECDSA-SHA256, ASN.1 DER) signature over authData || SHA-256(clientDataJSON).
  const sigBytes = decodeBase64Url(assertion.signature);
  if (!sigBytes || sigBytes.length < 8)
    return { ok: false, reason: 'signature is missing or invalid base64url' };

  const clientDataHash = createHash('sha256').update(clientDataRaw).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  let valid: boolean;
  try {
    valid = verifySignature(
      'sha256',
      signedData,
      { key: keyInfo.key, dsaEncoding: 'der' },
      sigBytes,
    );
  } catch {
    valid = false;
  }
  if (!valid)
    return { ok: false, reason: 'passkey ES256 signature verification failed' };

  return { ok: true, key: matched };
}
