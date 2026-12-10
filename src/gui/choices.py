"""The fixed vocabularies the window offers, and their display labels.

Kept apart from the widgets so the same lists serve the host form and the
application without either importing the other.
"""
from __future__ import annotations

import json
import os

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
