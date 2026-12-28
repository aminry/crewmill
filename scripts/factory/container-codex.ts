// Installed inside the verified image. Loopback belongs to one isolated
// network namespace. The relay, across its SSH forward, authenticates each call.
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

const [turn, ...args] = process.argv.slice(2);
const token = process.env.CREWMILL_RELAY_TOKEN;
const session = process.env.CREWMILL_SESSION_ID;
const path = process.env.CREWMILL_RELAY_SOCKET;

async function request(route: string, body?: unknown) {
  if (!path || !session || !token) throw Error('missing relay');
  const socket = connect(path);
  socket.setTimeout(310000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  const lines = socket.iterator({ destroyOnReturn: false });
  let pending = Buffer.alloc(0);
  async function line() {
    while (!pending.includes(10)) {
      const next = await lines.next();
      if (next.done || pending.length > 1024) throw Error('relay unavailable');
      pending = Buffer.concat([pending, next.value]);
    }
    const end = pending.indexOf(10);
    const value = JSON.parse(pending.subarray(0, end).toString());
    pending = pending.subarray(end + 1);
    return value;
  }
  try {
    if ((await line()).ready !== true) throw Error('relay unavailable');
    socket.write(
      JSON.stringify({
        responses: 1,
        session,
        turn: Number(turn),
        token,
        path: route,
        body,
      }) + '\n',
    );
    const { status } = await line();
    await lines.return?.();
    if (pending.length) socket.unshift(pending);
    return { socket, status };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

const probe = await request('probe');
probe.socket.destroy();
if (probe.status !== 204)
  throw Error('working session proxy required, real provider unproven');
const server = createServer(async (req, res) => {
  try {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/responses' ||
      req.headers.authorization !== 'Bearer ' + token
    ) {
      res.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 7 * 1024 * 1024) throw Error('oversize');
      chunks.push(chunk);
    }
    const { socket, status } = await request(
      req.url,
      JSON.parse(Buffer.concat(chunks).toString()),
    );
    if (status !== 200) {
      socket.destroy();
      res.writeHead(status).end();
      return;
    }
    res.once('close', () => socket.destroy());
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    await pipeline(socket, res);
  } catch {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw Error('missing listener');
const child = spawn('codex', args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    OPENAI_API_KEY: token,
    OPENAI_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1',
  },
});
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.once('exit', (code) => process.exit(code ?? 1));
