import type { PublisherOwner } from './publisher-preflight.ts';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

// REST omits some owner settings. Reject contradictory fields wherever
// GitHub returns them and require the owner to inspect the whole list.
export function verifySettings(data: Record<string, unknown>) {
  for (const key of [
    'public',
    'request_oauth_on_install',
    'device_flow_enabled',
    'webhook_active',
  ]) {
    if (Object.hasOwn(data, key) && data[key] !== false)
      throw new Error('unexpected App setting');
  }
  if (
    Object.hasOwn(data, 'callback_urls') &&
    (!Array.isArray(data.callback_urls) || data.callback_urls.length)
  )
    throw new Error('unexpected App setting');

  // Neither GET /app nor manifest conversion documents a client_secrets list.
  // Only the owner can recognize the generated entry in Settings.
  if (Object.hasOwn(data, 'client_secrets')) {
    const secrets = data.client_secrets;
    if (
      !Array.isArray(secrets) ||
      secrets.length > 1 ||
      secrets.some(
        (entry) => !entry || typeof entry !== 'object' || Array.isArray(entry),
      )
    )
      throw new Error('unexpected App setting');
  }
}

const nonce = () => randomBytes(32).toString('hex');

export function appSettings(owner: PublisherOwner) {
  const prefix =
    owner.type === 'Organization' ? '/organizations/' + owner.login : '';
  return 'https://github.com' + prefix + '/settings/apps/';
}

export function manifestForm(
  owner: PublisherOwner,
  slug: string,
  callback: string,
  state: string,
) {
  const manifest = {
    name: slug,
    url: 'https://github.com/' + owner.login,
    redirect_url: callback,
    public: false,
    hook_attributes: { active: false, url: 'https://unused.invalid/' },
    callback_urls: [],
    request_oauth_on_install: false,
    setup_on_update: false,
    default_permissions: { checks: 'write', metadata: 'read' },
    default_events: [],
  };
  const action = appSettings(owner) + 'new?state=' + state;
  return `<!doctype html><title>Review gates</title><form method="post" action="${action}">
<input type="hidden" name="manifest" value="${JSON.stringify(manifest).replaceAll('"', '&quot;')}">
<button>Register ${slug} for ${owner.login}</button></form>`;
}

export function callbackCode(
  url: string,
  callback: string,
  state: string,
): string | null {
  if (!url.startsWith(callback + '?')) return null;
  const params = new URL(url).searchParams;
  const code = params.get('code');
  if (
    params.size !== 2 ||
    params.get('state') !== state ||
    !code ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(code)
  )
    return null;
  return code;
}

// One listener per terminal approval. Retire it before exchanging even on refusal.
export async function register(
  owner: PublisherOwner,
  slug: string,
  show: (url: string) => void,
  signal?: AbortSignal,
) {
  const state = nonce();
  const start = '/' + nonce();
  const path = '/' + nonce();
  const server = createServer({ maxHeaderSize: 8192 });
  try {
    return await new Promise<string>((resolve, reject) => {
      signal?.throwIfAborted();
      const cancel = () => reject(new Error('cancelled'));
      signal?.addEventListener('abort', cancel, { once: true });
      server.once('close', () => signal?.removeEventListener('abort', cancel));
      const timer = setTimeout(() => reject(new Error('expired')), 10 * 60_000);
      server.once('close', () => clearTimeout(timer));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string')
          return reject(new Error('listen'));
        const host = '127.0.0.1:' + address.port;
        const origin = 'http://' + host;
        let opened = false;
        let used = false;
        server.on('request', (req, res) => {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Referrer-Policy', 'no-referrer');
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; form-action https://github.com; frame-ancestors 'none'",
          );
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          if (req.method === 'GET' && req.headers.host === host && !used) {
            if (!opened && req.url === start) {
              opened = true;
              res.end(manifestForm(owner, slug, origin + path, state));
              return;
            }
            if (opened && req.url?.startsWith(path + '?')) {
              used = true;
              const code = callbackCode(origin + req.url, origin + path, state);
              res.end('Close this tab and return to the terminal.');
              if (code) resolve(code);
              else reject(new Error('refused'));
              return;
            }
          }
          res.writeHead(404).end();
        });
        show(origin + start);
      });
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function convert(code: string) {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) throw new Error('invalid code');
  const response = await fetch(
    'https://api.github.com/app-manifests/' + code + '/conversions',
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    },
  );
  if (response.status !== 201) throw new Error('conversion failed');
  const result = await response.json();
  // Keep only App identity, readback fields and the signing key.
  const { pem, id, slug, owner, permissions, events } = result;
  delete result.client_secret;
  delete result.webhook_secret;
  delete result.pem;
  verifySettings(result);
  return {
    pem: Buffer.from(pem) as Buffer | string,
    id,
    slug,
    owner,
    permissions,
    events,
  };
}
