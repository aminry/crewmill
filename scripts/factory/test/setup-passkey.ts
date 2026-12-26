// The owner's passkey on the dashboard, for setup tests of passkey-only
// steps: a real ES256 key signs the setup-apply challenge as a browser's
// WebAuthn assertion would (dashboard/test/passkey-fixture.ts), and the
// engine checks it against that key as if it were committed on the factory's
// origin/main.
import {
  makeAssertion,
  makeKey,
  ORIGIN,
  type KeyPair,
} from '../dashboard/test/passkey-fixture.ts';
import { encodeBase64Url } from '../passkey.ts';
import { NO_DASHBOARD_ORIGIN, setupPageUrl } from '../setup/approval.ts';
import type { EngineDeps, SetupOptions } from '../setup/engine.ts';
import {
  setupApplyChallenge,
  setupApplyPayload,
  type SetupPasskeyProof,
} from '../setup/passkey-approval.ts';

export { ORIGIN };

/** The owner's passkey, as the owner keys list it. */
export const OWNER_KEY: KeyPair = makeKey('iphone', 'setup-owner-key');

let nonces = 0;

/** The passkey yes the dashboard's Apply hands a setup run for one step's plan. */
export function ownerProof(
  signed: { repository: string; step: string; digest: string },
  expires_at: string,
): SetupPasskeyProof {
  const nonce = encodeBase64Url(Buffer.from(`setup-nonce-${++nonces}`));
  const payload = setupApplyPayload({
    ...signed,
    origin: ORIGIN,
    nonce,
    expires_at,
  });
  return {
    origin: ORIGIN,
    nonce,
    expires_at,
    assertion: makeAssertion(
      OWNER_KEY,
      encodeBase64Url(setupApplyChallenge(payload)),
    ),
  };
}

/** The run the dashboard's Apply makes: the one step, its digest, the passkey. */
export const passkeyApply = (
  step: string,
  digest: string,
  ownerPasskey: SetupPasskeyProof,
): Partial<SetupOptions> => ({
  only: step,
  approvals: [{ step, digest }],
  ownerPasskey,
});

/**
 * The dashboard as the engine reads it: its origin (null when it has none)
 * and the owner key on origin/main.
 */
export function withDashboard(
  deps: EngineDeps,
  origin: string | null = ORIGIN,
): EngineDeps {
  deps.setupPage = async () =>
    origin === null
      ? { problem: NO_DASHBOARD_ORIGIN }
      : { url: setupPageUrl(origin, undefined)! };
  deps.ownerPasskeys = async () => ({
    keys: [OWNER_KEY.ownerKey],
    origin: ORIGIN,
  });
  return deps;
}
