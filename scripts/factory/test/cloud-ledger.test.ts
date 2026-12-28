import { DatabaseSync } from 'node:sqlite';
import { reportStatus } from '../status-report.ts';
import { current } from '../state.ts';
import { factoryPaths } from '../log.ts';
import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { vi, beforeEach, expect, it } from 'vitest';
import {
  cloudRentals,
  cloudStatus,
  reserveCloud,
  saveHost,
  reconcileCloud,
  type CloudLimits,
} from '../cloud-ledger.ts';

let root: string;
beforeEach(() => {
  root = testTempDir('cloud-');
});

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

const dbFile = () => join(root, 'cloud-ledger.sqlite');
function allocate(demand = 'first') {
  return reserveCloud(root, demand, limits, inventory(), start).request!;
}

it('keeps failed deletion charged even on a settled empty listing and blank errors', () => {
  const { id } = allocate();
  const now = start + minute;
  reconcileCloud(
    root,
    id,
    now,
    inventory(now),
    true,
    'delete\nfailed\x1b' + 'x'.repeat(500),
  );
  expect(cloudRentals(root)).toHaveLength(1);
  expect(status(now)).toContain('cleanup: delete failed');
  expect(status(now)).not.toContain('x'.repeat(241));
  expect(status(now)).not.toContain('\x1b');
  for (const failure of ['', '  ']) {
    reconcileCloud(root, id, now, inventory(now), true, failure);
    expect(status(now)).toContain('cleanup: cleanup failed');
    expect(reserveCloud(root, 'other', limits, inventory(now), now).wait).toBe(
      'cleanup unresolved',
    );
  }
  reconcileCloud(root, id, now, inventory(now), true);
  const settled = status(now);
  reconcileCloud(
    root,
    id,
    now + minute,
    inventory(now + minute),
    true,
    'late error',
  );
  expect(status(now)).toEqual(settled);
  expect(cloudRentals(root)).toEqual([]);
});

it('freezes even a short allocation on a later monthly overrun', () => {
  allocate();
  const short = {
    ...limits,
    monthly: 3000000,
    lifetimeMs: 10000,
    cleanupMs: 10000,
    rates: { ...limits.rates, compute: 1, disk: 0, address: 0, extras: 0 },
  };
  expect(reserveCloud(root, 'short', short, inventory(), start).wait).toBe(
    'allowance exceeded',
  );
  expect(status()).toContain('remaining -0.500000');
  expect(cloudRentals(root)).toHaveLength(1);
});

it('shows each of three affected months', () => {
  const now = Date.parse('2026-01-31T23:00Z');
  const until = now + 31 * 86400000;
  const long = {
    ...limits,
    lifetimeMs: 30 * 86400000,
    cleanupMs: 86400000,
    rates: {
      ...limits.rates,
      unitMs: 86400000,
      validUntil: until,
      compute: 1,
      disk: 0,
      address: 0,
      extras: 0,
    },
  };
  expect(
    reserveCloud(
      root,
      'long',
      long,
      { ...inventory(now), protectedUntil: until },
      now,
    ).request,
  ).toBeDefined();
  expect(status(now)).toContain(
    '2026-03 UTC USD estimated 0.000000, reserved 0.000003',
  );
});

it('retains other cleanup blockers, unknown resources and disabled status', () => {
  const a = allocate();
  const b = allocate('second');
  const now = start + minute;
  reconcileCloud(root, b.id, now, inventory(now), true, 'failed');
  reconcileCloud(root, a.id, now, inventory(now), true);
  expect(status(now)).toContain('Cloud waiting: cleanup unresolved');
  reconcileCloud(root, b.id, now, inventory(now, ['unknown']), true);
  expect(status(now)).toContain('Cloud waiting: untracked cloud resources');
  const c = reserveCloud(root, 'third', limits, inventory(now), now).request!;
  reserveCloud(
    root,
    'disabled',
    { ...limits, machines: 0 },
    inventory(now),
    now,
  );
  reconcileCloud(root, c.id, now + 1, inventory(now + 1), true);
  expect(status(now + 1)).toContain('Cloud waiting: cloud disabled');
  expect(status(now + 1)).toContain('remaining -');
});

it('rejects invalid first operations without creating a ledger', () => {
  expect(() =>
    reconcileCloud(root, 'missing', start, inventory(), true),
  ).toThrow('Unknown');
  expect(() => reserveCloud(root, 'a', limits, inventory(), NaN)).toThrow();
  expect(() => allocate(' ')).toThrow('demand');
  expect(status()).toEqual('');
  expect(cloudRentals(root)).toEqual([]);
});

it('enforces clock, inventory, currency and expiry boundaries', () => {
  const { id } = allocate();
  expect(() => reserveCloud(root, 'b', limits, inventory(), start - 1)).toThrow(
    'backwards',
  );
  expect(() => reconcileCloud(root, id, start - 1, inventory(), true)).toThrow(
    'backwards',
  );
  expect(
    reserveCloud(root, 'b', limits, inventory(start + 1), start).wait,
  ).toBe('stale inventory');
  expect(
    reserveCloud(
      root,
      'b',
      { ...limits, currency: 'EUR', monthly: 1 },
      inventory(),
      start,
    ).wait,
  ).toBe('currency mismatch');
  expect(status()).toContain(
    'USD estimated 0.000000, reserved 2.500000, remaining 7.500000',
  );
  const now = start + limits.lifetimeMs;
  expect(reserveCloud(root, 'b', limits, inventory(now), now).wait).toBe(
    'expired machine pending cleanup',
  );
});

it('fails closed on missing or damaged ledger rows', () => {
  allocate();
  const db = new DatabaseSync(dbFile());
  try {
    const data = String(db.prepare('SELECT data FROM ledger').get()!.data);
    const {
      rentals: [rental],
    } = JSON.parse(data);
    for (const bad of [
      '{',
      ...[{ id: '' }, { demand: ' ' }, { failure: '' }, { expiry: 0 }].map(
        (patch) =>
          JSON.stringify({
            ...JSON.parse(data),
            rentals: [{ ...rental, ...patch }],
          }),
      ),
      JSON.stringify({ ...JSON.parse(data), rentals: [rental, rental] }),
      ...[{ currency: '?' }, { machines: -1 }].map((patch) =>
        JSON.stringify({
          ...JSON.parse(data),
          limits: { ...limits, ...patch },
        }),
      ),
    ]) {
      db.prepare('UPDATE ledger SET data=?').run(bad);
      expect(() => cloudRentals(root)).toThrow();
      expect(() => allocate('other')).toThrow();
      expect(status()).toContain('unreadable');
    }
    db.exec('DELETE FROM ledger');
    expect(() => cloudRentals(root)).toThrow('Missing ledger');
    expect(() => allocate('other')).toThrow('Missing ledger');
    expect(status()).toContain('unreadable');
  } finally {
    db.close();
  }
});

it.each(['status', 'rentals'])(
  'waits for an exclusive writer before reading %s',
  async (reader) => {
    const { id } = allocate();
    const child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `
 import { DatabaseSync } from 'node:sqlite';
 const db=new DatabaseSync(process.argv[1]);
 db.exec('BEGIN EXCLUSIVE');
 console.log('locked');
 setTimeout(()=>db.close(),150);
 `,
      dbFile(),
    ]);
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error('writer failed')),
      );
    });
    await Promise.race([
      new Promise((resolve) => child.stdout.once('data', resolve)),
      done,
    ]);
    try {
      if (reader === 'status') expect(status()).toContain(id);
      else expect(cloudRentals(root)[0].id).toBe(id);
    } finally {
      await done;
    }
  },
);

it('includes installation reservations in the project status report', () => {
  allocate();
  vi.stubEnv('FACTORY_INSTALLATION_HOME', root);
  const paths = factoryPaths({ FACTORY_HOME: join(root, 'project') });
  try {
    expect(reportStatus(paths, current(paths), new Date(start))).toContain(
      status().split('\n')[0],
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rolls back invalid host writes and preserves the readable reservation', () => {
  const host = { pool: 'group', provider: 'builder' };
  expect(() => saveHost(root, 'unknown', host, start)).toThrow();
  for (const bad of [
    { ...host, pool: ' ' },
    { ...host, provider: '' },
  ])
    expect(() =>
      reserveCloud(root, 'a', limits, inventory(), start, bad),
    ).toThrow();
  const id = reserveCloud(root, 'a', limits, inventory(), start, host).request!
    .id;
  for (const bad of [
    { ...host, pool: 'other' },
    { ...host, provider: 'other' },
    { ...host, ready: true, instance: ' ' },
    { ...host, idleSince: start - 1 },
    { ...host, idleSince: start + 1 },
  ]) {
    expect(() => saveHost(root, id, bad, start)).toThrow();
    expect(cloudRentals(root)[0]?.host).toEqual(host);
  }
  expect(() => saveHost(root, id, host, start - 1)).toThrow();
  expect(cloudRentals(root)[0]?.host).toEqual(host);
  expect(status()).toContain(id);
});
