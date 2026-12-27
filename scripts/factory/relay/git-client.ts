// Git's remote-helper protocol switches to a full duplex pack stream after
// the blank connect answer. Never include pack bytes in the JSON request.
import { readSync, writeSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  GIT_REFUSAL,
  RELAY_PROTOCOL,
  EXIT_UNAVAILABLE,
  EXIT_UNKNOWN,
} from './protocol.ts';

function command() {
  const byte = Buffer.alloc(1);
  let line = '';
  while (line.length < 128 && readSync(0, byte, 0, 1, null)) {
    if (byte[0] === 10) return line;
    line += byte.toString();
  }
  return '';
}

async function line(socket: Socket): Promise<string> {
  let value = '';
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    const end = chunk.indexOf(10);
    if (end >= 0) {
      socket.unshift(chunk.subarray(end + 1));
      return value + chunk.subarray(0, end).toString();
    }
    value += chunk.toString();
    if (value.length > 4096) break;
  }
  throw Error('lost the relay connection');
}

async function connect(service: string, project: string) {
  const path = process.env.CREWMILL_RELAY_SOCKET;
  const token = process.env.CREWMILL_RELAY_TOKEN;
  if (!path || !token)
    throw Error(
      'git needs a relay socket and a turn token or HEAD probe grant',
    );
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const socket = createConnection(path);
    socket.on('error', () => {});
    socket.setTimeout(5000, () => socket.destroy());
    let sent = false;
    try {
      const hello = JSON.parse(await line(socket));
      if (hello.ready && hello.relay === RELAY_PROTOCOL) {
        socket.setTimeout(0);
        sent = true;
        socket.write(
          JSON.stringify({ version: RELAY_PROTOCOL, token, service, project }) +
            '\n',
        );
        const answer = JSON.parse(await line(socket));
        if (answer.connected) return socket;
        if (typeof answer.refused === 'string')
          throw Error(GIT_REFUSAL + answer.refused);
        if (!answer.draining) throw Error('invalid git relay answer');
        // A draining header answer explicitly guarantees no service ran.
        sent = false;
      }
    } catch (error) {
      if (sent) {
        socket.destroy();
        process.exitCode = EXIT_UNKNOWN;
        throw error;
      }
    }
    socket.destroy();
    await delay(500);
  }
  throw Error('relay unavailable: nothing was sent');
}

async function main() {
  const project = process.argv[3];
  if (!project) throw Error('expected crewmill::<project>');
  let request = command();
  if (request === 'capabilities') {
    writeSync(1, 'connect\n\n');
    request = command();
  }
  if (!request) return;
  if (
    !['connect git-upload-pack', 'connect git-receive-pack'].includes(request)
  )
    throw Error('unsupported git service');
  process.exitCode = EXIT_UNAVAILABLE;
  const socket = await connect(request.slice(8), project);
  process.exitCode = EXIT_UNKNOWN;
  try {
    writeSync(1, '\n');
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    await new Promise<void>((done, fail) => {
      socket.once('end', done);
      socket.once('error', fail);
      socket.once('close', () =>
        fail(Error('outcome unknown: check before running it again')),
      );
    });
    process.exitCode = 0;
  } finally {
    process.stdin.unpipe(socket);
    process.stdin.pause();
    socket.destroy();
  }
}
main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode ||= 1;
});
