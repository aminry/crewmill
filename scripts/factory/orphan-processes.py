"""Read only kernel argument boundaries. Never forward argv, environment or errors."""
import ctypes
import base64
import hashlib
import json
import os
import stat
import re
import subprocess
import signal
import sys

MAC = sys.platform == "darwin"
LIMIT = 32
TOOLS = {"find", "grep", "rg", "du"}
if MAC:
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")


def arguments(pid):
    if MAC:
        # KERN_PROCARGS2: argc, executable and padding, argv then environment.
        mib = (ctypes.c_int * 3)(1, 49, pid)
        buf = ctypes.create_string_buffer(1024 * 1024)
        size = ctypes.c_size_t(len(buf))
        if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
            raise OSError()
        argc = int.from_bytes(buf.raw[:4], "little")
        fields = buf.raw[4:size.value].split(b"\0", 1)[1].lstrip(b"\0").split(b"\0")
        path = ctypes.create_string_buffer(4096)
        if libc.proc_pidpath(pid, path, len(path)) <= 0:
            raise OSError()
        if argc <= 0 or len(fields) <= argc:
            raise OSError()
        return path.value, fields[:argc], fields[argc:]
    root = f"/proc/{pid}"
    with open(root + "/environ", "rb") as file:
        env = file.read().split(b"\0")
    with open(root + "/cmdline", "rb") as file:
        raw = file.read()
        if not raw.endswith(b"\0"):
            raise OSError()
        argv = raw.split(b"\0")[:-1]
    return os.readlink(root + "/exe").encode(), argv, env


def identity(pid):
    if MAC:
        # PROC_PIDTBSDINFO, including tty and microsecond start time.
        buf = ctypes.create_string_buffer(136)
        if libc.proc_pidinfo(pid, 3, 0, buf, len(buf)) != len(buf):
            raise OSError()
        def field(offset, size=4):
            return int.from_bytes(buf.raw[offset:offset+size], "little")
        # Reject system, traced, exiting, session leader, terminal and set-id flags.
        if (field(12) != pid or field(16) != 1 or field(20) != os.getuid()
                or field(0) & 0x20e7 or field(108) != 0xffffffff or field(100) == pid):
            return None
        return field(120) * 1000000 + field(128)
    with open(f"/proc/{pid}/stat") as file:
        stat = file.read().rsplit(")", 1)[1].split()
    if (stat[1] != "1" or stat[2] == str(pid) or stat[3] == str(pid)
            or stat[4] != "0" or os.stat(f"/proc/{pid}").st_uid != os.getuid()):
        return None
    return int(stat[19])


def search(path, args):
    name = os.path.basename(path).decode("ascii", "replace")
    if name not in TOOLS:
        return None
    bundled = os.fsencode(os.path.expanduser("~")) + b"/.codex/packages/standalone/releases/"
    if path not in (
        b"/usr/bin/" + name.encode(), b"/bin/" + name.encode()
    ) and not (name == "rg" and re.fullmatch(
        rb"/(?:opt/homebrew|usr/local)/Cellar/ripgrep/[0-9._]+/bin/rg", path
    ) or name == "rg" and re.fullmatch(
        re.escape(bundled) + rb"[0-9.]+-(?:aarch64|x86_64)-apple-darwin/codex-path/rg", path
    )):
        return None
    if not args or os.path.basename(args[0]) != name.encode():
        return None
    if name == "find":
        # Include BSD's short -exec alias, GNU output actions and early
        # abbreviations conservatively by accepting only known predicates.
        for index, arg in enumerate(args[1:], 1):
            if ((args[index-1] in (b"-mtime", b"-mmin") and re.fullmatch(rb"-[0-9]+", arg))
                    or (args[index-1] == b"-size" and re.fullmatch(rb"-[0-9]+[bcwkMG]?", arg))):
                continue
            if arg.startswith(b"-") and arg not in (
                b"-name", b"-iname", b"-path", b"-ipath", b"-type", b"-size",
                b"-print", b"-print0", b"-maxdepth", b"-mindepth", b"-mtime",
                b"-not", b"-newer", b"-mmin", b"-iregex", b"-regex",
                b"-o", b"-a", b"-prune", b"-xdev", b"-empty", b"-L", b"-P",
            ):
                return None
    if name == "rg" and any(a.startswith((b"--pre", b"--search-zip", b"--hostname-bin")) or
                            re.fullmatch(rb"-[^-]*z.*", a) for a in args):
        return None
    return name


def disk_bytes(pid):
    try:
        if MAC:
            # RUSAGE_INFO_V2 ends in disk bytes read and written.
            usage = (ctypes.c_uint64 * 20)()
            if libc.proc_pid_rusage(pid, 2, usage):
                return None
            return usage[18] + usage[19]
        with open(f"/proc/{pid}/io") as file:
            counts = dict(line.split() for line in file)
        return int(counts["read_bytes:"]) + int(counts["write_bytes:"])
    except (OSError, KeyError, ValueError):
        return None


def owns_scratch(root, value):
    if not root or not value:
        return False
    root = os.fsencode(root)
    if value == root:
        return True
    name = os.path.basename(value)
    review = re.fullmatch(rb'review-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', name)
    if (not os.path.isabs(root) or os.path.normpath(value) != value or
            os.path.dirname(value) != root or
            (not review and not re.fullmatch(rb'(?:session|s)-[a-zA-Z0-9_-]+', name))):
        return False
    try:
        folder = os.lstat(value)
        if (not stat.S_ISDIR(folder.st_mode) or folder.st_mode & 0o077 or
                folder.st_uid != os.getuid()):
            return False
        if review:
            # UUID review workspaces have no session marker.
            return stat.S_IMODE(folder.st_mode) == 0o700
        marker = os.path.join(value, b'.factory-session')
        entry = os.lstat(marker)
        if (not stat.S_ISREG(entry.st_mode) or entry.st_uid != os.getuid()
                or entry.st_nlink != 1 or entry.st_size > 2048):
            return False
        with open(marker, 'rb') as stream:
            content = stream.read(2049)
        if content == name:
            return True
        row = json.loads(content)
        if not isinstance(row, dict) or row.get('name') != os.fsdecode(name):
            return False
        if not all(isinstance(row.get(k), str) and row[k] for k in ('project', 'task', 'kind')):
            return False
        if row['kind'] not in ('issue', 'seat'):
            return False
        key = [row['project'], row['kind'], row['task']]
        text = json.dumps(key, separators=(',', ':'), ensure_ascii=False).encode()
        return name == b's-' + base64.urlsafe_b64encode(hashlib.sha256(text).digest())[:14]
    except (OSError, ValueError, TypeError):
        return False


def sample(pid, age, cpu, scratch, variable, project):
    start = identity(pid)
    if not start:
        return None
    path, args, env = arguments(pid)
    if not any(b"=" in entry for entry in env):
        raise OSError()

    def value(key):
        values = [v.split(b"=", 1)[1] for v in env if v.startswith(key + b"=")]
        return values[0] if len(values) == 1 else b""

    owner = value(variable.encode())
    if not re.fullmatch(rb"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", owner):
        return None
    if any(v.startswith((b"PASEO_AGENT_ID=", b"CREWMILL_SESSION_ID="))
           and not v.startswith(variable.encode() + b"=") for v in env):
        return None
    if (not owns_scratch(scratch, value(b"FACTORY_SCRATCH"))
            or value(b"FACTORY_PROJECT_ID") != os.fsencode(project)
            or not value(b"FACTORY_AGENT_ROLE") or not args
            or any(v.startswith((b"TERM_PROGRAM=", b"SSH_TTY=", b"INVOCATION_ID=",
                                 b"LISTEN_FDS=", b"XPC_SERVICE_NAME=com.", b"VSCODE_", b"TMUX=",
                                 b"STY=", b"JOURNAL_STREAM=", b"LAUNCH_JOBKEY_LABEL="))
                   for v in env)
            or identity(pid) != start):
        return None
    if os.path.basename(path) in (b"launchd", b"systemd", b"ssh-agent", b"gpg-agent",
                                  b"docker", b"paseo", b"watchman", b"tmux", b"screen"):
        return None
    tool = search(path, args)
    if tool == "rg" and value(b"RIPGREP_CONFIG_PATH"):
        tool = None
    command = hashlib.sha256(b"\0".join([path, *args])).hexdigest()
    return dict(pid=pid, start=str(start), owner=owner.decode(), command=command,
                tool=tool, age=age, cpu=cpu, disk=disk_bytes(pid))


def scan(cursor, scratch, variable, project, target):
    rows = subprocess.check_output(
        ["/bin/ps", "-ax", "-o", "uid=,pid=,ppid=,etime=,pcpu="], timeout=3,
    ).splitlines()
    parents = set()
    candidates = []
    for line in rows:
        uid, pid, parent, elapsed, cpu = line.split()
        parents.add(int(parent))
        if int(uid) != os.getuid() or parent != b"1" or int(pid) <= 1:
            continue
        if target and int(pid) != target["pid"]:
            continue
        days, _, clock = elapsed.rpartition(b"-")
        age = int(days or 0) * 86400
        for weight, part in zip((1, 60, 3600), reversed(clock.split(b":"))):
            age += weight * int(part)
        if age > 600:
            candidates.append((int(pid), age, float(cpu)))
    candidates.sort(key=lambda row: (row[0] <= cursor, row[0]))
    result = []
    unread = 0
    inspected = 0
    for pid, age, cpu in candidates:
        if len(result) == 4 or inspected == LIMIT:
            break
        cursor = pid
        if pid in parents:
            continue
        try:
            # Cheap metadata rules out most desktop jobs without reading argv.
            if not identity(pid):
                continue
            inspected += 1
            row = sample(pid, age, cpu, scratch, variable, project)
            if not row:
                continue
            if target:
                if (not row["tool"] or any(row[k] != target[k] for k in
                        ("pid", "start", "owner", "command", "tool"))):
                    continue
                if MAC:
                    if identity(pid) != int(row["start"]):
                        continue
                    os.kill(pid, signal.SIGTERM)
                else:
                    fd = os.pidfd_open(pid)
                    try:
                        if identity(pid) != int(row["start"]):
                            continue
                        signal.pidfd_send_signal(fd, signal.SIGTERM)
                    finally:
                        os.close(fd)
            result.append(row)
        except (OSError, ValueError, IndexError):
            unread += 1
    return dict(rows=result, cursor=cursor, unread=unread)


if __name__ == "__main__":
    os.nice(15)
    os.environ["LC_ALL"] = "C"
    if MAC:
        if libc.setiopolicy_np(0, 0, 3):
            sys.exit(1)
    elif sys.platform == "linux":
        # IOPRIO_CLASS_IDLE on this helper only.
        number = {"x86_64": 251, "aarch64": 30}[os.uname().machine]
        libc = ctypes.CDLL(None)
        if libc.syscall(number, 1, 0, 3 << 13):
            sys.exit(1)
    else:
        sys.exit(1)
    print(json.dumps(scan(**json.load(sys.stdin))))
