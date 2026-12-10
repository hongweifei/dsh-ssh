"""The editor for one host entry."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from choices import (
    OS_CHOICES,
    OS_LABELS,
    AUTH_CHOICES,
    AUTH_LABELS,
    SECRET_CHOICES,
    SECRET_LABELS,
    label_of,
    key_of,
    secret_source,
)
from configfile import clean_host
from widgets import ScrollableForm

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
