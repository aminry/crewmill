// WebAuthn helpers shared by the tailnet pages that ask for the owner's
// passkey: owner answers and devices (passkey.js) and Apply on the setup page
// (setup.js). The server builds every challenge; these only carry it to the
// authenticator and its assertion back, as base64url.

export function bytesToBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1)
    binary += String.fromCharCode(bytes[i]);
  return window
    .btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function base64UrlToBytes(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 ? '='.repeat(4 - (padded.length % 4)) : '';
  const binary = atob(padded + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** The owner's passkey assertion for a challenge the server issued. */
export async function requestAssertion(config) {
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBytes(config.challenge),
      rpId: config.rpId,
      timeout: config.timeoutMs,
      userVerification: 'required',
      allowCredentials: config.allowCredentials.map((id) => ({
        type: 'public-key',
        id: base64UrlToBytes(id),
      })),
    },
  });
  if (!cred?.response) throw new Error('No passkey assertion returned.');
  return {
    credential_id: bytesToBase64Url(cred.rawId),
    authenticator_data: bytesToBase64Url(cred.response.authenticatorData),
    client_data_json: bytesToBase64Url(cred.response.clientDataJSON),
    signature: bytesToBase64Url(cred.response.signature),
  };
}
