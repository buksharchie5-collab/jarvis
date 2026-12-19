"""Windows UI Automation: find elements by accessible name and report the focused field.

This is the "direct" alternative to vision clicking: when an app exposes its buttons
through accessibility (most native apps, Electron/Chromium apps, Office, Settings...),
we can find "Play" or "Library" instantly and exactly without asking a vision model.
"""
import ctypes
import difflib
import re
import time

from pywinauto import Desktop
from pywinauto.uia_defines import IUIA

CLICKABLE = {
    "Button": 1.0, "Hyperlink": 1.0, "MenuItem": 1.0, "TabItem": 1.0, "ListItem": 0.95,
    "TreeItem": 0.95, "CheckBox": 0.95, "RadioButton": 0.95, "SplitButton": 1.0, "ComboBox": 0.9,
    "Edit": 0.9, "DataItem": 0.9, "MenuBarItem": 1.0, "Text": 0.75, "Image": 0.7, "Group": 0.6,
}
FILLER = re.compile(r"\b(the|a|an|button|link|tab|icon|menu|item|field|box|on|in|at|top|bottom|left|right|of|green|blue|red|big|large|small|circular|round)\b")
TYPE_HINTS = {"button": "Button", "link": "Hyperlink", "tab": "TabItem", "menu": "MenuItem", "checkbox": "CheckBox", "search": "Edit", "box": "Edit", "field": "Edit"}


def focused_info():
    from .system_ctl import com_init

    com_init()  # COM is per-thread; RPC calls arrive on pool threads
    el = IUIA().iuia.GetFocusedElement()
    return {
        "name": el.CurrentName or "",
        "controlType": el.CurrentLocalizedControlType or "",
        "isPasswordField": bool(el.CurrentIsPassword),
    }


def _foreground():
    from .system_ctl import com_init

    com_init()
    hwnd = ctypes.windll.user32.GetForegroundWindow()
    return Desktop(backend="uia").window(handle=hwnd)


def _walk(root_info, deadline, max_nodes=5000):
    """Breadth-first walk of the UIA tree with a time budget."""
    queue = [root_info]
    seen = 0
    while queue and seen < max_nodes and time.time() < deadline:
        info = queue.pop(0)
        seen += 1
        yield info
        try:
            queue.extend(info.children())
        except Exception:
            continue


def _score(query, name, ctype):
    q = query.lower().strip()
    n = (name or "").lower().strip()
    if not n:
        return 0.0
    core = FILLER.sub(" ", q)
    core = re.sub(r"\s+", " ", core).strip() or q
    if n == q or n == core:
        s = 1.0
    elif core and (n.startswith(core) or core in n):
        s = 0.86 + 0.1 * (len(core) / max(len(n), 1))
    elif n in core and len(n) >= 3:
        s = 0.78
    else:
        s = difflib.SequenceMatcher(None, core, n).ratio() * 0.9
    s *= CLICKABLE.get(ctype, 0.5)
    for word, t in TYPE_HINTS.items():
        if word in q and ctype == t:
            s += 0.04
    return min(s, 1.0)


def _elements(budget_s=3.5, control_types=None):
    win = _foreground()
    deadline = time.time() + budget_s
    for info in _walk(win.element_info, deadline):
        try:
            ctype = info.control_type
            if control_types and ctype not in control_types:
                continue
            if ctype not in CLICKABLE:
                continue
            if not info.enabled or not info.visible:
                continue
            rect = info.rectangle
            if rect.width() <= 2 or rect.height() <= 2:
                continue
            yield info, ctype, rect
        except Exception:
            continue


def find(p):
    query = str(p.get("query", "")).strip()
    if not query:
        raise ValueError("query required")
    control_types = set(p.get("control_types") or []) or None
    best = None
    candidates = []
    for info, ctype, rect in _elements(control_types=control_types):
        s = _score(query, info.name, ctype)
        if s > 0.5:
            candidates.append((s, info.name, ctype))
        if not best or s > best[0]:
            best = (s, info, ctype, rect)
    candidates.sort(reverse=True)
    if not best or best[0] < 0.5:
        return {"found": False, "score": best[0] if best else 0, "candidates": [c[1] for c in candidates[:8]]}
    s, info, ctype, rect = best
    cx = (rect.left + rect.right) // 2
    cy = (rect.top + rect.bottom) // 2
    return {
        "found": True,
        "score": round(s, 3),
        "name": info.name,
        "control_type": ctype,
        "x": cx,
        "y": cy,
        "rect": [rect.left, rect.top, rect.right, rect.bottom],
        "candidates": [c[1] for c in candidates[:8]],
    }


def list_elements(p):
    flt = str(p.get("filter", "")).lower()
    mx = int(p.get("max", 80))
    out = []
    seen = set()
    for info, ctype, rect in _elements(budget_s=4.0):
        name = (info.name or "").strip()
        if not name or len(name) > 120:
            continue
        if flt and flt not in name.lower():
            continue
        key = (name, ctype)
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": name, "type": ctype, "x": (rect.left + rect.right) // 2, "y": (rect.top + rect.bottom) // 2})
        if len(out) >= mx:
            break
    try:
        title = _foreground().window_text()
    except Exception:
        title = ""
    return {"window": title, "elements": out}
