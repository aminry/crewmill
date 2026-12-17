import { assertOwnerLogPrefix, ownerLogPrefix, type Paths } from '../../log.ts';
import { stamp } from '../../schema.ts';
import {
  encodeBase64Url,
  isFingerprint,
  loadOwnerKeysFromGit,
  ownerKeyChallenge,
  ownerRegistryDigest,
  parseHttpsOrigin,
  parseOwnerKey,
  parseOwnerKeys,
  randomNonce,
  readAssertion,
  shortFingerprint,
  verifyWebAuthnAssertion,
  type LoadedOwnerKeys,
  type OwnerKey,
  type OwnerKeyChain,
  type OwnerKeyChange,
  type ConfirmedOwnerKeyChange,
} from '../../passkey.ts';
import { CHALLENGE_TTL_MS, MAX_CHALLENGES, type ApiResult } from './answers.ts';
import { publishOwnerKeyPr, type OwnerKeyPr } from './owner-key-pr.ts';

interface Pending {
  change: ConfirmedOwnerKeyChange;
  registry: string;
  expiresAt: number;
  publication?: OwnerKeyPr;
}

interface OwnerDevicesOptions {
  origin: string;
  logs: () => ReadonlyMap<string, Paths>;
  loadKeys?: () => LoadedOwnerKeys;
  publish?: (input: OwnerKeyPr) => Promise<string>;
  now?: () => number;
}

function refused(status: number, error: string): ApiResult {
  return { status, body: { error } };
}

const deviceDetails = (key: OwnerKey) => ({
  device: key.device,
  fingerprint: key.fingerprint,
  groupedFingerprint: shortFingerprint(key.fingerprint),
});

export class OwnerDevices {
  private readonly expected: NonNullable<ReturnType<typeof parseHttpsOrigin>>;
  readonly origin: string;
  private readonly logs: OwnerDevicesOptions['logs'];
  private readonly loadKeys: () => LoadedOwnerKeys;
  private readonly publish: NonNullable<OwnerDevicesOptions['publish']>;
  private readonly now: () => number;
  private readonly pending = new Map<string, Pending>();
  private publishing = false;

  constructor(options: OwnerDevicesOptions) {
    const expected = parseHttpsOrigin(options.origin);
    if (!expected) throw new Error('Invalid origin for owner device changes.');
    this.expected = expected;
    this.origin = expected.origin;
    this.logs = options.logs;
    this.loadKeys = options.loadKeys ?? loadOwnerKeysFromGit;
    this.publish = options.publish ?? publishOwnerKeyPr;
    this.now = options.now ?? Date.now;
  }

  config(): ApiResult {
    const loaded = this.loadKeys();
    if (!loaded.fetched || !loaded.registry || loaded.error)
      return refused(503, 'Could not read owner passkeys from factory main.');
    return {
      status: 200,
      body: {
        rpId: this.expected.hostname,
        devices: loaded.keys.map(deviceDetails),
      },
    };
  }

  issue(raw: unknown): ApiResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return refused(400, 'Expected a device change.');
    const body = raw as Record<string, unknown>;
    const loaded = this.loadKeys();
    if (!loaded.fetched || !loaded.registry || loaded.error)
      return refused(503, 'Could not read owner passkeys from factory main.');
    if (loaded.keys.length === 0)
      return refused(
        409,
        'An owner passkey must be registered before using the dashboard.',
      );

    let selected: OwnerKey;
    let change: OwnerKeyChange;
    if (body.action === 'add') {
      try {
        selected = parseOwnerKey(body.entry);
      } catch {
        return refused(400, 'The new passkey entry is invalid.');
      }
      if (
        loaded.keys.some(
          (key) =>
            key.credential_id === selected.credential_id ||
            key.fingerprint === selected.fingerprint,
        )
      )
        return refused(409, 'This passkey is already registered.');
      change = selected;
    } else if (body.action === 'remove' && isFingerprint(body.fingerprint)) {
      const target = loaded.keys.find(
        (key) => key.fingerprint === body.fingerprint,
      );
      if (!target) return refused(409, 'This passkey is no longer registered.');
      if (loaded.keys.length < 2)
        return refused(
          409,
          'Register another passkey before removing this one.',
        );
      selected = target;
      const reason = body.reason ?? 'removed';
      if (reason !== 'removed' && reason !== 'compromised')
        return refused(400, 'Unknown reason for removing the passkey.');
      try {
        change = {
          revoked_fingerprint: target.fingerprint,
          reason,
          log_prefixes: Object.fromEntries(
            [...this.logs()].map(([repository, paths]) => [
              repository,
              ownerLogPrefix(paths),
            ]),
          ),
        };
      } catch {
        return refused(503, 'Could not read the event log checkpoint.');
      }
    } else {
      return refused(400, 'Unknown device change.');
    }

    const nonce = randomNonce();
    const expiresAt = this.now() + CHALLENGE_TTL_MS;
    const confirmed: ConfirmedOwnerKeyChange = {
      ...change,
      confirmation: {
        nonce,
        expires_at: stamp(new Date(expiresAt)),
        registry_sha256: ownerRegistryDigest(
          JSON.parse(loaded.registry.raw) as unknown[],
        ),
      },
    };
    if (this.pending.size >= MAX_CHALLENGES)
      this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(nonce, {
      change: confirmed,
      registry: loaded.registry.raw,
      expiresAt,
    });
    const allowCredentials = loaded.keys
      .filter((key) => key.fingerprint !== selected.fingerprint)
      .map((key) => key.credential_id);
    return {
      status: 200,
      body: {
        nonce,
        challenge: encodeBase64Url(ownerKeyChallenge(confirmed)),
        rpId: this.expected.hostname,
        timeoutMs: CHALLENGE_TTL_MS,
        allowCredentials,
        target: deviceDetails(selected),
      },
    };
  }

  async submit(raw: unknown): Promise<ApiResult> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return refused(400, 'Expected a passkey confirmation.');
    const { nonce, assertion: proof } = raw as Record<string, unknown>;
    if (typeof nonce !== 'string')
      return refused(400, 'Missing device change confirmation.');
    const pending = this.pending.get(nonce);
    if (!pending)
      return refused(409, 'Device change is unknown or already confirmed.');
    this.pending.delete(nonce);
    if (this.now() >= pending.expiresAt)
      return refused(410, 'Device change confirmation expired.');
    const assertion = readAssertion(proof);
    if (!assertion) return refused(400, 'Malformed passkey assertion.');
    if (this.publishing)
      return refused(
        409,
        'Another device change is being submitted. Try again.',
      );

    const loaded = this.loadKeys();
    if (!loaded.fetched || !loaded.registry || loaded.error)
      return refused(503, 'Could not read owner passkeys from factory main.');
    if (pending.registry !== loaded.registry.raw)
      return refused(
        409,
        'Owner passkeys changed while confirming. Start again.',
      );

    const change = pending.change;
    const removal = 'revoked_fingerprint' in change;
    const fingerprint = removal
      ? change.revoked_fingerprint
      : change.fingerprint;
    const checked = verifyWebAuthnAssertion(
      assertion,
      ownerKeyChallenge(change),
      loaded.keys.filter((key) => key.fingerprint !== fingerprint),
      this.expected,
    );
    if (!checked.ok)
      return refused(
        403,
        'An eligible registered passkey must confirm this change.',
      );
    if (removal) {
      try {
        const logs = this.logs();
        if (
          !('log_prefixes' in change) ||
          Object.keys(change.log_prefixes).length !== logs.size
        )
          throw new Error('The installation’s project logs changed.');
        for (const [repository, paths] of logs) {
          const prefix = change.log_prefixes[repository];
          if (!prefix)
            throw new Error('The installation’s project logs changed.');
          assertOwnerLogPrefix(paths, prefix);
        }
      } catch {
        return refused(409, 'The event log checkpoint changed. Start again.');
      }
    }
    const chained_by: OwnerKeyChain = {
      signer_fingerprint: checked.key.fingerprint,
      origin: this.expected.origin,
      assertion,
    };
    const entries = JSON.parse(loaded.registry.raw) as unknown[];
    const content =
      JSON.stringify([...entries, { ...change, chained_by }], null, 2) + '\n';
    try {
      parseOwnerKeys(content);
    } catch {
      return refused(
        409,
        'This passkey change cannot be appended to the registry.',
      );
    }

    this.publishing = true;
    pending.publication ??= {
      registry: loaded.registry,
      content,
      fingerprint,
      removal,
    };
    // A retry must use the identical signed assertion and Git change.
    if (pending.publication.content !== content) {
      this.publishing = false;
      return refused(409, 'Retry with the original passkey confirmation.');
    }
    try {
      const url = await this.publish(pending.publication);
      return { status: 201, body: { url } };
    } catch {
      if (this.now() < pending.expiresAt && this.pending.size < MAX_CHALLENGES)
        this.pending.set(nonce, pending);
      return refused(
        502,
        'Could not open the factory pull request. Retry submission.',
      );
    } finally {
      this.publishing = false;
    }
  }
}
