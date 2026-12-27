"""Serialize factory updates and publish a prepared app on the same filesystem."""

import ctypes
import fcntl
import os
from pathlib import Path
import re
import select
import shutil
import signal
import sys
import time
from uuid import uuid4


def run_locked(home, command):
    # Keep the lock file, so two updaters always lock the same inode.
    with (home / "app-update.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Factory app update is locked by another updater")
        os.set_inheritable(lock.fileno(), True)
        os.execvp(command[0], command)


def hold(home, wait, limit, expired):
    """Hold the updaters' lock until stdin closes; exit 75 if one keeps it.

    A caller still holding it after `limit` seconds is killed: a module which
    never finishes loading would keep every updater out, and a caller stuck in
    a synchronous loop cannot time itself out.
    """
    caller = os.getppid()
    deadline = time.monotonic() + wait
    try:
        lock = (home / "app-update.lock").open("a")
    except OSError:
        # The caller names the failure; a traceback would put the path in its log.
        raise SystemExit(1)
    with lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise SystemExit(75)
                time.sleep(0.1)
        print("locked", flush=True)
        # The caller writes nothing, so stdin turns readable only at its end.
        closed = select.select([sys.stdin], [], [], limit)[0]
        if not closed and os.getppid() == caller:
            print(expired, file=sys.stderr, flush=True)
            os.kill(caller, signal.SIGKILL)


def exchange(left, right):
    # Only the initial migration needs to exchange a directory with a symlink.
    # A pair of ordinary renames would leave the launchd entry point missing.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        result = libc.renamex_np(os.fsencode(left), os.fsencode(right), 2)  # RENAME_SWAP
    elif sys.platform.startswith("linux"):
        result = libc.renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2)  # AT_FDCWD, RENAME_EXCHANGE
    else:
        raise RuntimeError("Atomic factory app migration is unavailable on this platform")
    if result != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))


def replace_link(path, target):
    pending = path.with_name(f".{path.name}.{uuid4().hex}")
    pending.symlink_to(target)
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def publish(home, candidate):
    app = home / "app"
    previous = home / "app-previous"
    older = previous.resolve() if previous.is_symlink() else None
    if previous.exists() and older is None:
        raise RuntimeError(f"Cannot replace {previous}: it is not a release link")

    # For a legacy checkout the swap puts its directory at this path. For a
    # symlink deployment the old app already has its own permanent path.
    pending = home / f"app-release.{uuid4().hex}"
    symlink_app = app.is_symlink()
    old = app.resolve(strict=True) if symlink_app else pending
    pending.symlink_to(candidate)
    try:
        if symlink_app:
            replace_link(previous, old)
            pending.replace(app)
        else:
            exchange(app, pending)
            replace_link(previous, old)
    finally:
        if pending.is_symlink():
            pending.unlink()

    prune(home, older)


def prune(home, older=None):
    # Only revisit releases retired by publish. A matching directory alone
    # could still be a candidate under construction.
    keep = {(home / name).resolve() for name in ("app", "app-previous")}
    retired = {home / marker.name[1:-len(".retired")] for marker in home.glob(".app-release.*.retired")}
    if older is not None:
        retired.add(older)
    for release in retired:
        if (
            release.parent != home
            or not re.fullmatch(r"app-release\.(?:[A-Za-z0-9]{8}|[0-9a-f]{32})", release.name)
            or release.is_symlink()
        ):
            continue
        marker = home / f".{release.name}.retired"
        if release in keep or not release.is_dir():
            marker.unlink(missing_ok=True)
            continue
        # The shell and Node jobs hold shared locks on this checkout's helper.
        # An older checkout without the helper predates release locking.
        helper = release / "scripts/factory/project-env.sh"
        try:
            lock = helper.open("rb")
        except FileNotFoundError:
            shutil.rmtree(release)
        else:
            with lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    marker.touch()
                    continue
                shutil.rmtree(release)
        marker.unlink(missing_ok=True)


if __name__ == "__main__":
    expected = 6 if sys.argv[1:2] == ["hold"] else 4
    if sys.argv[1:2] == ["prune"]:
        expected = 3
    if sys.argv[1:2] == ["lock-command"]:
        valid = len(sys.argv) >= 4
    else:
        valid = len(sys.argv) == expected
    if not valid:
        raise SystemExit("Expected a command, factory home and path")
    command, home_arg = sys.argv[1:3]
    try:
        home_path = Path(home_arg).resolve(strict=True)
    except OSError as error:
        raise SystemExit(f"Factory home is unavailable: {error.strerror}")
    if command == "prune":
        prune(home_path)
        sys.exit(0)
    path_arg = sys.argv[3]
    if command == "lock":
        run_locked(home_path, ["bash", path_arg, "--locked"])
    elif command == "lock-command":
        run_locked(home_path, [path_arg, *sys.argv[4:]])
    elif command == "hold":
        hold(home_path, float(path_arg), float(sys.argv[4]), sys.argv[5])
    elif command == "publish":
        publish(home_path, Path(path_arg).resolve(strict=True))
    elif command == "publish-initial":
        # Create the live link without replacing a concurrent installer.
        (home_path / "app").symlink_to(Path(path_arg).resolve(strict=True))
    else:
        raise SystemExit("Expected lock, lock-command, hold, prune, publish or publish-initial")
