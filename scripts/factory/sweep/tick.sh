#!/usr/bin/env bash
# One sweep tick, as the scheduler wakes it every five minutes (sweep/install.sh), from the
# factory's own checkout of origin/main, with PATH, the factory home and
# FACTORY_SWEEP only. Each hour continues any unfinished part of the daily sweep.
set -euo pipefail
# Skip early wakes before loading the project or rotating logs.
skip_early_wake() {
  local stamp=$1 last now result
  [[ -f $stamp && ! -L $stamp ]] || return 1
  IFS=" " read -r last result 2>/dev/null <"$stamp" || return 1
  [[ $last =~ ^[1-9][0-9]{0,10}$ ]] || return 1
  now=$(date +%s) || return 1
  ((last <= now && now - last < 3600)) || return 1
  # Doctor and the watch see only the latest scheduler exit. An early wake
  # must not clear a failure. Pending passes go through the lock below.
  [[ $result =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((result <= 255)) || return 1
  exit "$result"
}
if [[ -n ${FACTORY_HOME:-} ]]; then
  skip_early_wake "$FACTORY_HOME/scratch-sweep.start" || true
fi
factory_scripts=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts"
home=${FACTORY_HOME:-$HOME/$project_home}
product="$home/product"
log="$home/scratch-sweep.log"
if [[ -f $log ]] && (($(wc -c <"$log") > 2000000)); then
  tail -n 5000 "$log" >"$log.tmp" && mv "$log.tmp" "$log"
fi
cd "$product"
priority=(nice -n 12)
if command -v taskpolicy >/dev/null && taskpolicy -b true 2>/dev/null; then
  priority=(taskpolicy -b "${priority[@]}")
elif command -v ionice >/dev/null && ionice -c 3 true 2>/dev/null; then
  priority=(ionice -c 3 "${priority[@]}")
fi
# Fence concurrent starts and bound the entire job, including the daily sweep.
exec python3 -I - "$home" "${priority[@]}" node --disable-warning=ExperimentalWarning --experimental-strip-types \
  "$factory_scripts/factory.ts" sweep <<'PYTHON'
import fcntl
import os
import signal
import subprocess
import sys
import tempfile
import time

home = sys.argv[1]
stamp = os.path.join(home, "scratch-sweep.start")
with open(stamp + ".lock", "a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)
    started = int(time.time())

    def record(result):
        with tempfile.NamedTemporaryFile(dir=home, delete=False) as temp:
            temp.write(f"{started} {result}\n".encode())
        os.replace(temp.name, stamp)

    try:
        with open(stamp, encoding="ascii") as file:
            previous, result = file.read(32).split()
        if 0 <= started - int(previous) < 3600:
            # A pending stamp with an unlocked job was interrupted.
            code = 1 if result == "pending" else int(result)
            if 0 <= code <= 255:
                sys.exit(code)
    except (OSError, ValueError):
        pass
    # Remember a stop even when it arrives while Popen is creating the group.
    job = None
    stopping = None

    def stop(signum, frame):
        global stopping
        stopping = 128 + signum
        if job is not None:
            raise SystemExit(stopping)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        job = subprocess.Popen(sys.argv[2:], start_new_session=True)
        if stopping:
            sys.exit(stopping)
        record("pending")
        code = job.wait(timeout=29 * 60)
        if code < 0:
            code = 128 - code
        record(code)
        sys.exit(code)
    except subprocess.TimeoutExpired:
        print("scratch sweep stopped: 29 minute pass limit reached", file=sys.stderr)
        record(124)
        sys.exit(124)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if job is not None and job.poll() is None:
            os.killpg(job.pid, signal.SIGKILL)
            job.wait()
        if stopping and job is not None:
            record(stopping)
PYTHON
