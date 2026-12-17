import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { FACTORY_PATHS } from '../../project.ts';
import { canRead } from '../src/access.ts';
import { loadConfig } from '../src/config.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';

const config = {
  ownerLogin: 'Owner@Example.com',
  tailnetHost: 'mac.example.ts.net',
  localPort: 8790,
};

describe('the local port', () => {
  test('reads for this Mac', () => {
    for (const host of ['127.0.0.1:8790', 'localhost:8790', '[::1]:8790'])
      expect(canRead('local', { host }, config)).toEqual({ ok: true });
  });

  test('refuses another Host, as DNS rebinding would send', () => {
    for (const host of [
      'evil.example:8790',
      '127.0.0.1:9999',
      'mac.example.ts.net',
      '',
    ])
      expect(canRead('local', { host }, config)).toMatchObject({
        ok: false,
        status: 421,
      });
  });
});

describe('the tailnet port', () => {
  const serve = {
    host: 'mac.example.ts.net',
    'tailscale-user-login': 'owner@example.com',
  };

  test('reads for the owner’s login through Serve', () => {
    expect(canRead('tailnet', serve, config)).toEqual({ ok: true });
  });

  test('refuses anyone else on the tailnet, or no login at all', () => {
    expect(
      canRead(
        'tailnet',
        { ...serve, 'tailscale-user-login': 'guest@example.com' },
        config,
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(canRead('tailnet', { host: serve.host }, config)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  test('refuses a Host other than the Mac’s tailnet name', () => {
    expect(
      canRead('tailnet', { ...serve, host: '127.0.0.1:8791' }, config),
    ).toMatchObject({ ok: false, status: 421 });
    expect(
      canRead('tailnet', { ...serve, host: 'other.example.ts.net' }, config),
    ).toMatchObject({ ok: false, status: 421 });
  });

  test('without a configured tailnet name, takes only *.ts.net', () => {
    const loose = { ...config, tailnetHost: undefined };
    expect(
      canRead('tailnet', { ...serve, host: 'mac.example.ts.net:443' }, loose),
    ).toEqual({ ok: true });
    expect(
      canRead('tailnet', { ...serve, host: 'evil.example' }, loose),
    ).toMatchObject({ ok: false });
  });

  test('refuses everything when no owner is configured', () => {
    expect(
      canRead('tailnet', serve, { ...config, ownerLogin: undefined }),
    ).toMatchObject({ ok: false, status: 403 });
  });
});

describe('the config', () => {
  function withFile(
    text: string | null,
    run: (env: NodeJS.ProcessEnv) => void,
  ) {
    const dir = testTempDir('dash-config-');
    try {
      const path = join(dir, 'dashboard.json');
      if (text !== null) writeFileSync(path, text);
      run({ FACTORY_DASHBOARD_CONFIG: path });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('defaults to the configured factory data paths and refuses tailnet reads', () =>
    withFile(null, (env) => {
      const loaded = loadConfig(env, '/fixture/alex');
      expect(loaded.statePath).toBe(
        join('/fixture/alex', FACTORY_PATHS.home, 'state.json'),
      );
      expect(loaded.logPath).toBe(
        join('/fixture/alex', FACTORY_PATHS.home, 'events.jsonl'),
      );
      expect(loaded.ownerLogin).toBeUndefined();
      expect([loaded.port, loaded.tailnetPort, loaded.timeZone]).toEqual([
        8796,
        8791,
        'America/Los_Angeles',
      ]);
    }));

  test('reads the owner’s settings', () =>
    withFile(
      '{"owner_login":" owner@example.com ","tailnet_host":"mac.example.ts.net","port":9000,"tailnet_port":9001,"time_zone":"Europe/London"}',
      (env) => {
        expect(loadConfig(env)).toMatchObject({
          ownerLogin: 'owner@example.com',
          tailnetHost: 'mac.example.ts.net',
          port: 9000,
          tailnetPort: 9001,
          timeZone: 'Europe/London',
        });
      },
    ));

  test('fails loudly on a bad file', () => {
    withFile('{', (env) =>
      expect(() => loadConfig(env)).toThrow(/can’t be read/),
    );
    withFile('[]', (env) =>
      expect(() => loadConfig(env)).toThrow(/JSON object/),
    );
    withFile('{"port":"x"}', (env) =>
      expect(() => loadConfig(env)).toThrow(/port/),
    );
    withFile('{"port":9000,"tailnet_port":9000}', (env) =>
      expect(() => loadConfig(env)).toThrow(/differ/),
    );
    withFile('{"time_zone":"Mars/Base"}', (env) =>
      expect(() => loadConfig(env)).toThrow(/time zone/),
    );
  });
});
