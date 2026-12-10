"""Reading the background service state: its record file, its pid and its log.

Nothing here changes the service; the window decides what to do with what it
finds.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any

from dialogs import DIALOG_SINK

# --------------------------------------------------------------------------
# HTTP service helpers
# --------------------------------------------------------------------------
TOKEN_ENV = "DSH_SSH_HTTP_TOKEN"


SERVICE_RECORD = "serve.json"


SERVICE_LOG = "serve.log"


def service_paths(config_path: Path) -> tuple[Path, Path]:
    """Where the running-service record and its log live."""
    return config_path.parent / SERVICE_RECORD, config_path.parent / SERVICE_LOG


def read_service_record(config_path: Path) -> dict | None:
    record, _log = service_paths(config_path)
    if not record.exists():
        return None
    try:
        data = json.loads(record.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def pid_alive(pid: Any) -> bool:
    """Whether a pid exists.

    Windows is asked through Win32 (`OpenProcess` + `GetExitCodeProcess`)
    because `os.kill(pid, 0)` is not a liveness check there: any signal value
    other than the two console events terminates the process, and a probe must
    never kill the server it is inspecting.
    """
    if not isinstance(pid, int) or pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def probe_health(url: str, timeout: float = 1.2) -> dict:
    """Ask the server's /healthz; returns {'ok': bool, ...}."""
    base = url.rsplit("/mcp", 1)[0] if "/mcp" in url else url
    try:
        with urllib.request.urlopen(f"{base}/healthz", timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return {"ok": True, "sessions": payload.get("sessions", 0)}
    except Exception as error:  # noqa: BLE001 - any failure means "not healthy"
        return {"ok": False, "reason": str(error)}


def tail_text(path: Path, limit: int = 20000) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return text[-limit:]


# --------------------------------------------------------------------------
# dialogs
#
# Every dialog goes through these three wrappers, so a scripted run can record
# them instead of blocking on a modal window (see `DIALOG_SINK`).
# --------------------------------------------------------------------------
