"""Reading and writing ``config.json``.

The file is the shared contract of all three front ends, so the window keeps the
same rules: only known fields are touched, and everything else is written back as
it was found.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

from choices import HOST_FIELDS, TOP_FIELDS

PROGRAM_DIR = Path(__file__).resolve().parent.parent.parent

# --------------------------------------------------------------------------
# config file
# --------------------------------------------------------------------------
def default_config_path() -> Path:
    """`config/config.json` under the program folder, overridable by $DSH_SSH_CONFIG."""
    override = os.environ.get("DSH_SSH_CONFIG")
    if override:
        return Path(override).expanduser().resolve()
    return PROGRAM_DIR / "config" / "config.json"


def read_config(path: Path) -> dict:
    """Load the config object; a missing or empty file yields an empty config."""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    if not text.strip():
        return {}
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError(f"{path} 不是合法 JSON：{error}") from error
    if not isinstance(data, dict):
        raise ValueError(f"{path} 的顶层必须是 JSON 对象")
    return data


def ordered(data: dict, fields: list[str]) -> dict:
    """Known keys first, then any extra keys in their original order."""
    result = {key: data[key] for key in fields if key in data}
    result.update({key: value for key, value in data.items() if key not in result})
    return result


def clean_host(entry: dict) -> dict:
    """Drop empty values so the file stays readable."""
    cleaned = {}
    for key, value in entry.items():
        if value is None or value == "":
            continue
        if isinstance(value, list) and not value:
            continue
        cleaned[key] = value
    return cleaned


def write_config(path: Path, data: dict) -> None:
    """Write atomically, with a per-write temp file and retries for Windows locks.

    A temp file carries the process id and a timestamp so concurrent saves cannot
    collide, and is removed on every exit path. A brief retry covers the case
    where an editor or antivirus holds the target open while it is replaced.
    """
    payload = dict(data)
    hosts = payload.get("hosts")
    if isinstance(hosts, list):
        payload["hosts"] = [ordered(clean_host(entry), HOST_FIELDS) for entry in hosts]
    text = json.dumps(ordered(payload, TOP_FIELDS), ensure_ascii=False, indent=2) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)

    temporary = path.parent / f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp"
    try:
        with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        last_error: OSError | None = None
        for attempt in range(6):
            try:
                os.replace(temporary, path)
                return
            except PermissionError as error:
                # Windows refuses the replace while another handle is open
                # (editor, antivirus scan, file indexer).
                last_error = error
                time.sleep(0.05 * (attempt + 1))
        raise last_error if last_error is not None else OSError("replace failed")
    finally:
        # Never leave a temp file behind, whatever the outcome.
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
