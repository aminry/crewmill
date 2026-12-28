// The installation owns the destination, credential, model and request budget.
// Only the response stream crosses the relay. Never forward guest headers.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import type { SessionRecord } from '../runtime/standalone/store.ts';

export interface ResponsesPolicy {
  key: string;
  requestsPerTurn: number;
  /** Only the disposable rehearsal substitutes transport. */
  transport?: typeof fetch;
}

function reserve(folder: string, hash: string, limit: number) {
  // The store removes this ledger with the session. Never recreate a retired folder.
  const dir = join(folder, 'response-grant-' + hash);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Charge before sending, even on a lost reply or relay restart.
  for (let i = 0; i < limit; i++) {
    try {
      writeFileSync(join(dir, String(i)), '', { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return false;
}

export async function responses(
  folder: (id: string) => string,
  policy: ResponsesPolicy | undefined,
  request: Record<string, unknown>,
  socket: Socket,
  lookup: (token: string) => SessionRecord | null,
  acquire: (id: string) => boolean,
  audit: (status: number) => void,
) {
  const deny = (status: number) => {
    audit(status);
    socket.end(JSON.stringify({ status }) + '\n', () => socket.destroy());
  };
  const { token, session, turn, body, path } = request;
  if (
    request.responses !== 1 ||
    !policy?.key ||
    !Number.isSafeInteger(policy.requestsPerTurn) ||
    policy.requestsPerTurn < 1 ||
    policy.requestsPerTurn > 1024 ||
    typeof token !== 'string' ||
    !/^[\w-]{16,128}$/.test(token)
  )
    return deny(403);
  const current = () => {
    const record = lookup(token);
    const active = record?.turn;
    if (
      !record ||
      !active?.relayTokenHash ||
      !/^[a-f0-9]{64}$/.test(active.relayTokenHash) ||
      record.id !== session ||
      record.entry.provider !== 'codex' ||
      !record.entry.model ||
      !active ||
      active.n !== turn ||
      active.stopping ||
      !(Date.parse(active.deadline) > Date.now())
    )
      return;
    return record;
  };
  const record = current();
  if (!record) return deny(403);
  const stillAuthorized = () => current()?.entry.model === record.entry.model;
  if (path === 'probe' && body === undefined) return deny(204);
  if (
    path !== '/v1/responses' ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body)
  )
    return deny(403);
  const input = body as Record<string, unknown>;
  if (
    input.model !== record.entry.model ||
    input.stream !== true ||
    !Array.isArray(input.input) ||
    input.input.some(
      (item) =>
        !item ||
        typeof item !== 'object' ||
        ![
          'message',
          'function_call',
          'function_call_output',
          'reasoning',
        ].includes(item.type),
    ) ||
    (input.tools !== undefined &&
      (!Array.isArray(input.tools) ||
        input.tools.some((tool) => tool?.type !== 'function')))
  )
    return deny(403);
  // Rebuild the request. No remote tools, external media, project routing,
  // background jobs or guest-specified URLs.
  for (const item of input.input) {
    if (item.type === 'function_call_output' && typeof item.output !== 'string')
      return deny(403);
    if (
      item.type === 'message' &&
      typeof item.content !== 'string' &&
      (!Array.isArray(item.content) ||
        item.content.some(
          (part: { type?: string }) =>
            !['input_text', 'output_text'].includes(part?.type ?? ''),
        ))
    )
      return deny(403);
  }
  if (!acquire(record.id)) return deny(429);
  if (
    !reserve(
      folder(record.id),
      record.turn!.relayTokenHash!,
      policy.requestsPerTurn,
    )
  )
    return deny(429);
  const abort = new AbortController();
  socket.once('close', () => abort.abort());
  if (socket.destroyed) return;
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]);
  const timer = setInterval(() => {
    try {
      if (!stillAuthorized()) abort.abort();
    } catch {
      abort.abort();
    }
  }, 1000);
  try {
    const upstream = await (policy.transport ?? fetch)(
      'https://api.openai.com/v1/responses',
      {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization: 'Bearer ' + policy.key,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: record.entry.model,
          input: input.input,
          instructions: input.instructions,
          tools: input.tools,
          reasoning: input.reasoning,
          stream: true,
          store: false,
        }),
      },
    );
    if (!upstream.ok || !upstream.body || !stillAuthorized()) {
      await upstream.body?.cancel();
      return deny(502);
    }
    socket.write('{"status":200}\n');
    for await (const chunk of upstream.body) {
      if (signal.aborted || socket.destroyed) throw Error('closed');
      if (!socket.write(chunk)) await once(socket, 'drain', { signal });
    }
    socket.end(() => socket.destroy());
    audit(200);
  } finally {
    clearInterval(timer);
  }
}
