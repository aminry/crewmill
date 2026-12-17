import {
  createHash,
  generateKeyPairSync,
  sign as signData,
  type KeyObject,
} from 'node:crypto';
import {
  encodeBase64Url,
  keyFingerprint,
  type OwnerKey,
  type WebAuthnAssertion,
} from '../../passkey.ts';

export const ORIGIN = 'https://mac.example.ts.net:8445';
export const RP_ID = 'mac.example.ts.net';

export interface KeyPair {
  ownerKey: OwnerKey;
  privateKey: KeyObject;
}

export function makeKey(device = 'iphone', seed = 'cred-dash-1'): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    ownerKey: {
      device,
      credential_id: encodeBase64Url(Buffer.from(seed)),
      public_key: encodeBase64Url(spki),
      fingerprint: keyFingerprint(spki),
      added_at: '2026-12-10T00:00:00Z',
    },
    privateKey,
  };
}

export function makeAssertion(
  key: KeyPair,
  challengeB64u: string,
  overrides: {
    origin?: string;
    rpId?: string;
    flags?: number;
    type?: string;
    crossOrigin?: boolean;
    corruptSig?: boolean;
  } = {},
): WebAuthnAssertion {
  const clientDataObj: Record<string, unknown> = {
    type: overrides.type ?? 'webauthn.get',
    challenge: challengeB64u,
    origin: overrides.origin ?? ORIGIN,
  };
  if (overrides.crossOrigin !== undefined)
    clientDataObj.crossOrigin = overrides.crossOrigin;
  const clientDataRaw = Buffer.from(JSON.stringify(clientDataObj), 'utf8');
  const rpHash = createHash('sha256')
    .update(overrides.rpId ?? RP_ID, 'utf8')
    .digest();
  const flags = Buffer.from([overrides.flags ?? 0x05]);
  const signCount = Buffer.alloc(4);
  const authData = Buffer.concat([rpHash, flags, signCount]);
  const signed = Buffer.concat([
    authData,
    createHash('sha256').update(clientDataRaw).digest(),
  ]);
  const sig = Buffer.from(
    signData('sha256', signed, { key: key.privateKey, dsaEncoding: 'der' }),
  );
  if (overrides.corruptSig) sig[sig.length - 1]! ^= 0x01;
  return {
    credential_id: key.ownerKey.credential_id,
    authenticator_data: encodeBase64Url(authData),
    client_data_json: encodeBase64Url(clientDataRaw),
    signature: encodeBase64Url(sig),
  };
}
