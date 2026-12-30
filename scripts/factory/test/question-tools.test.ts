import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  existsSync,
  chmodSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import setup from '../commands/setup.ts';
import { resolvePaseoHome } from '../setup/user-mcp-servers.ts';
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
      mkdirSync(join(home, 'crewmill-questions'));
      const wrapper = join(home, 'crewmill-questions', cli);
      writeFileSync(wrapper, questionWrapper(cli), { mode: 0o755 });
      writeFileSync(
        join(home, cli),
        '#!/bin/sh\n[ "$SIGN_IN_SENTINEL" = same ] && [ "$HOME" = "$CLAUDE_CONFIG_DIR" ] && [ "$HOME" = "$CODEX_HOME" ] || exit 23\n[ -z "${CREWMILL_UNATTENDED+x}" ] || exit 22\nprintf "%s\\n" "$@"\nexit 17\n',
        { mode: 0o755 },
      );
      const plain = spawnSync(join(home, cli), ['--version'], {
        env: {
          PATH: home,
          HOME: home,
          CODEX_HOME: home,
          CLAUDE_CONFIG_DIR: home,
          SIGN_IN_SENTINEL: 'same',
        },
        encoding: 'utf8',
      });
      expect(plain.status).toBe(17);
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
      const env: NodeJS.ProcessEnv = {
        PATH: join(home, 'crewmill-questions') + ':' + home,
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: home,
        SIGN_IN_SENTINEL: 'same',
      };
      args.forEach((arg, index) => {
        if (args[index - 1] === '--env') {
          const [key, value] = arg.split('=');
          env[key!] = value;
        }
      });
      for (const turn of [['--version'], ['--resume', 'a b', '*']]) {
        const result = spawnSync(wrapper, turn, {
          env,
          timeout: 3000,
          encoding: 'utf8',
        });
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

test.each(['claude', 'codex'] as const)(
  'the %s wrapper skips relative and empty PATH entries in a checkout',
  (cli) => {
    const home = testTempDir('question-path-');
    const tools = join(home, 'crewmill-questions');
    const checkout = join(home, 'repo');
    mkdirSync(tools);
    mkdirSync(checkout);
    const wrapper = join(tools, cli);
    writeFileSync(wrapper, questionWrapper(cli), { mode: 0o755 });
    writeFileSync(join(checkout, cli), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    writeFileSync(join(home, cli), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
    for (const path of [
      undefined,
      '',
      ':',
      '.',
      ':.::../repo:',
      tools + ':.:',
    ]) {
      const run = (env: NodeJS.ProcessEnv) =>
        spawnSync(wrapper, [], { cwd: checkout, env, timeout: 3000 }).status;
      expect(run(path === undefined ? {} : { PATH: path })).toBe(127);
      expect(run({ PATH: (path ?? '') + ':' + home })).toBe(17);
    }
  },
);
test('doctor checks the selected provider command, executable and wrapper revision', () => {
  const home = testTempDir('question-doctor-');
  mkdirSync(join(home, 'crewmill-questions'));
  const file = join(home, 'crewmill-questions', 'codex');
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
  expect(existsSync(join(home, 'crewmill-questions', 'codex'))).toBe(false);
  await installQuestionWrappers(home, async (preview) => {
    expect(preview).toContain('agents.providers.codex.command');
    expect(preview).toContain(
      'tools.experimental_request_user_input.enabled=false',
    );
    return true;
  });
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject(current);
  expect(wrapperWarnings(home, ['codex'])).toEqual([]);
  expect(existsSync(join(home, 'crewmill-questions', 'claude'))).toBe(false);
});

test.each([
  'no terminal',
  'PASEO_AGENT_ID',
  'CREWMILL_SESSION_ID',
  'FACTORY_AGENT_ROLE',
])('setup refuses %s before touching settings', async (reason) => {
  const home = testTempDir('question-refusal-');
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const message = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.stubEnv('PASEO_HOME', home);
    for (const key of [
      'PASEO_AGENT_ID',
      'CREWMILL_SESSION_ID',
      'FACTORY_AGENT_ROLE',
    ])
      vi.stubEnv(key, key === reason ? 'seat' : undefined);
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: reason !== 'no terminal',
    });
    expect(await setup.run(['--paseo-questions'])).toBe(2);
    expect(message).toHaveBeenCalledWith(
      expect.stringContaining('owner terminal'),
    );
    expect(readdirSync(home)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    message.mockRestore();
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

test.each(['claude', 'codex'] as const)(
  'the %s wrapper requires both markers and always exempts lead',
  (cli) => {
    const home = testTempDir('question-guards-');
    const wrapper = join(home, 'wrapper');
    writeFileSync(wrapper, questionWrapper(cli), { mode: 0o755 });
    writeFileSync(join(home, cli), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    for (const markers of [
      { CREWMILL_UNATTENDED: '1' },
      { FACTORY_AGENT_ROLE: 'builder' },
      { CREWMILL_UNATTENDED: '1', FACTORY_AGENT_ROLE: 'lead' },
    ]) {
      const call = spawnSync(wrapper, ['--manual'], {
        env: { PATH: home, ...markers },
        encoding: 'utf8',
      });
      expect(call.status).toBe(0);
      expect(call.stdout).toBe('--manual\n');
    }
  },
);

test('the marker follows a provider alias but leaves owner onboarding alone', () => {
  const spec = {
    role: 'g5',
    entry: { provider: 'review-account' },
    workspace: 'wks_0a1b2c',
    prompt: 'go',
  };
  expect(
    paseoRunArgs({ ...spec, env: { FACTORY_AGENT_ROLE: 'g5' } }),
  ).toContain('CREWMILL_UNATTENDED=1');
  expect(paseoRunArgs({ ...spec, role: 'onboarding' })).not.toContain(
    'CREWMILL_UNATTENDED=1',
  );
});

test('doctor and setup prefer the reported home and discard empty and checkout-relative overrides', () => {
  expect(resolvePaseoHome('/reported', { PASEO_HOME: '/env' }, '/user')).toBe(
    '/reported',
  );
  expect(resolvePaseoHome(null, { PASEO_HOME: '/env' }, '/user')).toBe('/env');
  for (const value of ['', 'checkout', '../other'])
    expect(resolvePaseoHome(null, { PASEO_HOME: value }, '/user')).toBe(
      '/user/.paseo',
    );
});

test('setup refuses a relative home before probing files or prompting', async () => {
  const confirm = vi.fn(async () => true);
  await expect(installQuestionWrappers('relative', confirm)).rejects.toThrow(
    /absolute/,
  );
  expect(confirm).not.toHaveBeenCalled();
});

test.each(['{', '[]', '{"agents":false}', '{"agents":{"providers":[]}}'])(
  'invalid settings %s leave no new files',
  async (text) => {
    const home = testTempDir('question-bad-');
    const file = join(home, 'config.json');
    writeFileSync(file, text);
    const confirm = vi.fn(async () => true);
    await expect(installQuestionWrappers(home, confirm)).rejects.toThrow(
      /Paseo/,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(readdirSync(home)).toEqual(['config.json']);
  },
);

test.each(['abort', 'edit'])(
  'a second prompt %s leaves the first wrapper untouched',
  async (event) => {
    const home = testTempDir('question-prompt-');
    mkdirSync(join(home, 'crewmill-questions'));
    const path = join(home, 'config.json');
    const wrapper = join(home, 'crewmill-questions', 'claude');
    writeFileSync(path, '{}');
    writeFileSync(wrapper, 'prior');
    const confirm = async (preview: string) => {
      if (preview.includes('providers.codex')) {
        expect(readFileSync(wrapper, 'utf8')).toBe('prior');
        if (event === 'abort') throw new Error('cancelled');
        writeFileSync(path, '{"changed":true}');
      }
      return true;
    };
    await expect(installQuestionWrappers(home, confirm)).rejects.toThrow(
      event === 'abort' ? /cancelled/ : /changed/,
    );
    expect(readFileSync(wrapper, 'utf8')).toBe('prior');
    expect(readdirSync(join(home, 'crewmill-questions'))).toEqual(['claude']);
    expect(readFileSync(path, 'utf8')).toBe(
      event === 'abort' ? '{}' : '{"changed":true}',
    );
    expect(readdirSync(home).sort()).toEqual([
      'config.json',
      'crewmill-questions',
    ]);
  },
);

test('a second publication failure restores the old executable, removes staging and allows retry', async () => {
  const home = testTempDir('question-rollback-');
  mkdirSync(join(home, 'crewmill-questions'));
  const first = join(home, 'crewmill-questions', 'claude');
  const second = join(home, 'crewmill-questions', 'codex');
  writeFileSync(first, 'old', { mode: 0o700 });
  mkdirSync(second);
  await expect(installQuestionWrappers(home, async () => true)).rejects.toThrow(
    /regular wrapper/,
  );
  expect(readFileSync(first, 'utf8')).toBe('old');
  expect(readdirSync(home).sort()).toEqual(['crewmill-questions']);
  expect(readdirSync(join(home, 'crewmill-questions')).sort()).toEqual([
    'claude',
    'codex',
  ]);
  await installQuestionWrappers(home, async (preview) =>
    preview.includes('providers.claude'),
  );
  expect(wrapperWarnings(home, ['claude'])).toEqual([]);
});

test('setup creates an absent config after opt-in, with explicit executable and private file modes', async () => {
  const home = testTempDir('questions-new-');
  await installQuestionWrappers(home, async () => false);
  expect(readdirSync(home)).toEqual([]);
  await installQuestionWrappers(home, async () => true);
  expect(
    lstatSync(join(home, 'crewmill-questions', 'claude')).mode & 0o777,
  ).toBe(0o755);
  expect(lstatSync(join(home, 'config.json')).mode & 0o777).toBe(0o600);
  expect(wrapperWarnings(home, ['claude', 'codex'])).toEqual([]);
  expect(readdirSync(home).sort()).toEqual([
    'config.json',
    'crewmill-questions',
  ]);
  expect(readdirSync(join(home, 'crewmill-questions')).sort()).toEqual([
    'claude',
    'codex',
  ]);
});

test('doctor follows provider overrides, warns on broken chains and escapes control characters', async () => {
  const home = testTempDir('questions-extends-');
  await installQuestionWrappers(home, async () => true);
  const path = join(home, 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const providers = config.agents.providers;
  providers.alias = { extends: 'claude' };
  providers.another = { extends: 'alias' };
  providers['loop\n'] = { extends: 'loop\n' };
  providers['bad\x1b\x9b'] = { extends: 4 };
  writeFileSync(path, JSON.stringify(config));
  expect(wrapperWarnings(home, ['another'])).toEqual([]);
  providers.alias.command = { mode: 'replace', argv: ['elsewhere'] };
  writeFileSync(path, JSON.stringify(config));
  expect(wrapperWarnings(home, ['another']).join()).toContain('bypassed');
  const warnings = wrapperWarnings(home, ['loop\n', 'bad\x1b\x9b']);
  expect(warnings).toHaveLength(2);
  expect(warnings.join()).not.toContain('\n');
  expect(warnings.join()).not.toContain('\x1b');
  expect(warnings.join()).not.toContain('\x9b');
  chmodSync(join(home, 'crewmill-questions', 'claude'), 0o601);
  expect(wrapperWarnings(home, ['claude']).join()).toContain('outdated');
});

test('setup migrates only the shipped command and preserves the original executable for undo', async () => {
  const home = testTempDir('questions-migration-');
  const path = join(home, 'config.json');
  const old = join(home, 'crewmill-claude');
  const oldScript =
    questionWrapper('claude').split('remaining=$PATH:')[0] +
    'exec claude "$@"\n';
  writeFileSync(old, oldScript, { mode: 0o755 });
  const owner = { mode: 'replace', argv: ['owner-codex'] };
  const config = {
    agents: {
      providers: {
        claude: {
          command: { mode: 'replace', argv: [old] },
          env: { A: 'one' },
        },
        codex: { command: owner },
      },
    },
  };
  writeFileSync(path, JSON.stringify(config));
  expect(wrapperWarnings(home, ['claude']).join()).toContain('outdated');
  expect(wrapperWarnings(home, ['claude']).join()).toContain(
    'crewmill setup --paseo-questions',
  );
  for (let n = 0; n < 2; n++) {
    await installQuestionWrappers(home, async () => true);
    expect(JSON.parse(readFileSync(path, 'utf8')).agents.providers).toEqual({
      claude: {
        command: {
          mode: 'replace',
          argv: [join(home, 'crewmill-questions', 'claude')],
        },
        env: { A: 'one' },
      },
      codex: { command: owner },
    });
    expect(readFileSync(old, 'utf8')).toBe(oldScript);
  }

  for (const oldLayout of [false, true]) {
    if (oldLayout) writeFileSync(path, JSON.stringify(config));
    await installQuestionWrappers(home, async () => true, true);
    expect(JSON.parse(readFileSync(path, 'utf8')).agents.providers).toEqual({
      claude: { env: { A: 'one' } },
      codex: { command: owner },
    });
    expect(readFileSync(old, 'utf8')).toBe(oldScript);
  }
});

test('a custom command pointing at the old filename with extra options stays owner-controlled', async () => {
  const home = testTempDir('questions-custom-');
  const path = join(home, 'config.json');
  const override = {
    mode: 'replace',
    argv: [join(home, 'crewmill-claude'), '--profile', 'custom'],
  };
  const original = JSON.stringify({
    agents: {
      providers: {
        claude: { command: override },
        codex: { command: ['owner'] },
      },
    },
  });
  writeFileSync(path, original);
  for (const restore of [true, false]) {
    await installQuestionWrappers(home, async () => true, restore);
    expect(readFileSync(path, 'utf8')).toBe(original);
  }
});
