"""System volume and brightness."""
import subprocess
import sys
import threading

_com = threading.local()


def com_init():
    """COM must be initialised per thread on Windows (pycaw, UI Automation)."""
    if sys.platform != "win32" or getattr(_com, "done", False):
        return
    try:
        import comtypes

        comtypes.CoInitialize()
    except Exception:
        pass
    _com.done = True


def _endpoint():
    from pycaw.pycaw import AudioUtilities

    speakers = AudioUtilities.GetSpeakers()
    ev = getattr(speakers, "EndpointVolume", None)  # pycaw >= 20240316
    if ev is not None:
        return ev
    from ctypes import POINTER, cast

    from comtypes import CLSCTX_ALL
    from pycaw.pycaw import IAudioEndpointVolume

    iface = speakers.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None)
    return cast(iface, POINTER(IAudioEndpointVolume))


def _clamp(v):
    return max(0, min(100, int(round(v))))


def volume(p):
    level, change, mute = p.get("level"), p.get("change"), p.get("mute")
    if sys.platform == "win32":
        ep = _endpoint()
        cur = ep.GetMasterVolumeLevelScalar() * 100
        if change is not None:
            level = cur + float(change)
        if level is not None:
            ep.SetMasterVolumeLevelScalar(_clamp(level) / 100.0, None)
            if _clamp(level) > 0 and mute is None:
                ep.SetMute(0, None)
        if mute is not None:
            ep.SetMute(1 if mute else 0, None)
        return {"level": _clamp(ep.GetMasterVolumeLevelScalar() * 100), "muted": bool(ep.GetMute())}
    if sys.platform == "darwin":
        def osa(s):
            return subprocess.run(["osascript", "-e", s], capture_output=True, text=True, timeout=5).stdout.strip()

        cur = float(osa("output volume of (get volume settings)") or 0)
        if change is not None:
            level = cur + float(change)
        if level is not None:
            osa(f"set volume output volume {_clamp(level)}")
        if mute is not None:
            osa(f"set volume output muted {'true' if mute else 'false'}")
        return {"level": int(float(osa("output volume of (get volume settings)") or 0)), "muted": osa("output muted of (get volume settings)") == "true"}
    raise RuntimeError("Volume control not supported on this platform")


def brightness(p):
    import screen_brightness_control as sbc

    level, change = p.get("level"), p.get("change")
    cur = sbc.get_brightness(display=0)
    cur = cur[0] if isinstance(cur, list) else cur
    if change is not None:
        level = cur + float(change)
    if level is not None:
        sbc.set_brightness(_clamp(level), display=0)
        cur = _clamp(level)
    return {"level": int(cur)}
