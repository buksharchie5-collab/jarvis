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


# ---------------------------------------------------------------- tab switching
BROWSERS = {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "opera_gx.exe", "vivaldi.exe", "arc.exe"}
_TABITEM = 50019          # UIA_TabItemControlTypeId
_CONTROLTYPE_PROP = 30003  # UIA_ControlTypePropertyId


def _tab_score(query, name):
    q = re.sub(r"\b(tab|the|my)\b", " ", query.lower()).strip()
    n = (name or "").lower()
    if not q or not n:
        return 0.0
    if q in n:
        return 1.0 if n.startswith(q) else 0.9
    words = [w for w in q.split() if len(w) > 1]
    if words and all(w in n for w in words):
        return 0.85
    return difflib.SequenceMatcher(None, q, n[: max(len(q) + 10, 20)]).ratio() * 0.8


def list_tabs(_p=None):
    """Tabs in open browser windows (and the focused app), read via UI Automation."""
    from .system_ctl import com_init
    from . import windows_ctl

    com_init()
    iu = IUIA().iuia
    cond = iu.CreatePropertyCondition(_CONTROLTYPE_PROP, _TABITEM)
    fg = ctypes.windll.user32.GetForegroundWindow()
    out = []
    for hwnd, _title in windows_ctl._top_level():
        app = windows_ctl._app_name(hwnd).lower()
        if hwnd != fg and app not in BROWSERS:
            continue
        try:
            arr = iu.ElementFromHandle(hwnd).FindAll(4, cond)  # TreeScope_Descendants
        except Exception:
            continue
        for i in range(arr.Length):
            el = arr.GetElement(i)
            name = el.CurrentName or ""
            if name:
                out.append({"hwnd": hwnd, "app": app, "name": name, "el": el})
    return out


def switch_tab(p):
    """Select a tab by name without moving the mouse or pressing keys."""
    from pywinauto.uia_defines import get_elem_interface
    from . import windows_ctl

    query = (p.get("name") or "").strip()
    if not query:
        raise ValueError("Which tab?")
    tabs = list_tabs()
    if not tabs:
        return {"error": "I can't see any browser tabs open."}
    best = max(tabs, key=lambda t: _tab_score(query, t["name"]))
    if _tab_score(query, best["name"]) < 0.55:
        names = ", ".join(sorted({t["name"][:40] for t in tabs})[:8])
        return {"error": f"No open tab matches \"{query}\". Open tabs: {names}"}
    el = best["el"]
    done = False
    for pattern, method in (("SelectionItem", "Select"), ("Invoke", "Invoke"), ("LegacyIAccessible", "DoDefaultAction")):
        try:
            getattr(get_elem_interface(el, pattern), method)()
            done = True
            break
        except Exception:
            continue
    if not done:
        return {"error": f"Found the tab \"{best['name']}\" but couldn't select it."}
    windows_ctl._force_foreground(best["hwnd"])
    return {"switched": best["name"], "app": best["app"]}
