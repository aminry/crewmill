import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  verify,
} from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  deliver,
  pushFetch,
  encrypt,
  generateVapidKeys,
  gone,
  loadOrCreateVapidKeys,
  loadPushState,
  readSubscription,
  savePushState,
  vapidAuthorization,
  type Subscription,
} from '../src/push.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';

const b = (text: string) => Buffer.from(text, 'base64url');

// RFC 8291, Appendix A.
const rfc = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: ['BTBZMqHH6r4', 'Tts7J_aSIgg'].join(''),
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  header:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  ciphertext:
    '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
};

const subscription = (
  endpoint = 'https://web.push.apple.com/QGw3',
): Subscription => ({
  endpoint,
  keys: { p256dh: rfc.uaPublic, auth: rfc.auth },
});

describe('encryption (RFC 8291)', () => {
  test('matches the RFC’s worked example byte for byte', () => {
    const sender = createECDH('prime256v1');
    sender.setPrivateKey(b(rfc.asPrivate));
    const body = encrypt(b(rfc.plaintext), subscription(), sender, b(rfc.salt));
    expect(body.toString('base64url')).toBe(
      Buffer.concat([b(rfc.header), b(rfc.ciphertext)]).toString('base64url'),
    );
  });

  test('a user agent decrypts a fresh message', () => {
    // The receiving side of RFC 8291, to check what a phone would read.
    const ua = createECDH('prime256v1');
    ua.setPrivateKey(b(rfc.uaPrivate));
    const body = encrypt(Buffer.from('{"title":"Needs you"}'), subscription());
    const salt = body.subarray(0, 16);
    const idlen = body[20]!;
    const asPublic = body.subarray(21, 21 + idlen);
    const hmac = (key: Buffer, data: Buffer) =>
      createHmac('sha256', key).update(data).digest();
    const expand = (prk: Buffer, info: string | Buffer, n: number) =>
      hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(
        0,
        n,
      );
    const ikm = expand(
      hmac(b(rfc.auth), ua.computeSecret(asPublic)),
      Buffer.concat([
        Buffer.from('WebPush: info\0'),
        ua.getPublicKey(),
        asPublic,
      ]),
      32,
    );
    const prk = hmac(salt, ikm);
    const record = body.subarray(21 + idlen);
    const decipher = createDecipheriv(
      'aes-128-gcm',
      expand(prk, 'Content-Encoding: aes128gcm\0', 16),
      expand(prk, 'Content-Encoding: nonce\0', 12),
    );
    decipher.setAuthTag(record.subarray(-16));
    const plain = Buffer.concat([
      decipher.update(record.subarray(0, -16)),
      decipher.final(),
    ]);
    expect(plain.at(-1)).toBe(2);
    expect(plain.subarray(0, -1).toString()).toBe('{"title":"Needs you"}');
    expect(body.readUInt32BE(16)).toBe(4096);
  });
});

describe('VAPID (RFC 8292)', () => {
  test('signs a token for the push service’s origin that its public key verifies', () => {
    const keys = generateVapidKeys();
    const now = Date.parse('2026-12-01T12:00:00Z');
    const header = vapidAuthorization(
      'https://web.push.apple.com/QGw3',
      keys,
      'https://mac.example.ts.net',
      now,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(match).not.toBeNull();
    const [, head, claims, signature, k] = match;
    expect(JSON.parse(b(head!).toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    expect(JSON.parse(b(claims!).toString())).toEqual({
      aud: 'https://web.push.apple.com',
      exp: now / 1000 + 12 * 3600,
      sub: 'https://mac.example.ts.net',
    });
    expect(k).toBe(keys.publicKey);
    const pub = b(keys.publicKey);
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pub.subarray(1, 33).toString('base64url'),
        y: pub.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${claims}`),
        { key, dsaEncoding: 'ieee-p1363' },
        b(signature!),
      ),
    ).toBe(true);
  });
});

describe('subscriptions', () => {
  test('accepts a browser’s subscription to a known push service', () => {
    const read = readSubscription(
      subscription('https://fcm.googleapis.com/fcm/send/abc'),
    );
    expect(read.ok).toBe(true);
  });

  test('refuses any endpoint but a known push service over https', () => {
    for (const endpoint of [
      'http://web.push.apple.com/x',
      'https://evil.example/x',
      'https://127.0.0.1/x',
      'https://web.push.apple.com.evil.example/x',
      'https://web.push.apple.com:8443/x',
      'https://user:pw@web.push.apple.com/x',
      'file:///etc/passwd',
      'not a url',
    ])
      expect(readSubscription(subscription(endpoint)).ok, endpoint).toBe(false);
  });

  test('refuses keys of the wrong kind or length', () => {
    const base = subscription();
    expect(
      readSubscription({ ...base, keys: { ...base.keys, p256dh: 'AAAA' } }).ok,
    ).toBe(false);
    expect(
      readSubscription({ ...base, keys: { ...base.keys, auth: 'AAAA' } }).ok,
    ).toBe(false);
    expect(readSubscription({ endpoint: base.endpoint }).ok).toBe(false);
    expect(readSubscription(null).ok).toBe(false);
  });
});

describe('the files', () => {
  let dir: string;
  beforeEach(() => {
    dir = testTempDir('dash-push-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('makes the key pair once, readable only by the user', () => {
    const path = join(dir, 'push-keys.json');
    const first = loadOrCreateVapidKeys(path);
    expect(b(first.privateKey)).toHaveLength(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateVapidKeys(path)).toEqual(first);
  });

  test.each([1, 31])('reloads a saved %i-byte private scalar', (size) => {
    const scalar = Buffer.alloc(size, 1);
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(scalar);
    const publicKey = ecdh.getPublicKey().toString('base64url');
    const path = join(dir, 'push-keys.json');
    const file = JSON.stringify({
      publicKey,
      privateKey: scalar.toString('base64url'),
    });
    writeFileSync(path, file, { mode: 0o600 });

    const loaded = loadOrCreateVapidKeys(path);
    const decoded = b(loaded.privateKey);
    expect(loaded.publicKey).toBe(publicKey);
    expect(decoded).toHaveLength(32);
    expect(
      decoded.equals(Buffer.concat([Buffer.alloc(32 - size), scalar])),
    ).toBe(true);
    expect(
      vapidAuthorization(
        'https://push.example.com',
        loaded,
        'mailto:push@example.com',
      ),
    ).toMatch(/^vapid t=/);
    expect(readFileSync(path, 'utf8') === file).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test.each([
    ['a different scalar', Buffer.from([2]).toString('base64url'), ''],
    [
      'an invalid private encoding',
      `${Buffer.from([1]).toString('base64url')}!`,
      '',
    ],
    ['an invalid public encoding', Buffer.from([1]).toString('base64url'), '!'],
  ])(
    'refuses a short key pair with %s',
    (_reason, privateKey, publicSuffix) => {
      const ecdh = createECDH('prime256v1');
      ecdh.setPrivateKey(Buffer.from([1]));
      const path = join(dir, 'push-keys.json');
      const file = JSON.stringify({
        publicKey: ecdh.getPublicKey().toString('base64url') + publicSuffix,
        privateKey,
      });
      writeFileSync(path, file, { mode: 0o600 });

      expect(() => loadOrCreateVapidKeys(path)).toThrow(
        'does not hold a P-256 key pair',
      );
      expect(readFileSync(path, 'utf8') === file).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    },
  );

  test('keeps subscriptions and announced asks, dropping invalid entries', () => {
    const path = join(dir, 'push-state.json');
    expect(loadPushState(path)).toBeNull();
    savePushState(path, {
      subscriptions: [subscription()],
      announced: ['ask:a'],
      primed: true,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadPushState(path)).toEqual({
      subscriptions: [subscription()],
      announced: ['ask:a'],
      primed: true,
    });
  });

  test('a state saved before the first announce is not primed', () => {
    const path = join(dir, 'push-state.json');
    savePushState(path, {
      subscriptions: [subscription()],
      announced: [],
      primed: false,
    });
    expect(loadPushState(path)?.primed).toBe(false);
  });
});

test('delivers with the headers a push service expects, and never throws', async () => {
  const keys = generateVapidKeys();
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const sent = await deliver(
    subscription(),
    { title: 'Needs you', body: 'Pick a direction' },
    keys,
    'https://mac.example.ts.net',
    async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { status: 201 };
    },
  );
  expect(sent.status).toBe(201);
  expect(calls[0]!.headers['Content-Encoding']).toBe('aes128gcm');
  expect(calls[0]!.headers.TTL).toBe('86400');
  expect(calls[0]!.headers.Authorization).toMatch(/^vapid t=/);
  const failed = await deliver(
    subscription(),
    { title: 'x' },
    keys,
    'https://mac.example.ts.net',
    async () => {
      throw new Error('offline');
    },
  );
  expect(failed.status).toBe(0);
  expect(gone(410)).toBe(true);
  expect(gone(404)).toBe(true);
  expect(gone(429)).toBe(false);
});

describe('the real request', () => {
  let server: Server;
  let base: string;
  let hits: string[];
  beforeEach(async () => {
    hits = [];
    server = createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/redirect') {
        res.writeHead(307, { Location: '/elsewhere' });
        res.end();
      } else if (req.url === '/hang') {
        // Never answers.
      } else {
        res.writeHead(201);
        res.end();
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  const keys = generateVapidKeys();
  const to = (path: string) => ({
    ...subscription(),
    endpoint: `${base}${path}`,
  });

  test('posts the message', async () => {
    expect(
      (
        await deliver(
          to('/ok'),
          { title: 'x' },
          keys,
          'https://mac.example.ts.net',
          pushFetch(2000),
        )
      ).status,
    ).toBe(201);
  });

  test('does not follow a redirect', async () => {
    const sent = await deliver(
      to('/redirect'),
      { title: 'x' },
      keys,
      'https://mac.example.ts.net',
      pushFetch(2000),
    );
    expect(sent.status).toBe(0);
    expect(hits).toEqual(['/redirect']);
  });

  test('gives up on a service that does not answer', async () => {
    const started = Date.now();
    const sent = await deliver(
      to('/hang'),
      { title: 'x' },
      keys,
      'https://mac.example.ts.net',
      pushFetch(200),
    );
    expect(sent.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
