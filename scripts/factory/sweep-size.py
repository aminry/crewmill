"""Measure each scratch child independently, without following symlinks."""
import ctypes
import json
import os
import stat
import struct
import sys
import time


if sys.platform == "darwin":
    getattrlist = ctypes.CDLL(None, use_errno=True).getattrlist
    getattrlist.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p,
                            ctypes.c_size_t, ctypes.c_ulong]
    getattrlist.restype = ctypes.c_int
    # sys/attr.h: bitmap count, reserved, returned attributes, volume,
    # directory, file and extended common (ATTR_CMNEXT_PRIVATESIZE).
    attrs = struct.pack("=HH5I", 5, 0, 0x80000000, 0, 0, 0, 8)


def private_size(path):
    result = ctypes.create_string_buffer(32)
    # FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED
    if getattrlist(os.fsencode(path), attrs, result, len(result), 0x21):
        raise OSError(ctypes.get_errno(), "getattrlist failed")
    length, _, _, _, _, extended, size = struct.unpack("=6IQ", result.raw)
    if length != 32 or not extended & 8:
        raise OSError("private size unavailable")
    return size


def measure(root, device, deadline):
    stack = [root]
    total = 0
    linked = {}
    while stack:
        if time.monotonic() >= deadline:
            raise TimeoutError()
        path = stack.pop()
        try:
            info = os.lstat(path)
            if info.st_dev != device:
                continue
            if stat.S_ISDIR(info.st_mode):
                with os.scandir(path) as entries:
                    stack.extend(entry.path for entry in entries)
            elif info.st_nlink > 1:
                seen = linked.get(info.st_ino, 0) + 1
                linked[info.st_ino] = seen
                if seen != info.st_nlink:
                    continue
            total += private_size(path) if sys.platform == "darwin" else info.st_size
        except FileNotFoundError:
            if path == root:
                raise
            # An active folder may lose a temporary child during the scan.
    return total


if __name__ == "__main__":
    device = os.lstat(sys.argv[1]).st_dev
    limit = (time.monotonic() + float(sys.argv[2]) / 1000
             if len(sys.argv) > 2 else float('inf'))
    folders = json.load(sys.stdin)
    for index, folder in enumerate(folders):
        try:
            until = limit
            if len(sys.argv) > 3 and sys.argv[3] == 'rotate':
                now = time.monotonic()
                until = now + (limit - now) / (len(folders) - index)
            print(measure(folder, device, until))
        except TimeoutError:
            print('deferred')
        except OSError:
            print("unknown")
