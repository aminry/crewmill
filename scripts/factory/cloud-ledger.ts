import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
}

interface Ledger {
  limits: CloudLimits | typeof disabledCloud;
  rentals: Rental[];
  wait?: string;
  checked: number;
}

function file(root: string) {
  return join(root, 'cloud-ledger.sqlite');
}

// BEGIN IMMEDIATE covers the read, admission decision and durable reservation.
// Never hold this transaction over a provider call.
function update<T>(root: string, change: (ledger: Ledger) => T): T {
  const db = new DatabaseSync(file(root));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
 BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL) STRICT;`);
    const ledger = read(db) ?? {
      limits: disabledCloud,
      rentals: [],
      checked: 0,
    };
    const result = change(ledger);
    db.prepare('INSERT OR REPLACE INTO ledger VALUES(1,?)').run(
      JSON.stringify(ledger),
    );
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function read(db: DatabaseSync): Ledger | undefined {
  const row = db.prepare('SELECT data FROM ledger WHERE id=1').get();
  if (!row) return undefined;
  const ledger: Ledger = JSON.parse(String(row.data));
  if (!Array.isArray(ledger.rentals)) throw new Error('Invalid cloud ledger');
  integer(ledger.checked);
  integer(ledger.limits.monthly);
  for (const rental of ledger.rentals) {
    if (
      validate(rental.limits, rental.start) ||
      rental.expiry !== rental.start + rental.limits.lifetimeMs ||
      rental.start > ledger.checked ||
      (rental.closed !== undefined &&
        (integer(rental.closed) <= rental.start ||
          rental.closed > ledger.checked))
    )
      throw new Error('Invalid cloud rental');
  }
  return ledger;
}

export function cloudRentals(root: string) {
  if (!existsSync(file(root))) return [];
  const db = new DatabaseSync(file(root), { readOnly: true });
  try {
    return read(db)?.rentals.filter((r) => r.closed === undefined) ?? [];
  } finally {
    db.close();
  }
}

function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid cloud amount or timestamp');
  return value;
}

function validate(limits: CloudLimits, now: number) {
  const { currency, monthly, machines, lifetimeMs, cleanupMs, rates } = limits;
  if (!monthly || !machines) return 'cloud disabled';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || !rates)
    return 'missing currency or prices';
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

function refusal(
  ledger: Ledger,
  now: number,
  inventory: Inventory,
  request: Rental,
) {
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
  if (inventory.requests.some((id) => !active.some((r) => r.id === id)))
    return 'untracked cloud resources';
  if (active.some((r) => r.failure || now >= r.expiry + r.limits.cleanupMs))
    return 'cleanup unresolved';
  if (active.some((r) => now >= r.expiry))
    return 'expired machine pending cleanup';
  if (active.some((r) => r.demand === request.demand))
    return 'allocation pending';
  if (active.length >= limits.machines) return 'machine limit';
  for (
    let month = monthStart(now);
    month < request.expiry + limits.cleanupMs;
    month = nextMonth(month)
  ) {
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
) {
  return update(root, (ledger) => {
    if (now < ledger.checked) throw new Error('Cloud clock moved backwards');
    ledger.checked = integer(now);
    // Keep the current month's settled costs and all outstanding liabilities.
    ledger.rentals = ledger.rentals.filter(
      (r) => r.closed === undefined || r.closed > monthStart(now),
    );
    const request: Rental = {
      id: randomUUID(),
      demand,
      start: now,
      expiry: now + limits.lifetimeMs,
      limits,
    };
    const wait = refusal(ledger, now, inventory, request);
    ledger.wait = wait;
    if (
      !validate(limits, now) &&
      !ledger.rentals.some(
        (r) =>
          r.limits.currency !== limits.currency &&
          (r.closed === undefined || r.closed > monthStart(now)),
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
  update(root, (ledger) => {
    const rental = ledger.rentals.find((r) => r.id === id);
    if (!rental) throw new Error('Unknown cloud request');
    if (rental.closed !== undefined) return;
    if (integer(now) < ledger.checked)
      throw new Error('Cloud clock moved backwards');
    ledger.checked = now;
    rental.failure = failure ?? rental.failure;
    if (
      createSettled &&
      inventory.observedAt === now &&
      now > rental.start &&
      !inventory.requests.includes(id)
    ) {
      rental.closed = now;
      ledger.wait = undefined;
    }
  });
}

export function cloudStatus(root: string, now: Date): string[] {
  if (!existsSync(file(root))) return [];
  try {
    const db = new DatabaseSync(file(root), { readOnly: true });
    try {
      const ledger = read(db);
      if (!ledger) throw new Error('Missing ledger');
      const at = Math.max(now.getTime(), ledger.checked);
      const month = monthStart(at);
      const lines: string[] = [];
      const money = (value: number) => (value / 1e6).toFixed(6);
      for (
        let start = month;
        start <= month + 31 * 86400000;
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
          `  ${r.id} expires ${new Date(r.expiry).toISOString()}${at >= r.expiry ? ' expired, cleanup pending' : ''}${r.failure ? ' cleanup: ' + r.failure : ''}`,
        );
      }
      if (ledger.wait) lines.push('Cloud waiting: ' + ledger.wait);
      return lines;
    } finally {
      db.close();
    }
  } catch {
    return ['Cloud ledger unreadable, check spending and cleanup'];
  }
}
