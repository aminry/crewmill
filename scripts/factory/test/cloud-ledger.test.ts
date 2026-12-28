import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, afterEach, expect, it } from 'vitest';
import {
  cloudRentals,
  cloudStatus,
  reserveCloud,
  reconcileCloud,
  type CloudLimits,
} from '../cloud-ledger.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cloud-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const minute = 60000;
const start = Date.parse('2026-12-31T23:58:30Z');
const limits: CloudLimits = {
  currency: 'USD',
  monthly: 10_000_000,
  machines: 2,
  lifetimeMs: 3 * minute,
  cleanupMs: minute,
  rates: {
    validUntil: start + 100 * minute,
    compute: 700000,
    disk: 200000,
    address: 100000,
    unitMs: minute,
    extras: 500000,
  },
};
function inventory(observedAt = start, requests: string[] = []) {
  return { observedAt, requests, protectedUntil: start + 100 * minute };
}
function status(now = start) {
  return cloudStatus(root, new Date(now)).join('\n');
}

it('serializes independent project processes racing for the final machine', async () => {
  const launch = async (demand: string) => {
    const args = [root, demand, { ...limits, machines: 1 }, inventory(), start];
    const script = `import {reserveCloud} from './scripts/factory/cloud-ledger.ts';
 console.log(JSON.stringify(reserveCloud(...${JSON.stringify(args)})))`;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ]);
    return JSON.parse(stdout);
  };
  const replies = await Promise.all([launch('one'), launch('two')]);
  expect(replies.filter((r) => r.request)).toHaveLength(1);
  expect(replies.filter((r) => r.wait === 'machine limit')).toHaveLength(1);
  expect(cloudRentals(root)).toHaveLength(1);
});

it('rounds each UTC slice including cleanup and checks next month before creation', () => {
  const policy = { ...limits, monthly: 3500000 };
  expect(
    reserveCloud(root, 'a', { ...policy, monthly: 3499999 }, inventory(), start)
      .wait,
  ).toBe('monthly allowance');
  expect(cloudRentals(root)).toEqual([]);
  expect(
    reserveCloud(root, 'a', policy, inventory(), start).request,
  ).toBeDefined();
  expect(status()).toContain(
    '2026-12 UTC USD estimated 0.000000, reserved 2.500000, remaining 1.000000',
  );
  expect(status()).toContain(
    '2027-01 UTC USD estimated 0.000000, reserved 3.500000, remaining 0.000000',
  );
  expect(status(start + minute)).toContain(
    'estimated 1.500000, reserved 1.000000',
  );
  expect(status(start + 2 * minute)).toContain(
    '2027-01 UTC USD estimated 1.500000, reserved 2.000000',
  );
});

it('keeps a lost create charged after restart until every resource is gone', () => {
  const request = reserveCloud(root, 'a', limits, inventory(), start).request!;
  const resources = new Set<string>();
  function create() {
    resources.add(request.id);
    throw new Error('lost reply');
  }
  expect(() => create()).toThrow('lost reply');
  const [pending] = cloudRentals(root);
  expect(pending).toEqual(request);
  const now = start + 2 * minute;
  reconcileCloud(root, pending.id, now, inventory(now), false);
  expect(reserveCloud(root, 'a', limits, inventory(now), now).wait).toBe(
    'allocation pending',
  );
  reconcileCloud(
    root,
    pending.id,
    now,
    inventory(now, [...resources]),
    true,
    'disk still attached',
  );
  expect(reserveCloud(root, 'b', limits, inventory(now), now).wait).toBe(
    'cleanup unresolved',
  );
  expect(status(now)).toContain('cleanup: disk still attached');
  expect(status(now)).toContain('reserved 2.000000');
  resources.clear();
  reconcileCloud(root, pending.id, now, inventory(start), true);
  expect(cloudRentals(root)).toHaveLength(1);
  reconcileCloud(root, pending.id, now, inventory(now, [...resources]), true);
  expect(cloudRentals(root)).toEqual([]);
  expect(status(now)).toContain(
    'estimated 1.500000, reserved 0.000000, remaining 8.500000',
  );
  expect(status(now)).not.toContain('waiting');
});

it('blocks overdue replacements and accounts for charges beyond the margin', () => {
  reserveCloud(root, 'a', limits, inventory(), start);
  const now = start + 13 * minute;
  expect(reserveCloud(root, 'b', limits, inventory(now), now).wait).toBe(
    'cleanup unresolved',
  );
  expect(status(now)).toContain('expired, cleanup pending');
  expect(status(now)).toContain('remaining -2.500000');
  expect(status(now)).toContain('allowance exceeded');
});

it('fails closed on missing bounds, stale observations and unknown resources', () => {
  expect(status()).toBe('');
  const rates = limits.rates;
  for (const [policy, snapshot, reason] of [
    [{ ...limits, monthly: 0 }, inventory(), 'disabled'],
    [{ ...limits, machines: 0 }, inventory(), 'disabled'],
    [
      { ...limits, rates: { ...rates, extras: Infinity } },
      inventory(),
      'incomplete prices',
    ],
    [
      { ...limits, rates: { ...rates, validUntil: start } },
      inventory(),
      'stale prices',
    ],
    [limits, inventory(start - minute - 1), 'stale inventory'],
    [limits, { ...inventory(), protectedUntil: start }, 'expiry protection'],
    [limits, inventory(start, ['unknown']), 'untracked'],
  ] as const) {
    expect(reserveCloud(root, 'a', policy, snapshot, start).wait).toContain(
      reason,
    );
    expect(status()).toContain(reason);
  }
  expect(cloudRentals(root)).toEqual([]);
});
it('reports corruption and refuses to replace unreadable state', () => {
  writeFileSync(join(root, 'cloud-ledger.sqlite'), 'broken');
  expect(status()).toContain('unreadable');
  expect(() => reserveCloud(root, 'a', limits, inventory(), start)).toThrow();
});
