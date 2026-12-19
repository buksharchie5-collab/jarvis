"""Mouse & keyboard control with layered safety.

- pyautogui.FAILSAFE: moving the mouse into any screen corner raises FailSafeException.
- A watcher thread also trips the failsafe *between* actions while JARVIS is active.
- abort() (kill switch) interrupts typing loops, releases held keys and mouse buttons.
- type_text refuses to type into password fields (checked via UI Automation on Windows).
"""
import ctypes
import sys
import threading
import time

import pyautogui

from . import rpc

pyautogui.FAILSAFE = True
pyautogui.PAUSE = 0.03


class FailSafe(Exception):
    pass


_lock = threading.Lock()
_abort = threading.Event()
_last_action = 0.0
_ARM_SECONDS = 20  # watcher is armed for this long after JARVIS last touched the mouse/keyboard

KEY_ALIASES = {
    "control": "ctrl", "cmd": "command", "windows": "win", "super": "win", "meta": "win",
    "escape": "esc", "return": "enter", "del": "delete", "pgup": "pageup", "pgdn": "pagedown",
    "spacebar": "space", "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
}

MEDIA_KEYS = {"playpause", "nexttrack", "prevtrack", "stop", "volumemute", "volumeup", "volumedown"}


def configure(p):
    pyautogui.FAILSAFE = bool(p.get("failsafe", True))


def _touch():
    global _last_action
    _last_action = time.time()


def _check():
    if _abort.is_set():
        raise RuntimeError("Stopped by user")
    _touch()


def _guard(fn):
    try:
        with _lock:
            return fn()
    except pyautogui.FailSafeException as e:
        raise FailSafe(str(e)) from e


def _corner_hit():
    w, h = pyautogui.size()
    x, y = pyautogui.position()
    m = 2
    return (x <= m or x >= w - 1 - m) and (y <= m or y >= h - 1 - m)


def start_failsafe_watcher():
    def loop():
        last_fire = 0.0
        while True:
            time.sleep(0.1)
            try:
                if not pyautogui.FAILSAFE:
                    continue
                if time.time() - _last_action > _ARM_SECONDS:
                    continue
                if _corner_hit() and time.time() - last_fire > 3:
                    last_fire = time.time()
                    abort()
                    rpc.emit("failsafe", {"message": "Mouse moved to a screen corner"})
            except Exception:
                pass

    threading.Thread(target=loop, daemon=True, name="failsafe").start()


def abort():
    """Kill switch: interrupt anything in progress and release all inputs."""
    _abort.set()
    release_all()
    # Stay stopped for 3 s so every queued action is refused, then allow new tasks.
    threading.Timer(3.0, _abort.clear).start()


def release_all():
    for k in ("shift", "ctrl", "alt", "win", "command"):
        try:
            pyautogui.keyUp(k)
        except Exception:
            pass
    for b in ("left", "right", "middle"):
        try:
            pyautogui.mouseUp(button=b)
        except Exception:
            pass


# ---------------------------------------------------------------- mouse
def click(p):
    _check()
    x, y = int(p["x"]), int(p["y"])
    button = p.get("button", "left")
    clicks = max(1, min(3, int(p.get("clicks", 1))))
    _guard(lambda: pyautogui.click(x, y, clicks=clicks, interval=0.08, button=button))
    return {"clicked": [x, y], "button": button, "clicks": clicks}


def move(p):
    _check()
    x, y = int(p["x"]), int(p["y"])
    _guard(lambda: pyautogui.moveTo(x, y, duration=float(p.get("duration", 0.15))))
    return {"moved": [x, y]}


def scroll(p):
    _check()
    amount = int(p.get("amount", -3))
    x, y = p.get("x"), p.get("y")
    if x is not None and y is not None:
        _guard(lambda: pyautogui.scroll(amount * 120 if sys.platform == "win32" else amount, x=int(x), y=int(y)))
    else:
        _guard(lambda: pyautogui.scroll(amount * 120 if sys.platform == "win32" else amount))
    return {"scrolled": amount}


def position(_p=None):
    x, y = pyautogui.position()
    return {"x": x, "y": y}


# ---------------------------------------------------------------- keyboard
def _norm_key(k):
    k = str(k).strip().lower()
    return KEY_ALIASES.get(k, k)


def hotkey(p):
    _check()
    keys = [_norm_key(k) for k in p.get("keys", [])]
    if not keys:
        raise ValueError("No keys given")
    # Defence in depth (the app blocks these too): no system key combos, ever.
    ks = set("win" if k in ("winleft", "winright") else k for k in keys)
    if ("win" in ks and ks & {"l", "r", "x", "i", "u", "a", "pause"}) or {"ctrl", "alt", "delete"} <= ks \
            or {"ctrl", "shift", "esc"} <= ks or {"alt", "f4"} <= ks or ks == {"win"}:
        raise RuntimeError(f"Refused: {'+'.join(keys)} is a system shortcut JARVIS may not press")
    bad = [k for k in keys if k not in pyautogui.KEYBOARD_KEYS]
    if bad:
        raise ValueError(f"Unknown key(s): {bad}")
    repeat = max(1, min(50, int(p.get("repeat", 1))))
    for _ in range(repeat):
        _check()
        if len(keys) == 1:
            _guard(lambda: pyautogui.press(keys[0]))
        else:
            _guard(lambda: pyautogui.hotkey(*keys, interval=0.04))
    return {"pressed": keys, "repeat": repeat}


def press(p):
    _check()
    key = _norm_key(p.get("key", ""))
    presses = max(1, min(50, int(p.get("presses", 1))))
    _guard(lambda: pyautogui.press(key, presses=presses, interval=0.05))
    return {"pressed": key}


def media_key(p):
    key = p.get("key")
    if key not in MEDIA_KEYS:
        raise ValueError(f"Unknown media key {key}")
    if sys.platform == "darwin":
        return _mac_media(key)
    _touch()
    pyautogui.press(key)
    return {"pressed": key}


def _mac_media(key):
    import subprocess

    scripts = {
        "volumeup": "set volume output volume ((output volume of (get volume settings)) + 6)",
        "volumedown": "set volume output volume ((output volume of (get volume settings)) - 6)",
        "volumemute": "set volume output muted (not (output muted of (get volume settings)))",
        "playpause": 'tell application "Spotify" to playpause',
        "nexttrack": 'tell application "Spotify" to next track',
        "prevtrack": 'tell application "Spotify" to previous track',
        "stop": 'tell application "Spotify" to pause',
    }
    subprocess.run(["osascript", "-e", scripts[key]], check=False, timeout=5)
    return {"pressed": key}


# ---- Unicode typing on Windows (pyautogui.write only handles ASCII) ----
if sys.platform == "win32":
    from ctypes import wintypes

    INPUT_KEYBOARD = 1
    KEYEVENTF_UNICODE = 0x0004
    KEYEVENTF_KEYUP = 0x0002

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong))]

    class _INPUTUNION(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("padding", ctypes.c_ubyte * 32)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("union", _INPUTUNION)]

    def _send_unicode(ch):
        raw = ch.encode("utf-16-le")
        units = [int.from_bytes(raw[i:i + 2], "little") for i in range(0, len(raw), 2)]
        for unit in units:
            for flags in (KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP):
                inp = INPUT(type=INPUT_KEYBOARD, union=_INPUTUNION(ki=KEYBDINPUT(0, unit, flags, 0, None)))
                ctypes.windll.user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))
else:
    def _send_unicode(ch):
        pyautogui.write(ch)


def focus_info(_p=None):
    info = {"isPasswordField": False, "name": "", "controlType": "", "windowTitle": ""}
    try:
        from . import windows_ctl

        info["windowTitle"] = windows_ctl.active().get("title") or ""
    except Exception:
        pass
    if sys.platform == "win32":
        try:
            from . import uia

            info.update(uia.focused_info())
        except Exception as e:
            rpc.log(f"focus_info: {e}")
    info["isPassword"] = info.get("isPasswordField", False)
    return info


def type_text(p):
    _check()
    text = str(p.get("text", ""))
    interval = float(p.get("interval", 0.01))
    # Last line of defence: never type into a password field, whatever the caller says.
    fi = focus_info()
    if fi.get("isPasswordField"):
        raise RuntimeError("Refused: the focused field is a password field. JARVIS never types passwords.")

    def do():
        for ch in text:
            if _abort.is_set():
                _abort.clear()
                raise RuntimeError("Stopped by user")
            if ch == "\n":
                pyautogui.press("enter")
            elif ch == "\t":
                pyautogui.press("tab")
            elif ord(ch) < 128 and ch.isprintable():
                pyautogui.write(ch)
            else:
                _send_unicode(ch)
            if interval:
                time.sleep(interval)
            _touch()

    _guard(do)
    return {"typed": len(text)}
