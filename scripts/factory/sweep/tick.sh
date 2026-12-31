#!/usr/bin/env bash
# One sweep tick, as the scheduler wakes it every five minutes (sweep/install.sh), from the
# factory's own checkout of origin/main, with PATH, the factory home and
# FACTORY_SWEEP only. Each hour continues any unfinished part of the daily sweep.
set -euo pipefail
# Skip early wakes before loading the project or rotating logs.
recent_start() {
  local stamp=$1 last now
  [[ -f $stamp && ! -L $stamp ]] || return 1
  IFS= read -r last 2>/dev/null <"$stamp" || return 1
  [[ $last =~ ^[1-9][0-9]{0,10}$ ]] || return 1
  now=$(date +%s) || return 1
  ((last <= now && now - last < 3600))
}
if [[ -n ${FACTORY_HOME:-} ]] && recent_start "$FACTORY_HOME/scratch-sweep.start"; then
  exit 0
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
if command -v taskpolicy >/dev/null; then
  priority=(taskpolicy -b "${priority[@]}")
elif command -v ionice >/dev/null; then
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
    try:
        with open(stamp, encoding="ascii") as file:
            previous = int(file.read(32))
        if 0 <= started - previous < 3600:
            sys.exit(0)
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
        with tempfile.NamedTemporaryFile(dir=home, delete=False) as temp:
            temp.write(f"{started}\n".encode())
        os.replace(temp.name, stamp)
        sys.exit(job.wait(timeout=29 * 60))
    except subprocess.TimeoutExpired:
        print("scratch sweep stopped: 29 minute pass limit reached", file=sys.stderr)
        sys.exit(124)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if job is not None and job.poll() is None:
            os.killpg(job.pid, signal.SIGKILL)
            job.wait()
PYTHON
