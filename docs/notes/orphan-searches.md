# Checking a leftover search

The [recycle tick](../../scripts/factory/README.md#orphan-processes) keeps a search when it cannot verify which archived session owns it.
The recycle log gives no pid for either case below.
An unreadable identity can contribute to the count in `kept N processes with unreadable identity`.
The reader silently skips a process whose parent is not pid 1 or that leads its own process group.

## Check a search by hand

Use Activity Monitor on macOS or `top` on Linux to find the busy process.
Replace `12345` with its positive pid.
The first command on each host shows the pid, parent pid, start time, accumulated CPU time and command name.

On macOS, look for the working folder under `cwd` and the executable among the `txt` entries, which can also include libraries.

```sh
ps -p 12345 -o pid,ppid,lstart,time,comm
lsof -a -p 12345 -d cwd,txt
```

On Linux, read the executable and working folder in that order.

```sh
ps -p 12345 -o pid,ppid,lstart,time,comm
readlink /proc/12345/exe
readlink /proc/12345/cwd
```

Check the parent, active sessions and open terminals against the search you remember starting.
Repeat the checks immediately before acting.
If anything changed or ownership is uncertain, leave it running.
Only when you recognize the search and have confirmed that no live session or terminal owns it, send TERM to that one positive pid.
Never signal a group or select processes by name.

```sh
kill -TERM 12345
```

## Why recycle leaves these searches running

In a private Ubuntu 24.04 VM, the systemd user manager adopted 5 of 5 searches after their parent exited under `systemd-run --user`.
All five retained `INVOCATION_ID`, which the reader excludes to protect service work.
On macOS, the reader saw the executable but the system hid the session marker in 20 of 20 system grep searches (10 direct launches and 10 through a detached shell using `exec`).
All 20 led their own process groups.

An `exec` replaces a process image while preserving the pid and process start time.
The process can run the same executable again with identical arguments between two observations.
Matching snapshots therefore cannot prove that a search still belongs to the session observed while its parent was alive.
Stopping unrelated work would cost more than letting a leftover search finish.
Revisit automatic cleanup if a host interface can prove session origin across parent exit and detect intervening execs without root or a constant observer.
