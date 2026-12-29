import { expect, test } from 'vitest';
import { hostMemory } from '../host-memory.ts';

const GiB = 1024 ** 3;
const mac = (rows: string, swap = 0) =>
  hostMemory(
    'darwin',
    (path) => (path.endsWith('top') ? rows : 'used = ' + swap + '.00G'),
    10 * GiB,
  );
const linux = (swap: number, status: string) =>
  hostMemory(
    'linux',
    (path) => {
      if (path === '/proc/meminfo')
        return 'SwapTotal: ' + swap * 1048576 + ' kB\nSwapFree: 0 kB';
      if (!path.endsWith('/42/status')) throw Error('gone');
      return status;
    },
    10 * GiB,
    () => ['self', '42', '43'],
  );

test('Mac footprint includes services outside the largest five and ignores arguments', () => {
  const users = Array.from(
    { length: 5 },
    (_, i) => i + 1 + ' user 3G editor',
  ).join('\n');
  const reading = mac(users + '\n  42 root 2048M fseventsd   ');
  expect(reading.largest).toHaveLength(5);
  expect(reading.warnings[0]).toContain('fseventsd (42) 2048 MiB');
  expect(reading.warnings[0]).toContain('restart');
  expect(mac('42 root 1G service', 10).warnings).toEqual([]);
  expect(mac('1 user 4G editor', 11).warnings[0]).toContain('editor');
});

test('Linux counts swapped pages when ranking and warning', () => {
  const status =
    'Name:\tworker\nUid:\t0 0 0 0\nVmRSS:\t512 kB\nVmSwap:\t1048576 kB';
  expect(linux(0, status).warnings[0]).toContain('worker (42) 1025 MiB');
  expect(
    linux(0, status.replace('0 0 0 0', '1000 1000 1000 1000')).warnings,
  ).toEqual([]);
  expect(linux(11, status).warnings[0]).toContain('swap used');
});

test('Linux without swap ranks resident processes but skips kernel threads', () => {
  const status = 'Name:\tworker\nUid:\t0 0 0 0\n';
  const reading = linux(0, status + 'VmRSS:\t2097152 kB');
  expect(reading.largest[0]?.bytes).toBe(2 * GiB);
  expect(reading.warnings[0]).toContain('worker (42) 2048 MiB');
  expect(linux(0, status).largest).toEqual([]);
});

test('status and watch sanitize process names even when swap is unreadable', () => {
  const reading = hostMemory(
    'darwin',
    (path) => {
      if (path.endsWith('top')) return '42 root 2G agent|bad name';
      throw Error('denied');
    },
    10 * GiB,
  );
  expect(reading.incomplete).toBe(true);
  expect(reading.summary).toContain('agent_bad_name (42)');
  expect(reading.warnings[0]).toContain('agent_bad_name (42)');
  expect(reading.warnings[0]).toContain('system service exceeds 10%');
});

test('only a Mac system service gets the Mac restart remedy', () => {
  const status = 'Name:\tfseventsd\nUid:\t0 0 0 0\nVmRSS:\t2097152 kB';
  expect(linux(0, status).warnings[0]).not.toContain('Mac restart');
  expect(mac('42 user 2G fseventsd', 11).warnings[0]).not.toContain(
    'Mac restart',
  );
});

test.each(['linux', 'darwin'] as const)(
  '%s keeps swap evidence when process enumeration fails',
  (platform) => {
    const reading = hostMemory(
      platform,
      (path) => {
        if (path.endsWith('sysctl')) return 'used = 12.00G';
        if (path.endsWith('meminfo'))
          return 'SwapTotal: 12582912 kB\nSwapFree: 0 kB';
        throw Error('denied');
      },
      10 * GiB,
      () => {
        throw Error('denied');
      },
    );
    expect(reading.incomplete).toBe(true);
    expect(reading.largest).toEqual([]);
    expect(reading.warnings[0]).toContain('Process list unavailable');
    expect(reading.warnings[0]).toContain('swap used');
  },
);
