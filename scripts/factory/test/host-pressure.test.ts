import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { diskWarning, hostHold, hostStatus } from '../host-pressure.ts';
import { hostReadings } from '../host-readings.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';

test('warns before the builder hold and through a continuing shortage', () => {
  expect(diskWarning(10.01)).toEqual([]);
  expect(diskWarning(10)).toEqual([expect.stringContaining('10.00% free')]);
  expect(diskWarning(4)).toHaveLength(1);
  expect(diskWarning(null)).toEqual([]);
  expect(diskWarning(NaN)).toEqual([]);
});

afterEach(() => {
  vi.mocked(hostReadings).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test.each([
  [{ cpu: 150 }, 'CPU load'],
  [{ memory: 99 }, 'memory use'],
  [{ free: 5 }, 'free disk'],
  [{ free: null }, 'free disk unavailable'],
  [{ cpu: NaN }, 'CPU load unavailable'],
  [{ memory: Infinity }, 'memory use unavailable'],
  [{ free: NaN }, 'free disk unavailable'],
] as const)('holds additional starts for %j', (reading, reason) => {
  vi.mocked(hostReadings).mockReturnValue({
    cpu: 0,
    memory: 50,
    free: 50,
    ...reading,
  });
  expect(hostHold()).toContain(reason);
  expect(hostReadings).toHaveBeenCalledWith(PRODUCT_DIR);
});

test('a failed filesystem probe or zero blocks makes disk space unavailable', async () => {
  vi.stubEnv('CREWMILL_TEST_WATCH', '0');
  const probe = vi.spyOn(fs, 'statfsSync');
  probe.mockImplementationOnce(() => {
    throw new Error('missing checkout');
  });
  expect(actual.hostReadings(PRODUCT_DIR).free).toBeNull();
  probe.mockReturnValueOnce({ ...fs.statfsSync(PRODUCT_DIR), blocks: 0 });
  expect(actual.hostReadings(PRODUCT_DIR).free).toBeNull();
});

const actual = await vi.importActual<typeof import('../host-readings.ts')>(
  '../host-readings.ts',
);

function admit(sample: ReturnType<typeof actual.memoryReading>) {
  vi.mocked(hostReadings).mockReturnValue({ cpu: 0, free: 50, ...sample });
  return hostHold();
}

test('Linux admits warm cache but holds at the available memory boundary', () => {
  const linux = (available: string) =>
    actual.memoryReading(
      'linux',
      () =>
        `MemTotal: 10000 kB\nMemFree: 1 kB\nMemAvailable: ${available} kB\nCached: 5000 kB`,
    );
  expect(admit(linux('5000'))).toBeNull();
  expect(hostStatus()).toEqual({
    hold: null,
    summary: 'Host memory: 50.0% available (Linux MemAvailable)',
  });
  expect(admit(linux('100'))).toContain('memory use 99.0% reaches 99%');
  expect(admit(linux('10001'))).toContain('unavailable');
  expect(admit(linux('bad'))).toContain('unavailable');
});

test.each([4096, 16384])(
  'macOS estimates cache with %i-byte pages and respects pressure',
  (size) => {
    const mac = (file: number, level: string) =>
      actual.memoryReading(
        'darwin',
        (path) =>
          path === '/usr/bin/vm_stat'
            ? `Mach Virtual Memory Statistics: (page size of ${size} bytes)
Pages free: 1.
Pages inactive: 500.
Pages speculative: 10.
File-backed pages: ${file}.`
            : level,
        1000 * size,
      );
    expect(mac(600, '1').memory).toBeCloseTo(48.9);
    expect(admit(mac(600, '1'))).toBeNull();
    expect(admit(mac(5, '1'))).toContain('memory use');
    for (const level of ['2', '4'])
      expect(admit(mac(600, level))).toContain('pressure');
    expect(hostStatus().summary).toContain('pressure critical');
    expect(admit(mac(600, '?'))).toContain('unavailable');
  },
);

test('missing host counters hold additional starts', () => {
  for (const platform of ['linux', 'darwin']) {
    expect(admit(actual.memoryReading(platform, () => ''))).toContain(
      'unavailable',
    );
    expect(
      admit(
        actual.memoryReading(platform, () => {
          throw new Error('probe failed');
        }),
      ),
    ).toContain('unavailable');
  }
});
