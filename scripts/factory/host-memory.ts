import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { totalmem } from 'node:os';

interface Holder {
  name: string;
  pid: number;
  bytes: number;
  system: boolean;
}

function probe(path: string) {
  if (path.startsWith('/proc/')) return readFileSync(path, 'utf8');
  const args = path.endsWith('/top')
    ? ['-l', '1', '-stats', 'pid,user,mem,command', '-ncols', '120']
    : ['-n', 'vm.swapusage'];
  return execFileSync(path, args, {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function bytes(size: string, unit: string) {
  return Number(size) * 1024 ** 'BKMGT'.indexOf(unit);
}

function macProcesses(rows: string) {
  const holders: Holder[] = [];
  for (const row of rows.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+([\d.]+)([BKMGT])[+-]?\s+(.+)$/.exec(
      row,
    );
    if (!match) continue;
    const [, pid, user, size, unit, command] = match;
    holders.push({
      pid: Number(pid),
      system: user === 'root' || user!.startsWith('_'),
      bytes: bytes(size!, unit!),
      name: command!.trim(),
    });
  }
  return holders;
}

function linuxProcesses(read: typeof probe, list: () => string[]) {
  const holders: Holder[] = [];
  for (const pid of list()) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const status = read('/proc/' + pid + '/status');
      const name = /^Name:\s*(.+)$/m.exec(status)?.[1];
      const uid = /^Uid:\s*(\d+)/m.exec(status)?.[1];
      const rss = /^VmRSS:\s*(\d+) kB$/m.exec(status)?.[1];
      // Kernels built without swap omit VmSwap, even for userspace processes.
      const swap = /^VmSwap:\s*(\d+) kB$/m.exec(status)?.[1] ?? '0';
      if (name && uid && rss)
        holders.push({
          pid: Number(pid),
          system: Number(uid) < 1000,
          bytes: (Number(rss) + Number(swap)) * 1024,
          name,
        });
    } catch {
      // The process may have exited between readdir and status.
    }
  }
  return holders;
}

export function hostMemory(
  platform = process.platform,
  read = probe,
  total = totalmem(),
  list = () => readdirSync('/proc'),
) {
  let swap: number | undefined;
  let holders: Holder[] = [];
  try {
    if (platform === 'darwin') {
      const used = /used\s*=\s*([\d.]+)([BKMGT])/.exec(
        read('/usr/sbin/sysctl'),
      );
      if (used) swap = bytes(used[1]!, used[2]!);
    } else if (platform === 'linux') {
      const info = read('/proc/meminfo');
      const used =
        Number(/^SwapTotal:\s*(\d+) kB$/m.exec(info)?.[1]) -
        Number(/^SwapFree:\s*(\d+) kB$/m.exec(info)?.[1]);
      if (used >= 0) swap = used * 1024;
    }
  } catch {
    // Process sizes are useful even without a swap reading.
  }
  try {
    if (platform === 'darwin') holders = macProcesses(read('/usr/bin/top'));
    if (platform === 'linux') holders = linuxProcesses(read, list);
  } catch {
    // Keep a swap warning even if the process table is inaccessible.
  }
  holders.sort((a, b) => b.bytes - a.bytes);
  const largest = holders.slice(0, 5);
  // Look through all accounts, including services outside the top five.
  const service = holders.find((p) => p.system && p.bytes > total / 10);
  const excess = swap !== undefined && swap > total ? swap : undefined;
  const suspect = service ?? largest[0];
  const describe = (p: Holder) =>
    p.name.replace(/[^a-zA-Z0-9_.+-]/g, '_') +
    ' (' +
    p.pid +
    ') ' +
    Math.ceil(p.bytes / 1048576) +
    ' MiB';
  const warnings: string[] = [];
  if (service || excess) {
    const reason = [
      service && 'system service exceeds 10% of RAM',
      excess && 'swap used ' + Math.ceil(excess / 1048576) + ' MiB exceeds RAM',
    ]
      .filter(Boolean)
      .join(', ');
    const fix =
      platform === 'darwin' && suspect?.system && suspect.name === 'fseventsd'
        ? 'Pause file churn and arrange a Mac restart with the owner.'
        : 'Reduce the workload and ask the owner to inspect the largest process before restarting it.';
    warnings.push(
      `ACTION host-memory factory:memory high ${reason}. ${suspect ? describe(suspect) : 'Process list unavailable'}. ${fix}`,
    );
  }
  return {
    largest,
    incomplete: !largest.length || swap === undefined,
    warnings,
    summary:
      'Largest processes (' +
      (platform === 'linux' ? 'RSS + swap' : 'footprint') +
      '): ' +
      (largest.map(describe).join(', ') || 'unavailable'),
  };
}
