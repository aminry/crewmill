import { readFileSync } from 'node:fs';
import type { Runner } from '../runner.ts';

// 8790 is taken on the owner's Mac (another dashboard, already on tailscale serve).
export const DEFAULT_PORT = 8796;

export function readSettings(configPath: string) {
  let file: Record<string, unknown> = {};
  try {
    file = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error(
        `${configPath} can’t be read: ${(error as Error).message}`,
        { cause: error },
      );
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file))
    throw new Error(`${configPath} must hold a JSON object`);
  return file;
}

// Keep the program constant so setup verification can allow this exact read.
const probe = `
  require('node:http').get({
    host: '127.0.0.1', port: Number(process.argv[1]), path: '/healthz'
  }, response => {
    process.exit(response.statusCode === 204 ? 0 : 1);
  }).on('error', () => process.exit(1));
`;

export function isDashboardProbe(command: string, args: readonly string[]) {
  return (
    command === process.execPath &&
    args.length === 3 &&
    args[0] === '-e' &&
    args[1] === probe &&
    /^[1-9][0-9]{0,4}$/.test(args[2]!) &&
    Number(args[2]) <= 65535
  );
}

// Both job checks are synchronous. Give the whole probe a deadline, including
// connection setup and a listener which accepts TCP but never sends headers.
export function dashboardResponds(
  run: Runner,
  config: string,
  env = process.env,
) {
  let port: number;
  try {
    port = Number(
      env.FACTORY_DASHBOARD_PORT ?? readSettings(config).port ?? DEFAULT_PORT,
    );
  } catch {
    return false;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return (
    run(process.execPath, ['-e', probe, String(port)], { timeoutMs: 2000 })
      .code === 0
  );
}
