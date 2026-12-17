import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCANNER = Path(__file__).with_name("check-project-names.py")
NAME = b"Diagram" + b"Room"
PREFIX = b"d" + b"r"


class ProjectNameCheck(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.scanner = self.repo / SCANNER.name
        shutil.copyfile(SCANNER, self.scanner)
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
        file.write_bytes(b"ca" + b"lmer address password-hash\n")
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
            b"DIAGRAM " + b"ROOM", b"acme/" + NAME, b"EXCALI" + b"DRAW",
            b"excli" + b"draw", b"wave:Ca" + b"lm",
            PREFIX.upper() + b"_VALUE", PREFIX.upper() + b"-TASK",
        ]
        (self.repo / "names.txt").write_bytes(b"\n".join(terms))
        self.commit()
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stderr)
        for number in range(1, len(terms) + 1):
            self.assertIn(f"names.txt':{number}\n", result.stdout)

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


if __name__ == "__main__":
    unittest.main()
