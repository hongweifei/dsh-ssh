#!/usr/bin/env python3
"""tkinter configuration window for dsh-ssh.

Edits the same ``config.json`` the MCP server and the CLI read, so the three
front ends never disagree. No web server, no browser, just a local window.

Run it directly::

    python src/gui/app.py [--config <path>]

or through the Node entry point, which finds a Python that has tkinter::

    node cli.js gui
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

import tkinter as tk
from tkinter import filedialog, messagebox, ttk

PROGRAM_DIR = Path(__file__).resolve().parent.parent.parent

OS_CHOICES = ["auto", "linux", "macos", "windows"]
OS_LABELS = {
    "auto": "自动检测",
    "linux": "Linux",
    "macos": "macOS",
    "windows": "Windows (cmd.exe)",
}
AUTH_CHOICES = ["agent", "key", "password"]
AUTH_LABELS = {
    "agent": "自动（ssh-agent / ~/.ssh/config）",
    "key": "私钥文件",
    "password": "密码",
}
SECRET_CHOICES = ["inline", "env", "file"]
SECRET_LABELS = {
    "inline": "直接填写（明文保存在 config.json）",
    "env": "环境变量",
    "file": "密码文件",
}
ENCODING_CHOICES = ["auto", "utf8", "gbk"]
SESSION_CHOICES = ["auto", "off"]

# Keys the form owns; anything else in the file is preserved on save.
HOST_FIELDS = [
    "name", "host", "port", "username", "description", "os", "auth",
    "identityFile", "password", "passwordEnv", "passwordFile",
    "knownHostsFile", "strictHostKeyChecking", "extraOptions",
    "connectTimeoutSec", "commandTimeoutMs",
]
TOP_FIELDS = [
    "hosts", "commandTimeoutMs", "connectTimeoutSec", "maxOutputBytes",
    "remoteEncoding", "sessionMode", "sessionIdleMs", "scpMode",
    "sshPath", "scpPath", "strictHostKeyChecking", "askpassPath",
]


# --------------------------------------------------------------------------
# config file
# --------------------------------------------------------------------------
def default_config_path() -> Path:
    """config.json beside mcp.js, overridable by $DSH_SSH_CONFIG."""
    override = os.environ.get("DSH_SSH_CONFIG")
    if override:
        return Path(override).expanduser().resolve()
    return PROGRAM_DIR / "config.json"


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
    """Write atomically, with a unique temp file and retries for Windows locks.

    A fixed temp name (`config.json.tmp`) is unsafe: if a write is interrupted,
    the leftover file makes every later save fail with WinError 5, and that is
    exactly what happened. A per-write unique name cannot collide, and a brief
    retry covers the case where an editor or antivirus holds the target open.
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


def secret_source(entry: dict) -> str:
    if entry.get("password"):
        return "inline"
    if entry.get("passwordEnv"):
        return "env"
    if entry.get("passwordFile"):
        return "file"
    return "inline"


def label_of(mapping: dict, value: str, fallback: str) -> str:
    return mapping.get(value, fallback)


def key_of(mapping: dict, label: str, allowed: list[str], fallback: str) -> str:
    for key, text in mapping.items():
        if text == label:
            return key
    return label if label in allowed else fallback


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
DIALOG_SINK = None


def _show(kind: str, title: str, message: str, parent, default: bool = False) -> bool:
    if DIALOG_SINK is not None:
        DIALOG_SINK.append({"kind": kind, "title": title, "message": str(message)})
        return default
    if kind == "error":
        messagebox.showerror(title, message, parent=parent)
    elif kind == "info":
        messagebox.showinfo(title, message, parent=parent)
    else:
        return messagebox.askyesno(title, message, parent=parent)
    return default


def show_error(title: str, message: str, parent=None) -> None:
    _show("error", title, message, parent)


def show_info(title: str, message: str, parent=None) -> None:
    _show("info", title, message, parent)


def ask_yes(title: str, message: str, parent=None) -> bool:
    return _show("question", title, message, parent, default=True)


# --------------------------------------------------------------------------
# widget helpers
# --------------------------------------------------------------------------
class ScrollableForm(ttk.Frame):
    """A vertically scrollable container, so the form fits small screens."""

    def __init__(self, master):
        super().__init__(master)
        self.canvas = tk.Canvas(self, borderwidth=0, highlightthickness=0)
        self.inner = ttk.Frame(self.canvas, padding=12)
        self.scroll = ttk.Scrollbar(self, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=self.scroll.set)
        self.canvas.grid(row=0, column=0, sticky="nsew")
        self.scroll.grid(row=0, column=1, sticky="ns")
        self.rowconfigure(0, weight=1)
        self.columnconfigure(0, weight=1)
        window = self.canvas.create_window((0, 0), window=self.inner, anchor="nw")
        self.inner.bind("<Configure>", lambda _event: self.canvas.configure(scrollregion=self.canvas.bbox("all")))
        self.canvas.bind("<Configure>", lambda event: self.canvas.itemconfigure(window, width=event.width))
        self.canvas.bind_all("<MouseWheel>", self._on_wheel)

    def _on_wheel(self, event):
        if self.winfo_ismapped():
            self.canvas.yview_scroll(int(-event.delta / 120), "units")

    def body(self) -> ttk.Frame:
        return self.inner


# --------------------------------------------------------------------------
# host form
# --------------------------------------------------------------------------
class HostForm(ttk.Frame):
    """The right-hand editor for one host."""

    def __init__(self, master, on_change):
        super().__init__(master)
        self.on_change = on_change
        self.loading = False
        self.vars = {
            "name": tk.StringVar(),
            "host": tk.StringVar(),
            "port": tk.StringVar(value="22"),
            "username": tk.StringVar(),
            "description": tk.StringVar(),
            "os": tk.StringVar(value=OS_LABELS["auto"]),
            "auth": tk.StringVar(value=AUTH_LABELS["agent"]),
            "identityFile": tk.StringVar(),
            "password": tk.StringVar(),
            "passwordEnv": tk.StringVar(),
            "passwordFile": tk.StringVar(),
            "secret": tk.StringVar(value=SECRET_LABELS["inline"]),
        }
        self._build()
        for variable in self.vars.values():
            variable.trace_add("write", self._touched)

    # -- construction ----------------------------------------------------
    def _build(self):
        self.columnconfigure(0, weight=1)
        self.rowconfigure(0, weight=1)
        self.scroll = ScrollableForm(self)
        self.scroll.grid(row=0, column=0, sticky="nsew")
        body = self.scroll.body()
        body.columnconfigure(1, weight=1)
        self.body = body
        row = 0

        def label(text):
            nonlocal row
            ttk.Label(body, text=text).grid(row=row, column=0, sticky="w", pady=3, padx=(0, 12))

        def entry(key, **kwargs):
            nonlocal row
            label(kwargs.pop("caption"))
            widget = ttk.Entry(body, textvariable=self.vars[key], **kwargs)
            widget.grid(row=row, column=1, sticky="ew", pady=3)
            row += 1
            return widget

        self.name_entry = entry("name", caption="别名")
        entry("host", caption="地址")
        entry("port", caption="端口", width=8)
        entry("username", caption="登录用户")
        entry("description", caption="备注")

        label("系统类型")
        self.os_box = ttk.Combobox(
            body, textvariable=self.vars["os"], state="readonly",
            values=[OS_LABELS[item] for item in OS_CHOICES], width=28,
        )
        self.os_box.grid(row=row, column=1, sticky="w", pady=3)
        row += 1

        label("认证方式")
        self.auth_box = ttk.Combobox(
            body, textvariable=self.vars["auth"], state="readonly",
            values=[AUTH_LABELS[item] for item in AUTH_CHOICES], width=28,
        )
        self.auth_box.grid(row=row, column=1, sticky="w", pady=3)
        row += 1

        # Private key path, shown only for auth=key.
        self.identity_frame = ttk.Frame(body)
        self.identity_frame.columnconfigure(1, weight=1)
        ttk.Label(self.identity_frame, text="私钥路径").grid(row=0, column=0, sticky="w", padx=(0, 12))
        ttk.Entry(self.identity_frame, textvariable=self.vars["identityFile"]).grid(row=0, column=1, sticky="ew")
        ttk.Button(self.identity_frame, text="浏览…", command=self.pick_identity).grid(row=0, column=2, padx=(6, 0))
        self.identity_frame.grid(row=row, column=0, columnspan=2, sticky="ew", pady=3)
        self.identity_row = row
        row += 1

        # Secret block, shown only for auth=password.
        self.secret_frame = ttk.LabelFrame(body, text="口令", padding=8)
        self.secret_frame.columnconfigure(1, weight=1)
        self.secret_box = ttk.Combobox(
            self.secret_frame, textvariable=self.vars["secret"], state="readonly",
            values=[SECRET_LABELS[item] for item in SECRET_CHOICES],
        )
        self.secret_box.grid(row=0, column=0, columnspan=2, sticky="ew", pady=(0, 6))
        ttk.Label(self.secret_frame, text="值").grid(row=1, column=0, sticky="w", padx=(0, 12))
        self.secret_entry = ttk.Entry(self.secret_frame)
        self.secret_entry.grid(row=1, column=1, sticky="ew")
        ttk.Label(
            self.secret_frame,
            text="环境变量 / 密码文件填名称或路径；直接填写会以明文写进 config.json",
            foreground="#888888", wraplength=330,
        ).grid(row=2, column=0, columnspan=2, sticky="w", pady=(6, 0))
        self.secret_frame.grid(row=row, column=0, columnspan=2, sticky="ew", pady=4)
        self.secret_row = row
        row += 1

        self.extra_frame = ttk.LabelFrame(body, text="其他（保持原样）", padding=8)
        self.extra_frame.columnconfigure(0, weight=1)
        ttk.Label(
            self.extra_frame,
            text="extraOptions / knownHostsFile / strictHostKeyChecking 等字段只在文件里改，这里不改动它们。",
            foreground="#888888", wraplength=330,
        ).grid(row=0, column=0, sticky="w")
        self.extra_frame.grid(row=row, column=0, columnspan=2, sticky="ew", pady=4)
        row += 1

        self.os_box.bind("<<ComboboxSelected>>", lambda _event: self.refresh())
        self.auth_box.bind("<<ComboboxSelected>>", lambda _event: self.refresh())
        self.secret_box.bind("<<ComboboxSelected>>", lambda _event: self.refresh())
        self.refresh()

    # -- state -----------------------------------------------------------
    def _touched(self, *_args):
        if not self.loading:
            self.on_change()

    def pick_identity(self):
        chosen = filedialog.askopenfilename(
            title="选择私钥文件", initialdir=str(Path.home() / ".ssh"),
        )
        if chosen:
            self.vars["identityFile"].set(chosen)

    def os_value(self) -> str:
        return key_of(OS_LABELS, self.vars["os"].get(), OS_CHOICES, "auto")

    def auth_value(self) -> str:
        return key_of(AUTH_LABELS, self.vars["auth"].get(), AUTH_CHOICES, "agent")

    def secret_value(self) -> str:
        return key_of(SECRET_LABELS, self.vars["secret"].get(), SECRET_CHOICES, "inline")

    def refresh(self):
        """Show only the fields that matter for the chosen auth/secret.

        This only moves widgets around; the value traces already report edits, so
        a refresh during loading must not look like a change.
        """
        self.identity_frame.grid() if self.auth_value() == "key" else self.identity_frame.grid_remove()
        if self.auth_value() == "password":
            self.secret_frame.grid()
            source = self.secret_value()
            if source == "env":
                self.secret_entry.configure(textvariable=self.vars["passwordEnv"], show="")
            elif source == "file":
                self.secret_entry.configure(textvariable=self.vars["passwordFile"], show="")
            else:
                self.secret_entry.configure(textvariable=self.vars["password"], show="*")
        else:
            self.secret_frame.grid_remove()

    def load(self, entry: dict):
        self.loading = True
        self.master.loading = True
        try:
            for key in ("name", "host", "username", "description", "identityFile",
                        "password", "passwordEnv", "passwordFile"):
                self.vars[key].set(str(entry.get(key, "") or ""))
            self.vars["port"].set(str(entry.get("port", 22)))
            os_value = entry.get("os", "auto")
            self.vars["os"].set(label_of(OS_LABELS, os_value, os_value))
            auth_value = entry.get("auth", "agent")
            self.vars["auth"].set(label_of(AUTH_LABELS, auth_value, auth_value))
            self.vars["secret"].set(SECRET_LABELS[secret_source(entry)])
            self.refresh()
        finally:
            self.loading = False
            self.master.loading = False

    def current(self, previous: dict | None = None) -> dict:
        """Build the host entry, keeping fields the form does not show."""
        entry = dict(previous or {})
        name = self.vars["name"].get().strip()
        if name == "":
            raise ValueError("别名不能为空")
        entry["name"] = name
        host = self.vars["host"].get().strip()
        if host:
            entry["host"] = host
        else:
            entry.pop("host", None)
        username = self.vars["username"].get().strip()
        if username:
            entry["username"] = username
        else:
            entry.pop("username", None)
        description = self.vars["description"].get().strip()
        if description:
            entry["description"] = description
        else:
            entry.pop("description", None)
        entry["os"] = self.os_value()
        entry["auth"] = self.auth_value()
        text = self.vars["port"].get().strip() or "22"
        try:
            port = int(text)
        except ValueError:
            raise ValueError(f"端口必须是数字（当前是 {text!r}）") from None
        if not 1 <= port <= 65535:
            raise ValueError("端口需在 1–65535 之间")
        entry["port"] = port

        # Only the field matching the chosen auth survives: a stale password on a
        # key host, or a key path on a password host, only confuses the reader.
        for key in ("identityFile", "password", "passwordEnv", "passwordFile"):
            entry.pop(key, None)
        if entry["auth"] == "key":
            identity = self.vars["identityFile"].get().strip()
            if identity:
                entry["identityFile"] = identity
        elif entry["auth"] == "password":
            source = self.secret_value()
            if source == "env":
                value = self.vars["passwordEnv"].get().strip()
                if value:
                    entry["passwordEnv"] = value
            elif source == "file":
                value = self.vars["passwordFile"].get().strip()
                if value:
                    entry["passwordFile"] = value
            else:
                value = self.vars["password"].get()
                if value:
                    entry["password"] = value
        return clean_host(entry)


# --------------------------------------------------------------------------
# main window
# --------------------------------------------------------------------------
class App(tk.Tk):
    """Host list on the left, editor on the right, global settings below."""

    def __init__(self, config_path: Path):
        super().__init__()
        self.config_path = config_path
        self.raw: dict[str, Any] = {}
        self.hosts: list[dict] = []
        self.selected = -1
        self.dirty = False
        self.loading = False
        self.title("dsh-ssh 主机配置")
        self.geometry("1280x720")
        self.minsize(1040, 580)
        self._build()
        self.reload()

    # -- layout ----------------------------------------------------------
    def _build(self):
        style = ttk.Style(self)
        for theme in ("vista", "winnative", "clam"):
            if theme in style.theme_names():
                style.theme_use(theme)
                break
        # Created before any widget, because the form reports changes while it is
        # still being constructed.
        self.status = tk.StringVar(value="")
        self.columnconfigure(0, weight=1)
        self.rowconfigure(1, weight=1)

        header = ttk.Frame(self, padding=(12, 10, 12, 4))
        header.grid(row=0, column=0, sticky="ew")
        header.columnconfigure(1, weight=1)
        ttk.Label(header, text="配置文件").grid(row=0, column=0, sticky="w", padx=(0, 8))
        self.path_var = tk.StringVar(value=str(self.config_path))
        ttk.Entry(header, textvariable=self.path_var, state="readonly").grid(row=0, column=1, sticky="ew")
        ttk.Button(header, text="打开目录", command=self.open_folder).grid(row=0, column=2, padx=(6, 0))
        ttk.Button(header, text="换一个文件…", command=self.choose_file).grid(row=0, column=3, padx=(6, 0))

        # Two pages: the hosts editor and the HTTP service console. Both live in
        # the same window, because "edit hosts" and "run the server that uses
        # them" are one job.
        self.notebook = ttk.Notebook(self)
        self.notebook.grid(row=1, column=0, sticky="nsew", padx=8, pady=(0, 4))

        hosts_page = ttk.Frame(self.notebook, padding=(4, 6, 4, 0))
        hosts_page.columnconfigure(0, weight=1)
        hosts_page.rowconfigure(0, weight=1)
        self.notebook.add(hosts_page, text="  主机  ")
        self.notebook.bind("<<NotebookTabChanged>>", self.on_tab_changed)

        body = ttk.Frame(hosts_page)
        body.grid(row=0, column=0, sticky="nsew")
        # The list keeps a fixed width so its columns are never squeezed to
        # ellipses; the editor takes the remaining space.
        body.columnconfigure(0, weight=0, minsize=720)
        body.columnconfigure(1, weight=1)
        body.rowconfigure(0, weight=1)

        left = ttk.Frame(body)
        left.grid(row=0, column=0, sticky="nsew", padx=(0, 12))
        left.columnconfigure(0, weight=1)
        left.rowconfigure(0, weight=1)
        # A Treeview rather than a Listbox: three columns stay readable instead
        # of one truncated line per host.
        columns = ("host", "auth")
        self.tree = ttk.Treeview(
            left, columns=columns, show="tree headings", selectmode="browse", height=12,
        )
        self.tree.heading("#0", text="别名")
        self.tree.heading("host", text="地址")
        self.tree.heading("auth", text="认证")
        self.tree.column("#0", width=180, minwidth=130, stretch=False)
        self.tree.column("host", width=270, minwidth=180, stretch=True)
        self.tree.column("auth", width=110, minwidth=100, stretch=False, anchor="center")
        self.tree.grid(row=0, column=0, sticky="nsew")
        self.tree.bind("<<TreeviewSelect>>", self.on_select)
        scroll = ttk.Scrollbar(left, orient="vertical", command=self.tree.yview)
        scroll.grid(row=0, column=1, sticky="ns")
        self.tree.configure(yscrollcommand=scroll.set)

        buttons = ttk.Frame(left)
        buttons.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(8, 0))
        ttk.Button(buttons, text="新建", command=self.on_new).pack(side="left")
        ttk.Button(buttons, text="删除", command=self.on_delete).pack(side="left", padx=(6, 0))
        ttk.Button(buttons, text="复制", command=self.on_duplicate).pack(side="left", padx=(6, 0))

        right = ttk.Frame(body)
        right.grid(row=0, column=1, sticky="nsew")
        right.columnconfigure(0, weight=1)
        right.rowconfigure(0, weight=1)
        self.form = HostForm(right, self.mark_dirty)
        self.form.grid(row=0, column=0, sticky="nsew")
        self.form.grid_remove()

        self.placeholder = ttk.Label(
            right, text="左侧选一台主机，或点「新建」添加", foreground="#888888",
        )
        self.placeholder.grid(row=0, column=0, sticky="n")

        settings = ttk.LabelFrame(hosts_page, text="全局设置", padding=10)
        settings.grid(row=1, column=0, sticky="ew", pady=(6, 0))
        for column in (1, 3, 5, 7):
            settings.columnconfigure(column, weight=1)
        self.timeout_var = tk.StringVar(value="60000")
        self.encoding_var = tk.StringVar(value="auto")
        self.session_var = tk.StringVar(value="auto")
        self.idle_var = tk.StringVar(value="300000")
        ttk.Label(settings, text="命令超时(ms)").grid(row=0, column=0, sticky="w")
        ttk.Entry(settings, textvariable=self.timeout_var, width=10).grid(row=0, column=1, sticky="w", padx=(6, 16))
        ttk.Label(settings, text="输出编码").grid(row=0, column=2, sticky="w")
        ttk.Combobox(settings, textvariable=self.encoding_var, state="readonly", width=8,
                     values=ENCODING_CHOICES).grid(row=0, column=3, sticky="w", padx=(6, 16))
        ttk.Label(settings, text="常驻会话").grid(row=0, column=4, sticky="w")
        ttk.Combobox(settings, textvariable=self.session_var, state="readonly", width=8,
                     values=SESSION_CHOICES).grid(row=0, column=5, sticky="w", padx=(6, 16))
        ttk.Label(settings, text="空闲关闭(ms)").grid(row=0, column=6, sticky="w")
        ttk.Entry(settings, textvariable=self.idle_var, width=10).grid(row=0, column=7, sticky="w", padx=(6, 0))
        for variable in (self.timeout_var, self.encoding_var, self.session_var, self.idle_var):
            variable.trace_add("write", lambda *_: self.mark_dirty())

        footer = ttk.Frame(self, padding=(12, 6, 12, 12))
        footer.grid(row=2, column=0, sticky="ew")
        footer.columnconfigure(0, weight=1)
        ttk.Label(footer, textvariable=self.status, foreground="#666666").grid(row=0, column=0, sticky="w")
        ttk.Button(footer, text="重新载入", command=self.reload).grid(row=0, column=1, padx=(6, 0))
        self.test_button = ttk.Button(footer, text="测试连接", command=self.on_test)
        self.test_button.grid(row=0, column=2, padx=(6, 0))
        ttk.Button(footer, text="保存", command=self.on_save).grid(row=0, column=3, padx=(6, 0))
        self.bind("<Control-s>", lambda _event: self.on_save())
        self.protocol("WM_DELETE_WINDOW", self.on_close)
        self._build_service_page()

    # -- service page ----------------------------------------------------
    def _build_service_page(self):
        """The HTTP service console: start/stop, live status, endpoint, log."""
        page = ttk.Frame(self.notebook, padding=(12, 10, 12, 6))
        page.columnconfigure(0, weight=1)
        page.rowconfigure(3, weight=1)
        self.notebook.add(page, text="  服务  ")
        self.service_page = page

        status_box = ttk.LabelFrame(page, text="状态", padding=10)
        status_box.grid(row=0, column=0, sticky="ew")
        status_box.columnconfigure(1, weight=1)
        self.service_dot = ttk.Label(status_box, text="●", foreground="#999999", font=("", 14))
        self.service_dot.grid(row=0, column=0, sticky="w", padx=(0, 8))
        self.service_state = tk.StringVar(value="未运行")
        ttk.Label(status_box, textvariable=self.service_state, font=("", 10, "bold")).grid(
            row=0, column=1, sticky="w",
        )
        self.service_detail = tk.StringVar(value="点「启动服务」开始；MCP 客户端通过下面的地址接入。")
        ttk.Label(status_box, textvariable=self.service_detail, foreground="#666666").grid(
            row=1, column=0, columnspan=2, sticky="w", pady=(4, 0),
        )
        self.endpoint_var = tk.StringVar(value="")
        endpoint_row = ttk.Frame(status_box)
        endpoint_row.grid(row=2, column=0, columnspan=2, sticky="ew", pady=(8, 0))
        endpoint_row.columnconfigure(0, weight=1)
        ttk.Entry(endpoint_row, textvariable=self.endpoint_var, state="readonly").grid(row=0, column=0, sticky="ew")
        ttk.Button(endpoint_row, text="复制", width=6, command=self.copy_endpoint).grid(row=0, column=1, padx=(6, 0))
        ttk.Button(endpoint_row, text="测试", width=6, command=self.test_endpoint).grid(row=0, column=2, padx=(6, 0))

        options = ttk.LabelFrame(page, text="启动参数", padding=10)
        options.grid(row=1, column=0, sticky="ew", pady=(8, 0))
        options.columnconfigure(1, weight=1)
        options.columnconfigure(3, weight=1)
        self.svc_host_var = tk.StringVar(value="127.0.0.1")
        self.svc_port_var = tk.StringVar(value="8765")
        self.svc_token_var = tk.StringVar(value="")
        # Off by default: persisting a token writes it to config.json in clear
        # text, which must be a deliberate choice, not a side effect of clicking
        # "start".
        self.svc_remember_var = tk.BooleanVar(value=False)
        ttk.Label(options, text="监听地址").grid(row=0, column=0, sticky="w")
        ttk.Entry(options, textvariable=self.svc_host_var, width=16).grid(row=0, column=1, sticky="w", padx=(6, 16))
        ttk.Label(options, text="端口").grid(row=0, column=2, sticky="w")
        ttk.Entry(options, textvariable=self.svc_port_var, width=10).grid(row=0, column=3, sticky="w", padx=(6, 0))
        ttk.Label(options, text="访问令牌").grid(row=1, column=0, sticky="w", pady=(8, 0))
        self.svc_token_entry = ttk.Entry(options, textvariable=self.svc_token_var, show="*")
        self.svc_token_entry.grid(row=1, column=1, columnspan=2, sticky="ew", padx=(6, 16), pady=(8, 0))
        ttk.Checkbutton(
            options, variable=self.svc_remember_var, text="记住令牌（只存本机 config.json，明文）",
        ).grid(row=1, column=3, sticky="w", pady=(8, 0))
        ttk.Label(
            options,
            text="留空表示不校验令牌；非本机监听时建议填写。令牌通过环境变量传给服务进程，不出现在命令行里。",
            foreground="#888888", wraplength=760,
        ).grid(row=2, column=0, columnspan=4, sticky="w", pady=(8, 0))

        buttons = ttk.Frame(page)
        buttons.grid(row=2, column=0, sticky="ew", pady=(10, 6))
        self.start_button = ttk.Button(buttons, text="启动服务", command=self.on_service_start)
        self.start_button.pack(side="left")
        self.stop_button = ttk.Button(buttons, text="停止服务", command=self.on_service_stop, state="disabled")
        self.stop_button.pack(side="left", padx=(6, 0))
        ttk.Button(buttons, text="刷新状态", command=self.refresh_service).pack(side="left", padx=(6, 0))
        ttk.Button(buttons, text="写入客户端配置…", command=self.on_write_client).pack(side="left", padx=(6, 0))
        self.svc_autorefresh = tk.BooleanVar(value=True)
        ttk.Checkbutton(buttons, variable=self.svc_autorefresh, text="自动刷新").pack(side="left", padx=(12, 0))

        log_box = ttk.LabelFrame(page, text="服务日志", padding=6)
        log_box.grid(row=3, column=0, sticky="nsew")
        log_box.columnconfigure(0, weight=1)
        log_box.rowconfigure(0, weight=1)
        self.service_log = tk.Text(log_box, height=10, wrap="none", state="disabled", font=("Consolas", 9))
        self.service_log.grid(row=0, column=0, sticky="nsew")
        log_scroll = ttk.Scrollbar(log_box, orient="vertical", command=self.service_log.yview)
        log_scroll.grid(row=0, column=1, sticky="ns")
        self.service_log.configure(yscrollcommand=log_scroll.set)
        log_scroll_x = ttk.Scrollbar(log_box, orient="horizontal", command=self.service_log.xview)
        log_scroll_x.grid(row=1, column=0, sticky="ew")
        self.service_log.configure(xscrollcommand=log_scroll_x.set)

        self.service_running = False
        self.service_busy = False
        self._service_timer = None
        # Worker threads never touch tkinter: they post results here and the main
        # thread pumps the queue. Calling `after()` from another thread raises
        # "main thread is not in main loop" and would strand the UI in "starting".
        self._service_queue: "queue.Queue[tuple[bool, str]]" = queue.Queue()
        self._test_results: "queue.Queue[tuple[bool, str]]" = queue.Queue()
        self._service_pump = None
        self.load_service_settings()
        self._pump_timer = None
        self._schedule_service_refresh()
        self._schedule_pump()

    def _schedule_service_refresh(self):
        """Poll the service while the window lives and auto-refresh is on."""
        self._service_timer = None
        try:
            on_service_tab = self.notebook.tab(self.notebook.select(), "text").strip() == "服务"
        except tk.TclError:
            on_service_tab = False
        if on_service_tab and self.svc_autorefresh.get() and not self.service_busy:
            self.refresh_service(from_timer=True)
        self._service_timer = self.after(4000, self._schedule_service_refresh)

    def _schedule_pump(self):
        """Drain worker results every 200ms so the UI reacts immediately."""
        self._pump_timer = None
        self._drain_service_queue()
        self._drain_test_results()
        self._pump_timer = self.after(200, self._schedule_pump)

    def _drain_service_queue(self):
        """Apply results posted by worker threads (main thread only)."""
        while True:
            try:
                ok, output = self._service_queue.get_nowait()
            except queue.Empty:
                return
            self._finish_service_action(ok, output)

    def _post_service_result(self, ok: bool, output: str):
        """Called from a worker thread: queue it, never touch tkinter here."""
        self._service_queue.put((ok, output))

    def load_service_settings(self):
        """Remembered start parameters, if the config carries them."""
        saved = self.raw.get("httpServe") if isinstance(self.raw.get("httpServe"), dict) else {}
        self.svc_host_var.set(str(saved.get("host", "127.0.0.1")))
        self.svc_port_var.set(str(saved.get("port", 8765)))
        self.svc_token_var.set(str(saved.get("token", "")))

    def save_service_settings(self):
        """Persist start parameters under `httpServe` (token included)."""
        if not self.svc_remember_var.get():
            return
        try:
            port = int(self.svc_port_var.get().strip() or 8765)
        except ValueError:
            port = 8765
        self.raw["httpServe"] = {
            "host": self.svc_host_var.get().strip() or "127.0.0.1",
            "port": port,
            "token": self.svc_token_var.get(),
        }
        try:
            write_config(self.config_path, self.raw)
        except OSError as error:
            show_error("无法保存", str(error), parent=self)

    def set_service_log(self, text: str):
        self.service_log.configure(state="normal")
        self.service_log.delete("1.0", "end")
        self.service_log.insert("1.0", text or "（还没有日志）")
        self.service_log.see("end")
        self.service_log.configure(state="disabled")

    def refresh_service(self, from_timer: bool = False):
        """Read the record, probe /healthz and repaint the service page."""
        if self.service_busy and from_timer:
            return
        record = read_service_record(self.config_path)
        record_path, log_path = service_paths(self.config_path)
        if record is None:
            self.service_running = False
            self.service_state.set("未运行")
            self.service_detail.set(f"点「启动服务」开始；记录文件 {record_path.name} 尚未生成。")
            self.service_dot.configure(foreground="#999999")
            self.endpoint_var.set("")
            self.start_button.configure(state="normal")
            self.stop_button.configure(state="disabled")
            self.set_service_log(tail_text(log_path, 8000))
            return
        alive = pid_alive(record.get("pid"))
        url = str(record.get("url", ""))
        if not alive:
            self.service_running = False
            self.service_state.set("已停止（上次的进程不在了）")
            self.service_detail.set(f"pid {record.get('pid')} 已退出；可以重新启动。日志末尾见下方。")
            self.service_dot.configure(foreground="#cc4444")
            self.endpoint_var.set(url)
            self.start_button.configure(state="normal")
            self.stop_button.configure(state="disabled")
            self.set_service_log(tail_text(log_path, 8000))
            return
        health = probe_health(url)
        self.service_running = health["ok"]
        if health["ok"]:
            self.service_state.set(f"运行中 pid {record.get('pid')}")
            self.service_detail.set(
                f"MCP 会话 {health.get('sessions', 0)} 个 · 启动于 {record.get('startedAt', '?')} · "
                f"认证 {'需要令牌' if record.get('tokenEnv') else '无'}"
            )
            self.service_dot.configure(foreground="#2e9e5b")
            self.start_button.configure(state="disabled")
            self.stop_button.configure(state="normal")
        else:
            self.service_state.set(f"进程在（pid {record.get('pid')}），但 /healthz 无响应")
            self.service_detail.set(str(health.get("reason", ""))[:200])
            self.service_dot.configure(foreground="#cc8844")
            self.start_button.configure(state="disabled")
            self.stop_button.configure(state="normal")
        self.endpoint_var.set(url)
        self.set_service_log(tail_text(log_path, 8000))

    def on_tab_changed(self, _event=None):
        try:
            current = self.notebook.tab(self.notebook.select(), "text").strip()
        except tk.TclError:
            return
        if current == "服务":
            self.refresh_service()

    def _set_service_busy(self, busy: bool):
        self.service_busy = busy
        state = "disabled" if busy else "normal"
        self.start_button.configure(state=state if not self.service_running else "disabled")
        self.stop_button.configure(state="normal" if self.service_running and not busy else "disabled")

    def on_service_start(self):
        if self.service_busy:
            return
        try:
            port = int(self.svc_port_var.get().strip() or 8765)
        except ValueError:
            show_error("端口不合法", "端口必须是数字。", parent=self)
            return
        if not 0 <= port <= 65535:
            show_error("端口不合法", "端口需在 0–65535 之间。", parent=self)
            return
        host = self.svc_host_var.get().strip() or "127.0.0.1"
        token = self.svc_token_var.get()
        if host not in ("127.0.0.1", "localhost", "::1") and token == "":
            if not ask_yes(
                "没有令牌",
                f"服务将监听 {host}（非本机地址）却不校验令牌，网络里任何人都能在这里跑 SSH 命令。\n\n仍要继续吗？",
                parent=self,
            ):
                return
        self.save_service_settings()
        self._set_service_busy(True)
        self.service_state.set("正在启动…")
        self.service_detail.set("等待 /healthz 响应")

        config_path = self.config_path

        def worker():
            node = shutil.which("node") or "node"
            args = [node, str(PROGRAM_DIR / "cli.js"), "serve", "start",
                    "--config", str(config_path), "--host", host, "--port", str(port)]
            env = dict(os.environ)
            if token:
                env[TOKEN_ENV] = token
                args.extend(["--token-env", TOKEN_ENV])
            try:
                result = subprocess.run(
                    args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                    cwd=str(PROGRAM_DIR), timeout=45, env=env,
                )
                output = ((result.stdout or "") + (result.stderr or "")).strip()
                ok = result.returncode == 0
            except Exception as error:  # noqa: BLE001 - shown in the dialog
                output = str(error)
                ok = False
            self._post_service_result(ok, output)

        threading.Thread(target=worker, daemon=True).start()

    def on_service_stop(self):
        if self.service_busy:
            return
        self._set_service_busy(True)
        self.service_state.set("正在停止…")
        config_path = self.config_path

        def worker():
            node = shutil.which("node") or "node"
            try:
                result = subprocess.run(
                    [node, str(PROGRAM_DIR / "cli.js"), "serve", "stop", "--config", str(config_path)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    cwd=str(PROGRAM_DIR), timeout=30,
                )
                output = ((result.stdout or "") + (result.stderr or "")).strip()
                ok = result.returncode == 0
            except Exception as error:  # noqa: BLE001
                output = str(error)
                ok = False
            self._post_service_result(ok, output)

        threading.Thread(target=worker, daemon=True).start()

    def _finish_service_action(self, ok: bool, output: str):
        self.service_busy = False
        self.refresh_service()
        if ok:
            self.set_status(" ".join(output.split())[:160])
        else:
            self.set_status(("服务操作失败 — " + " ".join(output.split()))[:200])
            show_error("服务操作失败", output or "未知错误", parent=self)

    def copy_endpoint(self):
        url = self.endpoint_var.get()
        if url == "":
            return
        self.clipboard_clear()
        self.clipboard_append(url)
        self.set_status(f"已复制 {url}")

    def test_endpoint(self):
        url = self.endpoint_var.get()
        if url == "":
            show_info("先启动服务", "服务还没启动，没有可测试的地址。", parent=self)
            return
        health = probe_health(url)
        if health["ok"]:
            show_info("连接正常", f"{url}\n会话 {health.get('sessions', 0)} 个", parent=self)
        else:
            show_error("连接失败", f"{url}\n{health.get('reason', '')}", parent=self)

    def on_write_client(self):
        """Register the running endpoint in Cursor / Claude Desktop config."""
        url = self.endpoint_var.get()
        if url == "":
            show_info("先启动服务", "启动服务后再写入客户端配置。", parent=self)
            return
        dialog = tk.Toplevel(self)
        dialog.title("写入客户端配置")
        dialog.transient(self)
        dialog.grab_set()
        dialog.resizable(False, False)
        frame = ttk.Frame(dialog, padding=14)
        frame.grid(row=0, column=0, sticky="nsew")
        frame.columnconfigure(1, weight=1)

        target = tk.StringVar(value="cursor")
        ttk.Label(frame, text="写到").grid(row=0, column=0, sticky="w")
        ttk.Combobox(
            frame, textvariable=target, state="readonly", width=28,
            values=["cursor", "claude-desktop", "claude-code", "file"],
        ).grid(row=0, column=1, sticky="ew", padx=(8, 0))
        ttk.Label(frame, text="文件路径").grid(row=1, column=0, sticky="w", pady=(8, 0))
        file_var = tk.StringVar(value="")
        ttk.Entry(frame, textvariable=file_var, width=42).grid(row=1, column=1, sticky="ew", padx=(8, 0), pady=(8, 0))
        use_token = tk.BooleanVar(value=self.svc_token_var.get() != "")
        ttk.Checkbutton(frame, text=f"带上 Authorization（读环境变量 {TOKEN_ENV}）", variable=use_token).grid(
            row=2, column=0, columnspan=2, sticky="w", pady=(8, 0),
        )
        snippet = tk.StringVar()
        preview = tk.Text(frame, height=8, width=64, wrap="none")
        preview.grid(row=3, column=0, columnspan=2, sticky="ew", pady=(8, 0))

        def update_preview(*_args):
            entry = {"type": "streamable-http", "url": url}
            if use_token.get():
                entry["headers"] = {"Authorization": f"${{{TOKEN_ENV}}}"}
            preview.configure(state="normal")
            preview.delete("1.0", "end")
            preview.insert("1.0", json.dumps({"mcpServers": {"dsh-ssh": entry}}, ensure_ascii=False, indent=2))
            preview.configure(state="disabled")

        for variable in (target, use_token):
            variable.trace_add("write", update_preview)
        update_preview()

        def do_write():
            chosen = target.get()
            args = [shutil.which("node") or "node", str(PROGRAM_DIR / "cli.js"), "client", "add", chosen,
                    "--url", url]
            if chosen == "file":
                path = file_var.get().strip()
                if path == "":
                    show_error("缺少路径", "选择 file 时要填文件路径。", parent=dialog)
                    return
                args.extend(["--file", path])
            if use_token.get():
                args.extend(["--token-env", TOKEN_ENV])
            try:
                result = subprocess.run(
                    args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                    cwd=str(PROGRAM_DIR), timeout=30,
                )
                output = ((result.stdout or "") + (result.stderr or "")).strip()
                ok = result.returncode == 0
            except Exception as error:  # noqa: BLE001
                output = str(error)
                ok = False
            if ok:
                dialog.destroy()
                show_info("已写入", output or "完成", parent=self)
                self.set_status("已写入客户端配置")
            else:
                show_error("写入失败", output or "未知错误", parent=dialog)

        row = ttk.Frame(frame)
        row.grid(row=4, column=0, columnspan=2, sticky="e", pady=(10, 0))
        ttk.Button(row, text="写入", command=do_write).pack(side="right")
        ttk.Button(row, text="取消", command=dialog.destroy).pack(side="right", padx=(6, 0))

    # -- status ----------------------------------------------------------
    def mark_dirty(self):
        # Loading a host writes every field, which fires the same traces a human
        # edit does; those writes must not mark the file as changed. The flag
        # lives on the window, so it works while the form is still being built.
        if not hasattr(self, "status") or getattr(self, "loading", False):
            return
        self.dirty = True
        text = self.status.get()
        if not text.startswith("●"):
            self.set_status(text or "", dirty=True)

    def set_status(self, text: str, dirty: bool = False):
        self.dirty = dirty
        self.status.set(("● 未保存 — " if dirty else "") + text)

    # -- loading ---------------------------------------------------------
    def reload(self):
        try:
            self.raw = read_config(self.config_path)
        except ValueError as error:
            show_error("读取失败", str(error), parent=self)
            self.raw = {}
        hosts = self.raw.get("hosts")
        self.hosts = [entry for entry in hosts if isinstance(entry, dict)] if isinstance(hosts, list) else []
        self.selected = -1
        self.refresh_list()
        self.form.grid_remove()
        self.placeholder.grid()
        self.load_globals()
        self.set_status(f"已载入 {len(self.hosts)} 台主机")

    def load_globals(self):
        self.timeout_var.set(str(self.raw.get("commandTimeoutMs", 60000)))
        self.encoding_var.set(str(self.raw.get("remoteEncoding", "auto")))
        self.session_var.set(str(self.raw.get("sessionMode", "auto")))
        self.idle_var.set(str(self.raw.get("sessionIdleMs", 300000)))

    def refresh_list(self):
        """Rebuild the tree; iid is the host index, so selection survives edits."""
        self.tree.delete(*self.tree.get_children())
        for index, entry in enumerate(self.hosts):
            name = entry.get("name") or "(未命名)"
            destination = f"{entry.get('host') or name}:{entry.get('port', 22)}"
            user = entry.get("username") or ""
            if user:
                destination = f"{user}@{destination}"
            self.tree.insert(
                "", "end", iid=str(index), text=name,
                values=(destination, entry.get("auth", "agent")),
            )
        if 0 <= self.selected < len(self.hosts):
            self.tree.selection_set(str(self.selected))
            self.tree.see(str(self.selected))

    def current_entry(self) -> dict | None:
        if 0 <= self.selected < len(self.hosts):
            return self.hosts[self.selected]
        return None

    # -- actions ---------------------------------------------------------
    def commit_form(self):
        """Write form contents back into the in-memory host list."""
        entry = self.current_entry()
        if entry is None:
            return
        self.hosts[self.selected] = self.form.current(entry)

    def on_select(self, _event=None):
        picked = self.tree.selection()
        if not picked:
            return
        index = int(picked[0])
        if index == self.selected:
            return
        try:
            self.commit_form()
        except ValueError as error:
            show_error("字段不合法", str(error), parent=self)
            if self.selected >= 0:
                self.tree.selection_set(str(self.selected))
            return
        self.selected = index
        self.form.load(self.hosts[index])
        self.placeholder.grid_remove()
        self.form.grid()

    def on_new(self):
        try:
            self.commit_form()
        except ValueError as error:
            show_error("字段不合法", str(error), parent=self)
            return
        used = {entry.get("name") for entry in self.hosts}
        index = len(self.hosts) + 1
        while f"host{index}" in used:
            index += 1
        entry = {"name": f"host{index}", "port": 22, "os": "auto", "auth": "agent"}
        self.hosts.append(entry)
        self.selected = len(self.hosts) - 1
        self.refresh_list()
        self.form.load(entry)
        self.placeholder.grid_remove()
        self.form.grid()
        self.form.name_entry.focus_set()
        self.form.name_entry.selection_range(0, tk.END)
        self.mark_dirty()

    def on_duplicate(self):
        entry = self.current_entry()
        if entry is None:
            show_info("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        try:
            self.commit_form()
        except ValueError as error:
            show_error("字段不合法", str(error), parent=self)
            return
        used = {item.get("name") for item in self.hosts}
        base = entry.get("name", "host")
        index = 2
        while f"{base}-copy{index if index > 2 else ''}" in used:
            index += 1
        clone = dict(self.hosts[self.selected])
        clone["name"] = f"{base}-copy{index if index > 2 else ''}"
        self.hosts.insert(self.selected + 1, clone)
        self.selected += 1
        self.refresh_list()
        self.form.load(clone)
        self.mark_dirty()

    def on_delete(self):
        entry = self.current_entry()
        if entry is None:
            show_info("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        if not ask_yes("删除主机", f"确定删除 {entry.get('name', '')}？", parent=self):
            return
        self.hosts.pop(self.selected)
        self.selected = -1
        self.refresh_list()
        self.form.grid_remove()
        self.placeholder.grid()
        self.mark_dirty()

    def collect(self) -> dict:
        """Merge the host list and global settings back into the config object."""
        self.commit_form()
        data = dict(self.raw)
        data["hosts"] = self.hosts
        for key, variable in (("commandTimeoutMs", self.timeout_var), ("sessionIdleMs", self.idle_var)):
            text = variable.get().strip()
            try:
                data[key] = int(text)
            except ValueError:
                raise ValueError(f"{key} 必须是整数（当前是 {text!r}）") from None
        data["remoteEncoding"] = self.encoding_var.get()
        data["sessionMode"] = self.session_var.get()
        return data

    def validate_names(self) -> str | None:
        names = [(entry.get("name") or "").strip() for entry in self.hosts]
        if any(name == "" for name in names):
            return "每台主机都要有别名。"
        duplicates = {name for name in names if names.count(name) > 1}
        if duplicates:
            return f"别名重复：{', '.join(sorted(duplicates))}"
        return None

    def on_save(self):
        try:
            data = self.collect()
        except ValueError as error:
            show_error("无法保存", str(error), parent=self)
            return
        problem = self.validate_names()
        if problem is not None:
            show_error("无法保存", problem, parent=self)
            return
        try:
            write_config(self.config_path, data)
        except OSError as error:
            show_error("写入失败", str(error), parent=self)
            return
        self.raw = data
        self.refresh_list()
        self.set_status(f"已保存 {len(self.hosts)} 台主机 → {self.config_path}")

    def on_test(self):
        entry = self.current_entry()
        if entry is None:
            show_info("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        # The CLI reads the file, so save first and test exactly what was saved.
        try:
            data = self.collect()
        except ValueError as error:
            show_error("无法测试", str(error), parent=self)
            return
        problem = self.validate_names()
        if problem is not None:
            show_error("无法测试", problem, parent=self)
            return
        try:
            write_config(self.config_path, data)
        except OSError as error:
            show_error("写入失败", str(error), parent=self)
            return
        self.raw = data
        self.refresh_list()
        self.set_status(f"正在测试 {entry.get('name', '')} …")
        self.test_button.configure(state="disabled")

        def worker(name: str):
            node = shutil.which("node") or "node"
            try:
                result = subprocess.run(
                    [node, str(PROGRAM_DIR / "cli.js"), "test", name, "--config", str(self.config_path)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    cwd=str(PROGRAM_DIR), timeout=120,
                )
                output = ((result.stdout or "") + (result.stderr or "")).strip()
                ok = result.returncode == 0
            except Exception as error:  # noqa: BLE001 - surface any failure in the dialog
                output = str(error)
                ok = False
            self._test_results.put((ok, output))

        threading.Thread(target=worker, args=(entry.get("name", ""),), daemon=True).start()

    def _drain_test_results(self):
        while True:
            try:
                ok, output = self._test_results.get_nowait()
            except queue.Empty:
                return
            self._finish_test(ok, output)

    def _finish_test(self, ok: bool, output: str):
        self.test_button.configure(state="normal")
        flat = " ".join(output.split())
        self.set_status(("连接正常 — " if ok else "连接失败 — ") + flat[:140])
        if ok:
            show_info("测试连接", output or "连接成功", parent=self)
        else:
            show_error("测试连接", output or "连接失败", parent=self)

    def choose_file(self):
        chosen = filedialog.askopenfilename(
            title="选择 config.json", initialdir=str(self.config_path.parent),
            filetypes=[("JSON", "*.json"), ("全部文件", "*.*")],
        )
        if chosen:
            self.config_path = Path(chosen)
            self.path_var.set(str(self.config_path))
            self.reload()
            self.load_service_settings()
            self.refresh_service()

    def open_folder(self):
        folder = self.config_path.parent
        try:
            if sys.platform == "win32":
                os.startfile(str(folder))  # noqa: S606 - opening a folder is intended
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(folder)])
            else:
                subprocess.Popen(["xdg-open", str(folder)])
        except OSError as error:
            show_error("无法打开目录", str(error), parent=self)

    def on_close(self):
        if self.dirty and not ask_yes("未保存", "有改动还没保存，确定关闭吗？", parent=self):
            return
        for timer in (self._service_timer, self._pump_timer):
            if timer is not None:
                try:
                    self.after_cancel(timer)
                except tk.TclError:
                    pass
        self._service_timer = None
        self._pump_timer = None
        self.destroy()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="dsh-ssh 主机配置（tkinter）")
    parser.add_argument("--config", help="config.json 路径（默认与 mcp.js 同目录）")
    parser.add_argument("--selftest", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    path = Path(args.config).expanduser().resolve() if args.config else default_config_path()

    if sys.platform == "win32":
        try:
            from ctypes import windll

            windll.shcore.SetProcessDpiAwareness(1)
        except Exception:  # noqa: BLE001 - cosmetic only
            pass

    app = App(path)
    if args.selftest:
        # Build every widget, then leave without entering the event loop.
        app.update_idletasks()
        print(f"tk {tk.TkVersion} ok, config {path}, {len(app.hosts)} host(s)")
        app.destroy()
        return 0
    app.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
