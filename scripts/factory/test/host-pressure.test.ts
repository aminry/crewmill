import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { hostHold } from '../host-pressure.ts';
import { hostReadings } from '../host-readings.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';

afterEach(() => {
  vi.mocked(hostReadings).mockReset();
  vi.restoreAllMocks();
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
  const actual = await vi.importActual<typeof import('../host-readings.ts')>(
    '../host-readings.ts',
  );
  const probe = vi.spyOn(fs, 'statfsSync');
  probe.mockImplementationOnce(() => {
    throw new Error('missing checkout');
  });
  expect(actual.hostReadings(PRODUCT_DIR).free).toBeNull();
  probe.mockReturnValueOnce({ ...fs.statfsSync(PRODUCT_DIR), blocks: 0 });
  expect(actual.hostReadings(PRODUCT_DIR).free).toBeNull();
});
