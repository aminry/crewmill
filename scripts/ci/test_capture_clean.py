"""Run with python3-pil on the same host that prepares the download."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from runpy import run_path
from unittest.mock import patch

from PIL import Image, PngImagePlugin

clean = run_path(str(Path(__file__).with_name("capture-clean.py")))["clean"]


class CleanTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP"))
        self.addCleanup(scratch.cleanup)
        self.source = Path(scratch.name) / "capture"
        self.source.mkdir()
        self.output = self.source.parent / "downloads"
        self.receipt = self.source / "result.json"
        self.receipt.write_text(json.dumps({"exit": 1, "status": "@person G5 PASS ::notice::"}))
        self.image = self.source / "inbox.png"
        data = PngImagePlugin.PngInfo()
        data.add_text("payload", "@person")
        Image.new("RGBA", (1440, 900), (0, 0, 0, 0)).save(self.image, pnginfo=data)

    @patch("subprocess.check_output", return_value=b"Inbox @ Tonight @")
    def test_reconstructs_pixels_and_text(self, _ocr):
        clean(self.source, self.output)
        self.assertEqual((self.output / "result.txt").read_text(), "Tonight / Inbox\nInbox ask missing\n")
        with Image.open(self.output / "inbox.png") as image:
            self.assertFalse(image.info)
            self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))

    @patch("subprocess.check_output", return_value=b"user@example.invalid")
    def test_withholds_suspect_image(self, _ocr):
        clean(self.source, self.output)
        self.assertFalse((self.output / "inbox.png").exists())
        self.assertIn("withheld", (self.output / "result.txt").read_text())

    def test_rejects_links_and_oversized_files(self):
        target = self.source / "target"
        self.image.rename(target)
        self.image.symlink_to(target)
        with self.assertRaises(ValueError):
            clean(self.source, self.output)
        self.assertFalse((self.output / "result.txt").exists())
        self.receipt.write_bytes(bytes(4097))
        with self.assertRaises(ValueError):
            clean(self.source, self.output)


if __name__ == "__main__":
    unittest.main()
