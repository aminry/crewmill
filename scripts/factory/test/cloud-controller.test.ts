import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { expirePool } from '../cloud-controller.ts';
import { cloudRentals } from '../cloud-ledger.ts';
import { scriptedCloud as setup } from './scripted-cloud.ts';
const minute = 60_000;
it('serializes the last machine across projects and recovers a lost reply by token', () => {
  const t = setup();
  const create = t.pool.create;
  t.pool.create = (req) => {
    create(req);
    throw new Error('lost');
  };
  const id = t.restart().request('a', 'builder')!;
  expect(id).toBeTruthy();
  expect(t.restart().request('b', 'builder')).toBeUndefined();
  expect(t.resources).toHaveLength(3);
  t.tick();
  expect([...t.hosts]).toEqual([id]);
  expect(t.status()).toContain(id);
  t.pool.occupied = () => true;
  t.tick(11 * minute);
  expect(t.resources).toHaveLength(3);
  t.pool.occupied = () => false;
  t.tick();
  t.tick(10 * minute - 1);
  expect(t.hosts.size).toBe(1);
  t.tick();
  expect(t.resources).toEqual([]);
  expect(t.hosts.size).toBe(0);
  expect(cloudRentals(t.root)).toEqual([]);
});

it('reports the failed probe and resumes disk cleanup after a restart', () => {
  const t = setup();
  const probe = t.pool.probe;
  t.pool.probe = (...args) => ({ ...probe(...args), verifiedImage: false });
  t.restart().request('a', 'builder');
  const remove = t.pool.remove;
  t.pool.remove = () => {
    t.resources.shift();
    throw new Error('disconnected');
  };
  t.tick();
  expect(t.status()).toContain('verifiedImage');
  expect(t.hosts.size).toBe(0);
  expect(t.resources).toHaveLength(2);
  expect(cloudRentals(t.root)).toHaveLength(1);
  t.pool.remove = remove;
  t.tick();
  expect(t.resources).toEqual([]);
  expect(cloudRentals(t.root)).toEqual([]);
});

it('expires independently during an installation outage and settles only on restart', () => {
  const t = setup();
  const id = t.restart().request('a', 'builder')!;
  const deadline = t.now() + t.pool.limits.lifetimeMs;
  expirePool(t.pool.tag, t.pool, deadline - 1);
  expect(t.resources).toHaveLength(3);
  expirePool(t.pool.tag, t.pool, deadline);
  expect(t.resources).toEqual([]);
  expect(cloudRentals(t.root)[0]?.id).toBe(id);
  t.tick(31 * minute);
  expect(cloudRentals(t.root)).toEqual([]);
});

it('holds a missing create through empty inventories until final absence', () => {
  const t = setup();
  t.pool.create = () => {
    throw new Error('timeout');
  };
  const id = t.restart().request('a', 'builder')!;
  t.tick(6 * minute);
  expect(t.status()).toContain('unresolved');
  expect(t.restart().request('b', 'builder')).toBeUndefined();
  t.settled.push(id);
  t.tick();
  expect(cloudRentals(t.root)).toEqual([]);
});

it('rejects an identity mismatch and disables admission at zero allowance', () => {
  const t = setup();
  const probe = t.pool.probe;
  t.pool.probe = (...args) => ({ ...probe(...args), key: 'other' });
  t.restart().request('a', 'builder');
  t.tick();
  expect(t.messages.join(' ')).toContain('key mismatch');
  expect(t.resources).toEqual([]);
  t.pool.limits.monthly = 0;
  expect(t.restart().request('b', 'builder')).toBeUndefined();
  expect(t.resources).toEqual([]);
});

it('warns before expiry and fences a disconnected occupied host at its deadline', () => {
  const t = setup();
  const id = t.restart().request('a', 'builder')!;
  t.tick();
  expect(t.hosts.has(id)).toBe(true);
  const warnings: string[] = [];
  t.pool.occupied = () => true;
  t.pool.handover = (token) => warnings.push(token);
  t.tick(25 * minute);
  expect(warnings).toEqual([id]);
  expect(t.resources).toHaveLength(3);
  t.tick(5 * minute);
  expect(t.hosts.size).toBe(0);
  expect(t.resources).toEqual([]);
  expect(cloudRentals(t.root)).toEqual([]);
});

it('keeps an occupied host across a failed inventory and refuses to delete foreign disks', () => {
  const t = setup();
  t.restart().request('a', 'builder');
  t.tick();
  t.pool.occupied = () => true;
  const list = t.pool.list;
  t.pool.list = () => {
    throw new Error('unreachable');
  };
  t.tick();
  t.pool.list = list;
  t.tick();
  expect(t.hosts.size).toBe(1);
  t.resources[1]!.pool = 'foreign';
  t.tick(31 * minute);
  expect(t.status()).toContain('ownership');
  expect(t.resources).toHaveLength(3);
  expect(cloudRentals(t.root)).toHaveLength(1);
});

it('waits for independent expiry coverage and charges nothing at zero capacity', () => {
  const t = setup();
  const list = t.pool.list;
  t.pool.list = () => ({ ...list(), protectedUntil: 0 });
  expect(t.restart().request('a', 'builder')).toBeUndefined();
  t.pool.list = list;
  t.pool.limits.machines = 0;
  expect(t.restart().request('a', 'builder')).toBeUndefined();
  expect(t.resources).toEqual([]);
  expect(cloudRentals(t.root)).toEqual([]);
});

it('permits one create across two controller processes sharing the last reservation', async () => {
  const t = setup();
  const launch = async (demand: string) => {
    const script = `import {cloudController} from './scripts/factory/cloud-controller.ts';
      const [root,limits,now,demand]=JSON.parse(process.argv[1]);
      const pool={
        tag:'scratch',limits,supports:()=>true,
        list:()=>({observedAt:now,protectedUntil:now+100*60000,resources:[],settled:[]}),
        create:({token})=>console.log(token),
      };
      cloudController(root,pool,()=>now,()=>{}).request(demand,'builder');`;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
      JSON.stringify([t.root, t.pool.limits, t.now(), demand]),
    ]);
    return stdout.trim();
  };
  const replies = await Promise.all([launch('one'), launch('two')]);
  expect(replies.filter(Boolean)).toHaveLength(1);
  expect(cloudRentals(t.root).map((r) => r.id)).toEqual(
    replies.filter(Boolean),
  );
});
