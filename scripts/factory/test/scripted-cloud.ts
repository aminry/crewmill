import { testTempDir } from '../../testing/temp-dir.ts';
import { cloudController, type CloudPool } from '../cloud-controller.ts';
import { cloudStatus } from '../cloud-ledger.ts';

const minute = 60000;
export function scriptedCloud(now = Date.UTC(2026, 4, 1)) {
  const root = testTempDir('cloud-controller-');

  const messages: string[] = [];
  const resources: ReturnType<CloudPool['list']>['resources'] = [];
  const settled: string[] = [];
  const hosts = new Set<string>();
  const pool: CloudPool = {
    tag: 'scratch',
    limits: {
      currency: 'USD',
      monthly: 100000000,
      machines: 1,
      lifetimeMs: 30 * minute,
      cleanupMs: minute,
      rates: {
        validUntil: now + 100 * minute,
        compute: 1000,
        disk: 200,
        address: 100,
        unitMs: minute,
        extras: 1000,
      },
    },
    supports: () => true,
    list: () => ({
      resources: [...resources],
      settled,
      observedAt: now,
      protectedUntil: now + 100 * minute,
    }),
    create(request) {
      for (const kind of ['machine', 'disk', 'address'] as const)
        resources.push({ ...request, kind, instance: 'vm-' + request.token });
      settled.push(request.token);
    },
    consoleKey: () => 'trusted',
    probe: (_, key) => ({
      key,
      forcedCommand: true,
      verifiedImage: true,
      release: true,
      provider: true,
      workReport: true,
      relay: true,
    }),
    publish(id) {
      hosts.add(id);
    },
    occupied: () => false,
    handover: () => {},
    fence(id) {
      hosts.delete(id);
      return true;
    },
    remove(token) {
      for (const r of [...resources])
        if (r.token === token) resources.splice(resources.indexOf(r), 1);
    },
  };
  const restart = () =>
    cloudController(
      root,
      pool,
      () => now,
      (line) => messages.push(line),
    );
  const tick = (ms = 1) => {
    now += ms;
    restart().tick();
  };
  return {
    root,
    pool,
    hosts,
    resources,
    settled,
    messages,
    restart,
    tick,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
    status: () => cloudStatus(root, new Date(now)).join('\n'),
  };
}
