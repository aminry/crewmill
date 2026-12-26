// agents/install.sh: the standalone runtime's supervisor as a launchd agent
// that runs all the time from the app release, with stand-ins for launchd.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { install, stub } from './product-pin-fixture.ts';

vi.setConfig({ testTimeout: 120_000 });

test('agents/install.sh on loads a kept-alive supervisor from the app, and off removes it', () => {
  const { env, factory, root, bin } = install();
  const home = env.FACTORY_HOME;
  const log = join(root, 'launchctl.log');
  stub(bin, 'launchctl', `echo "$*" >> '${log}'\ntest "$1" != print`);
  stub(bin, 'claude', 'exit 0');
  const product = join(root, 'product-source');
  const supervisor = join(
    home,
    'app/scripts/factory/runtime/standalone/supervisor-main.ts',
  );
  const bash = (...args: string[]) =>
    spawnSync(
      'bash',
      [join(factory, 'scripts/factory/agents/install.sh'), ...args],
      {
        env: { ...env, FACTORY_PRODUCT_DIR: product },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  const domain = `gui/${process.getuid!()}`;
  const label = 'io.github.crewmill.agents';
  const plist = join(env.HOME, 'Library/LaunchAgents', `${label}.plist`);

  const missing = bash('on');
  expect(missing.status).toBe(1);
  expect(missing.stderr).toMatch(
    /no supervisor in .*run scripts\/factory\/install.sh first/,
  );
  expect(bash('sideways').status).toBe(2);

  mkdirSync(join(supervisor, '..'), { recursive: true });
  writeFileSync(supervisor, '');
  // Every session runs the installation's own commands, so they must be there.
  const commands = join(env.HOME, '.local/bin');
  const noCommands = bash('on');
  expect(noCommands.status).toBe(1);
  expect(noCommands.stderr).toContain(
    `no ${commands}/crewmill-task; run scripts/factory/install.sh first`,
  );
  mkdirSync(commands, { recursive: true });
  stub(commands, 'crewmill-task', 'exit 0');
  const on = bash('on');
  expect([on.status, on.stderr]).toEqual([0, '']);
  expect(on.stdout).toContain(`the standalone supervisor is on: ${label}`);
  const text = readFileSync(plist, 'utf8');
  expect(text).toContain(`<string>${supervisor}</string>`);
  expect(text).toContain('<key>KeepAlive</key><true/>');
  expect(text).toContain(`<key>FACTORY_HOME</key><string>${home}</string>`);
  // Every launchd agent names the product checkout beside the app, as the
  // project contract suites check.
  expect(text).toContain(
    `<key>FACTORY_PRODUCT_DIR</key><string>${home}/product</string>`,
  );
  expect(text).toContain(
    `<key>StandardOutPath</key><string>${home}/agents.log</string>`,
  );
  // launchd's bare PATH gets the folder claude was found in, after the
  // installation's own commands.
  expect(text).toMatch(
    new RegExp(`<key>PATH</key><string>${commands}:[^<]*${bin}`),
  );

  const off = bash('--uninstall');
  expect(off.status).toBe(0);
  expect(existsSync(plist)).toBe(false);
  // Nothing is unloaded while the supervisor or the commands are missing; off
  // checks it is unloaded.
  expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toEqual([
    `bootout ${domain}/${label}`,
    `bootstrap ${domain} ${plist}`,
    `bootout ${domain}/${label}`,
    `print ${domain}/${label}`,
  ]);
});
