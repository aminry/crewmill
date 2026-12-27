import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { orphanProcesses } from '../orphan-processes.ts';
import { realRunner } from '../runner.ts';

const owner = '12345678-1234-1234-1234-123456789abc';
function fixture() {
  const root = testTempDir('orphans-');
  const row = {
    pid: 23,
    start: '100',
    owner,
    command: 'digest',
    tool: 'find' as string | null,
    age: 601,
    cpu: 30,
    disk: 456,
  };
  const term = vi.fn();
  const tellLead = vi.fn(() => true);
  const out = vi.fn();
  const inspect = vi.fn(() => ({
    id: owner,
    archived: true,
    createdAt: '2020-01-01',
  }));
  const pass = (armed = true) =>
    orphanProcesses({
      root,
      scratch: root,
      now: Date.now(),
      armed,
      tellLead,
      out,
      runtime: { kind: 'paseo', inspect },
      run: (_cmd, _args, options) => {
        const { target } = JSON.parse(options!.input!);
        if (target) term(target);
        return {
          code: 0,
          stdout: JSON.stringify({ rows: [row], cursor: 23, unread: 0 }),
          stderr: '',
        };
      },
    });
  return { pass, row, term, tellLead, out, inspect };
}

it('lists first, then requests one guarded TERM only once', () => {
  const { pass, term, row, tellLead } = fixture();
  pass(false);
  pass();
  expect(term).not.toHaveBeenCalled();
  pass();
  pass();
  expect(term).toHaveBeenCalledExactlyOnceWith(row);
  expect(tellLead).not.toHaveBeenCalled();
});

it.each(['start', 'command', 'owner'] as const)(
  'requires the same %s across passes',
  (field) => {
    const { pass, term, row } = fixture();
    pass();
    row[field] += '1';
    pass();
    expect(term).not.toHaveBeenCalled();
  },
);

it('keeps live background work and unverified ownership', () => {
  const { pass, inspect, term, tellLead, row } = fixture();
  pass();
  inspect.mockReturnValue({ ...inspect(), archived: false });
  pass();
  row.tool = null;
  pass();
  inspect.mockImplementation(() => {
    throw new Error('secret');
  });
  pass();
  expect(term).not.toHaveBeenCalled();
  expect(tellLead).not.toHaveBeenCalled();
});

it('reports an unsafe command once without arguments', () => {
  const { pass, term, tellLead, row, out } = fixture();
  row.tool = null;
  row.command = 'secret';
  pass();
  expect(tellLead).not.toHaveBeenCalled();
  pass();
  pass();
  expect(term).not.toHaveBeenCalled();
  expect(tellLead).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      '12345678 pid 23 other command age 601s CPU 30% disk 456B',
    ),
  );
  expect(JSON.stringify(out.mock.calls)).not.toContain('secret');
});

it('reads exact argument boundaries and rejects human searches, actions and reused pids', () => {
  const result = realRunner('python3', [
    '-I',
    '-c',
    `
import os, runpy, sys
m = runpy.run_path(sys.argv[1])
pid = os.getpid()
assert m['arguments'](pid)[1][-1] == b"a b"
search = m['search']
for action in (b'-exec', b'-execdir', b'-delete', b'-ok', b'-fprint'):
    assert search(b'/usr/bin/find', [b'find', b'.', action]) is None
for name in (b'find', b'grep', b'du', b'rg'):
    assert search(b'/usr/bin/' + name, [name, b'.']) == name.decode()
assert search(b'/custom/find', [b'find']) is None
assert search(b'/usr/bin/rg', [b'rg', b'--pre=cmd']) is None
scan = m['scan']
g = scan.__globals__
g['subprocess'].check_output = lambda *a, **kw: f"{os.getuid()} 123 1 10:01 0.0".encode()
g['identity'] = lambda pid: 123
env = [b'FACTORY_SCRATCH=/scratch', b'FACTORY_AGENT_ROLE=builder']
g['arguments'] = lambda pid: (b'/usr/bin/find', [b'find', b'.', b'-name', b'secret'], env)
g['disk_bytes'] = lambda pid: 0
def read(target=None):
    return scan(0, '/scratch', 'PASEO_AGENT_ID', '', target)['rows']
assert not read()
saved = g['arguments']
g['arguments'] = lambda pid: (b'/usr/bin/find', [b'find'], [])
assert scan(0, '/scratch', 'PASEO_AGENT_ID', '', None)['unread'] == 1
g['arguments'] = saved
env.append(b'OTHER=PASEO_AGENT_ID=' + sys.argv[2].encode())
assert not read()
env.append(b'PASEO_AGENT_ID=' + sys.argv[2].encode())
row, = read()
assert row['tool'] == 'find' and 'secret' not in str(row)
g['identity'] = lambda pid: 124
g['os'].kill = lambda *args: sys.exit(2)
assert not read(row)
env.append(b'TERM_PROGRAM=editor')
assert not read()
`,
    join(import.meta.dirname, '../orphan-processes.py'),
    owner,
    'a b',
  ]);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
});
