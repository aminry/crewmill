// The detached group leader owns the pipes so a supervisor or runner can
// exit at any time. Only this process and its CLI need the turn credential.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import type { Readable } from 'node:stream';

const key = process.env.GEMINI_API_KEY;
if (!key) process.exit(1);
const [command, ...args] = process.argv.slice(2);
// The host signals the whole group. Stay to collect the CLI's final result.
process.on('SIGTERM', () => {});
const cli = spawn(command!, args, { stdio: ['inherit', 'pipe', 'pipe'] });
delete process.env.GEMINI_API_KEY;
cli.on('error', () => {
  writeFileSync(2, 'Could not start the Gemini CLI\n');
  process.exitCode = 1;
});

// Split only at LF. U+2028 and U+2029 are valid inside JSON strings.
function redact(input: Readable, fd: number, secret: string) {
  let tail = '';
  function write(text: string) {
    try {
      writeFileSync(fd, text.replaceAll(secret, '[redacted]'));
    } catch {
      cli.kill('SIGKILL');
      process.exitCode = 1;
    }
  }
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    const text = tail + chunk;
    const end = text.lastIndexOf('\n') + 1;
    if (end) write(text.slice(0, end));
    tail = text.slice(end);
  });
  input.on('error', () => cli.kill('SIGKILL'));
  input.once('close', () => write(tail));
}

redact(cli.stdout, 1, key);
redact(cli.stderr, 2, key);
cli.once('exit', (code) => {
  process.exitCode = code ?? 1;
  // A tool can inherit both descriptors. Allow buffered data to drain,
  // then release the slot even when a tool keeps its copy indefinitely.
  setTimeout(() => {
    cli.stdout.destroy();
    cli.stderr.destroy();
  }, 250).unref();
});
