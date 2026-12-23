import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCANNER = Path(__file__).with_name("check-project-names.py")
POLICY = Path(__file__).with_name("project-names-policy.json")
# Placeholder projects only: the test writes its own policy for them, so no
# test spells a real project's name (test/name-policy-fixture.ts is the same).
SALT = "0123456789abcdef0123456789abcdef"
NAME = b"WidgetWorks"
PREFIX = b"ww"
WORD = b"zorkle"


def entry(kind, value):
    digest = hashlib.sha256(f"{SALT}\0{kind}\0{value}".encode()).hexdigest()
    return {"kind": kind, "length": len(value), "hash": digest}


TEST_POLICY = {
    "salt": SALT,
    "names": [
        entry("text", "widgetworks"),
        entry("abbr", "WW"),
        entry("word", "zorkle"),
        entry("prefix", "ww"),
    ],
    "retiredNames": {"flags": "i", "parts": ["soft", "ware[ _-]?factory"]},
}


class ProjectNameCheck(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.scanner = self.repo / SCANNER.name
        shutil.copyfile(SCANNER, self.scanner)
        self.policy = self.repo / POLICY.name
        self.policy.write_text(json.dumps(TEST_POLICY), encoding="utf-8")
        self.git("init", "-q")

    def git(self, *args):
        subprocess.run(
            [
                "git", "-c", "user.name=CI", "-c", "user.email=ci@example.test",
                "-c", "core.hooksPath=/dev/null", *args,
            ],
            cwd=self.repo,
            check=True,
            capture_output=True,
        )

    def commit(self):
        self.git("add", "--all")
        self.git("commit", "-qm", "Test snapshot")

    def scan(self):
        return subprocess.run(
            [sys.executable, str(self.scanner)], cwd=self.repo,
            capture_output=True, text=True,
        )

    def test_clean_head_passes_with_untracked_and_historical_matches(self):
        file = self.repo / "source.txt"
        file.write_bytes(NAME)
        self.commit()
        file.write_bytes(WORD + b"er address password-hash\n")
        self.commit()
        (self.repo / NAME.decode()).write_bytes(NAME)
        file.write_bytes(NAME)
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_committed_comment_fails(self):
        (self.repo / "source.js").write_bytes(b"// " + NAME + b"\n")
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("source.js':1", result.stdout)

    def test_spelling_and_case_variants_are_detected(self):
        terms = [
            b"WIDGET WORKS", b"acme/" + NAME, b"widget-works.yml",
            b"my_widget_works", b"wave:" + WORD.upper(),
            PREFIX.upper() + b"_VALUE", PREFIX.upper() + b"-TASK",
        ]
        (self.repo / "names.txt").write_bytes(b"\n".join(terms))
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        for number in range(1, len(terms) + 1):
            self.assertIn(f"names.txt':{number}\n", result.stdout)

    def test_a_short_name_on_its_own_fails_but_not_inside_other_text(self):
        short = PREFIX.upper()
        caught = [
            short + b" #12 sat", b"(" + short + b" issue)", short,
            b"see " + short + b": done", b"[" + short + b"]", b"'" + short + b"'",
        ]
        kept = [
            b"sha512-ab/" + short + b"+cd==", b"'" + short + b"x'",
            short + b"Y", b"A" + short, b"Ww. Who", PREFIX + b" #1",
        ]
        (self.repo / "caught.txt").write_bytes(b"\n".join(caught))
        (self.repo / "kept.txt").write_bytes(b"\n".join(kept))
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        for number in range(1, len(caught) + 1):
            self.assertIn(f"caught.txt':{number}\n", result.stdout)
        self.assertNotIn("kept.txt", result.stdout)

    def test_the_retired_product_name_fails_outside_its_data_file(self):
        spellings = [
            b"soft" + b"ware-factory",
            b"Soft" + b"ware Factory",
            b"soft" + b"ware factory",
            b"SOFT" + b"WARE_FACTORY_REPO",
            b"io.github.acme.soft" + b"warefactory.",
        ]
        (self.repo / "names.txt").write_bytes(b"\n".join(spellings))
        data = self.repo / "scripts/factory/retired-names.sh"
        data.parent.mkdir(parents=True)
        data.write_bytes(b"\n".join(spellings))
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        for number in range(1, len(spellings) + 1):
            self.assertIn(f"names.txt':{number}\n", result.stdout)
        self.assertNotIn("retired-names.sh", result.stdout)
        (self.repo / "names.txt").write_bytes(b"a factory of software\n")
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_the_data_file_still_may_not_name_a_project(self):
        data = self.repo / "scripts/factory/retired-names.sh"
        data.parent.mkdir(parents=True)
        data.write_bytes(NAME)
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("retired-names.sh':1", result.stdout)

    def test_paths_binary_blobs_and_symlinks_are_scanned(self):
        name = NAME.swapcase().decode()
        (self.repo / name).mkdir()
        (self.repo / name / "empty").touch()
        (self.repo / "data.bin").write_bytes(b"\x00\xff" + NAME)
        (self.repo / "link").symlink_to(NAME.decode())
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"{name}/empty' (path)", result.stdout)
        self.assertIn("data.bin':1", result.stdout)
        self.assertIn("link':1", result.stdout)

    def test_a_missing_empty_or_malformed_policy_fails(self):
        (self.repo / "source.txt").write_bytes(b"generic\n")
        self.commit()
        for policy in [None, {}, {**TEST_POLICY, "names": []},
                       {**TEST_POLICY, "salt": ""},
                       {**TEST_POLICY, "names": [{"kind": "text", "length": 3, "hash": "x"}]}]:
            if policy is None:
                self.policy.unlink()
            else:
                self.policy.write_text(json.dumps(policy), encoding="utf-8")
            result = self.scan()
            self.assertEqual(result.returncode, 1, (policy, result.stdout))
            self.assertIn("could not be read", result.stdout)

    def test_the_shipped_policy_spells_out_no_name(self):
        shipped = json.loads(POLICY.read_text(encoding="utf-8"))
        self.assertEqual(sorted(shipped), ["comment", "names", "retiredNames", "salt"])
        for item in shipped["names"]:
            self.assertEqual(sorted(item), ["hash", "kind", "length"])
        self.policy.write_text(POLICY.read_text(encoding="utf-8"), encoding="utf-8")
        (self.repo / "source.txt").write_bytes(b"A project, its pull request and the merge queue\n")
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == "__main__":
    unittest.main()
