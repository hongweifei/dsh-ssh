"""Message dialogs, optionally routed elsewhere for a headless smoke test."""
from __future__ import annotations

from tkinter import filedialog, messagebox, ttk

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
