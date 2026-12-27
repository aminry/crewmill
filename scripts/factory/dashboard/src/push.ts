/**
 * Web Push for new "Needs you" items (the owner's decision; G6's access model,
 * Low finding): a push only prompts the owner to open the dashboard, it never
 * answers anything, and its payload is the ask's title alone.
 *
 * No dependency: the message is encrypted as RFC 8291 says (aes128gcm with
 * an ECDH P-256 key agreement) and the push service is told who sends it with
 * a VAPID token (RFC 8292), both with node:crypto.
 *
 * The VAPID key pair lives outside git, in the config folder; local agents
 * can read it (G6 accepted that: at worst they send a misleading prompt).
 */
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
  type ECDH,
} from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const b64u = (buffer: Buffer) => buffer.toString('base64url');
const fromB64u = (text: string) => Buffer.from(text, 'base64url');
const P256_SCALAR_BYTES = 32;

// ------------------------------------------------------------ the keys

export interface VapidKeys {
  /** The uncompressed P-256 public key, base64url (65 bytes). */
  publicKey: string;
  /** The private scalar, base64url (32 bytes). */
  privateKey: string;
}

function encodePrivateScalar(scalar: Buffer) {
  // Node can omit leading zeroes; P-256 JWKs require the full width.
  const padded = Buffer.alloc(P256_SCALAR_BYTES);
  scalar.copy(padded, padded.length - scalar.length);
  return b64u(padded);
}

function matchesPublicKey(publicPoint: Buffer, scalar: Buffer) {
  if (
    publicPoint.length !== 65 ||
    scalar.length === 0 ||
    scalar.length > P256_SCALAR_BYTES
  )
    return false;
  const ecdh = createECDH('prime256v1');
  try {
    ecdh.setPrivateKey(scalar);
  } catch {
    return false;
  }
  return ecdh.getPublicKey().equals(publicPoint);
}

export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64u(ecdh.getPublicKey()),
    privateKey: encodePrivateScalar(ecdh.getPrivateKey()),
  };
}

/** Reads the key pair, making it (mode 600) the first time. */
export function loadOrCreateVapidKeys(path: string): VapidKeys {
  try {
    const keys = JSON.parse(readFileSync(path, 'utf8')) as VapidKeys;
    const scalar = fromB64u(keys.privateKey);
    const publicPoint = fromB64u(keys.publicKey);
    // Accept only the original encoder's format for legacy short keys.
    const canonical =
      b64u(scalar) === keys.privateKey && b64u(publicPoint) === keys.publicKey;
    if (
      (scalar.length === P256_SCALAR_BYTES || canonical) &&
      matchesPublicKey(publicPoint, scalar)
    )
      return {
        publicKey: keys.publicKey,
        privateKey: encodePrivateScalar(scalar),
      };
    throw new Error(`${path} does not hold a P-256 key pair`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const keys = generateVapidKeys();
  writeFileSync(path, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  return keys;
}

/** The private key as a KeyObject, from its raw scalar and public point. */
function privateKeyObject(keys: VapidKeys) {
  const pub = fromB64u(keys.publicKey);
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: keys.privateKey,
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
    },
    format: 'jwk',
  });
}

// ------------------------------------------------------- VAPID (RFC 8292)

/**
 * The Authorization header for one push service: a JWT signed with ES256
 * naming the service's origin, valid for 12 hours.
 */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now = Date.now(),
) {
  const header = b64u(
    Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })),
  );
  const claims = b64u(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key: privateKeyObject(keys),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.publicKey}`;
}

// --------------------------------------------- encryption (RFC 8291)

const hmac = (key: Buffer, data: Buffer) =>
  createHmac('sha256', key).update(data).digest();

/** HKDF-Expand for one block, which is all these lengths need. */
const expand = (prk: Buffer, info: Buffer, length: number) =>
  hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * The aes128gcm body for one subscription, in a single record. `sender` and
 * `salt` are for tests (RFC 8291 Appendix A); normally both are fresh.
 */
export function encrypt(
  plaintext: Buffer,
  subscription: Subscription,
  sender: ECDH = (() => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    return ecdh;
  })(),
  salt: Buffer = randomBytes(16),
) {
  const uaPublic = fromB64u(subscription.keys.p256dh);
  const authSecret = fromB64u(subscription.keys.auth);
  const asPublic = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0'),
    uaPublic,
    asPublic,
  ]);
  const ikm = expand(hmac(authSecret, ecdhSecret), keyInfo, 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // One record: the content, then the padding delimiter of a last record.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([asPublic.length]),
    asPublic,
    body,
  ]);
}

// ---------------------------------------------------- the subscriptions

/**
 * The push services the dashboard will post to. The server sends a request
 * to whatever endpoint a subscription names, so anything else is refused:
 * Apple's, Google's, Mozilla's and Microsoft's services only, over HTTPS.
 */
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

/** At most this many devices get alerts. */
export const MAX_SUBSCRIPTIONS = 10;

/** A subscription a browser sent, checked, or the reason it is refused. */
export function readSubscription(
  value: unknown,
): { ok: true; subscription: Subscription } | { ok: false; reason: string } {
  const candidate = value as Partial<Subscription> | null;
  if (typeof candidate !== 'object' || candidate === null)
    return { ok: false, reason: 'not a subscription' };
  let url: URL;
  try {
    url = new URL(String(candidate.endpoint));
  } catch {
    return { ok: false, reason: 'the endpoint is not a URL' };
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password)
    return { ok: false, reason: 'the endpoint must be a plain https URL' };
  if (!PUSH_HOSTS.some((host) => host.test(url.hostname)))
    return { ok: false, reason: 'the endpoint is not a known push service' };
  const keys = candidate.keys;
  const p256dh = typeof keys?.p256dh === 'string' ? keys.p256dh : '';
  const auth = typeof keys?.auth === 'string' ? keys.auth : '';
  if (
    !/^[A-Za-z0-9_-]+$/.test(p256dh) ||
    fromB64u(p256dh).length !== 65 ||
    fromB64u(p256dh)[0] !== 4
  )
    return { ok: false, reason: 'p256dh is not a P-256 public key' };
  if (!/^[A-Za-z0-9_-]+$/.test(auth) || fromB64u(auth).length !== 16)
    return { ok: false, reason: 'auth is not a 16-byte secret' };
  return {
    ok: true,
    subscription: { endpoint: url.href, keys: { p256dh, auth } },
  };
}

/** The saved subscriptions and the asks already announced. */
export interface PushState {
  subscriptions: Subscription[];
  announced: string[];
  reminded?: string[];
  /** First alert attempt per open item. Its absence marks a pre-inbox file. */
  announcedAt?: Record<string, number>;
  digestDay?: string;
  /** Last announced incident for the standalone desk or for each registered project. */
  deskLimitNotice?: string;
  projectDeskLimitNotices?: Record<string, string>;
  /**
   * Whether the asks open at the first start were taken as announced. Only
   * `announce` sets it: a device that subscribes before then must not make
   * the next announce alert every ask already open.
   */
  primed: boolean;
}

export function loadPushState(path: string): PushState | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as PushState;
    return {
      subscriptions: (value.subscriptions ?? []).flatMap((item) => {
        const read = readSubscription(item);
        return read.ok ? [read.subscription] : [];
      }),
      announced: (value.announced ?? []).filter(
        (key) => typeof key === 'string',
      ),
      ...(value.announcedAt && typeof value.announcedAt === 'object'
        ? {
            announcedAt: Object.fromEntries(
              Object.entries(value.announcedAt).filter(([, when]) =>
                Number.isFinite(when),
              ),
            ),
          }
        : {}),
      ...(typeof value.digestDay === 'string'
        ? { digestDay: value.digestDay }
        : {}),
      ...(Array.isArray(value.reminded)
        ? { reminded: value.reminded.filter((key) => typeof key === 'string') }
        : {}),
      ...(typeof value.deskLimitNotice === 'string'
        ? { deskLimitNotice: value.deskLimitNotice }
        : {}),
      ...(value.projectDeskLimitNotices &&
      typeof value.projectDeskLimitNotices === 'object'
        ? {
            projectDeskLimitNotices: Object.fromEntries(
              Object.entries(value.projectDeskLimitNotices).filter(
                ([, key]) => typeof key === 'string',
              ),
            ),
          }
        : {}),
      primed: value.primed === true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function savePushState(path: string, state: PushState) {
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2) + '\n', {
    mode: 0o600,
  });
  renameSync(`${path}.tmp`, path);
}

// ------------------------------------------------------------ sending

export interface Sent {
  endpoint: string;
  status: number;
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: Buffer },
) => Promise<{ status: number }>;

/** How long a push service gets to answer. */
export const PUSH_TIMEOUT_MS = 10_000;

/**
 * The real request: it never follows a redirect (the allowlist checked the
 * endpoint, not where it might send us) and gives up after a timeout (G6).
 */
export function pushFetch(timeoutMs = PUSH_TIMEOUT_MS): Fetch {
  return (url, init) =>
    fetch(url, {
      ...init,
      body: new Uint8Array(init.body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
}

/** Posts one message to one subscription; never throws. */
export async function deliver(
  subscription: Subscription,
  message: { title: string; body?: string; tag?: string; url?: string },
  keys: VapidKeys,
  subject: string,
  fetcher: Fetch = pushFetch(),
): Promise<Sent> {
  const body = encrypt(Buffer.from(JSON.stringify(message)), subscription);
  try {
    const response = await fetcher(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(subscription.endpoint, keys, subject),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'high',
      },
      body,
    });
    return { endpoint: subscription.endpoint, status: response.status };
  } catch {
    return { endpoint: subscription.endpoint, status: 0 };
  }
}

/** A push service's answer meaning the subscription is gone for good. */
export const gone = (status: number) => status === 404 || status === 410;
