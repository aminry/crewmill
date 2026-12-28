/**
 * The page's requests: the project it is about, JSON posts, and the WebAuthn
 * calls that carry a server-built challenge to the owner's authenticator and
 * the assertion back. The server builds and checks every challenge.
 */

import type { PageConfig } from './data.ts';

let project: string | undefined;

/** Sets the project every request names, when the installation has several. */
export function setProject(id: string | undefined) {
  project = id;
}

/** `path` with the page's project in its query, when it has one. */
export function withProject(path: string) {
  if (project === undefined) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

export interface Posted<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T & { error?: string };
}

export async function postJson<T = Record<string, unknown>>(
  path: string,
  body: unknown,
): Promise<Posted<T>> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data: T & { error?: string };
  try {
    data = (await response.json()) as T & { error?: string };
  } catch {
    data = {} as T & { error?: string };
  }
  return { ok: response.ok, status: response.status, data };
}

export function bytesToBase64Url(input: ArrayBuffer | Uint8Array) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1)
    binary += String.fromCharCode(bytes[i]!);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function base64UrlToBytes(text: string) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 ? '='.repeat(4 - (padded.length % 4)) : '';
  const binary = atob(padded + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export interface Challenge {
  challenge: string;
  rpId: string;
  timeoutMs: number;
  allowCredentials: string[];
  nonce: string;
}

export interface Assertion {
  credential_id: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
}

export const passkeysSupported = () =>
  typeof navigator !== 'undefined' &&
  Boolean(navigator.credentials) &&
  typeof navigator.credentials.get === 'function';

/** The owner's passkey assertion for a challenge the server issued. */
export async function requestAssertion(config: Challenge): Promise<Assertion> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBytes(config.challenge),
      rpId: config.rpId,
      timeout: config.timeoutMs,
      userVerification: 'required',
      allowCredentials: config.allowCredentials.map((id) => ({
        type: 'public-key' as const,
        id: base64UrlToBytes(id),
      })),
    },
  })) as PublicKeyCredential | null;
  const response = cred?.response as AuthenticatorAssertionResponse | undefined;
  if (!cred || !response) throw new Error('No passkey assertion returned.');
  return {
    credential_id: bytesToBase64Url(cred.rawId),
    authenticator_data: bytesToBase64Url(response.authenticatorData),
    client_data_json: bytesToBase64Url(response.clientDataJSON),
    signature: bytesToBase64Url(response.signature),
  };
}

/** What the owner reads when a passkey step threw. */
export function passkeyError(err: unknown, cancelled: string, failed: string) {
  return err && (err as Error).name === 'NotAllowedError' ? cancelled : failed;
}

/** Asks the live data to be read again now (after an answer, say). */
export const refreshViews = () =>
  window.dispatchEvent(new CustomEvent('factory:refresh'));

export const projectQuery = (config: PageConfig) =>
  config.project === undefined
    ? ''
    : `?project=${encodeURIComponent(config.project)}`;
