"""Window listing and control.

Windows uses the Win32 API directly through ctypes (EnumWindows and friends):
pywinctl does a slow per-window process lookup there and can take 20+ seconds
on a busy desktop. macOS/Linux still use pywinctl.
"""
import sys
import time

IGNORED_TITLES = {"", "Program Manager", "Windows Input Experience", "Settings", "Microsoft Text Input Application", "JARVIS", "Task Switching"}

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    dwmapi = ctypes.WinDLL("dwmapi")

    EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [EnumWindowsProc, wintypes.LPARAM]
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    user32.IsZoomed.argtypes = [wintypes.HWND]
    user32.GetWindow.argtypes = [wintypes.HWND, ctypes.c_uint]
    user32.GetWindow.restype = wintypes.HWND
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.PostMessageW.argtypes = [wintypes.HWND, ctypes.c_uint, wintypes.WPARAM, wintypes.LPARAM]
    user32.IsWindow.argtypes = [wintypes.HWND]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    dwmapi.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]

    GW_OWNER = 4
    DWMWA_CLOAKED = 14
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    WM_CLOSE = 0x0010
    SW_MINIMIZE, SW_MAXIMIZE, SW_RESTORE = 6, 3, 9

    _app_cache = {}

    def _title(hwnd):
        n = user32.GetWindowTextLengthW(hwnd)
        if n <= 0:
            return ""
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        return buf.value

    def _cloaked(hwnd):
        val = ctypes.c_int(0)
        try:
            dwmapi.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(val), ctypes.sizeof(val))
        except Exception:
            return False
        return val.value != 0

    def _pid(hwnd):
        pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def _app_name(hwnd):
        pid = _pid(hwnd)
        if pid in _app_cache:
            return _app_cache[pid]
        name = ""
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if h:
            try:
                size = wintypes.DWORD(1024)
                buf = ctypes.create_unicode_buffer(1024)
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                    name = buf.value.replace("/", "\\").split("\\")[-1]
            finally:
                kernel32.CloseHandle(h)
        _app_cache[pid] = name
        return name

    def _top_level():
        """Visible, uncloaked, unowned top-level windows with a title (what Alt+Tab shows)."""
        found = []

        def cb(hwnd, _lp):
            try:
                if not user32.IsWindowVisible(hwnd) or user32.GetWindow(hwnd, GW_OWNER):
                    return True
                t = _title(hwnd)
                if t and t not in IGNORED_TITLES and not _cloaked(hwnd):
                    found.append((hwnd, t))
            except Exception:
                pass
            return True

        user32.EnumWindows(EnumWindowsProc(cb), 0)
        return found

    def list_windows(_p=None):
        active_h = user32.GetForegroundWindow()
        out = []
        for hwnd, title in _top_level():
            app = _app_name(hwnd)
            if app.lower() in ("jarvis.exe", "electron.exe") and "JARVIS" in title:
                continue
            r = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            out.append({
                "id": str(hwnd),
                "title": title,
                "app": app,
                "active": hwnd == active_h,
                "minimized": bool(user32.IsIconic(hwnd)),
                "width": r.right - r.left,
                "height": r.bottom - r.top,
            })
        return out

    def _find(p):
        wid = str(p.get("id", "") or "")
        title = (p.get("title") or "").lower()
        wins = _top_level()
        if wid:
            for hwnd, _t in wins:
                if str(hwnd) == wid:
                    return hwnd
        if title:
            for hwnd, t in wins:
                if title in t.lower():
                    return hwnd
            for hwnd, t in wins:  # fall back to the process name ("spotify")
                if title in _app_name(hwnd).lower():
                    return hwnd
        raise ValueError("Window not found (it may have closed)")

    def _force_foreground(hwnd):
        """Windows blocks background processes from stealing focus; work around it politely."""
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        user32.SetForegroundWindow(hwnd)
        if user32.GetForegroundWindow() != hwnd:
            try:
                import pyautogui

                pyautogui.press("alt")  # grants foreground rights to our process
            except Exception:
                pass
            user32.ShowWindow(hwnd, SW_RESTORE if user32.IsIconic(hwnd) else 5)  # 5 = SW_SHOW
            user32.SetForegroundWindow(hwnd)

    def action(p):
        hwnd = _find(p)
        title = _title(hwnd)
        act = p.get("action", "focus")
        if act == "focus":
            _force_foreground(hwnd)
        elif act == "minimize":
            user32.ShowWindow(hwnd, SW_MINIMIZE)
        elif act == "maximize":
            user32.ShowWindow(hwnd, SW_MAXIMIZE)
        elif act == "restore":
            user32.ShowWindow(hwnd, SW_RESTORE)
        elif act == "close":
            user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)  # polite close: the app may ask to save
        else:
            raise ValueError(f"Unknown action {act}")
        time.sleep(0.2)
        return {"ok": True, "action": act, "title": title}

    def active(_p=None):
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return {"title": None}
        return {"id": str(hwnd), "title": _title(hwnd), "app": _app_name(hwnd)}

else:
    import pywinctl

    def _wid(w):
        try:
            return str(w.getHandle())
        except Exception:
            return str(id(w))

    def _app(w):
        try:
            return w.getAppName() or ""
        except Exception:
            return ""

    def list_windows(_p=None):
        active_w = pywinctl.getActiveWindow()
        active_id = _wid(active_w) if active_w else None
        out = []
        for w in pywinctl.getAllWindows():
            try:
                title = w.title
                visible = w.isVisible
            except Exception:
                continue
            if not title or title in IGNORED_TITLES or not visible:
                continue
            app = _app(w)
            if app.lower() in ("jarvis", "electron") and "JARVIS" in title:
                continue
            out.append({
                "id": _wid(w),
                "title": title,
                "app": app,
                "active": _wid(w) == active_id,
                "minimized": bool(getattr(w, "isMinimized", False)),
            })
        return out

    def _find(p):
        wid = str(p.get("id", "") or "")
        title = (p.get("title") or "").lower()
        wins = pywinctl.getAllWindows()
        if wid:
            for w in wins:
                if _wid(w) == wid:
                    return w
        if title:
            for w in wins:
                if title in (w.title or "").lower():
                    return w
            for w in wins:
                if title in _app(w).lower():
                    return w
        raise ValueError("Window not found (it may have closed)")

    def action(p):
        w = _find(p)
        act = p.get("action", "focus")
        if act == "focus":
            if w.isMinimized:
                w.restore()
            w.activate(wait=True)
        elif act == "minimize":
            w.minimize()
        elif act == "maximize":
            w.maximize()
        elif act == "restore":
            w.restore()
        elif act == "close":
            w.close()
        else:
            raise ValueError(f"Unknown action {act}")
        time.sleep(0.2)
        return {"ok": True, "action": act, "title": w.title}

    def active(_p=None):
        w = pywinctl.getActiveWindow()
        if not w:
            return {"title": None}
        return {"id": _wid(w), "title": w.title, "app": _app(w)}
