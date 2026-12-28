import { join } from 'node:path';
import { withLock } from './lock.ts';
import { refuseRealFactoryHome } from './log.ts';
import {
  cloudRentals,
  reserveCloud,
  reconcileCloud,
  saveHost,
  type Rental,
  type Inventory,
  type CloudLimits,
} from './cloud-ledger.ts';

interface Resource {
  token: string;
  pool: string;
  expiry: number;
  kind: 'machine' | 'disk' | 'address';
  instance: string;
}
interface Listing {
  resources: Resource[];
  // A final token cannot materialize any more resources, even after a lost reply.
  settled: string[];
  protectedUntil: number;
  observedAt: number;
}

export interface CloudPool {
  // Unique installation and pool tag. The adapter lists the entire dedicated pool.
  tag: string;
  limits: CloudLimits;
  supports: (provider: string) => boolean;
  list: () => Listing;
  // Fixed approved launch template, encrypted ephemeral disk, restricted SSH,
  // no instance role. Tag every resource atomically and use token for idempotency.
  create: (request: { token: string; pool: string; expiry: number }) => void;
  // Authenticated provider console key and the key observed by the pinned transport.
  consoleKey: (instance: string) => string;
  probe: (
    instance: string,
    key: string,
    provider: string,
  ) => {
    key: string;
    forcedCommand: boolean;
    verifiedImage: boolean;
    release: boolean;
    provider: boolean;
    workReport: boolean;
    relay: boolean;
  };
  // Publish one builder slot to standalone placement until the given deadline.
  // All operations are idempotent and bounded, including after process death.
  publish: (
    id: string,
    instance: string,
    key: string,
    provider: string,
    until: number,
  ) => void;
  // Includes pending launches, resumable sessions, workspaces and undelivered output.
  occupied: (id: string) => boolean;
  handover: (id: string) => void;
  // Atomically fence new placements and relay writes. Refuse a busy idle eviction.
  fence: (id: string, force: boolean) => boolean;
  remove: (token: string, resources: Resource[]) => void;
}

const minute = 60_000;

// Schedule in the provider's failure domain with pool-scoped delete rights.
// This has no installation filesystem, placement, ledger or create dependency.
export function expirePool(
  pool: string,
  api: Pick<CloudPool, 'list' | 'remove'>,
  now: number,
) {
  const { resources } = api.list();
  for (const token of new Set(resources.map((r) => r.token))) {
    const group = resources.filter((r) => r.token === token);
    if (
      token &&
      group.every(
        (r) =>
          r.pool === pool &&
          Number.isSafeInteger(r.expiry) &&
          r.expiry > 0 &&
          r.expiry <= now,
      )
    )
      api.remove(token, group);
  }
}

function inventory(list: Listing): Inventory {
  return {
    observedAt: list.observedAt,
    protectedUntil: list.protectedUntil,
    requests: list.resources.map((r) => r.token),
  };
}

export function cloudController(
  root: string,
  pool: CloudPool,
  clock: () => number,
  report: (line: string) => void,
) {
  const lock = join(root, 'cloud-controller.lock');
  refuseRealFactoryHome(lock);

  function inspect() {
    const started = clock();
    const list = pool.list();
    const now = clock();
    if (
      !Number.isSafeInteger(list.observedAt) ||
      list.observedAt < started ||
      now - list.observedAt > minute ||
      list.observedAt > now
    )
      throw new Error('Incomplete cloud inventory');
    return { list, now };
  }

  function fail(r: Rental, stage: string) {
    report('Cloud ' + r.id + ': ' + stage);
    const now = clock();
    reconcileCloud(
      root,
      r.id,
      now,
      { observedAt: now, protectedUntil: 0, requests: [r.id] },
      false,
      stage,
    );
  }

  function drain(r: Rental, reason: string) {
    if (r.host && !r.host.draining)
      saveHost(root, r.id, { ...r.host, draining: reason });
    try {
      if (!pool.fence(r.id, true)) return fail(r, 'fencing pending');
      const { list } = inspect();
      const group = list.resources.filter((x) => x.token === r.id);
      if (group.some((x) => x.pool !== pool.tag || x.expiry !== r.expiry))
        return fail(r, 'ambiguous ownership');
      if (group.length) pool.remove(r.id, group);
      const { list: after } = inspect();
      if (
        !after.settled.includes(r.id) ||
        after.resources.some((x) => x.token === r.id) ||
        after.observedAt < list.observedAt ||
        after.observedAt <= r.start
      )
        return fail(r, reason + ' - cleanup pending');
      // The ledger requires a post-delete observation at the settlement instant.
      reconcileCloud(root, r.id, after.observedAt, inventory(after), true);
      report('Cloud ' + r.id + ': ' + reason + ', cleanup confirmed');
    } catch {
      fail(r, reason + ' - cleanup failed');
    }
  }

  function visit(r: Rental, list: Listing, now: number) {
    const host = r.host;
    const group = list.resources.filter((x) => x.token === r.id);
    if (group.some((x) => x.pool !== pool.tag || x.expiry !== r.expiry))
      return fail(r, 'ambiguous ownership');

    if (!host) return fail(r, 'missing launch metadata');
    if (host.pool !== pool.tag) return fail(r, 'pool mismatch');
    if (host.draining || now >= r.expiry)
      return drain(r, host.draining ?? 'expired');
    const lead = Math.min(5 * minute, Math.floor(r.limits.lifetimeMs / 5));
    const cutoff = r.expiry - lead;
    if (now >= cutoff) {
      if (host.ready && pool.occupied(r.id)) {
        pool.handover(r.id);
        report('Cloud ' + r.id + ': expiry approaching, handover requested');
        return;
      }
      return drain(r, 'lifetime ending');
    }
    if (!list.settled.includes(r.id)) {
      if (now - r.start >= 5 * minute || host.ready)
        return drain(r, 'create unresolved');
      return;
    }
    const machines = group.filter((x) => x.kind === 'machine');
    const instance = machines[0]?.instance;
    if (
      machines.length !== 1 ||
      !instance ||
      group.some((x) => x.instance !== instance)
    )
      return drain(r, 'incomplete host inventory');
    if (!host.ready) {
      if (now - r.start >= 5 * minute) return drain(r, 'bootstrap timeout');
      let stage = 'host identity';
      try {
        const key = pool.consoleKey(instance);
        if (!key.trim()) return drain(r, stage);
        stage = 'remote doctor';
        const check = pool.probe(instance, key, host.provider);
        if (check.key !== key) return drain(r, 'host key mismatch');
        for (const field of [
          'forcedCommand',
          'verifiedImage',
          'release',
          'provider',
          'workReport',
          'relay',
        ] as const)
          if (check[field] !== true) return drain(r, 'doctor ' + field);
        const at = clock();
        if (at >= cutoff || at - r.start >= 5 * minute)
          return drain(r, 'bootstrap timeout');
        stage = 'registration';
        pool.publish(r.id, instance, key, host.provider, cutoff);
        saveHost(root, r.id, { ...host, instance, ready: true, idleSince: at });
      } catch {
        drain(r, stage + ' failed');
      }
      return;
    }
    if (instance !== host.instance) return drain(r, 'instance changed');
    if (pool.occupied(r.id)) {
      if (host.idleSince !== undefined)
        saveHost(root, r.id, { ...host, idleSince: undefined });
    } else if (host.idleSince === undefined) {
      saveHost(root, r.id, { ...host, idleSince: now });
    } else if (now - host.idleSince >= 10 * minute && pool.fence(r.id, false)) {
      drain(r, 'idle');
    }
  }

  return {
    tick() {
      withLock(lock, () => {
        const rentals = cloudRentals(root);
        for (const r of rentals) {
          try {
            const { list, now } = inspect();
            visit(r, list, now);
          } catch {
            fail(r, 'inventory or host check failed');
          }
        }
      });
    },
    request(demand: string, provider: string) {
      if (
        !pool.limits.monthly ||
        !pool.limits.machines ||
        !pool.supports(provider)
      )
        return;
      return withLock(lock, () => {
        if (!pool.tag.trim() || !provider.trim())
          throw new Error('Missing launch identity');
        const { list, now } = inspect();
        const admission = reserveCloud(
          root,
          demand,
          pool.limits,
          inventory(list),
          now,
          { provider, pool: pool.tag },
        );
        if (!admission.request) {
          report('Cloud waiting: ' + admission.wait);
          return;
        }
        const { id, expiry } = admission.request;
        try {
          pool.create({ token: id, pool: pool.tag, expiry });
        } catch {
          // Never submit another create on an uncertain reply. The next
          // inventory can recover the tagged machine or prove final absence.
          report('Cloud ' + id + ': create reply missing');
        }
        return id;
      });
    },
  };
}
