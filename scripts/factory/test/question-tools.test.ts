import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { paseoRunArgs } from '../runtime/paseo.ts';
import {
  installQuestionWrappers,
  questionWrapper,
  wrapperWarnings,
} from '../setup/question-tools.ts';

for (const cli of ['claude', 'codex'] as const) {
  test.each(['builder', 'g5', 'lead', undefined])(
    '%s through Paseo: ' + cli,
    (role) => {
      const home = testTempDir('questions-');
      const wrapper = join(home, 'crewmill-' + cli);
      writeFileSync(wrapper, questionWrapper(cli), { mode: 0o755 });
      writeFileSync(
        join(home, cli),
        '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 17\n',
        { mode: 0o755 },
      );
      const args = role
        ? paseoRunArgs({
            role,
            entry: { provider: cli },
            workspace: 'wks_0a1b2c',
            prompt: 'go',
            interactive: role === 'lead',
            env: { FACTORY_AGENT_ROLE: role },
          })
        : [];
      const env: NodeJS.ProcessEnv = { PATH: home, HOME: home };
      args.forEach((arg, index) => {
        if (args[index - 1] === '--env') {
          const [key, value] = arg.split('=');
          env[key!] = value;
        }
      });
      for (const turn of [['--version'], ['--resume', 'a b', '*']]) {
        const result = spawnSync(wrapper, turn, { env, encoding: 'utf8' });
        expect(result.status).toBe(17);
        const flags =
          cli === 'claude'
            ? ['--disallowed-tools', 'AskUserQuestion']
            : ['-c', 'tools.experimental_request_user_input.enabled=false'];
        const expected =
          role === 'builder' || role === 'g5' ? [...flags, ...turn] : turn;
        expect(result.stdout.trimEnd().split('\n')).toEqual(expected);
      }
    },
  );
}

test('doctor checks the selected provider command, executable and wrapper revision', () => {
  const home = testTempDir('question-doctor-');
  const file = join(home, 'crewmill-codex');
  const check = () => wrapperWarnings(home, ['codex']);
  expect(check().join()).toContain('missing');
  const configure = (path: string) =>
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        agents: {
          providers: { codex: { command: { mode: 'replace', argv: [path] } } },
        },
      }),
    );
  configure(file);
  writeFileSync(file, questionWrapper('codex'), { mode: 0o755 });
  expect(check()).toEqual([]);
  chmodSync(file, 0o600);
  expect(check().join()).toContain('outdated');
  chmodSync(file, 0o755);
  writeFileSync(file, 'old wrapper');
  expect(check().join()).toContain('outdated');
  configure('another');
  expect(check().join()).toContain('bypassed');
});

test('only confirmed changes are applied and custom commands and other settings survive', async () => {
  const home = testTempDir('questions-setup-');
  const path = join(home, 'config.json');
  const custom = { mode: 'replace', argv: ['custom'] };
  const current = {
    agents: {
      providers: { claude: { command: custom }, codex: { env: { A: 'one' } } },
    },
  };
  const original = JSON.stringify(current);
  writeFileSync(path, original);
  await installQuestionWrappers(home, async () => false);
  expect(readFileSync(path, 'utf8')).toBe(original);
  expect(existsSync(join(home, 'crewmill-codex'))).toBe(false);
  await installQuestionWrappers(home, async (preview) => {
    expect(preview).toContain('agents.providers.codex.command');
    expect(preview).toContain(
      'tools.experimental_request_user_input.enabled=false',
    );
    return true;
  });
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject(current);
  expect(wrapperWarnings(home, ['codex'])).toEqual([]);
  expect(existsSync(join(home, 'crewmill-claude'))).toBe(false);
});
