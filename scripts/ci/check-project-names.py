"""Check paths and blob contents in the commit that Factory CI checked out."""

import re
import subprocess
from io import BytesIO

# Split the terms so the policy source can pass its own scan.
PROJECT_NAMES = re.compile(
    rb"diagram(?: )?r" rb"oom|exc(?:ali|li)d" rb"raw"
    rb"|(?<![a-z0-9])(?:ca" rb"lm(?![a-z0-9])|d" rb"r[-_])",
    re.IGNORECASE,
)
# The product's own previous name. Only the file that names what an earlier
# release installed, for the installer to recognize, may hold it.
RETIRED_NAMES = re.compile(rb"soft" rb"ware[ _-]?factory", re.IGNORECASE)
RETIRED_DATA = b"scripts/factory/retired-names.sh"


def forbidden(path, text):
    if PROJECT_NAMES.search(text):
        return True
    return path != RETIRED_DATA and RETIRED_NAMES.search(text) is not None


def git(*args, data=None):
    return subprocess.run(
        ["git", "--no-replace-objects", *args], input=data, stdout=subprocess.PIPE, check=True
    ).stdout


def find_matches():
    entries = []
    tree = git("ls-tree", "-r", "-z", "--full-tree", "HEAD")
    for entry in tree.split(b"\0")[:-1]:
        metadata, path = entry.split(b"\t", 1)
        _, kind, oid = metadata.split()
        entries.append((path, oid if kind == b"blob" else None))

    # Read committed blobs directly, including symlink targets and binary files.
    # Gitlinks have paths here but their repository contents are tracked elsewhere.
    request = b"".join(oid + b"\n" for _, oid in entries if oid is not None)
    blobs = BytesIO(git("cat-file", "--batch", data=request))
    for path, oid in entries:
        if forbidden(path, path):
            yield path, 0
        if oid is None:
            continue
        actual_oid, kind, length = blobs.readline().split()
        if actual_oid != oid or kind != b"blob":
            raise RuntimeError("Unexpected blob from Git")
        content = blobs.read(int(length))
        if blobs.read(1) != b"\n":
            raise RuntimeError("Incomplete blob from Git")
        for number, line in enumerate(content.split(b"\n"), 1):
            if forbidden(path, line):
                yield path, number


def main():
    failed = False
    for path, number in find_matches():
        location = f"{path!r}:{number}" if number else f"{path!r} (path)"
        print(f"Project-specific or retired name in {location}")
        failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
