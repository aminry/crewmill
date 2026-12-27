import { spawnSync } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

const service = 'crewmill-gemini';
export const storeGeminiKey =
  platform() === 'darwin'
    ? 'security add-generic-password -U -s crewmill-gemini -a gemini -w'
    : 'systemd-ask-password "Gemini API key" | (umask 077 && cat > ~/.crewmill-gemini-key)';

export function geminiHome(home = homedir()) {
  return join(home, '.crewmill-gemini');
}

// Only the turn host asks for the password. Probes check item metadata.
function lookup(
  home: string,
  reveal: boolean,
  os: NodeJS.Platform,
  run: typeof spawnSync,
): string | null {
  if (os === 'darwin') {
    const result = run(
      '/usr/bin/security',
      [
        'find-generic-password',
        '-s',
        service,
        '-a',
        'gemini',
        ...(reveal ? ['-w'] : []),
      ],
      {
        env: { ...process.env, HOME: home },
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return result.status === 0
      ? reveal
        ? result.stdout.trim() || null
        : 'present'
      : null;
  }
  const fd = openSync(
    join(home, '.crewmill-gemini-key'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      !stat.size
    )
      return null;
    return reveal ? readFileSync(fd, 'utf8').trim() || null : 'present';
  } finally {
    closeSync(fd);
  }
}

export function geminiKeyPresent(
  home = homedir(),
  os = platform(),
  run = spawnSync,
): boolean {
  try {
    return lookup(home, false, os, run) !== null;
  } catch {
    return false;
  }
}

export function geminiCredentials(
  home = homedir(),
  os = platform(),
  run = spawnSync,
) {
  let key;
  try {
    key = lookup(home, true, os, run);
  } catch {
    // A file or Keychain error can include sensitive details.
  }
  if (!key || /[\s\0]/.test(key))
    return { error: 'Gemini API key unavailable. Run ' + storeGeminiKey };
  return { GEMINI_API_KEY: key };
}
