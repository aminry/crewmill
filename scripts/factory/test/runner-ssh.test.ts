import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  readlinkSync,
  existsSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, expect } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = 'a'.repeat(64);
const prefix = 'crewmill-runner install default ';
const install = prefix + sha + ' e30';

// Exercise exactly the file the operator copies, isolated from all real
// schedulers, SSH keys, pnpm stores and installations.
function gateway() {
  const home = testTempDir('gateway-');
  const bin = join(home, 'bin');
  const dir = join(home, '.local/share/crewmill-runner/default');
  const live = join(dir, 'release');
  mkdirSync(bin);
  mkdirSync(dir, { recursive: true });
  const tar = join(bin, 'tar');
  const client = `
 const fs=require('node:fs');
 const home=process.env.HOME;
 const op=process.argv[2];
 const path=require('node:path');
 const root=fs.realpathSync(path.resolve(process.argv[1],'../../..'));
 const saved=home+'/loaded';
 if(op==='repair-check'){
    if(process.env.EMERGENCY==='safe')process.exit(0);
    if(process.env.EMERGENCY==='busy')console.log('pid 734');
    else console.log('records');
    process.exit(69);
 }
 if(op==='check'){
   const data=JSON.parse(fs.readFileSync(0,'utf8'));
   console.log(JSON.stringify({received:data.project==='factory'&&data.token==='fixture',argv:!process.argv.includes('fixture')}));
 }
 if(op==='install'){
   if(process.env.BREAK==='kill' && process.ppid>1){
      fs.rmSync(saved,{force:true});
      process.kill(process.ppid,'SIGKILL');
      process.exit(1);
   }
   if(process.env.BREAK==='load' && process.argv[4]==='{"nice":6}') {
      fs.rmSync(saved,{force:true});
      process.exit(1);
   }
   fs.writeFileSync(saved,JSON.stringify({release:root,build:process.env.RUNNER_BUILD,limits:process.argv[4]}));
 }

 if(op==='install')fs.writeFileSync(home+'/installed','yes');
 if(op==='call'){
   const request=JSON.parse(fs.readFileSync(0,'utf8'));
   if(request.op==='hello'){
     const ready=home+'/ready';
     if(!fs.existsSync(ready)){fs.writeFileSync(ready,'1');process.exit(0);}
     const job=JSON.parse(fs.readFileSync(saved,'utf8'));
     if(process.env.BREAK==='cold' && job.limits==='{"nice":6}')process.exit(0);
     console.log(JSON.stringify({result:job}));
   } else {
     const idle=process.env.IDLE;
     if(idle==='down'||!fs.existsSync(saved))process.exit(1);
     if(idle!=='empty')console.log(idle);
   }
 }
 `;
  const create = join(bin, 'create.cjs');
  writeFileSync(
    create,
    `const fs=require('node:fs');const root=process.argv.at(-1)+'/scripts/factory';fs.mkdirSync(root,{recursive:true});fs.writeFileSync(root+'/crewmill-runner.ts',${JSON.stringify(client)});`,
  );
  writeFileSync(
    tar,
    '#!/bin/sh\nexec "' + process.execPath + '" "' + create + '" "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const clock = join(bin, 'clock.cjs');
  writeFileSync(
    clock,
    "if(process.argv[1]?.endsWith('runner-ssh.mjs')){let t=0;Date.now=()=>t+=50000;}",
  );
  const run = (
    command?: string,
    idle = '{"result":true}',
    extra: NodeJS.ProcessEnv = {},
    input = '',
  ) =>
    spawnSync(process.execPath, ['scripts/factory/runner-ssh.mjs', 'default'], {
      encoding: 'utf8',
      timeout: 12000,
      input,
      env: {
        HOME: home,
        PATH: bin + ':/usr/bin:/bin',
        SSH_ORIGINAL_COMMAND: command,
        IDLE: idle,
        ...extra,
      },
    });
  return { home, dir, live, run, clock, bin };
}

test('setup checks lsof on the forced command PATH', () => {
  const { bin, run } = gateway();
  const probe = () => JSON.parse(run('false').stdout) as { lsof: boolean };
  const tool = join(bin, 'lsof');
  writeFileSync(tool, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  expect(probe().lsof).toBe(false);
  writeFileSync(tool, '#!/bin/sh\ntest "$1" = "-v"\n');
  expect(probe().lsof).toBe(true);
});

test('the forced gateway rejects unknown input before extraction or command execution', () => {
  const { run, live } = gateway();
  for (const command of [
    undefined,
    'crewmill-runner repair default abc e30',
    'crewmill-runner repair other ' + sha + ' e30',
    'id',
    'crewmill-runner call other',
    'crewmill-runner call default ',
    'crewmill-runner call default extra',
    'crewmill-runner call default ',
    'crewmill-runner call default; true',
    'crewmill-runner check default claude;id',
    prefix + 'abc e30',
    prefix + sha + ' $()',
    prefix + sha + ' eA',
    install + ' unexpected',
  ]) {
    expect(run(command).status).toBe(2);
    expect(existsSync(live)).toBe(false);
  }
});

test('a live installer defers contenders, a kernel-released lock permits retry and stale stages are pruned only after success', () => {
  const { run, dir, live, home } = gateway();
  const db = new DatabaseSync(join(dir, 'installer.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    expect(run(install).status).toBe(75);
  } finally {
    db.close();
  }
  mkdirSync(join(dir, 'install.lock'));
  const unmanaged = join(dir, 'release-ABC123');
  mkdirSync(unmanaged);
  expect(run(install).status).toBe(0);
  const first = readlinkSync(live);
  expect(existsSync(join(home, 'ready'))).toBe(true);
  for (const state of ['{"result":false}', 'down', 'empty', '{']) {
    expect(run(install, state).status).toBe(state.includes('false') ? 75 : 69);
    expect(readlinkSync(live)).toBe(first);
  }
  expect(run(install).status).toBe(0);
  const second = readlinkSync(live);
  expect(second).not.toBe(first);
  expect(existsSync(first)).toBe(true);
  expect(run(install).status).toBe(0);
  expect(existsSync(second)).toBe(true);
  expect(existsSync(first)).toBe(false);
  expect(existsSync(unmanaged)).toBe(true);
  expect(
    readdirSync(dir).filter((name) => name.startsWith('release-')),
  ).toHaveLength(3);
});

test('refuses to replace a job when its previous runner gives no state', () => {
  const { dir, home, run, live } = gateway();
  const missing = join(dir, 'missing-runner');
  mkdirSync(missing);
  symlinkSync(missing, live);
  expect(run(install).status).toBe(69);
  expect(existsSync(join(home, 'installed'))).toBe(false);
  expect(readlinkSync(live)).toBe(missing);
});

const other =
  prefix + sha + ' ' + Buffer.from('{"nice":6}').toString('base64url');

test.each(['load', 'cold'])(
  'job failure %s restores the previous release and limits and a subsequent install succeeds',
  (fault) => {
    const { run, home, live, clock } = gateway();
    const job = () => JSON.parse(readFileSync(join(home, 'loaded'), 'utf8'));
    expect(run(install).status).toBe(0);
    const old = job();
    expect(old.limits).toBe('{}');
    expect(
      run(other, undefined, {
        BREAK: fault,
        NODE_OPTIONS: '--require=' + clock,
      }).status,
    ).toBe(fault === 'load' ? 70 : 71);
    expect(job()).toEqual(old);
    expect(realpathSync(live)).toBe(old.release);
    expect(run(other).status).toBe(0);
    expect(job().limits).toBe('{"nice":6}');
    expect(job().release).not.toBe(old.release);
  },
);

test('only explicit operator repair can recover an interrupted handoff, and only after positive proof of inactivity', () => {
  const { run, home, live } = gateway();
  expect(run(install).status).toBe(0);
  const before = readlinkSync(live);
  // An installer lost after bootout and before bootstrap leaves no job.
  expect(run(other, undefined, { BREAK: 'kill' }).signal).toBe('SIGKILL');
  expect(existsSync(join(home, 'loaded'))).toBe(false);
  const repair = other.replace(' install ', ' repair ');
  expect(run(other, undefined, { EMERGENCY: 'safe' }).status).toBe(69);
  const busy = run(repair, undefined, { EMERGENCY: 'busy' });
  expect(busy.status).toBe(69);
  expect(busy.stdout.trim()).toBe('pid 734');
  expect(run(repair, undefined, { EMERGENCY: 'unknown' }).status).toBe(69);
  expect(readlinkSync(live)).toBe(before);
  expect(existsSync(join(home, 'loaded'))).toBe(false);
  expect(run(repair, undefined, { EMERGENCY: 'safe' }).status).toBe(0);
  expect(readlinkSync(live)).not.toBe(before);
});

test('the forced SSH entry passes the doctor credential over stdin to the checked release', () => {
  const { run } = gateway();
  expect(run(install).status).toBe(0);
  const response = run(
    'crewmill-runner check default codex',
    undefined,
    {},
    JSON.stringify({ project: 'factory', token: 'fixture' }),
  );
  expect(response.status).toBe(0);
  expect(JSON.parse(response.stdout)).toEqual({ received: true, argv: true });
});
