// The owner's passkey yes to one setup step's exact plan, as the dashboard's
// setup page asks for it and `crewmill setup --owner-passkey` checks it.
//
// The dashboard signs a challenge over the project, the step and the digest
// of the plan it showed; the setup run verifies the assertion again against
// the owner keys on factory origin/main and the dashboard's configured origin,
// so the record it keeps in the setup state proves the yes by itself, whoever
// started the run. Every field is public WebAuthn data.
import { createHash } from 'node:crypto';
import {
  BASE64URL,
  canonicalJson,
  isRepository,
  parseHttpsOrigin,
  readAssertion,
  verifyWebAuthnAssertion,
  type OwnerKey,
  type VerifyResult,
  type WebAuthnAssertion,
} from '../passkey.ts';
import {
  DIGEST,
  STEP_ID,
  isApprovalPasskey,
  type ApprovalPasskey,
} from './approval.ts';

/** What the owner's passkey signs to apply one step's plan. */
export interface SetupApplyPayload {
  /** Sets this challenge apart from an ask answer's and a key change's. */
  purpose: 'crewmill-setup-apply';
  v: 1;
  /** The project's lowercase `owner/repo`. */
  repository: string;
  step: string;
  /** The digest of the plan the page showed (`planDigest`). */
  digest: string;
  /** The dashboard's configured tailnet HTTPS origin. */
  origin: string;
  /** One-use nonce (base64url). */
  nonce: string;
  /** When the challenge expires, a UTC time to the second. */
  expires_at: string;
}

/** The passkey yes the dashboard hands a setup run (`--owner-passkey`). */
export interface SetupPasskeyProof {
  origin: string;
  nonce: string;
  expires_at: string;
  assertion: WebAuthnAssertion;
}

const UTC_SECOND = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** A time as the challenge carries it: UTC, to the second. */
export const challengeTime = (ms: number) =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

export function setupApplyPayload(input: {
  repository: string;
  step: string;
  digest: string;
  origin: string;
  nonce: string;
  expires_at: string;
}): SetupApplyPayload {
  return {
    purpose: 'crewmill-setup-apply',
    v: 1,
    repository: input.repository.toLowerCase(),
    step: input.step,
    digest: input.digest,
    origin: input.origin,
    nonce: input.nonce,
    expires_at: input.expires_at,
  };
}

/** The 32-byte WebAuthn challenge for a setup apply. */
export function setupApplyChallenge(payload: SetupApplyPayload): Buffer {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest();
}

/** The proof in a `--owner-passkey` file, or why it is not one. */
export function readSetupPasskeyProof(raw: unknown): SetupPasskeyProof {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('the owner passkey is a JSON object');
  const record = raw as Record<string, unknown>;
  const known = new Set(['origin', 'nonce', 'expires_at', 'assertion']);
  const unknown = Object.keys(record).find((key) => !known.has(key));
  if (unknown !== undefined)
    throw new Error(
      `the owner passkey has an unknown field ${JSON.stringify(unknown.slice(0, 40))}`,
    );
  const { origin, nonce, expires_at } = record;
  const parsedOrigin = typeof origin === 'string' && parseHttpsOrigin(origin);
  if (!parsedOrigin || parsedOrigin.origin !== origin)
    throw new Error('the owner passkey needs the https origin it signed on');
  if (
    typeof nonce !== 'string' ||
    nonce.length === 0 ||
    nonce.length > 128 ||
    !BASE64URL.test(nonce)
  )
    throw new Error('the owner passkey needs its challenge nonce');
  if (
    typeof expires_at !== 'string' ||
    !UTC_SECOND.test(expires_at) ||
    Number.isNaN(Date.parse(expires_at))
  )
    throw new Error('the owner passkey needs the UTC time its challenge ends');
  const assertion = readAssertion(record.assertion);
  if (!assertion)
    throw new Error('the owner passkey needs a well-formed WebAuthn assertion');
  return { origin, nonce, expires_at, assertion };
}

export interface CheckPasskeyInput {
  proof: SetupPasskeyProof;
  repository: string;
  step: string;
  digest: string;
  /** The owner keys registered on factory origin/main. */
  keys: readonly OwnerKey[];
  /** The dashboard's configured origin; a proof made elsewhere is refused. */
  origin: string;
  now: Date;
}

/**
 * Whether the proof is the owner's yes to this step's plan, made on the
 * dashboard's origin with a registered key and not yet expired.
 */
export function checkSetupPasskey(input: CheckPasskeyInput): VerifyResult {
  const { proof } = input;
  const configured = parseHttpsOrigin(input.origin);
  if (!configured) return { ok: false, reason: 'no dashboard origin is set' };
  if (proof.origin !== configured.origin)
    return {
      ok: false,
      reason: `the passkey was made on ${proof.origin}, not the dashboard's ${configured.origin}`,
    };
  if (!isRepository(input.repository.toLowerCase()))
    return { ok: false, reason: 'the project is not an owner/repo' };
  if (!STEP_ID.test(input.step) || !DIGEST.test(input.digest))
    return { ok: false, reason: 'the step or digest is malformed' };
  if (input.now.getTime() > Date.parse(proof.expires_at))
    return { ok: false, reason: 'the passkey challenge expired' };
  const payload = setupApplyPayload({
    repository: input.repository,
    step: input.step,
    digest: input.digest,
    origin: configured.origin,
    nonce: proof.nonce,
    expires_at: proof.expires_at,
  });
  return verifyWebAuthnAssertion(
    proof.assertion,
    setupApplyChallenge(payload),
    input.keys,
    configured,
  );
}

/** The passkey part of the approval record the setup state keeps. */
export function approvalPasskey(
  proof: SetupPasskeyProof,
  key: OwnerKey,
  repository: string,
): ApprovalPasskey {
  const record: ApprovalPasskey = {
    device: key.device,
    fingerprint: key.fingerprint,
    repository: repository.toLowerCase(),
    origin: proof.origin,
    nonce: proof.nonce,
    expires_at: proof.expires_at,
    ...proof.assertion,
  };
  if (!isApprovalPasskey(record))
    throw new Error('setup: the verified passkey does not make a record');
  return record;
}
