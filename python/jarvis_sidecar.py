"""JARVIS Python sidecar.

Owns everything that is better in Python: microphone, wake word (openWakeWord),
speech-to-text (faster-whisper), text-to-speech (Piper / Kokoro / ElevenLabs),
mouse & keyboard (pyautogui with FAILSAFE), screenshots (mss), window control
(pywinctl) and Windows UI Automation (pywinauto).

Protocol: newline-delimited JSON on stdin/stdout (see src/main/sidecar.js).
stdout is reserved for the protocol - all logging goes to stderr.
"""
import os
import sys


def _take_pipe(fd, mode):
    """Move a protocol pipe off its standard slot (0/1) and put NUL there instead.

    On Windows a blocking read on the stdin pipe stalls every other thread that touches
    fd 0 - and native libraries (scipy's Fortran runtime, loaded by the wake word and
    speech models) check fd 0/1 while they load. That froze voice start-up until the
    next command happened to arrive. Keeping the pipes on private descriptors avoids it.
    """
    private = os.dup(fd)
    nul = os.open(os.devnull, os.O_RDONLY if fd == 0 else os.O_WRONLY)
    os.dup2(nul, fd)
    os.close(nul)
    return os.fdopen(private, mode, encoding="utf-8", errors="replace", buffering=1 if "w" in mode else -1)


# Reserve the real pipes for the protocol before anything else can touch them.
_PROTO_IN = _take_pipe(0, "r")
_PROTO = _take_pipe(1, "w")
sys.stdin = open(os.devnull, encoding="utf-8")
sys.stdout = sys.stderr

import json  # noqa: E402
import threading  # noqa: E402
import traceback  # noqa: E402
from concurrent.futures import ThreadPoolExecutor  # noqa: E402

from sidecar import rpc  # noqa: E402

rpc.init(_PROTO)

# Physical-pixel coordinates everywhere (screenshots and clicks must agree on HiDPI screens).
if sys.platform == "win32":
    import ctypes

    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

from sidecar import control, screen, system_ctl, windows_ctl  # noqa: E402
from sidecar.voice import VoiceEngine  # noqa: E402

voice = VoiceEngine()


def _configure(p):
    control.configure(p)
    return voice.configure(p)


def _stop_all(_p):
    voice.stop_speaking()
    voice.cancel_listen()
    control.abort()
    return {"ok": True}


def _uia(name):
    def call(p):
        if sys.platform != "win32":
            raise RuntimeError("UI Automation is only available on Windows")
        from sidecar import uia

        return getattr(uia, name)(p)

    return call


HANDLERS = {
    "ping": lambda p: {"pong": True},
    "configure": _configure,
    "stop_all": _stop_all,
    # voice
    "tts.speak": lambda p: voice.speak(p.get("text", ""), bool(p.get("listen_after")), p.get("listen_reason") or "confirm", bool(p.get("append"))),
    "tts.stop": lambda p: voice.stop_speaking(),
    "tts.render": lambda p: voice.render_voice_note(p.get("text", "")),
    "voice.listen": lambda p: voice.listen(p.get("reason", "ptt")),
    "voice.cancel": lambda p: voice.cancel_listen(),
    "voice.commit": lambda p: voice.commit(p.get("text", ""), p.get("capture")),
    "voice.devices": lambda p: voice.devices(),
    "voice.test_mic": lambda p: voice.test_mic(float(p.get("seconds", 3))),
    "voice.status": lambda p: voice.status(),
    # input
    "input.click": control.click,
    "input.move": control.move,
    "input.scroll": control.scroll,
    "input.type": control.type_text,
    "input.hotkey": control.hotkey,
    "input.press": control.press,
    "input.position": control.position,
    "input.focus_info": control.focus_info,
    "media.key": control.media_key,
    # screen
    "screen.size": screen.size,
    "screen.capture": screen.capture,
    # windows
    "window.list": windows_ctl.list_windows,
    "window.action": windows_ctl.action,
    "window.active": windows_ctl.active,
    # ui automation
    "uia.find": _uia("find"),
    "uia.list": _uia("list_elements"),
    "uia.switch_tab": _uia("switch_tab"),
    "uia.list_tabs": lambda p: [{k: v for k, v in t.items() if k != "el"} for t in __import__("sidecar.uia", fromlist=["x"]).list_tabs(p)] if sys.platform == "win32" else [],
    # system
    "system.volume": system_ctl.volume,
    "system.brightness": system_ctl.brightness,
}

# Handled on the reader thread so they can never be stuck behind slow work.
IMMEDIATE = {"stop_all", "tts.stop", "voice.cancel", "voice.commit", "ping", "shutdown"}

pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix="rpc")


def _run(msg):
    mid = msg.get("id", 0)
    method = msg.get("method")
    params = msg.get("params") or {}
    try:
        fn = HANDLERS.get(method)
        if fn is None:
            raise ValueError(f"Unknown method {method}")
        system_ctl.com_init()
        result = fn(params)
        if mid:
            rpc.send({"id": mid, "result": result if result is not None else {"ok": True}})
    except control.FailSafe as e:
        rpc.emit("failsafe", {"message": str(e)})
        if mid:
            rpc.send({"id": mid, "error": {"message": "FAILSAFE: mouse moved to a screen corner. All actions halted."}})
    except Exception as e:  # noqa: BLE001 - errors go back to the caller as data
        rpc.log(f"[{method}] {e}\n{traceback.format_exc()}")
        if mid:
            rpc.send({"id": mid, "error": {"message": str(e) or e.__class__.__name__}})


def main():
    info = {
        "pid": os.getpid(),
        "platform": sys.platform,
        "python": sys.version.split()[0],
        "frozen": bool(getattr(sys, "frozen", False)),
    }
    rpc.emit("ready", info)
    control.start_failsafe_watcher()
    if sys.platform == "win32":
        # pywinauto/comtypes take several seconds to import the first time; do it
        # now so the first password-field check before typing is instant.
        def _warm():
            from sidecar.voice import IMPORTS_READY

            IMPORTS_READY.wait(180)  # never import pywinauto alongside the voice libraries
            try:
                from sidecar import uia  # noqa: F401

                uia.focused_info()
            except Exception as e:  # noqa: BLE001
                rpc.log(f"uia warm-up: {e}")

        pool.submit(_warm)
    for line in _PROTO_IN:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            rpc.log(f"bad json: {line[:200]}")
            continue
        method = msg.get("method")
        if method == "shutdown":
            break
        if method in IMMEDIATE:
            _run(msg)
        else:
            pool.submit(_run, msg)
    voice.shutdown()
    pool.shutdown(wait=False, cancel_futures=True)
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        os._exit(0)
    except Exception:
        rpc.log(traceback.format_exc())
        threading.Event().wait(0.2)
        os._exit(1)
