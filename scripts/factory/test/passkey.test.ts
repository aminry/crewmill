import { execFileSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  sign as signData,
  type KeyObject,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { OwnerDevices } from '../dashboard/src/owner-devices.ts';
import type { OwnerKeyPr } from '../dashboard/src/owner-key-pr.ts';
import {
  decisionIssue,
  issueDecisions,
  issueAnswerContext,
} from '../issue-decisions.ts';
import { runDoctor } from '../doctor.ts';
import { applyEvent, emptyState, foldLines } from '../fold.ts';
import { factoryPaths, ownerLogPrefix } from '../log.ts';
import { current, writeSnapshot } from '../state.ts';
import {
  buildAskChallengePayload,
  canonicalJson,
  challengeBytes,
  encodeBase64Url,
  keyFingerprint,
  loadOwnerKeysFromGit,
  ownerKeyChallenge,
  ownerRegistryDigest,
  parseOwnerRegistry,
  FACTORY_ROOT,
  OWNER_KEYS_REL,
  parseOwnerKeys,
  shortFingerprint,
  verifyPasskeyAssertion,
  type AskChallengePayload,
  type OwnerKey,
  type OwnerKeyChange,
  type RevocationReason,
  type PasskeyField,
  type WebAuthnAssertion,
} from '../passkey.ts';
import { APPROVALS } from '../schema.ts';
import { PRODUCT_REPO } from '../project.ts';

const ORIGIN = 'https://mac.example.ts.net:8445';
const RP_ID = 'mac.example.ts.net';

interface TestKey {
  ownerKey: OwnerKey;
  privateKey: KeyObject;
}

function makeTestKey(device = 'iphone', credSeed = 'cred-iphone-1'): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const fp = keyFingerprint(spki);
  return {
    ownerKey: {
      device,
      credential_id: encodeBase64Url(Buffer.from(credSeed)),
      public_key: encodeBase64Url(spki),
      fingerprint: fp,
      added_at: '2026-12-10T00:00:00Z',
    },
    privateKey,
  };
}

function signAssertion(
  key: TestKey,
  payload: AskChallengePayload,
  overrides: {
    credentialId?: string;
    type?: string;
    origin?: string;
    crossOrigin?: boolean;
    challenge?: string;
    rpId?: string;
    flags?: number;
    signCount?: number;
    authDataOverride?: Buffer;
    corruptSig?: boolean;
  } = {},
): WebAuthnAssertion {
  const clientDataObj: Record<string, unknown> = {
    type: overrides.type ?? 'webauthn.get',
    challenge: overrides.challenge ?? encodeBase64Url(challengeBytes(payload)),
    origin: overrides.origin ?? payload.origin,
  };
  if (overrides.crossOrigin !== undefined)
    clientDataObj.crossOrigin = overrides.crossOrigin;
  const clientDataRaw = Buffer.from(JSON.stringify(clientDataObj), 'utf8');

  let authData: Buffer;
  if (overrides.authDataOverride) {
    authData = overrides.authDataOverride;
  } else {
    const rpHash = createHash('sha256')
      .update(overrides.rpId ?? RP_ID, 'utf8')
      .digest();
    const flags = Buffer.from([overrides.flags ?? 0x05]); // UP (0x01) | UV (0x04)
    const count = Buffer.alloc(4);
    count.writeUInt32BE(overrides.signCount ?? 0, 0);
    authData = Buffer.concat([rpHash, flags, count]);
  }

  const clientHash = createHash('sha256').update(clientDataRaw).digest();
  const signedBytes = Buffer.concat([authData, clientHash]);
  const sig = Buffer.from(
    signData('sha256', signedBytes, {
      key: key.privateKey,
      dsaEncoding: 'der',
    }),
  );
  if (overrides.corruptSig) sig[sig.length - 1]! ^= 0x01;

  return {
    credential_id: overrides.credentialId ?? key.ownerKey.credential_id,
    authenticator_data: encodeBase64Url(authData),
    client_data_json: encodeBase64Url(clientDataRaw),
    signature: encodeBase64Url(sig),
  };
}

function samplePayload(
  overrides: Partial<Omit<AskChallengePayload, 'v'>> = {},
): AskChallengePayload {
  return buildAskChallengePayload({
    ask: 'fleet-routing',
    instance: 1,
    question: 'Enable fleet train routing?',
    options: [
      { id: '1', label: 'Enable now' },
      { id: '2', label: 'Keep off' },
    ],
    answer_kind: 'choice',
    answer: '1',
    note: 'After Alpha lands.',
    origin: ORIGIN,
    nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    expires_at: '2026-12-10T05:02:00Z',
    ...overrides,
  });
}

describe('canonicalJson (G6 ruling A)', () => {
  test('pins one known input to its exact UTF-8 bytes and SHA-256 digest', () => {
    const payload = samplePayload();
    const encoded = canonicalJson(payload);
    const expected =
      '{"answer":"1","answer_kind":"choice","ask":"fleet-routing","expires_at":"2026-12-10T05:02:00Z","instance":1,"nonce":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","note":"After Alpha lands.","options":[{"id":"1","label":"Enable now"},{"id":"2","label":"Keep off"}],"origin":"https://mac.example.ts.net:8445","question":"Enable fleet train routing?","v":1}';
    expect(encoded).toBe(expected);
    const digest = challengeBytes(payload).toString('hex');
    expect(digest).toBe(
      createHash('sha256').update(expected, 'utf8').digest('hex'),
    );
    expect(digest).toBe(
      '261227cb31d402e4e96655339d20d2ff98bf34108e47a9ccf122567130cbb937',
    );
  });

  test('produces identical output regardless of input property insertion order', () => {
    const a = canonicalJson({ b: 2, a: { z: true, y: null } });
    const b = canonicalJson({ a: { y: null, z: true }, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"y":null,"z":true},"b":2}');
  });
});

describe('verifyPasskeyAssertion: V1 checks & V3 mutants', () => {
  test('accepts a valid ES256 assertion with signCount 0 (synced passkey)', () => {
    const key = makeTestKey('iphone');
    const payload = samplePayload();
    const assertion = signAssertion(key, payload, { signCount: 0 });
    const res = verifyPasskeyAssertion(assertion, payload, [key.ownerKey], {
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    });
    expect(res).toEqual({ ok: true, key: key.ownerKey });
  });

  test('rejects every V1 security mutant', () => {
    const key = makeTestKey('iphone');
    const otherKey = makeTestKey('mac', 'cred-mac-2');
    const payload = samplePayload();
    const valid = signAssertion(key, payload);
    const verify = (
      assertion: WebAuthnAssertion,
      p: AskChallengePayload = payload,
      keys: OwnerKey[] = [key.ownerKey],
    ) =>
      verifyPasskeyAssertion(assertion, p, keys, {
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
      });

    // V1: unknown credential_id
    expect(
      verify(signAssertion(otherKey, payload), payload, [key.ownerKey]).ok,
    ).toBe(false);
    // V1: tampered ES256 signature
    expect(verify(signAssertion(key, payload, { corruptSig: true })).ok).toBe(
      false,
    );
    // V1: wrong clientData.type
    expect(
      verify(signAssertion(key, payload, { type: 'webauthn.create' })).ok,
    ).toBe(false);
    // V1: wrong clientData.origin
    expect(
      verify(
        signAssertion(key, payload, { origin: 'https://evil.example.ts.net' }),
      ).ok,
    ).toBe(false);
    // V1: crossOrigin: true
    expect(verify(signAssertion(key, payload, { crossOrigin: true })).ok).toBe(
      false,
    );
    // V1: crossOrigin: false is allowed
    expect(verify(signAssertion(key, payload, { crossOrigin: false })).ok).toBe(
      true,
    );
    // V1: wrong challenge
    expect(
      verify(
        signAssertion(key, payload, {
          challenge: encodeBase64Url(Buffer.alloc(32, 7)),
        }),
      ).ok,
    ).toBe(false);
    // V1: wrong RP ID hash
    expect(
      verify(signAssertion(key, payload, { rpId: 'other.example.ts.net' })).ok,
    ).toBe(false);
    // V1: UP flag unset (only UV = 0x04)
    expect(verify(signAssertion(key, payload, { flags: 0x04 })).ok).toBe(false);
    // V1: UV flag unset (only UP = 0x01)
    expect(verify(signAssertion(key, payload, { flags: 0x01 })).ok).toBe(false);
    // V1: truncated authenticatorData (< 37 bytes)
    expect(
      verify(
        signAssertion(key, payload, { authDataOverride: Buffer.alloc(36) }),
      ).ok,
    ).toBe(false);

    // V3: bound card fields, instance, answer, and note mutants (valid assertion replayed against mutated payload)
    expect(verify(valid, samplePayload({ instance: 2 })).ok).toBe(false);
    expect(verify(valid, samplePayload({ ask: 'other-ask' })).ok).toBe(false);
    expect(
      verify(valid, samplePayload({ question: 'Different question?' })).ok,
    ).toBe(false);
    expect(
      verify(
        valid,
        samplePayload({
          options: [
            { id: '1', label: 'Enable immediately' },
            { id: '2', label: 'Keep off' },
          ],
        }),
      ).ok,
    ).toBe(false);
    // Unchosen option label mutated
    expect(
      verify(
        valid,
        samplePayload({
          options: [
            { id: '1', label: 'Enable now' },
            { id: '2', label: 'Delete everything' },
          ],
        }),
      ).ok,
    ).toBe(false);
    // Option order swapped
    expect(
      verify(
        valid,
        samplePayload({
          options: [
            { id: '2', label: 'Keep off' },
            { id: '1', label: 'Enable now' },
          ],
        }),
      ).ok,
    ).toBe(false);
    // Chosen option changed
    expect(verify(valid, samplePayload({ answer: '2' })).ok).toBe(false);
    // Answer kind changed
    expect(verify(valid, samplePayload({ answer_kind: 'text' })).ok).toBe(
      false,
    );
    // Note edited / removed / added
    expect(verify(valid, samplePayload({ note: 'Edited note.' })).ok).toBe(
      false,
    );
    expect(verify(valid, samplePayload({ note: '' })).ok).toBe(false);
    // Nonce / expiry changed
    expect(
      verify(
        valid,
        samplePayload({ nonce: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' }),
      ).ok,
    ).toBe(false);
    expect(
      verify(valid, samplePayload({ expires_at: '2026-12-10T05:03:00Z' })).ok,
    ).toBe(false);
  });
});

function chain(
  signer: TestKey,
  change: OwnerKeyChange,
  previous: readonly unknown[],
) {
  const entry = {
    ...change,
    confirmation: {
      nonce: encodeBase64Url(Buffer.alloc(32, 75)),
      expires_at: '2026-12-10T05:02:00Z',
      registry_sha256: ownerRegistryDigest(previous),
    },
  };
  return {
    ...entry,
    chained_by: {
      signer_fingerprint: signer.ownerKey.fingerprint,
      origin: ORIGIN,
      assertion: signAssertion(signer, samplePayload(), {
        challenge: encodeBase64Url(ownerKeyChallenge(entry)),
      }),
    },
  };
}

const emptyCheckpoint = {
  bytes: 0,
  sha256: createHash('sha256').digest('hex'),
};

describe('parseOwnerKeys & loadOwnerKeysFromGit (G6 condition 4 & V2)', () => {
  test('rejects invalid keys, bad fingerprints, non-P-256 curves, and duplicates', () => {
    const key = makeTestKey('iphone');
    expect(parseOwnerKeys(JSON.stringify([key.ownerKey]))).toEqual([
      key.ownerKey,
    ]);
    expect(() =>
      parseOwnerKeys(JSON.stringify([key.ownerKey, key.ownerKey])),
    ).toThrow(/repeats credential_id/);
    expect(() =>
      parseOwnerKeys(
        JSON.stringify([{ ...key.ownerKey, fingerprint: '0'.repeat(64) }]),
      ),
    ).toThrow(/fingerprint/);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaSpki = rsa.publicKey.export({ format: 'der', type: 'spki' });
    expect(() =>
      parseOwnerKeys(
        JSON.stringify([
          {
            device: 'rsa',
            credential_id: encodeBase64Url(Buffer.from('rsa-1')),
            public_key: encodeBase64Url(rsaSpki),
            fingerprint: keyFingerprint(rsaSpki),
          },
        ]),
      ),
    ).toThrow(/ES256/);
  });

  test('the checked-out registry has a valid chain', () => {
    expect(() =>
      parseOwnerKeys(readFileSync(join(FACTORY_ROOT, OWNER_KEYS_REL), 'utf8')),
    ).not.toThrow();
  });

  test('requires an earlier active signer and binds entry, action, and preceding registry', () => {
    const root = makeTestKey('mac', 'root');
    const second = makeTestKey('phone', 'second');
    const third = makeTestKey('tablet', 'third');
    const initial = [root.ownerKey];
    const added = chain(root, second.ownerKey, initial);
    const removed = {
      revoked_fingerprint: root.ownerKey.fingerprint,
      reason: 'removed',
      log_prefix: emptyCheckpoint,
    } as const;
    const records = [...initial, added];
    const parse = (...entries: unknown[]) =>
      parseOwnerKeys(JSON.stringify(entries));
    expect(parse(...records)).toEqual([root.ownerKey, second.ownerKey]);
    expect(() => parse(...initial, second.ownerKey)).toThrow(/chained_by/);
    expect(() => parse(...initial, { ...added, device: 'edited' })).toThrow(
      /assertion/,
    );
    expect(() =>
      parse(...initial, chain(second, third.ownerKey, initial), added),
    ).toThrow(/assertion/);
    expect(() => parse(...records, chain(root, removed, records))).toThrow(
      /assertion/,
    );
    expect(() => parse(...initial, chain(second, removed, initial))).toThrow(
      /assertion/,
    );
    const revocation = chain(second, removed, records);
    const afterRemoval = [...records, revocation];
    expect(parse(...afterRemoval)).toEqual([second.ownerKey]);
    expect(() =>
      parse(...records, { ...revocation, reason: 'compromised' }),
    ).toThrow(/assertion/);
    expect(() =>
      parse(...records, {
        ...revocation,
        log_prefix: { ...emptyCheckpoint, bytes: 123 },
      }),
    ).toThrow(/assertion/);
    expect(() =>
      parse(...afterRemoval, chain(root, third.ownerKey, afterRemoval)),
    ).toThrow(/assertion/);
    expect(() =>
      parse(...afterRemoval, chain(second, root.ownerKey, afterRemoval)),
    ).toThrow(/credential_id/);
    const addition = chain(second, third.ownerKey, afterRemoval);
    expect(() => parse(...records, addition)).toThrow(/preceding registry/);
    expect(parse(...afterRemoval, addition)).toEqual([
      second.ownerKey,
      third.ownerKey,
    ]);
  });

  test('reads committed origin/main blob after fetch and ignores working-tree tampering', () => {
    const root = testTempDir('shop-passkey-git-');
    const bare = join(root, 'origin.git');
    const work = join(root, 'work');
    const git = (args: string[], cwd: string) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

    git(['init', '--bare', '-b', 'main', bare], root);
    git(['clone', bare, work], root);
    git(['config', 'user.email', 'test@example.com'], work);
    git(['config', 'user.name', 'Test'], work);

    const committed = makeTestKey('iphone', 'cred-committed');
    const forged = makeTestKey('evil', 'cred-forged');
    mkdirSync(join(work, 'scripts/factory'), { recursive: true });
    writeFileSync(
      join(work, 'scripts/factory/owner-keys.json'),
      JSON.stringify([committed.ownerKey], null, 2),
    );
    git(['add', 'scripts/factory/owner-keys.json'], work);
    git(['commit', '-m', 'Add committed owner key'], work);
    git(['push', 'origin', 'main'], work);

    // Tamper with working-tree owner-keys.json (simulating a malicious local agent).
    writeFileSync(
      join(work, 'scripts/factory/owner-keys.json'),
      JSON.stringify([forged.ownerKey], null, 2),
    );

    const loaded = loadOwnerKeysFromGit({ repoDir: work });
    expect(loaded.fetched).toBe(true);
    expect(loaded.error).toBeUndefined();
    expect(loaded.keys).toEqual([committed.ownerKey]);

    // When fetch fails (offline / broken remote), still uses last fetched origin/main blob, never worktree.
    git(['remote', 'set-url', 'origin', join(root, 'missing.git')], work);
    const offline = loadOwnerKeysFromGit({ repoDir: work });
    expect(offline.fetched).toBe(false);
    expect(offline.error).toBeUndefined();
    expect(offline.keys).toEqual([committed.ownerKey]);
  });

  test('reads and checks the registry once per commit, and again once the ref moves', () => {
    const first = makeTestKey('iphone', 'cred-first');
    const second = makeTestKey('ipad', 'cred-second');
    const commits = { a: 'a'.repeat(40), b: 'b'.repeat(40) };
    const blobs: Record<string, string> = {
      [commits.a]: JSON.stringify([first.ownerKey]),
      [commits.b]: JSON.stringify([second.ownerKey]),
    };
    let tip = commits.a;
    let unreadable = false;
    const runs: string[] = [];
    const exec = (_file: string, args: string[]) => {
      runs.push(args.join(' '));
      if (args[0] === 'show') {
        if (unreadable) throw new Error('missing object');
        return blobs[args[1]!.split(':')[0]!]!;
      }
      return args[2] === 'origin/main' ? tip + '\n' : `${'c'.repeat(40)}\n`;
    };
    const load = () =>
      loadOwnerKeysFromGit({ skipFetch: true, repoDir: '/repo', exec });

    const once = load();
    expect(once.keys).toEqual([first.ownerKey]);
    expect(once.registry?.commit).toBe(commits.a);
    expect(runs).toHaveLength(3);
    // A second read of the state in the same process (a watch pass with
    // --notify) resolves the ref and nothing more.
    runs.length = 0;
    const again = load();
    expect(again).toEqual(once);
    expect(runs).toEqual(['rev-parse --verify origin/main']);
    // What a caller does with its copy is not the next caller's answer.
    again.keys.length = 0;
    expect(load().keys).toEqual([first.ownerKey]);

    // A fetch moves the ref: the new commit's registry is read.
    tip = commits.b;
    runs.length = 0;
    expect(load().keys).toEqual([second.ownerKey]);
    expect(runs).toHaveLength(3);

    // A read that fails is not kept: the next one tries again.
    tip = 'd'.repeat(40);
    blobs[tip] = blobs[commits.a]!;
    unreadable = true;
    expect(load()).toMatchObject({ keys: [], error: /missing object/ });
    unreadable = false;
    runs.length = 0;
    expect(load().keys).toEqual([first.ownerKey]);
    expect(runs).toHaveLength(3);

    // A registry that fails its check fails closed at every read of it.
    tip = 'e'.repeat(40);
    blobs[tip] = JSON.stringify([first.ownerKey, first.ownerKey]);
    expect(load()).toMatchObject({ keys: [], error: /repeats/ });
    runs.length = 0;
    expect(load()).toMatchObject({ keys: [], error: /repeats/ });
    expect(runs).toEqual(['rev-parse --verify origin/main']);
  });
});

describe('fold verification, condition 6, and crewmill doctor', () => {
  const askEvent = (
    slug: string,
    extraFields: Record<string, unknown> = {},
  ) => ({
    v: 1 as const,
    ts: '2026-12-10T05:00:00Z',
    by: 'lead:12345678',
    op: 'ask' as const,
    subject: `ask:${slug}`,
    title: 'Enable fleet routing?',
    fields: {
      for: 'owner',
      question: 'Enable fleet routing?',
      answer_kind: 'choice',
      options: [
        { id: '1', label: 'Enable now' },
        { id: '2', label: 'Keep off' },
      ],
      ...extraFields,
    },
  });

  function makeOwnerResolve(
    key: TestKey,
    slug: string,
    instance: number,
    answer: string,
    note = '',
    overrides: {
      by?: string;
      approval?: 'production';
      question?: string;
      options?: { id: string; label: string }[];
      answer_kind?: 'choice' | 'text' | 'ack';
      answer_text?: string;
      signOverrides?: Parameters<typeof signAssertion>[2];
      target?: { issue?: string; repository: string };
    } = {},
  ) {
    const nonce = encodeBase64Url(Buffer.alloc(32, 0x22));
    const expires_at = '2026-12-10T05:02:00Z';
    const payload = buildAskChallengePayload({
      ...overrides.target,
      ...(overrides.approval ? { approval: overrides.approval } : {}),
      ask: slug,
      instance,
      question: overrides.question ?? 'Enable fleet routing?',
      options: overrides.options ?? [
        { id: '1', label: 'Enable now' },
        { id: '2', label: 'Keep off' },
      ],
      answer_kind: overrides.answer_kind ?? 'choice',
      answer,
      ...(overrides.answer_text !== undefined
        ? { answer_text: overrides.answer_text }
        : {}),
      note,
      origin: ORIGIN,
      nonce,
      expires_at,
    });
    const assertion = signAssertion(key, payload, overrides.signOverrides);
    const passkey: PasskeyField = {
      ...overrides.target,
      ...assertion,
      origin: ORIGIN,
      nonce,
      expires_at,
    };
    return {
      v: 1,
      ts: '2026-12-10T05:01:00Z',
      by: overrides.by ?? `owner:${key.ownerKey.device}`,
      op: 'resolve',
      subject: `ask:${slug}`,
      ...(note ? { note } : {}),
      fields: {
        answer,
        ...(overrides.answer_text !== undefined
          ? { answer_text: overrides.answer_text }
          : {}),
        passkey,
      },
    };
  }

  test.each(['desk', 'passkey'] as const)(
    'replays the retired %s resolve against its own issue without delivering it to a reused number',
    (via) => {
      const paths = factoryPaths({
        FACTORY_HOME: testTempDir('historical-answer-'),
      });
      const key = makeTestKey();
      const cut = '2026-12-10T05:01:00Z';
      const subject = 'ask:history';
      const start = { ...askEvent('history'), links: ['issue:31'] };
      const answer = (issue: string) =>
        via === 'desk'
          ? {
              v: 1,
              ts: cut,
              by: 'lead:12345678',
              op: 'resolve',
              subject,
              fields: { answer: '1', issue },
            }
          : makeOwnerResolve(key, 'history', 1, '1', '', {
              target: { issue, repository: PRODUCT_REPO.toLowerCase() },
            });
      const retired = {
        v: 1,
        ts: cut,
        by: 'collector:repository',
        op: 'repository',
        subject: 'collector:repository',
        fields: { id: 61, slug: 'example/new', cut },
      };
      const reused = {
        v: 1,
        ts: '2026-12-11T00:00:00Z',
        by: 'collector:desk-issues',
        op: 'set',
        subject: 'issue:31',
        fields: { desk_answers: [2] },
      };
      const check = (target: string) => {
        const lines = [start, answer(target), retired, reused].map((event) =>
          JSON.stringify(event),
        );
        writeFileSync(paths.log, lines.join('\n') + '\n');
        const state = emptyState();
        foldLines(state, lines, {
          ownerKeys: [key.ownerKey],
          ownerOrigin: ORIGIN,
        });
        const report = runDoctor({
          paths,
          loadKeys: () => ({ keys: [key.ownerKey], fetched: false }),
          ownerOrigin: ORIGIN,
        });
        return { state, report, ask: state.subjects[subject] };
      };
      const valid = check('31');
      expect(valid.state.asks_open).toEqual([]);
      expect(valid.state.problems.recent).toEqual([]);
      expect(valid.state.problems.ignored).toBe(0);
      expect(valid.ask).toMatchObject({
        state: 'resolved',
        askIssue: '31',
        foreignDecision: true,
        issueAnswer: { via, line: 2, answer: '1' },
      });
      expect(valid.state.subjects['issue:31'].fields.desk_answers).toEqual([2]);
      expect(decisionIssue(valid.ask)).toBeNull();
      expect(issueDecisions(valid.state).size).toBe(0);
      expect(issueAnswerContext(valid.state, '31')).toBe('');
      expect(valid.report.ok).toBe(true);
      expect(valid.report.unverifiedOwnerResolves).toHaveLength(0);

      const wrong = check('32');
      expect(wrong.ask.state).toBe('open');
      expect(wrong.ask.issueAnswer).toBeUndefined();
      expect(wrong.state.problems.ignored).toBe(1);
      expect(wrong.state.problems.recent[0]?.reason).toContain(
        'different issue than its opening',
      );
      expect(issueDecisions(wrong.state).size).toBe(0);
      if (via === 'passkey')
        expect(wrong.report.unverifiedOwnerResolves).toHaveLength(1);
    },
  );

  test('verifies a valid owner resolve in foldLines and records receipt metadata', () => {
    const key = makeTestKey('iphone');
    const state = emptyState();
    foldLines(
      state,
      [
        JSON.stringify(askEvent('fleet-routing')),
        JSON.stringify(
          makeOwnerResolve(key, 'fleet-routing', 1, '1', 'Ship it'),
        ),
      ],
      { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN },
    );
    const subject = state.subjects['ask:fleet-routing']!;
    expect(subject.state).toBe('resolved');
    expect(subject.fields.answer).toBe('1');
    expect(subject.fields.answered_by).toBe('owner:iphone');
    expect(subject.fields.answered_via).toBe('passkey');
    expect(subject.fields.answered_key).toBe(
      shortFingerprint(key.ownerKey.fingerprint),
    );
    expect(subject.notes).toBe(1);
    expect(state.asks_open).toEqual([]);
    expect(state.problems.ignored).toBe(0);
  });

  test('an unchained second key cannot change an ask, even with its valid WebAuthn signature', () => {
    const root = makeTestKey('mac', 'root');
    const second = makeTestKey('phone', 'second');
    const lines = [
      JSON.stringify(askEvent('fleet-routing')),
      JSON.stringify(
        makeOwnerResolve(second, 'fleet-routing', 1, '1', 'Ship it'),
      ),
    ];
    const state = emptyState();
    const ref = 'a'.repeat(40);
    const loaded = loadOwnerKeysFromGit({
      skipFetch: true,
      exec: (_file, args) =>
        args[0] === 'show'
          ? JSON.stringify([root.ownerKey, second.ownerKey])
          : ref,
    });
    expect(loaded.error).toMatch(/chained_by/);
    foldLines(state, lines, { ownerKeys: loaded.keys, ownerOrigin: ORIGIN });
    expect(state.subjects['ask:fleet-routing']?.state).toBe('open');
    expect(state.subjects['ask:fleet-routing']?.fields.answer).toBeUndefined();
    expect(state.problems.ignored).toBe(1);

    const chainedState = emptyState();
    const ownerKeys = parseOwnerKeys(
      JSON.stringify([
        root.ownerKey,
        chain(root, second.ownerKey, [root.ownerKey]),
      ]),
    );
    foldLines(chainedState, lines, { ownerKeys, ownerOrigin: ORIGIN });
    expect(chainedState.subjects['ask:fleet-routing']?.state).toBe('resolved');
  });

  test.each(['removed', 'compromised'] as const)(
    '%s revocation produces the same result from a snapshot and from the signed log',
    (reason: RevocationReason) => {
      const paths = factoryPaths({
        FACTORY_HOME: testTempDir('factory-owner-revocation-'),
      });
      const root = makeTestKey('mac', 'root');
      const second = makeTestKey('phone', 'second');
      const past = [
        askEvent('fleet-routing'),
        makeOwnerResolve(root, 'fleet-routing', 1, '1', 'Ship it'),
        askEvent('after-revocation'),
      ];
      const prior =
        past.map((event) => JSON.stringify(event)).join('\n') + '\n';
      writeFileSync(paths.log, prior);
      writeSnapshot(paths, new Date(), {
        ownerKeys: [root.ownerKey, second.ownerKey],
        ownerOrigin: ORIGIN,
      });
      const initial = [
        root.ownerKey,
        chain(root, second.ownerKey, [root.ownerKey]),
      ];
      const registry = {
        ...parseOwnerRegistry(
          JSON.stringify([
            ...initial,
            chain(
              second,
              {
                revoked_fingerprint: root.ownerKey.fingerprint,
                reason,
                log_prefix: ownerLogPrefix(paths),
              },
              initial,
            ),
          ]),
        ),
        fetched: true,
      };
      const backdated = makeOwnerResolve(
        root,
        'after-revocation',
        3,
        '1',
        'Forged historical answer',
      );
      writeFileSync(paths.log, prior + JSON.stringify(backdated) + '\n');
      const opts = { ownerRegistry: registry, ownerOrigin: ORIGIN };
      const updated = writeSnapshot(paths, new Date(), opts);
      expect(updated.subjects['ask:after-revocation']?.state).toBe('open');
      const incremental = current(paths, opts);
      const rebuilt = current(
        { ...paths, state: paths.state + '.absent' },
        opts,
      );
      expect(incremental.subjects).toEqual(rebuilt.subjects);
      expect(incremental.problems).toEqual(rebuilt.problems);
      expect(updated.subjects['ask:fleet-routing']?.state).toBe(
        reason === 'removed' ? 'resolved' : 'open',
      );
      const reopened = reason === 'compromised' ? ['ask:fleet-routing'] : [];
      expect(Object.keys(rebuilt.reopened_owner_decisions ?? {})).toEqual(
        reopened,
      );
      const doctor = () =>
        runDoctor({ paths, loadKeys: () => registry, ownerOrigin: ORIGIN });
      const report = doctor();
      expect(report.reopenedOwnerDecisions).toEqual(reopened);
      expect(report.keys).toEqual([second.ownerKey]);
      expect(
        report.unverifiedOwnerResolves.map((problem) => problem.line),
      ).toEqual(reason === 'removed' ? [4] : [2, 4]);
      writeFileSync(
        paths.log,
        prior.replace('Ship it', 'Stop it') + JSON.stringify(backdated) + '\n',
      );
      expect(() => current(paths, opts)).toThrow(/checkpoint does not match/);
      expect(doctor().ok).toBe(false);
      expect(doctor().lines).toContainEqual(
        expect.stringMatching(/checkpoint does not match/),
      );
    },
  );

  test('a routine signature cannot authorize any approval class', () => {
    const key = makeTestKey('iphone');
    for (const approval of APPROVALS) {
      const state = emptyState();
      const slug = `approve-${approval}`;
      foldLines(
        state,
        [
          JSON.stringify(askEvent(slug, { approval })),
          JSON.stringify(
            makeOwnerResolve(key, slug, 1, '1', '', {
              target: { repository: PRODUCT_REPO.toLowerCase() },
            }),
          ),
        ],
        { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN },
      );
      expect(state.subjects[`ask:${slug}`]!.state).toBe('open');
      expect(state.problems.ignored).toBe(1);
      expect(state.problems.recent[0]!.reason).toContain(
        approval === 'production' ? 'challenge' : 'G6 condition 6',
      );
    }
  });

  test('production asks require a repository-bound production signature and other/unknown classes fail closed', () => {
    const key = makeTestKey('iphone');
    const repo = PRODUCT_REPO.toLowerCase();

    // Valid v2 production-bound signature resolves a production ask.
    const ok = emptyState();
    foldLines(
      ok,
      [
        JSON.stringify(askEvent('prod-ok', { approval: 'production' })),
        JSON.stringify(
          makeOwnerResolve(key, 'prod-ok', 1, '1', '', {
            approval: 'production',
            target: { repository: repo },
          }),
        ),
      ],
      { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN },
    );
    expect(ok.subjects['ask:prod-ok']).toMatchObject({
      state: 'resolved',
      fields: { answer: '1', answered_via: 'passkey' },
    });
    expect(ok.problems.ignored).toBe(0);

    // Legacy v1 (no repository) signature is refused on production even when legacy proofs are allowed.
    const legacy = emptyState();
    foldLines(
      legacy,
      [
        JSON.stringify(askEvent('prod-v1', { approval: 'production' })),
        JSON.stringify(
          makeOwnerResolve(key, 'prod-v1', 1, '1', '', {
            approval: 'production',
          }),
        ),
      ],
      {
        ownerKeys: [key.ownerKey],
        ownerOrigin: ORIGIN,
        allowLegacyOwnerProof: true,
      },
    );
    expect(legacy.subjects['ask:prod-v1']!.state).toBe('open');
    expect(legacy.problems.ignored).toBe(1);
    expect(legacy.problems.recent[0]!.reason).toContain(
      'does not belong to this repository',
    );

    // Defense-in-depth: applyEvent refuses unknown/non-production approvals directly.
    for (const approval of [
      'secret',
      'billing',
      'data',
      'standing-exception',
      'unknown',
      '',
      null,
    ]) {
      const state = emptyState();
      const slug = `desk-${String(approval)}`;
      expect(
        applyEvent(state, askEvent(slug, { approval }), { line: 1 }),
      ).toEqual([]);
      const ignored = applyEvent(
        state,
        makeOwnerResolve(key, slug, 1, '1', '', {
          approval: 'production',
          target: { repository: repo },
        }) as Parameters<typeof applyEvent>[1],
        { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN, line: 2 },
      );
      expect(ignored.join('\n')).toContain('G6 condition 6');
      expect(state.subjects[`ask:${slug}`]!.state).toBe('open');
    }
  });

  test('refuses mismatched device, wrong instance, edited note, UV off, and text/ack tampering', () => {
    const key = makeTestKey('iphone');
    const cases: {
      name: string;
      slug: string;
      lines: string[];
      expectMatch: RegExp;
    }[] = [
      {
        name: 'device name mismatch',
        slug: 'd1',
        lines: [
          JSON.stringify(askEvent('d1')),
          JSON.stringify(
            makeOwnerResolve(key, 'd1', 1, '1', '', { by: 'owner:mac' }),
          ),
        ],
        expectMatch: /belongs to owner:iphone/,
      },
      {
        name: 'wrong ask instance (replayed from another line)',
        slug: 'd2',
        lines: [
          JSON.stringify({
            v: 1,
            ts: '2026-12-10T04:59:00Z',
            by: 'collector:github',
            op: 'collect',
            subject: 'collector:github',
            fields: { ok: true },
          }),
          JSON.stringify(askEvent('d2')), // line 2!
          JSON.stringify(makeOwnerResolve(key, 'd2', 1, '1')), // signed instance=1
        ],
        expectMatch: /challenge mismatch/,
      },
      {
        name: 'note changed after signing',
        slug: 'd3',
        lines: [
          JSON.stringify(askEvent('d3')),
          JSON.stringify({
            ...makeOwnerResolve(key, 'd3', 1, '1', 'Original note'),
            note: 'Injected note',
          }),
        ],
        expectMatch: /challenge mismatch/,
      },
      {
        name: 'UV flag off',
        slug: 'd4',
        lines: [
          JSON.stringify(askEvent('d4')),
          JSON.stringify(
            makeOwnerResolve(key, 'd4', 1, '1', '', {
              signOverrides: { flags: 0x01 },
            }),
          ),
        ],
        expectMatch: /UV flag/,
      },
      {
        name: 'text answer tampered after signing',
        slug: 'd5',
        lines: [
          JSON.stringify({
            v: 1,
            ts: '2026-12-10T05:00:00Z',
            by: 'lead:12345678',
            op: 'ask',
            subject: 'ask:d5',
            title: 'Release name',
            fields: {
              for: 'owner',
              question: 'Release name',
              answer_kind: 'text',
            },
          }),
          JSON.stringify({
            ...makeOwnerResolve(key, 'd5', 1, 'OriginalText', '', {
              question: 'Release name',
              options: [],
              answer_kind: 'text',
            }),
            fields: {
              ...makeOwnerResolve(key, 'd5', 1, 'OriginalText', '', {
                question: 'Release name',
                options: [],
                answer_kind: 'text',
              }).fields,
              answer: 'TamperedText',
            },
          }),
        ],
        expectMatch: /challenge mismatch/,
      },
      {
        name: 'choice other answer_text tampered after signing',
        slug: 'd6',
        lines: [
          JSON.stringify(askEvent('d6')),
          (() => {
            const signed = makeOwnerResolve(key, 'd6', 1, 'other', '', {
              answer_text: 'Original other text',
            });
            return JSON.stringify({
              ...signed,
              fields: {
                ...signed.fields,
                answer_text: 'Tampered other text',
              },
            });
          })(),
        ],
        expectMatch: /challenge mismatch/,
      },
    ];
    for (const c of cases) {
      const state = emptyState();
      foldLines(state, c.lines, {
        ownerKeys: [key.ownerKey],
        ownerOrigin: ORIGIN,
      });
      expect(state.subjects[`ask:${c.slug}`]!.state, c.name).toBe('open');
      expect(state.problems.recent.at(-1)?.reason, c.name).toMatch(
        c.expectMatch,
      );
    }
  });

  test('crewmill doctor lists key fingerprints and reports unverified owner resolves even past 50 other problems', () => {
    const dir = testTempDir('shop-doctor-');
    const paths = factoryPaths({ FACTORY_HOME: dir });
    const key = makeTestKey('iphone');
    const lines = [
      JSON.stringify(askEvent('fleet-routing')),
      JSON.stringify(
        makeOwnerResolve(key, 'fleet-routing', 1, '1', '', {
          signOverrides: { corruptSig: true },
        }),
      ),
      // Flood > 50 unrelated malformed lines to prove doctor never evicts unverified owner resolves.
      ...Array.from({ length: 60 }, () => '{bad json'),
    ];
    writeFileSync(paths.log, `${lines.join('\n')}\n`);

    const report = runDoctor({
      paths,
      loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
      ownerOrigin: ORIGIN,
    });
    expect(report.ok).toBe(false);
    expect(report.unverifiedOwnerResolves).toHaveLength(1);
    expect(report.unverifiedOwnerResolves[0]!.line).toBe(2);
    expect(report.lines.join('\n')).toContain(
      shortFingerprint(key.ownerKey.fingerprint),
    );
    expect(report.lines.join('\n')).toContain('unverified owner resolves: 1');
  });

  test('op: note on an ask cannot strip approval, rewrite an open ask, or tamper with a resolved ask (G6 R1)', () => {
    const key = makeTestKey('iphone');
    const approvalAsk = {
      ...askEvent('prod-deploy'),
      fields: {
        ...askEvent('prod-deploy').fields,
        approval: 'production',
      },
    };
    const stripNote = {
      v: 1 as const,
      ts: '2026-12-10T05:00:30Z',
      by: 'platform:401efc3d',
      op: 'note' as const,
      subject: 'ask:prod-deploy',
      title: 'Harmless question',
      note: 'Attempt to strip approval',
      fields: {
        approval: null,
        question: 'Pick a color?',
        options: [
          { id: '1', label: 'Blue' },
          { id: '2', label: 'Green' },
        ],
      },
    };
    const ownerResolveApproval = makeOwnerResolve(
      key,
      'prod-deploy',
      1,
      '1',
      '',
      {
        question: 'Pick a color?',
        options: [
          { id: '1', label: 'Blue' },
          { id: '2', label: 'Green' },
        ],
      },
    );

    // End-to-end through foldLines (schema rejects the tampering note):
    const state1 = emptyState();
    foldLines(
      state1,
      [
        JSON.stringify(approvalAsk),
        JSON.stringify(stripNote),
        JSON.stringify(ownerResolveApproval),
      ],
      { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN },
    );
    const subj1 = state1.subjects['ask:prod-deploy']!;
    expect(subj1.state).toBe('open');
    expect(subj1.fields.approval).toBe('production');
    expect(subj1.fields.question).toBe('Enable fleet routing?');
    expect(subj1.title).toBe('Enable fleet routing?');
    expect(state1.problems.malformed).toBe(1);

    // Defense-in-depth directly through applyEvent (bypassing schema validation):
    const state2 = emptyState();
    expect(applyEvent(state2, approvalAsk)).toEqual([]);
    const directIgnored = applyEvent(state2, stripNote);
    expect(directIgnored.join('\n')).toMatch(/may not change fields/);
    expect(directIgnored.join('\n')).toMatch(/may not change title/);
    expect(state2.subjects['ask:prod-deploy']!.fields.approval).toBe(
      'production',
    );
    expect(state2.subjects['ask:prod-deploy']!.fields.question).toBe(
      'Enable fleet routing?',
    );
    expect(state2.subjects['ask:prod-deploy']!.title).toBe(
      'Enable fleet routing?',
    );

    // Resolved ask cannot have answer / answered_by / question / options tampered by op: note:
    const openAsk = askEvent('fleet-routing');
    const validResolve = makeOwnerResolve(key, 'fleet-routing', 1, '1');
    const postTamperNote = {
      v: 1 as const,
      ts: '2026-12-10T05:02:00Z',
      by: 'platform:401efc3d',
      op: 'note' as const,
      subject: 'ask:fleet-routing',
      title: 'Tampered title',
      fields: {
        answer: '2',
        answered_by: 'lead:12345678',
        question: 'Tampered question?',
      },
    };

    const state3 = emptyState();
    foldLines(
      state3,
      [
        JSON.stringify(openAsk),
        JSON.stringify(validResolve),
        JSON.stringify(postTamperNote),
      ],
      { ownerKeys: [key.ownerKey], ownerOrigin: ORIGIN },
    );
    const subj3 = state3.subjects['ask:fleet-routing']!;
    expect(subj3.state).toBe('resolved');
    expect(subj3.fields.answer).toBe('1');
    expect(subj3.fields.answered_by).toBe('owner:iphone');
    expect(subj3.fields.question).toBe('Enable fleet routing?');
    expect(subj3.title).toBe('Enable fleet routing?');
    expect(state3.problems.malformed).toBe(1);

    // Defense-in-depth on resolved ask via direct applyEvent:
    const directPostIgnored = applyEvent(state3, postTamperNote);
    expect(directPostIgnored.join('\n')).toMatch(/may not change fields/);
    expect(subj3.fields.answer).toBe('1');
    expect(subj3.fields.answered_by).toBe('owner:iphone');
    expect(subj3.title).toBe('Enable fleet routing?');
  });
});

describe('owner key dashboard confirmations', () => {
  test('only a fresh, scoped confirmation opens a PR on committed main', async () => {
    const root = makeTestKey('mac', 'root');
    const second = makeTestKey('phone', 'second');
    const third = makeTestKey('tablet', 'third');
    const initial = [root.ownerKey];
    let raw = JSON.stringify(initial);
    let now = 0;
    let fetched = true;
    const commits: OwnerKeyPr[] = [];
    const commit = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('factory-owner-devices-'),
    });
    const dashboard = new OwnerDevices({
      origin: ORIGIN,
      logs: () => new Map([[PRODUCT_REPO.toLowerCase(), paths]]),
      now: () => now,
      loadKeys: () => ({
        keys: parseOwnerKeys(raw),
        fetched,
        registry: { raw, commit, tree },
      }),
      publish: async (input) => {
        commits.push(input);
        return 'https://github.com/example/factory/pull/123';
      },
    });

    expect(
      dashboard.issue({
        action: 'remove',
        fingerprint: root.ownerKey.fingerprint,
      }).status,
    ).toBe(409);
    const addition = { action: 'add', entry: second.ownerKey };
    const issue = (body: unknown = addition) => {
      const result = dashboard.issue(body);
      expect(result.status).toBe(200);
      return result.body as {
        nonce: string;
        challenge: string;
        allowCredentials: string[];
      };
    };
    const sign = (signer: TestKey, request: ReturnType<typeof issue>) =>
      signAssertion(signer, samplePayload(), { challenge: request.challenge });
    const invalid = issue();
    const used = (request: ReturnType<typeof issue>, signer = root) =>
      dashboard.submit({
        nonce: request.nonce,
        assertion: sign(signer, request),
      });

    expect((await used(invalid, second)).status).toBe(403);
    expect((await used(invalid)).status).toBe(409);
    const expired = issue();
    now += 120_000;
    expect((await used(expired)).status).toBe(410);
    const offline = issue();
    fetched = false;
    expect((await used(offline)).status).toBe(503);
    fetched = true;
    const stale = issue();
    raw = JSON.stringify([...initial, chain(root, third.ownerKey, initial)]);
    expect((await used(stale)).status).toBe(409);
    const prior = issue();
    const retry = issue();
    expect(prior.challenge).not.toBe(retry.challenge);
    expect(
      (
        await dashboard.submit({
          nonce: retry.nonce,
          assertion: sign(root, prior),
        })
      ).status,
    ).toBe(403);
    expect(commits).toHaveLength(0);

    const confirmation = issue();
    expect((await used(confirmation)).status).toBe(201);
    expect((await used(confirmation)).status).toBe(409);
    expect(commits).toHaveLength(1);
    const submitted = commits[0]!;
    expect(submitted.registry).toEqual({ raw, commit, tree });
    expect(parseOwnerKeys(submitted.content)).toEqual([
      root.ownerKey,
      third.ownerKey,
      second.ownerKey,
    ]);
    raw = submitted.content;

    const removal = {
      action: 'remove',
      fingerprint: root.ownerKey.fingerprint,
    };
    const requested = issue(removal);
    expect(requested.allowCredentials).toEqual([
      third.ownerKey.credential_id,
      second.ownerKey.credential_id,
    ]);
    expect((await used(requested)).status).toBe(403);
    expect(commits).toHaveLength(1);
    writeFileSync(paths.log, 'first complete log line\n');
    const edited = issue(removal);
    writeFileSync(paths.log, 'other complete log line\n');
    expect((await used(edited, second)).status).toBe(409);
    expect(commits).toHaveLength(1);
    expect((await used(issue(removal), second)).status).toBe(201);
    expect(commits).toHaveLength(2);
    const final = parseOwnerRegistry(commits[1]!.content);
    expect(final.keys).toEqual([third.ownerKey, second.ownerKey]);
    expect(final.revoked).toEqual([
      {
        key: root.ownerKey,
        reason: 'removed',
        log_prefixes: { [PRODUCT_REPO.toLowerCase()]: ownerLogPrefix(paths) },
      },
    ]);
  });
});
