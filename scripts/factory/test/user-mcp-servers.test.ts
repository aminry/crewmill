import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  claudeUserServers,
  codexUserServers,
  paseoUserServerWarnings,
  PASEO_SERVERS_FIX,
} from '../setup/user-mcp-servers.ts';

/** Values no line may show: a server's environment, headers, token and command. */
const SECRETS = [
  'sk-env-secret-value',
  'Bearer header-secret-value',
  'oauth-token-secret-value',
  'secret-command-path',
];

function write(path: string, content: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

/** A server entry carrying every kind of value a line must never show. */
const secretServer = {
  command: '/opt/secret-command-path',
  args: ['--token', 'oauth-token-secret-value'],
  env: { API_KEY: 'sk-env-secret-value' },
  headers: { Authorization: 'Bearer header-secret-value' },
};

const warnings = (home: string, providers = ['claude', 'codex']) =>
  paseoUserServerWarnings({ home: join(home, '.paseo'), providers }, {}, home);

function expectNoSecrets(text: string) {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe('Claude Code user MCP servers', () => {
  test('names user-scope, enabled plugin and account plugin servers, and no secret value', () => {
    const home = testTempDir('user-mcp-claude-');
    write(join(home, '.claude.json'), {
      mcpServers: { 'user-tool': secretServer },
      projects: { '/elsewhere': { mcpServers: { 'local-only': {} } } },
      oauthAccount: {
        organizationUuid: 'org-1',
        accountUuid: 'acct-1',
        emailAddress: 'private@example.invalid',
      },
    });
    write(join(home, '.claude', 'settings.json'), {
      enabledPlugins: {
        'files@market': true,
        'inline@market': true,
        'off@market': false,
      },
    });
    const plugins = join(home, '.claude', 'plugins');
    const files = join(plugins, 'cache', 'market', 'files', '1.0.0');
    const inline = join(plugins, 'cache', 'market', 'inline', '2.0.0');
    const off = join(plugins, 'cache', 'market', 'off', '1.0.0');
    write(join(plugins, 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'files@market': [
          { scope: 'user', installPath: files },
          // A project's own install serves only that project.
          {
            scope: 'project',
            projectPath: '/elsewhere',
            installPath: join(plugins, 'cache', 'market', 'files', '0.9.0'),
          },
        ],
        'inline@market': [{ scope: 'user', installPath: inline }],
        'off@market': [{ scope: 'user', installPath: off }],
      },
    });
    // `.mcp.json` as a `mcpServers` object, and a manifest that points at a second file.
    write(join(files, '.mcp.json'), {
      mcpServers: { 'file-tool': secretServer },
    });
    write(join(files, '.claude-plugin', 'plugin.json'), {
      name: 'files',
      mcpServers: './more.json',
    });
    write(join(files, 'more.json'), { 'more-tool': secretServer });
    // Servers inline in the manifest, as a list.
    write(join(inline, '.claude-plugin', 'plugin.json'), {
      name: 'inline',
      mcpServers: [{ 'inline-tool': secretServer }],
    });
    write(join(off, '.mcp.json'), { mcpServers: { 'off-tool': {} } });
    write(join(plugins, 'cache', 'market', 'files', '0.9.0', '.mcp.json'), {
      mcpServers: { 'project-tool': {} },
    });
    // Plugins synced to the signed-in account, a later revision beside the first.
    const synced = join(plugins, 'synced', 'org-1_acct-1');
    write(join(synced, 'suite', '.mcp.json'), {
      mcpServers: { mail: secretServer },
    });
    write(join(synced, 'suite~g2', '.mcp.json'), {
      mcpServers: { calendar: {} },
    });
    write(join(synced, 'suite.meta.json'), { installation_preference: 'x' });
    write(join(plugins, 'synced', 'org-2_acct-2', 'other', '.mcp.json'), {
      mcpServers: { 'other-account-tool': {} },
    });

    expect(claudeUserServers({ HOME: home })).toEqual({
      found: [
        { source: join(home, '.claude.json'), servers: ['user-tool'] },
        {
          source: 'plugin files@market',
          servers: ['plugin:files:file-tool', 'plugin:files:more-tool'],
        },
        {
          source: 'plugin inline@market',
          servers: ['plugin:inline:inline-tool'],
        },
        {
          source: 'plugins synced to the signed-in account',
          servers: ['plugin:suite:mail', 'plugin:suite:calendar'],
        },
      ],
      unreadable: [],
    });

    const [line, ...rest] = warnings(home, ['claude']);
    expect(rest).toEqual([]);
    expect(line).toBe(
      "warning: claude: Claude Code sessions Paseo starts would load the operator's own MCP servers into every turn, with the operator's credentials (~/.claude.json: user-tool; plugin files@market: plugin:files:file-tool, plugin:files:more-tool; plugin inline@market: plugin:inline:inline-tool; plugins synced to the signed-in account: plugin:suite:mail, plugin:suite:calendar); " +
        PASEO_SERVERS_FIX,
    );
    expectNoSecrets(line!);
    expect(line).not.toContain('private@example.invalid');
  });

  test('CLAUDE_CONFIG_DIR moves every file, and Paseo’s provider settings move it again', () => {
    const home = testTempDir('user-mcp-claude-dir-');
    write(join(home, '.claude.json'), { mcpServers: { 'home-tool': {} } });
    const configDir = join(home, 'claude-config');
    write(join(configDir, '.claude.json'), {
      mcpServers: { 'config-dir-tool': {} },
    });
    expect(
      claudeUserServers({ HOME: home, CLAUDE_CONFIG_DIR: configDir }).found,
    ).toEqual([
      {
        source: join(configDir, '.claude.json'),
        servers: ['config-dir-tool'],
      },
    ]);
    const fromEnv = paseoUserServerWarnings(
      { home: join(home, '.paseo'), providers: ['claude'] },
      { CLAUDE_CONFIG_DIR: configDir },
      home,
    );
    expect(fromEnv).toHaveLength(1);
    expect(fromEnv[0]).toContain('config-dir-tool');

    // A Paseo provider whose environment points at a folder with no servers loads none.
    const clean = join(home, 'clean-config');
    mkdirSync(clean);
    write(join(home, '.paseo', 'config.json'), {
      agents: {
        providers: {
          claude: { env: { CLAUDE_CONFIG_DIR: clean, OTHER: 'kept-out' } },
        },
      },
    });
    expect(warnings(home, ['claude'])).toEqual([]);
  });

  test('a file that cannot be read is reported as unreadable, not as none', () => {
    const home = testTempDir('user-mcp-claude-unreadable-');
    // A folder where the file should be cannot be read as one.
    mkdirSync(join(home, '.claude.json'));
    write(join(home, '.claude', 'settings.json'), '{ not json');
    expect(claudeUserServers({ HOME: home })).toEqual({
      found: [],
      unreadable: [
        `${join(home, '.claude.json')} cannot be read (EISDIR)`,
        `${join(home, '.claude', 'settings.json')} cannot be read (not valid JSON)`,
      ],
    });
    expect(warnings(home, ['claude'])).toEqual([
      'warning: claude: the MCP servers Claude Code sessions Paseo starts would load are unknown: ~/.claude.json cannot be read (EISDIR); ~/.claude/settings.json cannot be read (not valid JSON); ' +
        PASEO_SERVERS_FIX,
    ]);
  });

  test('an enabled plugin with no install, or a missing one, is unknown', () => {
    const home = testTempDir('user-mcp-claude-missing-');
    write(join(home, '.claude.json'), { mcpServers: { 'user-tool': {} } });
    write(join(home, '.claude', 'settings.json'), {
      enabledPlugins: { 'gone@market': true, 'moved@market': true },
    });
    const installed = join(
      home,
      '.claude',
      'plugins',
      'installed_plugins.json',
    );
    write(installed, {
      plugins: {
        'moved@market': [{ scope: 'user', installPath: join(home, 'nowhere') }],
      },
    });
    const servers = claudeUserServers({ HOME: home });
    expect(servers.unreadable).toEqual([
      `enabled plugin gone@market cannot be read (not installed in ${installed})`,
      `enabled plugin moved@market cannot be read (${join(home, 'nowhere')} is missing)`,
    ]);
    const [line] = warnings(home, ['claude']);
    expect(line).toContain(
      '(~/.claude.json: user-tool); more may be unknown: ',
    );
    expect(line).toContain('enabled plugin gone@market cannot be read');
  });
});

describe('Codex user MCP servers', () => {
  test('names config.toml and enabled plugin servers, leaves out disabled ones, and shows no secret value', () => {
    const home = testTempDir('user-mcp-codex-');
    const codex = join(home, '.codex');
    write(
      join(codex, 'config.toml'),
      [
        'model = "some-model"',
        'mcp_servers.dotted = { command = "secret-command-path" }',
        '',
        '[mcp_servers.tool]',
        'command = "/opt/secret-command-path"',
        'args = ["--token", "oauth-token-secret-value"]',
        '',
        '[mcp_servers.tool.env]',
        'API_KEY = "sk-env-secret-value"',
        '',
        '[mcp_servers."spaced name"]',
        'url = "https://example.invalid/mcp"',
        'http_headers = { Authorization = "Bearer header-secret-value" }',
        '',
        '[mcp_servers.off]',
        'command = "off"',
        'enabled = false',
        '',
        '[plugins."kit@market"]',
        'enabled = true',
        '',
        '[plugins."quiet@market"]',
        'enabled = false',
        '',
        '[plugins."manifest@market"]',
        'enabled = true',
        '',
      ].join('\n'),
    );
    const cache = join(codex, 'plugins', 'cache', 'market');
    write(join(cache, 'kit', 'abc123', '.mcp.json'), {
      'kit-tool': secretServer,
    });
    write(join(cache, 'quiet', '1.0.0', '.mcp.json'), {
      mcpServers: { 'quiet-tool': {} },
    });
    write(join(cache, 'manifest', '0.1.0', '.codex-plugin', 'plugin.json'), {
      name: 'manifest',
      mcpServers: './servers.json',
    });
    write(join(cache, 'manifest', '0.1.0', 'servers.json'), {
      mcpServers: { 'manifest-tool': secretServer },
    });

    expect(codexUserServers({ HOME: home })).toEqual({
      found: [
        {
          source: join(codex, 'config.toml'),
          servers: ['dotted', 'tool', 'spaced name'],
        },
        { source: 'plugin kit@market', servers: ['kit-tool'] },
        { source: 'plugin manifest@market', servers: ['manifest-tool'] },
      ],
      unreadable: [],
    });
    const [line, ...rest] = warnings(home, ['codex']);
    expect(rest).toEqual([]);
    expect(line).toBe(
      'warning: codex: Codex sessions Paseo starts would load the operator\'s own MCP servers into every turn, with the operator\'s credentials (~/.codex/config.toml: dotted, tool, "spaced name"; plugin kit@market: kit-tool; plugin manifest@market: manifest-tool); ' +
        PASEO_SERVERS_FIX,
    );
    expectNoSecrets(line!);
  });

  test('CODEX_HOME moves the configuration', () => {
    const home = testTempDir('user-mcp-codex-home-');
    write(
      join(home, '.codex', 'config.toml'),
      '[mcp_servers.home]\ncommand = "x"\n',
    );
    const codexHome = join(home, 'codex-home');
    write(
      join(codexHome, 'config.toml'),
      '[mcp_servers.moved]\ncommand = "x"\n',
    );
    expect(
      codexUserServers({ HOME: home, CODEX_HOME: codexHome }).found,
    ).toEqual([{ source: join(codexHome, 'config.toml'), servers: ['moved'] }]);
  });

  test('a config.toml that does not parse, or a plugin with no cached files, is unknown', () => {
    const home = testTempDir('user-mcp-codex-bad-');
    const config = join(home, '.codex', 'config.toml');
    write(config, '[mcp_servers.tool\ncommand = "x"\n');
    expect(codexUserServers({ HOME: home })).toEqual({
      found: [],
      unreadable: [`${config} cannot be read (not valid TOML)`],
    });
    expect(warnings(home, ['codex'])).toEqual([
      'warning: codex: the MCP servers Codex sessions Paseo starts would load are unknown: ~/.codex/config.toml cannot be read (not valid TOML); ' +
        PASEO_SERVERS_FIX,
    ]);

    write(config, '[plugins."absent@market"]\nenabled = true\n');
    expect(codexUserServers({ HOME: home }).unreadable).toEqual([
      `enabled plugin absent@market cannot be read (${join(home, '.codex', 'plugins', 'cache', 'market', 'absent')} is missing)`,
    ]);
  });
});

describe('Paseo warnings', () => {
  test('a home with no user servers gets no line', () => {
    const home = testTempDir('user-mcp-none-');
    expect(warnings(home)).toEqual([]);
    // Files that name no server are none, too.
    write(join(home, '.claude.json'), { mcpServers: {} });
    write(join(home, '.claude', 'settings.json'), { enabledPlugins: {} });
    write(join(home, '.codex', 'config.toml'), 'model = "x"\n');
    expect(warnings(home)).toEqual([]);
  });

  test('only providers Paseo runs and the doctor can read get a line, in Paseo’s order', () => {
    const home = testTempDir('user-mcp-order-');
    write(join(home, '.claude.json'), { mcpServers: { a: {} } });
    write(
      join(home, '.codex', 'config.toml'),
      '[mcp_servers.b]\ncommand = "x"\n',
    );
    const lines = warnings(home, ['codex', 'opencode', 'claude']);
    expect(lines.map((line) => line.split(':')[1])).toEqual([
      ' codex',
      ' claude',
    ]);
    expect(warnings(home, ['antigravity'])).toEqual([]);
  });

  test('Paseo provider settings that cannot be read leave the servers unknown', () => {
    const home = testTempDir('user-mcp-paseo-bad-');
    write(join(home, '.paseo', 'config.json'), '{ not json');
    expect(warnings(home, ['codex'])).toEqual([
      "warning: codex: the MCP servers Codex sessions Paseo starts would load are unknown: Paseo's provider settings: ~/.paseo/config.json cannot be read (not valid JSON); " +
        PASEO_SERVERS_FIX,
    ]);
  });
});

test('a control character in a plugin ID, path or server name reaches no line as itself', () => {
  const home = testTempDir('user-mcp-control-');
  write(
    join(home, '.codex', 'config.toml'),
    [
      '[mcp_servers."bell\\u0007name"]',
      'command = "x"',
      '',
      '[plugins."esc\\u001b[31m@market"]',
      'enabled = true',
      '',
    ].join('\n'),
  );
  const [line] = warnings(home, ['codex']);
  expect(line).toBeDefined();
  // eslint-disable-next-line no-control-regex
  expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  expect(line).toContain('"bell\\u0007name"');
  expect(line).toContain(
    'enabled plugin "esc\\u001b[31m@market" cannot be read',
  );
});

describe('custom Paseo providers', () => {
  function paseoConfig(home: string, providers: Record<string, unknown>) {
    write(join(home, '.paseo', 'config.json'), { agents: { providers } });
  }

  test('a provider that extends claude or codex gets its base’s line, with each env over its base’s', () => {
    const home = testTempDir('user-mcp-extends-');
    write(join(home, '.claude.json'), { mcpServers: { 'home-tool': {} } });
    const work = join(home, 'work-claude');
    write(join(work, '.claude.json'), { mcpServers: { 'work-tool': {} } });
    const codexHome = join(home, 'work-codex');
    write(join(codexHome, 'config.toml'), '[mcp_servers.kit]\ncommand = "x"\n');
    paseoConfig(home, {
      // The built-in entry's env moves Claude Code; the custom one's moves it again.
      claude: { env: { CLAUDE_CONFIG_DIR: join(home, 'empty') } },
      'claude-work': { extends: 'claude', env: { CLAUDE_CONFIG_DIR: work } },
      'claude-deep': { extends: 'claude-work' },
      'codex-work': { extends: 'codex', env: { CODEX_HOME: codexHome } },
      grok: { extends: 'acp', command: ['grok'] },
    });
    const lines = warnings(home, [
      'claude',
      'claude-work',
      'claude-deep',
      'codex-work',
      'grok',
      'opencode',
    ]);
    expect(lines.map((line) => line.split(': ')[1])).toEqual([
      'claude-work',
      'claude-deep',
      'codex-work',
    ]);
    expect(lines[0]).toContain(
      "Claude Code sessions Paseo starts would load the operator's own MCP servers into every turn, with the operator's credentials (~/work-claude/.claude.json: work-tool)",
    );
    expect(lines[1]).toContain('(~/work-claude/.claude.json: work-tool)');
    expect(lines[2]).toContain('Codex sessions Paseo starts');
    expect(lines[2]).toContain('(~/work-codex/config.toml: kit)');
  });

  test('HOME in a provider’s env moves the configuration', () => {
    const home = testTempDir('user-mcp-extends-home-');
    const other = join(home, 'other-home');
    write(
      join(other, '.codex', 'config.toml'),
      '[mcp_servers.moved]\ncommand = "x"\n',
    );
    paseoConfig(home, { codex: { env: { HOME: other } } });
    const [line] = warnings(home, ['codex']);
    expect(line).toContain('(~/other-home/.codex/config.toml: moved)');
  });

  test('a broken or looping extends chain is unknown', () => {
    const home = testTempDir('user-mcp-extends-loop-');
    paseoConfig(home, {
      a: { extends: 'b' },
      b: { extends: 'a' },
      odd: { extends: 7 },
    });
    expect(warnings(home, ['a', 'odd'])).toEqual([
      "warning: a: the MCP servers a sessions Paseo starts would load are unknown: Paseo's settings for a cannot be read (its extends chain loops (a -> b -> a)); " +
        PASEO_SERVERS_FIX,
      "warning: odd: the MCP servers odd sessions Paseo starts would load are unknown: Paseo's settings for odd cannot be read (its extends is not a provider id); " +
        PASEO_SERVERS_FIX,
    ]);
  });

  test('without a daemon home, PASEO_HOME names Paseo’s settings', () => {
    const home = testTempDir('user-mcp-paseo-home-');
    const paseoHome = join(home, 'paseo-elsewhere');
    write(join(paseoHome, 'config.json'), '{ not json');
    const lines = paseoUserServerWarnings(
      { home: null, providers: ['codex'] },
      { PASEO_HOME: paseoHome },
      home,
    );
    expect(lines).toEqual([
      "warning: codex: the MCP servers Codex sessions Paseo starts would load are unknown: Paseo's provider settings: ~/paseo-elsewhere/config.json cannot be read (not valid JSON); " +
        PASEO_SERVERS_FIX,
    ]);
  });
});

test('a Codex plugin ID with a dot part, or a manifest pointing outside its plugin, is unknown', () => {
  const home = testTempDir('user-mcp-guards-');
  write(
    join(home, '.codex', 'config.toml'),
    '[plugins."..@market"]\nenabled = true\n\n[plugins."kit@."]\nenabled = true\n\n[plugins."leaky@market"]\nenabled = true\n',
  );
  const root = join(
    home,
    '.codex',
    'plugins',
    'cache',
    'market',
    'leaky',
    '1.0.0',
  );
  write(join(root, '.codex-plugin', 'plugin.json'), {
    mcpServers: '../../../../../../.claude.json',
  });
  write(join(home, '.claude.json'), { mcpServers: { 'outside-tool': {} } });
  expect(codexUserServers({ HOME: home })).toEqual({
    found: [],
    unreadable: [
      'enabled plugin ..@market cannot be read (its id is not <name>@<marketplace>)',
      'enabled plugin kit@. cannot be read (its id is not <name>@<marketplace>)',
      `${join(root, '.codex-plugin', 'plugin.json')} cannot be read (mcpServers names a file outside the plugin)`,
    ],
  });
});

describe('Paseo provider ids and settings, round 2', () => {
  test('with Paseo’s settings unreadable, a provider with no reader is unknown, not silent', () => {
    const home = testTempDir('user-mcp-r2-unreadable-');
    write(join(home, '.paseo', 'config.json'), '{ not json');
    const lines = warnings(home, ['claude', 'claude-work']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^warning: claude: the MCP servers Claude Code/);
    expect(lines[1]).toBe(
      "warning: claude-work: the MCP servers claude-work sessions Paseo starts would load are unknown: Paseo's settings for claude-work cannot be read (~/.paseo/config.json cannot be read (not valid JSON)); " +
        PASEO_SERVERS_FIX,
    );
  });

  test('a provider named like an Object property resolves through its extends, not the prototype', () => {
    const home = testTempDir('user-mcp-r2-proto-');
    write(join(home, '.claude.json'), { mcpServers: { tool: {} } });
    write(join(home, '.paseo', 'config.json'), {
      agents: {
        providers: {
          constructor: { extends: 'claude' },
          toString: { extends: 'acp' },
        },
      },
    });
    const lines = warnings(home, ['constructor', 'toString', '__proto__']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^warning: constructor: Claude Code sessions Paseo starts would load .*\(~\/\.claude\.json: tool\)/,
    );
  });

  test('agents.providers that is not an object, or a chain longer than eight, is unknown', () => {
    const home = testTempDir('user-mcp-r2-shape-');
    write(join(home, '.paseo', 'config.json'), {
      agents: { providers: ['claude'] },
    });
    expect(warnings(home, ['codex'])).toEqual([
      "warning: codex: the MCP servers Codex sessions Paseo starts would load are unknown: Paseo's provider settings: ~/.paseo/config.json cannot be read (agents.providers is not an object); " +
        PASEO_SERVERS_FIX,
    ]);
    const providers: Record<string, unknown> = { p9: { extends: 'claude' } };
    for (let at = 0; at < 9; at += 1)
      providers[`p${at}`] = { extends: `p${at + 1}` };
    write(join(home, '.paseo', 'config.json'), { agents: { providers } });
    expect(warnings(home, ['p0'])).toEqual([
      "warning: p0: the MCP servers p0 sessions Paseo starts would load are unknown: Paseo's settings for p0 cannot be read (its extends chain is longer than 8); " +
        PASEO_SERVERS_FIX,
    ]);
  });

  test('a manifest path inside the plugin whose name starts with two dots is read', () => {
    const home = testTempDir('user-mcp-r2-dots-');
    write(
      join(home, '.codex', 'config.toml'),
      '[plugins."kit@market"]\nenabled = true\n',
    );
    const root = join(
      home,
      '.codex',
      'plugins',
      'cache',
      'market',
      'kit',
      '1.0.0',
    );
    write(join(root, '.codex-plugin', 'plugin.json'), {
      mcpServers: '..servers.json',
    });
    write(join(root, '..servers.json'), { mcpServers: { 'dots-tool': {} } });
    expect(codexUserServers({ HOME: home })).toEqual({
      found: [{ source: 'plugin kit@market', servers: ['dots-tool'] }],
      unreadable: [],
    });
  });
});
