"""Check paths and blob contents in the commit that Factory CI checked out.

The policy (project-names-policy.json) names no project: each name is kept as a
salted SHA-256 of its normalised form and the way it is matched, and this check
hashes each line's candidates the same way project-names.ts does (keep the two
in step). A missing, empty or malformed policy fails the check, so no clone can
pass by losing the file.
"""

import hashlib
import json
import re
import subprocess
import sys
from io import BytesIO
from pathlib import Path

POLICY_FILE = Path(__file__).with_name("project-names-policy.json")
KINDS = ("text", "word", "prefix", "abbr")
ALNUM_RUN = re.compile(rb"[A-Za-z0-9]+")
NOT_ALNUM = re.compile(rb"[^a-z0-9]+")
# The spaces that set a short name off: every character Python's or
# JavaScript's `\s` takes, so both readers give the same, stricter answer
# (project-names.ts holds the same set).
SPACES = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
ABBR_BEFORE = re.compile(f"[{SPACES}(\\['\"`]")
ABBR_AFTER = re.compile(f"[{SPACES}#,.:;)\\]'\"`]")
# The product's own previous name. Only the file that names what an earlier
# release installed, for the installer to recognize, may hold it.
RETIRED_DATA = b"scripts/factory/retired-names.sh"


class Policy:
    def __init__(self, data):
        salt = data.get("salt") if isinstance(data, dict) else None
        names = data.get("names") if isinstance(data, dict) else None
        if not isinstance(salt, str) or len(salt) < 16:
            raise ValueError("the project-name policy has no salt")
        if not isinstance(names, list) or not names:
            raise ValueError("the project-name policy holds no names")
        self.base = hashlib.sha256(salt.encode() + b"\0")
        self.kinds = {}
        for entry in names:
            kind = entry.get("kind") if isinstance(entry, dict) else None
            length = entry.get("length") if kind else None
            digest = entry.get("hash") if kind else None
            if (
                kind not in KINDS
                or not isinstance(length, int)
                or length < 1
                or not isinstance(digest, str)
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
            ):
                raise ValueError("the project-name policy has a malformed entry")
            lengths, hashes = self.kinds.setdefault(kind, (set(), set()))
            lengths.add(length)
            hashes.add(digest)
        retired = data.get("retiredNames") or {}
        if not isinstance(retired.get("parts"), list) or not isinstance(retired.get("flags"), str):
            raise ValueError("the project-name policy has no retired names")
        flags = re.IGNORECASE if "i" in retired["flags"] else 0
        self.retired = re.compile("".join(retired["parts"]).encode(), flags)
        self.prefixed = {kind: self.base.copy() for kind in self.kinds}
        for kind, hasher in self.prefixed.items():
            hasher.update(kind.encode() + b"\0")

    def has(self, kind, value):
        hasher = self.prefixed[kind].copy()
        hasher.update(value)
        return hasher.hexdigest() in self.kinds[kind][1]

    def names(self, line):
        """Whether one line holds a project name."""
        text = self.kinds.get("text")
        if text:
            joined = NOT_ALNUM.sub(b"", line.lower())
            for length in text[0]:
                for at in range(len(joined) - length + 1):
                    if self.has("text", joined[at:at + length]):
                        return True
        runs = [kind for kind in ("word", "prefix", "abbr") if kind in self.kinds]
        if not runs:
            return False
        for run in ALNUM_RUN.finditer(line):
            value = run.group()
            start, end = run.span()
            # A character, not a byte: a space outside ASCII is several bytes.
            before = line[max(0, start - 4):start].decode("utf-8", "ignore")[-1:]
            after_text = line[end:end + 4].decode("utf-8", "ignore")[:1]
            after = line[end:end + 1]
            for kind in runs:
                if len(value) not in self.kinds[kind][0]:
                    continue
                if kind == "word" and self.has(kind, value.lower()):
                    return True
                if kind == "prefix" and after in (b"-", b"_") and self.has(kind, value.lower()):
                    return True
                if (
                    kind == "abbr"
                    and (not before or ABBR_BEFORE.fullmatch(before))
                    and (not after_text or ABBR_AFTER.fullmatch(after_text))
                    and self.has(kind, value)
                ):
                    return True
        return False

    def forbidden(self, path, text):
        if self.names(text):
            return True
        return path != RETIRED_DATA and self.retired.search(text) is not None


def load_policy(path=POLICY_FILE):
    return Policy(json.loads(Path(path).read_text(encoding="utf-8")))


def git(*args, data=None):
    return subprocess.run(
        ["git", "--no-replace-objects", *args], input=data, stdout=subprocess.PIPE, check=True
    ).stdout


def find_matches(policy):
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
        if policy.forbidden(path, path):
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
            if policy.forbidden(path, line):
                yield path, number


def main():
    try:
        policy = load_policy()
    except (OSError, ValueError) as error:
        print(f"The project-name policy could not be read: {error}")
        return 1
    failed = False
    for path, number in find_matches(policy):
        location = f"{path!r}:{number}" if number else f"{path!r} (path)"
        print(f"Project-specific or retired name in {location}")
        failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
