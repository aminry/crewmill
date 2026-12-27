import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  mkdirSync,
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
 if(op==='install')fs.writeFileSync(home+'/installed','yes');
 if(op==='call'){
   const request=JSON.parse(fs.readFileSync(0,'utf8'));
   if(request.op==='hello'){
     const ready=home+'/ready';
     if(!fs.existsSync(ready)){fs.writeFileSync(ready,'1');process.exit(0);}
     console.log(JSON.stringify({result:{build:'${sha}'}}));
   } else {
     const idle=process.env.IDLE;
     if(idle==='down')process.exit(1);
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
  const run = (command?: string, idle = '{"result":true}') =>
    spawnSync(process.execPath, ['scripts/factory/runner-ssh.mjs', 'default'], {
      encoding: 'utf8',
      timeout: 8000,
      input: '',
      env: {
        HOME: home,
        PATH: bin + ':/usr/bin:/bin',
        SSH_ORIGINAL_COMMAND: command,
        IDLE: idle,
      },
    });
  return { home, dir, live, run };
}

test('the forced gateway rejects unknown input before extraction or command execution', () => {
  const { run, live } = gateway();
  for (const command of [
    undefined,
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
    expect(run(install, state).status).toBe(75);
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
  expect(run(install).status).toBe(75);
  expect(existsSync(join(home, 'installed'))).toBe(false);
  expect(readlinkSync(live)).toBe(missing);
});
