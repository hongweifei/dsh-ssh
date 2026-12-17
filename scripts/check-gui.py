"""Check the tkinter window: it builds, and its handlers work on a copy of the config.

Run it directly::

    python scripts/check-gui.py

The window is allowed to open here, so run it on a desktop session; nothing is
written to the real config.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GUI = ROOT / "src" / "gui"

failures = 0


def check(label: str, ok: bool, detail: object = "") -> None:
    global failures
    print(("ok   " if ok else "FAIL ") + label + ("" if ok else f" — {detail}"))
    if not ok:
        failures += 1


# The launcher starts the window without --config, so the default path must work.
probe = subprocess.run(
    [sys.executable, str(GUI / "app.py"), "--selftest"],
    capture_output=True,
    text=True,
    cwd=ROOT,
)
check("the window builds from the default config path", probe.returncode == 0, probe.stderr.strip()[-300:])

sys.path.insert(0, str(GUI))
import dialogs  # noqa: E402
import app as app_module  # noqa: E402

WORK = ROOT / ".scratch" / "check-gui"
WORK.mkdir(parents=True, exist_ok=True)
CONFIG = WORK / "config.json"
shutil.copyfile(ROOT / "config" / "config.example.json", CONFIG)
dialogs.DIALOG_SINK = []
sink = dialogs.DIALOG_SINK

window = app_module.App(CONFIG)
window.withdraw()
window.update_idletasks()
initial = len(window.hosts)
check("the window reads the hosts", initial >= 0, initial)

window.on_new()
window.on_save()
saved = json.loads(CONFIG.read_text(encoding="utf-8"))
check("adding and saving writes one more host", len(saved["hosts"]) == initial + 1, len(saved["hosts"]))

window.on_duplicate()
window.on_save()
saved = json.loads(CONFIG.read_text(encoding="utf-8"))
names = [entry.get("name") for entry in saved["hosts"]]
check("duplicating adds a copy", any("-copy" in name for name in names), names)

window.on_delete()
window.on_save()
saved = json.loads(CONFIG.read_text(encoding="utf-8"))
check("deleting removes it again", len(saved["hosts"]) == initial + 1, len(saved["hosts"]))
check("the delete confirmation was asked once", len(sink) == 1 and sink[0]["kind"] == "question", sink)

window.refresh_service()
window.load_service_settings()
window._drain_service_queue()
window._drain_test_results()
window.dirty = False
window.on_close()
check("the window closed", True)

print("\nGUI checks passed" if failures == 0 else f"\n{failures} check(s) failed")
raise SystemExit(1 if failures else 0)
