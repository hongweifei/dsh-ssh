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
import shutil
import subprocess
import sys
import threading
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
    """Atomic write with stable key order."""
    payload = dict(data)
    hosts = payload.get("hosts")
    if isinstance(hosts, list):
        payload["hosts"] = [ordered(clean_host(entry), HOST_FIELDS) for entry in hosts]
    text = json.dumps(ordered(payload, TOP_FIELDS), ensure_ascii=False, indent=2) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(text, encoding="utf-8")
    os.replace(temporary, path)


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

        body = ttk.Frame(self, padding=(12, 4, 12, 4))
        body.grid(row=1, column=0, sticky="nsew")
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

        settings = ttk.LabelFrame(self, text="全局设置", padding=10)
        settings.grid(row=2, column=0, sticky="ew", padx=12, pady=4)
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
        footer.grid(row=3, column=0, sticky="ew")
        footer.columnconfigure(0, weight=1)
        ttk.Label(footer, textvariable=self.status, foreground="#666666").grid(row=0, column=0, sticky="w")
        ttk.Button(footer, text="重新载入", command=self.reload).grid(row=0, column=1, padx=(6, 0))
        self.test_button = ttk.Button(footer, text="测试连接", command=self.on_test)
        self.test_button.grid(row=0, column=2, padx=(6, 0))
        ttk.Button(footer, text="保存", command=self.on_save).grid(row=0, column=3, padx=(6, 0))
        self.bind("<Control-s>", lambda _event: self.on_save())
        self.protocol("WM_DELETE_WINDOW", self.on_close)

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
            messagebox.showerror("读取失败", str(error), parent=self)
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
            messagebox.showerror("字段不合法", str(error), parent=self)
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
            messagebox.showerror("字段不合法", str(error), parent=self)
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
            messagebox.showinfo("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        try:
            self.commit_form()
        except ValueError as error:
            messagebox.showerror("字段不合法", str(error), parent=self)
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
            messagebox.showinfo("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        if not messagebox.askyesno("删除主机", f"确定删除 {entry.get('name', '')}？", parent=self):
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
            messagebox.showerror("无法保存", str(error), parent=self)
            return
        problem = self.validate_names()
        if problem is not None:
            messagebox.showerror("无法保存", problem, parent=self)
            return
        try:
            write_config(self.config_path, data)
        except OSError as error:
            messagebox.showerror("写入失败", str(error), parent=self)
            return
        self.raw = data
        self.refresh_list()
        self.set_status(f"已保存 {len(self.hosts)} 台主机 → {self.config_path}")

    def on_test(self):
        entry = self.current_entry()
        if entry is None:
            messagebox.showinfo("没有选中主机", "先在左侧选中一台主机。", parent=self)
            return
        # The CLI reads the file, so save first and test exactly what was saved.
        try:
            data = self.collect()
        except ValueError as error:
            messagebox.showerror("无法测试", str(error), parent=self)
            return
        problem = self.validate_names()
        if problem is not None:
            messagebox.showerror("无法测试", problem, parent=self)
            return
        try:
            write_config(self.config_path, data)
        except OSError as error:
            messagebox.showerror("写入失败", str(error), parent=self)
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
            self.after(0, lambda: self._finish_test(ok, output))

        threading.Thread(target=worker, args=(entry.get("name", ""),), daemon=True).start()

    def _finish_test(self, ok: bool, output: str):
        self.test_button.configure(state="normal")
        flat = " ".join(output.split())
        self.set_status(("连接正常 — " if ok else "连接失败 — ") + flat[:140])
        if ok:
            messagebox.showinfo("测试连接", output or "连接成功", parent=self)
        else:
            messagebox.showerror("测试连接", output or "连接失败", parent=self)

    def choose_file(self):
        chosen = filedialog.askopenfilename(
            title="选择 config.json", initialdir=str(self.config_path.parent),
            filetypes=[("JSON", "*.json"), ("全部文件", "*.*")],
        )
        if chosen:
            self.config_path = Path(chosen)
            self.path_var.set(str(self.config_path))
            self.reload()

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
            messagebox.showerror("无法打开目录", str(error), parent=self)

    def on_close(self):
        if self.dirty and not messagebox.askyesno("未保存", "有改动还没保存，确定关闭吗？", parent=self):
            return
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
