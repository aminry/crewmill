// scripts/testing/stand-in.ts: the fake commands tests run.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { expect, test, vi } from 'vitest';
import { makeStandInShim, standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const run = (command: string, ...args: string[]) =>
  spawnSync(command, args, { encoding: 'utf8' });

test('runs the script with the interpreter it names, its arguments and its status', () => {
  const bin = testTempDir('stand-in-');
  const sh = join(bin, 'sh-tool');
  standIn(sh, '#!/bin/sh\nprintf \'%s\\n\' "$0" "$@"\nexit 3\n');
  const fromSh = run(sh, 'two words', '--flag');
  expect([fromSh.status, fromSh.stdout]).toEqual([
    3,
    `${sh}.body\ntwo words\n--flag\n`,
  ]);

  const bash = join(bin, 'bash-tool');
  standIn(bash, '#!/usr/bin/env bash\necho "${BASH_VERSION:+bash}"\n');
  expect(run(bash).stdout).toBe('bash\n');

  const node = join(bin, 'node-tool');
  standIn(
    node,
    `#!${process.execPath}\nrequire('node:fs').writeSync(1, process.argv.slice(2).join());\n`,
  );
  expect(run(node, 'a', 'b').stdout).toBe('a,b');
});

test('every command is a link to one file, so only that file is new to the system', () => {
  const first = join(testTempDir('stand-in-'), 'gh');
  const second = join(testTempDir('stand-in-'), 'paseo');
  standIn(first, '#!/bin/sh\necho first\n');
  standIn(second, '#!/bin/sh\necho second\n');
  expect(realpathSync(first)).toBe(realpathSync(second));
  expect([run(first).stdout, run(second).stdout]).toEqual([
    'first\n',
    'second\n',
  ]);

  standIn(first, '#!/bin/sh\necho replaced\n');
  expect([run(first).stdout, run(second).stdout]).toEqual([
    'replaced\n',
    'second\n',
  ]);
});

test('writing over a command fails instead of changing every command', () => {
  const command = join(testTempDir('stand-in-'), 'gh');
  standIn(command, '#!/bin/sh\necho kept\n');
  const shim = readFileSync(command, 'utf8');
  expect(() => writeFileSync(command, '#!/bin/sh\necho over\n')).toThrow(
    /EACCES/,
  );
  expect(readFileSync(command, 'utf8')).toBe(shim);
  expect(run(command).stdout).toBe('kept\n');
});

test('takes the interpreter line as words, never as a file pattern', () => {
  const command = join(testTempDir('stand-in-'), 'tool');
  // `env` prints the arguments it is given when it is told to run `echo`.
  standIn(command, '#!/usr/bin/env echo *\n');
  expect(run(command, 'last').stdout).toBe(`* ${command}.body last\n`);
});

test('refuses a run whose global setup made no shim', () => {
  const command = join(testTempDir('stand-in-'), 'gh');
  vi.stubEnv('TEST_STAND_IN_SHIM', '');
  try {
    expect(() => standIn(command, '#!/bin/sh\n')).toThrow('temp-run.ts');
  } finally {
    vi.unstubAllEnvs();
  }
  expect(existsSync(command)).toBe(false);
});

test('refuses a script with no interpreter line', () => {
  const command = join(testTempDir('stand-in-'), 'gh');
  expect(() => standIn(command, 'echo hello\n')).toThrow('needs a #! line');
});

test('the run teardown gives the shim variable back its value from before', () => {
  const own = process.env.TEST_STAND_IN_SHIM;
  const folder = testTempDir('stand-in-');
  const restore = makeStandInShim(folder);
  try {
    expect(process.env.TEST_STAND_IN_SHIM).toBe(join(folder, 'stand-in'));
  } finally {
    restore();
  }
  expect(process.env.TEST_STAND_IN_SHIM).toBe(own);

  vi.stubEnv('TEST_STAND_IN_SHIM', undefined);
  try {
    makeStandInShim(testTempDir('stand-in-'))();
    expect('TEST_STAND_IN_SHIM' in process.env).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(process.env.TEST_STAND_IN_SHIM).toBe(own);
});
