/**
 * The owner's passkeys (tailnet page only): add a device, remove one, or
 * download a recovery entry. A change is confirmed with an already registered
 * passkey and opens a factory pull request that the reviewers check.
 */
import { useEffect, useState } from 'preact/hooks';
import { KeyRound, X } from './icons.ts';
import {
  bytesToBase64Url,
  passkeyError,
  postJson,
  requestAssertion,
  type Assertion,
  type Challenge,
} from './api.ts';

const DEVICE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

interface Key {
  device: string;
  fingerprint: string;
  groupedFingerprint: string;
}
interface DeviceConfig {
  rpId: string;
  devices: Key[];
}
type PendingChange = Challenge & { target: Key; assertion?: Assertion };

function bytesToHex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function createPasskey(device: string, rpId: string) {
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { name: document.title, id: rpId },
      user: {
        id: crypto.getRandomValues(new Uint8Array(16)),
        name: device,
        displayName: device,
      },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: {
        userVerification: 'required',
        residentKey: 'preferred',
      },
      attestation: 'none',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  const spki = (
    credential?.response as AuthenticatorAttestationResponse | undefined
  )?.getPublicKey?.();
  if (!credential || !spki)
    throw new Error('The browser did not return the passkey public key.');
  return {
    device,
    credential_id: bytesToBase64Url(credential.rawId),
    public_key: bytesToBase64Url(spki),
    fingerprint: bytesToHex(await crypto.subtle.digest('SHA-256', spki)),
    added_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

export function PasskeysPanel({ onClose }: { onClose: () => void }) {
  const [config, setConfig] = useState<DeviceConfig | undefined>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [device, setDevice] = useState('');
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('removed');
  const [pending, setPending] = useState<PendingChange | undefined>();
  const [prUrl, setPrUrl] = useState('');

  useEffect(() => {
    void (async () => {
      setBusy(true);
      try {
        const response = await fetch('/api/passkey/config', {
          cache: 'no-store',
        });
        const data = (await response.json()) as DeviceConfig & {
          error?: string;
        };
        if (!response.ok) throw new Error(data.error);
        setConfig(data);
        setTarget(data.devices[0]?.fingerprint ?? '');
        if (data.devices.length === 0)
          setStatus('Register the first owner passkey through recovery.');
      } catch {
        setConfig(undefined);
        setStatus(
          'Could not load registered passkeys. Reopen this panel to try again.',
        );
      } finally {
        setBusy(false);
      }
    })();
  }, []);

  async function prepare(action: 'add' | 'remove' | 'recover') {
    setPending(undefined);
    setPrUrl('');
    setBusy(true);
    try {
      let change;
      if (action === 'add' || action === 'recover') {
        const name = device.trim().toLowerCase();
        if (!DEVICE_RE.test(name)) {
          setStatus(
            'Use lowercase letters, digits, or hyphens (e.g. iphone, mac).',
          );
          return;
        }
        if (!navigator.credentials?.create) {
          setStatus('This browser does not support passkey creation.');
          return;
        }
        setStatus('Create a passkey on this device.');
        const entry = await createPasskey(name, config!.rpId);
        if (action === 'recover') {
          const file = new Blob([JSON.stringify([entry], null, 2) + '\n'], {
            type: 'application/json',
          });
          const url = URL.createObjectURL(file);
          const download = document.createElement('a');
          download.href = url;
          download.download = 'owner-keys.json';
          download.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setStatus('Recovery entry downloaded for manual review.');
          return;
        }
        change = { action, entry };
      } else {
        change = { action, fingerprint: target, reason };
      }
      const result = await postJson<PendingChange>(
        '/api/passkey/change',
        change,
      );
      if (!result.ok) {
        setStatus(result.data.error || 'Could not prepare the device change.');
        return;
      }
      setPending(result.data);
      const key = result.data.target;
      const verb =
        action === 'add'
          ? 'Add'
          : reason === 'compromised'
            ? 'Revoke compromised passkey'
            : 'Remove';
      setStatus(`${verb} ${key.device} · ${key.groupedFingerprint}`);
    } catch (err) {
      setStatus(
        passkeyError(
          err,
          'Passkey creation was cancelled.',
          'Could not prepare the device change.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!pending || busy) return;
    setBusy(true);
    try {
      const assertion = pending.assertion ?? (await requestAssertion(pending));
      const withAssertion = { ...pending, assertion };
      setPending(withAssertion);
      const result = await postJson<{ url: string }>('/api/passkey/confirm', {
        nonce: pending.nonce,
        assertion,
      });
      if (result.status !== 502) setPending(undefined);
      if (!result.ok) {
        setStatus(result.data.error || 'Could not confirm the device change.');
        return;
      }
      setPrUrl(result.data.url);
      setStatus('Pull request opened for review.');
    } catch (err) {
      setStatus(
        passkeyError(
          err,
          'Passkey confirmation was cancelled. You can try again.',
          'Could not complete passkey confirmation.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const devices = config?.devices ?? [];
  const removeOff = busy || devices.length < 2;
  return (
    <>
      <div class="panel-head">
        <KeyRound aria-hidden="true" />
        <h2>Owner passkeys</h2>
        <button
          type="button"
          class="quiet"
          aria-label="Close"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <div class="panel-body passkeys">
        <section>
          <h3>Add a device</h3>
          <label class="field">
            <span>Device name</span>
            <input
              type="text"
              placeholder="iphone or mac"
              pattern="[a-z0-9][a-z0-9-]{0,31}"
              maxLength={32}
              autoComplete="off"
              value={device}
              disabled={busy || !config}
              onInput={(e) => setDevice(e.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            disabled={busy || !devices.length}
            onClick={() => void prepare('add')}
          >
            Add a device
          </button>
        </section>
        <section>
          <h3>Remove a device</h3>
          <label class="field">
            <span>Registered device</span>
            <select
              value={target}
              disabled={removeOff}
              onChange={(e) => setTarget(e.currentTarget.value)}
            >
              {devices.map((key) => (
                <option value={key.fingerprint}>
                  {key.device} · {key.groupedFingerprint}
                </option>
              ))}
            </select>
          </label>
          <label class="field">
            <span>Reason for removal</span>
            <select
              value={reason}
              disabled={removeOff}
              onChange={(e) => {
                setReason(e.currentTarget.value);
                setPending(undefined);
                setStatus('');
              }}
            >
              <option value="removed">Routine removal</option>
              <option value="compromised">Compromised passkey</option>
            </select>
          </label>
          {reason === 'compromised' ? (
            <p class="pen">
              Compromise invalidates all answers from this passkey and reopens
              affected decisions.
            </p>
          ) : null}
          <button
            type="button"
            disabled={removeOff}
            onClick={() => void prepare('remove')}
          >
            Remove a device
          </button>
        </section>
        <p class="ask-status" role="status" aria-live="polite">
          {status}
        </p>
        {pending ? (
          <button
            type="button"
            class="primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            {pending.assertion
              ? 'Retry submission'
              : 'Confirm with a registered passkey'}
          </button>
        ) : null}
        {prUrl ? (
          <a href={prUrl} target="_blank" rel="noopener noreferrer">
            Open factory pull request
          </a>
        ) : null}
        <details>
          <summary>Lost all registered passkeys?</summary>
          <p>
            Enter a device name above and download a public recovery entry for a
            manually reviewed pull request.
          </p>
          <button
            type="button"
            disabled={busy || !config}
            onClick={() => void prepare('recover')}
          >
            Download recovery entry
          </button>
        </details>
      </div>
    </>
  );
}
