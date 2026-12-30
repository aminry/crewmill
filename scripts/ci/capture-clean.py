"""Release only the synthetic, offline Inbox fixture and a fixed assertion result."""

import json
import os
import re
import stat
import subprocess
from pathlib import Path

from PIL import Image


def ordinary(path, limit):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
        raise ValueError("Unsafe capture file")
    return path


def clean(source, output):
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ValueError("Unsafe capture directory")
    receipt = json.loads(ordinary(source / "result.json", 4096).read_bytes())
    status = {0: "Inbox ask visible", 1: "Inbox ask missing", 2: "Capture unavailable"}[
        receipt["exit"]
    ]
    output.mkdir()
    if receipt["exit"] in (0, 1):
        path = ordinary(source / "inbox.png", 8 * 1024 * 1024)
        with Image.open(path, formats=["PNG"]) as image:
            if image.size != (1440, 900) or image.n_frames != 1:
                raise ValueError("Unexpected screenshot")
            pixels = Image.new("RGB", image.size, "white")
            rgba = image.convert("RGBA")
            pixels.paste(rgba, mask=rgba.getchannel("A"))
        # Strip all ancillary data. OCR supplements isolation from live data.
        target = output / "inbox.png"
        pixels.save(target)
        text = subprocess.check_output(
            ["tesseract", str(target), "stdout"], timeout=30, stderr=subprocess.DEVNULL
        ).decode()
        if re.search(
            r"(?i)[\w.+%-]+@[\w.-]+|://|password|bearer|private.key|api.key|token|gh[pousr]_|[a-z0-9_-]{32,}",
            text,
        ):
            target.unlink()
            status = "Screenshot withheld"
    (output / "result.txt").write_text("Tonight / Inbox\n" + status + "\n")


if __name__ == "__main__":
    clean(Path(os.environ["RUNNER_TEMP"]) / "capture", Path("downloads"))
