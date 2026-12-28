import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { refuseRealFactoryHome } from './log.ts';

// All amounts are integer millionths of one approved currency.
export interface CloudLimits {
  currency: string;
  monthly: number;
  machines: number;
  lifetimeMs: number;
  cleanupMs: number;
  rates: {
    validUntil: number;
    unitMs: number;
    compute: number;
    disk: number;
    address: number;
    // Upper bound for all traffic and other one-time charges.
    extras: number;
  };
}
export const disabledCloud = { monthly: 0, machines: 0 };

export interface Rental {
  id: string;
  demand: string;
  start: number;
  expiry: number;
  limits: CloudLimits;
  closed?: number;
  failure?: string;
  host?: {
    provider: string;
    pool: string;
    instance?: string;
    ready?: boolean;
    idleSince?: number;
    draining?: string;
  };
}

interface Ledger {
  limits: CloudLimits | typeof disabledCloud;
  rentals: Rental[];
  retryAfter?: number;
  wait?: string;
  checked: number;
}

function file(root: string) {
  return join(root, 'cloud-ledger.sqlite');
}

// BEGIN IMMEDIATE covers the read, admission decision and durable reservation.
// Never hold this transaction over a provider call.
function update<T>(root: string, change: (ledger: Ledger) => T): T {
  refuseRealFactoryHome(file(root));
  const db = new DatabaseSync(file(root));
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    if (!db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(
        'CREATE TABLE ledger (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL) STRICT;',
      );
      db.prepare('INSERT INTO ledger VALUES(1,?)').run(
        JSON.stringify({ limits: disabledCloud, rentals: [], checked: 0 }),
      );
    }
    const ledger = read(db);
    const result = change(ledger);
    db.prepare('INSERT OR REPLACE INTO ledger VALUES(1,?)').run(
      JSON.stringify(ledger),
    );
    // Apply the same invariants to the serialized result before it can replace a readable snapshot.
    read(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function read(db: DatabaseSync): Ledger {
  const row = db.prepare('SELECT data FROM ledger WHERE id=1').get();
  if (!row) throw new Error('Missing ledger');
  const ledger: Ledger = JSON.parse(String(row.data));
  if (!Array.isArray(ledger.rentals)) throw new Error('Invalid cloud ledger');
  monthStart(ledger.checked);
  if (ledger.retryAfter !== undefined) monthStart(ledger.retryAfter);
  integer(ledger.limits.monthly);
  integer(ledger.limits.machines);
  if (
    ledger.limits.monthly &&
    (!ledger.limits.machines ||
      !('currency' in ledger.limits) ||
      !currencyCode(ledger.limits.currency))
  )
    throw new Error('Invalid cloud allowance');
  const ids = new Set<string>();
  for (const rental of ledger.rentals) {
    if (
      !nonempty(rental.id) ||
      ids.has(rental.id) ||
      !nonempty(rental.demand) ||
      (rental.host !== undefined &&
        (!nonempty(rental.host?.pool) ||
          !nonempty(rental.host.provider) ||
          (rental.host.ready !== undefined &&
            (rental.host.ready !== true || !nonempty(rental.host.instance))) ||
          (rental.host.idleSince !== undefined &&
            integer(rental.host.idleSince) < rental.start) ||
          (rental.host.draining !== undefined &&
            !nonempty(rental.host.draining)))) ||
      (rental.failure !== undefined && !nonempty(rental.failure)) ||
      validate(rental.limits, rental.start) ||
      rental.expiry !== rental.start + rental.limits.lifetimeMs ||
      rental.start > ledger.checked ||
      (rental.closed !== undefined &&
        (integer(rental.closed) <= rental.start ||
          rental.closed > ledger.checked))
    )
      throw new Error('Invalid cloud rental');
    ids.add(rental.id);
  }
  return ledger;
}

function snapshot(root: string) {
  const db = new DatabaseSync(file(root), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    return read(db);
  } finally {
    db.close();
  }
}

export function saveHost(
  root: string,
  id: string,
  host: NonNullable<Rental['host']>,
  now: number,
) {
  if (!existsSync(file(root))) throw new Error('Unknown cloud request');
  update(root, (ledger) => {
    const rental = ledger.rentals.find(
      (r) => r.id === id && r.closed === undefined,
    );
    if (!rental?.host || rental.host.draining)
      throw new Error('Inactive cloud host');
    if (
      host.provider !== rental.host.provider ||
      host.pool !== rental.host.pool ||
      (rental.host.ready &&
        (!host.ready || host.instance !== rental.host.instance))
    )
      throw new Error('Changed cloud identity');
    if (
      integer(now) < ledger.checked ||
      (host.idleSince !== undefined && host.idleSince > now)
    )
      throw new Error('Invalid host time');
    ledger.checked = now;
    rental.host = host;
  });
}

export function cloudRentals(root: string) {
  if (!existsSync(file(root))) return [];
  return snapshot(root).rentals.filter((r) => r.closed === undefined);
}

function nonempty(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0;
}

function currencyCode(value: unknown) {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

function cleanupReason(reason: string) {
  return (
    Array.from(reason.slice(0, 240), (c) =>
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(c) ? ' ' : c,
    )
      .join('')
      .trim() || 'cleanup failed'
  );
}

function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid cloud amount or timestamp');
  return value;
}

function validate(limits: CloudLimits, now: number) {
  const { currency, monthly, machines, lifetimeMs, cleanupMs, rates } = limits;
  if (!monthly || !machines) return 'cloud disabled';
  if (!currencyCode(currency) || !rates) return 'missing currency or prices';
  const { compute, disk, address, extras, unitMs, validUntil } = rates;
  if (
    ![
      monthly,
      machines,
      lifetimeMs,
      cleanupMs,
      compute,
      disk,
      address,
      extras,
      unitMs,
      validUntil,
      now,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !compute ||
    !unitMs ||
    !lifetimeMs ||
    !cleanupMs ||
    lifetimeMs + cleanupMs > 31 * 86400000
  )
    return 'invalid limits or incomplete prices';
  if (validUntil < now + lifetimeMs + cleanupMs) return 'stale prices';
}

function monthStart(time: number) {
  const date = new Date(integer(time));
  date.setUTCDate(1);
  return integer(date.setUTCHours(0, 0, 0, 0));
}
function nextMonth(start: number) {
  const date = new Date(start);
  return integer(date.setUTCMonth(date.getUTCMonth() + 1));
}

// Round each UTC slice independently so either month can cover a partial unit.
// Charge bounded extras in each touched month, even if incurred at the very end.
function estimate(r: Rental, month: number, until: number) {
  const { compute, disk, address, extras, unitMs } = r.limits.rates;
  const duration = Math.min(nextMonth(month), until) - Math.max(month, r.start);
  if (duration <= 0) return 0;
  return integer(
    Math.ceil(duration / unitMs) * integer(compute + disk + address) + extras,
  );
}

function balance(
  ledger: Ledger,
  month: number,
  now: number,
  allowance = ledger.limits.monthly,
) {
  let accrued = 0;
  let reserved = 0;
  for (const r of ledger.rentals) {
    const end = r.closed ?? Math.max(now, r.expiry + r.limits.cleanupMs);
    const spent = estimate(r, month, r.closed ?? now);
    accrued = integer(accrued + spent);
    reserved = integer(reserved + estimate(r, month, end) - spent);
  }
  return {
    accrued,
    reserved,
    remaining: allowance - accrued - reserved,
  };
}

export interface Inventory {
  observedAt: number;
  // Provider-side expiry is independently enforced for every resource.
  protectedUntil: number;
  // Includes disks, addresses and instances, grouped by client token.
  requests: string[];
}

function commitmentEnd(rentals: Rental[], initial: number) {
  return rentals.reduce(
    (end, r) =>
      r.closed === undefined
        ? Math.max(end, r.expiry + r.limits.cleanupMs)
        : end,
    initial,
  );
}

function blocker(active: Rental[], inventory: Inventory, now: number) {
  if (inventory.requests.some((id) => !active.some((r) => r.id === id)))
    return 'untracked cloud resources';
  if (active.some((r) => r.failure || now >= r.expiry + r.limits.cleanupMs))
    return 'cleanup unresolved';
  if (active.some((r) => now >= r.expiry))
    return 'expired machine pending cleanup';
}

function refusal(
  ledger: Ledger,
  now: number,
  inventory: Inventory,
  request: Rental,
) {
  if (ledger.retryAfter !== undefined && now < ledger.retryAfter)
    return 'bootstrap cooldown';
  const { limits } = request;
  const invalid = validate(limits, now);
  if (invalid) return invalid;
  if (
    now - inventory.observedAt > 60000 ||
    inventory.observedAt > now ||
    !Number.isSafeInteger(inventory.observedAt)
  )
    return 'stale inventory';
  if (
    !Number.isSafeInteger(inventory.protectedUntil) ||
    inventory.protectedUntil < request.expiry + limits.cleanupMs
  )
    return 'missing expiry protection';
  const active = ledger.rentals.filter((r) => r.closed === undefined);
  const blocked = blocker(active, inventory, now);
  if (blocked) return blocked;
  if (active.some((r) => r.demand === request.demand))
    return 'allocation pending';
  if (active.length >= limits.machines) return 'machine limit';
  const end = commitmentEnd(active, request.expiry + limits.cleanupMs);
  for (let month = monthStart(now); month < end; month = nextMonth(month)) {
    if (
      ledger.rentals.some(
        (r) =>
          r.limits.currency !== limits.currency &&
          (r.closed === undefined || r.closed > month),
      )
    )
      return 'currency mismatch';
    const { remaining } = balance(ledger, month, now, limits.monthly);
    if (remaining < 0) return 'allowance exceeded';
    if (estimate(request, month, request.expiry + limits.cleanupMs) > remaining)
      return 'monthly allowance';
  }
}

export function reserveCloud(
  root: string,
  demand: string,
  limits: CloudLimits,
  inventory: Inventory,
  now: number,
  host?: Pick<NonNullable<Rental['host']>, 'provider' | 'pool'>,
) {
  if (host !== undefined && (!nonempty(host?.pool) || !nonempty(host.provider)))
    throw new Error('Invalid cloud identity');
  if (!nonempty(demand)) throw new Error('Missing cloud demand');
  const month = monthStart(now);
  return update(root, (ledger) => {
    if (now < ledger.checked) throw new Error('Cloud clock moved backwards');
    ledger.checked = integer(now);
    // Keep the current month's settled costs and all outstanding liabilities.
    ledger.rentals = ledger.rentals.filter(
      (r) => r.closed === undefined || r.closed > month,
    );
    const request: Rental = {
      id: randomUUID(),
      demand,
      ...(host ? { host } : {}),
      start: now,
      expiry: now + limits.lifetimeMs,
      limits,
    };
    const wait = refusal(ledger, now, inventory, request);
    ledger.wait = wait;
    if (wait === 'cloud disabled') ledger.limits = disabledCloud;
    else if (
      !validate(limits, now) &&
      !ledger.rentals.some(
        (r) =>
          r.limits.currency !== limits.currency &&
          (r.closed === undefined || r.closed > month),
      )
    )
      ledger.limits = limits;
    if (!wait) {
      ledger.rentals.push(request);
      return { request };
    }
    return { wait };
  });
}

// An empty listing during an ambiguous create is insufficient. The adapter
// must also establish that the token can no longer produce a late resource.
export function reconcileCloud(
  root: string,
  id: string,
  now: number,
  inventory: Inventory,
  createSettled: boolean,
  failure?: string,
) {
  if (!existsSync(file(root))) throw new Error('Unknown cloud request');
  update(root, (ledger) => {
    const rental = ledger.rentals.find((r) => r.id === id);
    if (!rental) throw new Error('Unknown cloud request');
    if (rental.closed !== undefined) return;
    if (integer(now) < ledger.checked)
      throw new Error('Cloud clock moved backwards');
    ledger.checked = now;
    if (failure !== undefined) {
      rental.failure = cleanupReason(failure);
      if (ledger.limits.monthly) ledger.wait = 'cleanup unresolved';
    }
    if (
      failure === undefined &&
      rental.failure &&
      rental.host?.ready &&
      !rental.host.draining &&
      inventory.observedAt >= rental.start &&
      inventory.observedAt <= now &&
      now - inventory.observedAt <= 60000 &&
      inventory.requests.includes(id) &&
      createSettled
    ) {
      delete rental.failure;
      if (ledger.wait === 'cleanup unresolved')
        ledger.wait = blocker(
          ledger.rentals.filter((r) => r.closed === undefined),
          inventory,
          now,
        );
    }
    if (
      failure === undefined &&
      createSettled === true &&
      inventory.observedAt === now &&
      now > rental.start &&
      !inventory.requests.includes(id)
    ) {
      if (rental.host?.draining && !rental.host.ready)
        ledger.retryAfter = now + 15 * 60_000;
      rental.closed = now;
      const active = ledger.rentals.filter((r) => r.closed === undefined);
      ledger.wait = !ledger.limits.monthly
        ? 'cloud disabled'
        : blocker(active, inventory, now);
    }
  });
}

export function cloudStatus(root: string, now: Date): string[] {
  if (!existsSync(file(root))) return [];
  try {
    const ledger = snapshot(root);
    const at = Math.max(now.getTime(), ledger.checked);
    const month = monthStart(at);
    const lines: string[] = [];
    const money = (value: number) => (value / 1e6).toFixed(6);
    const end = commitmentEnd(ledger.rentals, at);
    for (
      let start = month;
      start === month || start < end;
      start = nextMonth(start)
    ) {
      const { accrued, reserved, remaining } = balance(ledger, start, at);
      if (start !== month && !reserved) continue;
      const currency =
        'currency' in ledger.limits ? ledger.limits.currency : '';
      lines.push(
        `Cloud ${new Date(start).toISOString().slice(0, 7)} UTC ${currency} estimated ${money(accrued)}, reserved ${money(reserved)}, remaining ${money(remaining)}`,
      );
      if (remaining < 0) lines.push('Cloud allowance exceeded');
    }
    for (const r of ledger.rentals) {
      if (r.closed !== undefined) continue;
      lines.push(
        `  ${r.id} expires ${new Date(r.expiry).toISOString()}${at >= r.expiry ? ' expired, cleanup pending' : ''}${r.failure ? ' cleanup: ' + cleanupReason(r.failure) : ''}`,
      );
    }
    if (ledger.retryAfter && at < ledger.retryAfter)
      lines.push(
        'Cloud bootstrap cooldown until ' +
          new Date(ledger.retryAfter).toISOString(),
      );
    if (ledger.wait && ledger.wait !== 'bootstrap cooldown')
      lines.push('Cloud waiting: ' + cleanupReason(ledger.wait));
    return lines;
  } catch {
    return ['Cloud ledger unreadable, check spending and cleanup'];
  }
}
