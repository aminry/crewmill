import { scratchKey } from '../scratch-root.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { withLock } from '../lock.ts';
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
  const rows = [row];
  const cursors: number[] = [];
  const term = vi.fn<(target: unknown) => boolean>().mockReturnValue(true);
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
        const { target, cursor } = JSON.parse(options!.input!);
        if (!target) cursors.push(cursor);
        const result = target ? (term(target) ? [target] : []) : rows;
        return {
          code: 0,
          stdout: JSON.stringify({
            rows: result,
            cursor: 99,
            unread: 0,
          }),
          stderr: '',
        };
      },
    });
  return { pass, row, rows, root, cursors, term, tellLead, out, inspect };
}

it('lists first, then requests one guarded TERM only once', () => {
  const { pass, term, row, tellLead } = fixture();
  pass(false);
  pass();
  expect(term).not.toHaveBeenCalled();
  expect(tellLead).not.toHaveBeenCalled();
  pass();
  expect(term).toHaveBeenCalledExactlyOnceWith(row);
  expect(tellLead).not.toHaveBeenCalled();
  pass();
  expect(tellLead).toHaveBeenCalledTimes(1);
  pass();
  expect(term).toHaveBeenCalledExactlyOnceWith(row);
  expect(tellLead).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      'Still running after SIGTERM: session 12345678 pid 23',
    ),
  );
});

it.each(['start', 'command'] as const)(
  'sends no survivor notice for a changed %s after TERM',
  (field) => {
    const { pass, term, row, tellLead } = fixture();
    pass();
    pass();
    expect(term).toHaveBeenCalledExactlyOnceWith(row);
    row[field] += '1';
    pass();
    expect(term).toHaveBeenCalledTimes(1);
    expect(tellLead).not.toHaveBeenCalled();
  },
);

it('advances the dry cursor without arming or acting on either process', () => {
  const { pass, root, cursors, term, tellLead } = fixture();
  pass(false);
  pass(false);
  expect(cursors).toEqual([0, 99]);
  expect(
    JSON.parse(readFileSync(join(root, 'orphan-processes.json'), 'utf8')),
  ).toEqual({ cursor: 99, seen: {} });
  pass();
  expect(term).not.toHaveBeenCalled();
  expect(tellLead).not.toHaveBeenCalled();
});

it('retries a refused signal only on another verified pass', () => {
  const { pass, term, tellLead } = fixture();
  term.mockReturnValueOnce(false);
  pass();
  pass();
  pass();
  expect(term).toHaveBeenCalledTimes(2);
  expect(tellLead).not.toHaveBeenCalled();
});

it('retries a failed notice until delivery', () => {
  const { pass, tellLead, row, term } = fixture();
  row.tool = null;
  tellLead.mockReturnValueOnce(false);
  pass();
  pass();
  pass();
  pass();
  expect(tellLead).toHaveBeenCalledTimes(2);
  expect(term).not.toHaveBeenCalled();
});

it('keeps a TERM recorded while a dry scan was reading the earlier observation', () => {
  const { pass, inspect, term, tellLead } = fixture();
  pass();
  const session = inspect();
  inspect.mockImplementationOnce(() => {
    pass();
    return session;
  });
  pass(false);
  expect(term).toHaveBeenCalledTimes(1);
  pass();
  expect(term).toHaveBeenCalledTimes(1);
  expect(tellLead).toHaveBeenCalledTimes(1);
});

it('skips the dry cursor write when an armed pass holds the lock', () => {
  const { pass, root, cursors, out } = fixture();
  withLock(join(root, 'recycle.lock'), () => pass(false));
  expect(out).toHaveBeenCalledWith('kept cursor: recycle lock busy');
  pass(false);
  expect(cursors).toEqual([0, 0]);
});

it('continues just after the one action instead of skipping another match', () => {
  const { pass, rows, row, cursors, term } = fixture();
  const second = { ...row, pid: 42 };
  rows.push(second);
  pass();
  pass();
  expect(term).toHaveBeenCalledExactlyOnceWith(row);
  rows.shift();
  pass();
  expect(cursors).toEqual([0, 99, 23]);
  expect(term).toHaveBeenNthCalledWith(2, second);
});

it('keeps commands older than the claimed session and identifies them safely', () => {
  const { pass, inspect, term, out, row } = fixture();
  pass();
  inspect.mockReturnValue({
    ...inspect(),
    createdAt: new Date().toISOString(),
  });
  pass();
  expect(term).not.toHaveBeenCalled();
  expect(out).toHaveBeenCalledWith(
    expect.stringContaining(
      'session live or unproven: session 12345678 pid 23',
    ),
  );
  row.command = 'secret';
  inspect.mockImplementation(() => {
    throw new Error('secret');
  });
  pass();
  expect(out).toHaveBeenCalledWith(
    expect.stringContaining('session unreadable: session 12345678 pid 23'),
  );
  expect(JSON.stringify(out.mock.calls)).not.toContain('secret');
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
import os, runpy, sys, signal
from unittest.mock import patch, mock_open
from types import SimpleNamespace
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
assert search(b'/usr/bin/rg', [b'rg', b'--hostname-bin=cmd']) is None
for option in (b'--search-zip', b'-z', b'-iz'):
    assert search(b'/usr/bin/rg', [b'rg', option]) is None
for arg in (b'-exec', b'-delete'):
    assert search(b'/usr/bin/find', [b'find', b'.', b'-mtime', arg]) is None
assert search(b'/usr/bin/find', [b'find', b'.', b'-mtime', b'-5', b'-size', b'-5k',
    b'-not', b'-newer', b'file', b'-mmin', b'10', b'-iregex', b'.*']) == 'find'
scan = m['scan']
g = scan.__globals__
signals = []
g['os'].kill = lambda *args: signals.append(args)
g['os'].pidfd_open = lambda pid: pid if pid == 123 else sys.exit(3)
g['os'].close = lambda fd: None
signal.pidfd_send_signal = lambda *args: signals.append(args)
g['subprocess'].check_output = lambda *a, **kw: f"{os.getuid()} 123 1 10:01 0.0".encode()
# Exercise both kernel layouts without reading another user's processes.
identity = g['identity']
def kernel(tty=0, leader=False, group=22, parent=1, uid=os.getuid()):
    if g['MAC']:
        def info(pid, flavor, arg, buf, size):
            for offset, value in [(0, 32 if leader else 0), (12, pid), (16, parent),
                                  (20, uid), (100, group), (108, tty or 0xffffffff),
                                  (120, 1)]:
                buf[offset:offset+4] = value.to_bytes(4, 'little')
            return size
        with patch.dict(g, libc=SimpleNamespace(proc_pidinfo=info)):
            return identity(123)
    data = f'123 (find) S {parent} {group} {123 if leader else 22} {tty} ' + '0 ' * 14 + '123'
    with patch('builtins.open',mock_open(read_data=data)), patch('os.stat',return_value=SimpleNamespace(st_uid=uid)):
        return identity(123)
assert kernel()
assert not kernel(parent=99)
assert not kernel(uid=os.getuid()+1)
assert not kernel(tty=42)
assert not kernel(leader=True)
assert not kernel(group=123)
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
from tempfile import TemporaryDirectory
with TemporaryDirectory() as temp:
    previous = env[0]
    name = 's-${scratchKey('sample', 'issue', '42')}'
    child = os.path.join(temp, name)
    os.mkdir(child, 0o700)
    env[0] = b'FACTORY_SCRATCH=' + os.fsencode(child)
    def direct():
        return scan(0, temp, 'PASEO_AGENT_ID', '', None)['rows']
    assert not direct()
    marker = os.path.join(child, '.factory-session')
    import json
    def mark(task):
        with open(marker, 'w') as stream:
            json.dump(dict(name=name, project='sample', kind='issue', task=task), stream)
    mark('43')
    assert not direct()
    mark('42')
    own, = direct()
    assert own['tool'] == row['tool'] and 'secret' not in str(own)
    os.chmod(child, 0o755)
    assert not direct()
    os.chmod(child, 0o700)
    os.unlink(marker)
    os.symlink('unknown', marker)
    assert not direct()
    review = 'review-10000000-0000-4000-8000-000000000000'
    folder = os.path.join(temp, review)
    os.mkdir(folder, 0o700)
    env[0] = b'FACTORY_SCRATCH=' + os.fsencode(folder)
    assert direct() == [row]
    os.chmod(folder, 0o755)
    assert not direct()
    os.chmod(folder, 0o700)
    for path in (os.path.join(child, review), os.path.join(temp, 'review-0123456789abcd')):
        os.mkdir(path, 0o700)
        with open(os.path.join(path, '.factory-session'), 'w') as stream:
            stream.write(os.path.basename(path))
        env[0] = b'FACTORY_SCRATCH=' + os.fsencode(path)
        assert not direct()
    os.rename(folder, folder + '.old')
    os.symlink(folder + '.old', folder)
    env[0] = b'FACTORY_SCRATCH=' + os.fsencode(folder)
    assert not direct()
    env[0] = previous
role = env.pop(1)
assert not read()
env.insert(1,role)
assert not scan(0, '/scratch', 'PASEO_AGENT_ID', 'another', None)['rows']
for marker in (b'CREWMILL_SESSION_ID=another', b'INVOCATION_ID=unit', b'TERM_PROGRAM=editor'):
    env.append(marker)
    assert not read()
    env.pop()
assert not scan(0, '/different', 'PASEO_AGENT_ID', '', None)['rows']
assert not scan(0, '/different', 'PASEO_AGENT_ID', '', row)['rows']
g['arguments'] = lambda pid: (b'/usr/bin/rg', [b'rg', b'x'], env + [b'RIPGREP_CONFIG_PATH=/file'])
assert read()[0]['tool'] is None
g['arguments'] = saved
def table(lines):
    g['subprocess'].check_output = lambda *a, **kw: '\\n'.join(f"{os.getuid()} {line}" for line in lines).encode()
table(['123 99 10:01 0.0'])
assert not read()
g['subprocess'].check_output = lambda *a, **kw: f"{os.getuid()+1} 123 1 10:01 0.0".encode()
assert not read()
table(['123 1 10:00 0.0'])
assert not read()
table(['123 1 10:01 0.0', '222 123 00:01 0.0'])
assert not read()
table([f'{i} 1 10:01 0.0' for i in range(2,124)])
g['identity'] = lambda pid: 123 if pid == 123 else None
assert read() == [row]
table(['123 1 10:01 0.0'])
assert not signals
assert read(row) == [row]
assert signals == [(123,signal.SIGTERM)]
# Change only the last start read, after the observation has matched.
sequence = iter([123,123,123,124])
g['identity'] = lambda pid: next(sequence)
assert not read(row)
assert signals == [(123,signal.SIGTERM)]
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
