// The runner supplies a provider-only CONNECT socket in the isolated guest.
// Keep TLS end-to-end. Never inherit billing settings from the image.
import { connect, createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const marker = process.argv.indexOf('--', 2);
if (marker < 2 || !process.env.CLAUDE_CODE_OAUTH_TOKEN)
  throw Error('Run claude setup-token');
const env: NodeJS.ProcessEnv = {
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  CREWMILL_RELAY_TOKEN: process.env.CREWMILL_RELAY_TOKEN,
};
for (const item of process.argv.slice(2, marker)) {
  const split = item.indexOf('=');
  if (split < 1) throw Error('unexpected session variable');
  const key = item.slice(0, split);
  if (
    !/^(GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)|GIT_CONFIG_(COUNT|KEY_0|VALUE_0)|HOME|PATH|CREWMILL_SESSION_ID|CREWMILL_RUNTIME|CREWMILL_RELAY_SOCKET|FACTORY_AGENT_ROLE|FACTORY_SCRATCH)$/.test(
      key,
    )
  )
    throw Error('unexpected session variable');
  env[key] = item.slice(split + 1);
}
const sockets = new Set<import('node:net').Socket>();
const bridge = createServer((client) => {
  const upstream = connect('/run/provider/connect.sock');
  for (const socket of [client, upstream]) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  }
  client.on('error', () => client.destroy());
  upstream.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
  client.pipe(upstream).pipe(client);
});
bridge.listen(0, '127.0.0.1');
await once(bridge, 'listening');
const address = bridge.address();
if (!address || typeof address === 'string')
  throw Error('missing proxy listener');
env.HTTPS_PROXY = 'http://127.0.0.1:' + address.port;
// Match across writes without waiting for a newline in a streaming reply.
async function redact(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
) {
  const secret = Buffer.from(env.CLAUDE_CODE_OAUTH_TOKEN!);
  let tail = Buffer.alloc(0);
  for await (const part of input) {
    let bytes = Buffer.concat([tail, Buffer.from(part)]);
    for (
      let at = bytes.indexOf(secret);
      at !== -1;
      at = bytes.indexOf(secret)
    ) {
      output.write(bytes.subarray(0, at));
      output.write('[redacted]');
      bytes = bytes.subarray(at + secret.length);
    }
    let keep = Math.min(bytes.length, secret.length - 1);
    while (
      keep &&
      !bytes.subarray(bytes.length - keep).equals(secret.subarray(0, keep))
    )
      keep--;
    if (!output.write(bytes.subarray(0, bytes.length - keep)))
      await once(output, 'drain');
    tail = Buffer.from(bytes.subarray(bytes.length - keep));
  }
  output.write(tail);
}
const cli = spawn('claude', process.argv.slice(marker + 1), {
  stdio: ['inherit', 'pipe', 'pipe'],
  env,
});
process.on('SIGTERM', () => cli.kill('SIGTERM'));
const [[code]] = await Promise.all([
  once(cli, 'close'),
  redact(cli.stdout, process.stdout),
  redact(cli.stderr, process.stderr),
]);
bridge.close();
for (const socket of sockets) socket.destroy();
process.exitCode = code ?? 1;
