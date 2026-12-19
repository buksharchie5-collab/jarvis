"""Thread-safe JSON-lines output to the Electron main process."""
import json
import sys
import threading

_lock = threading.Lock()
_out = sys.__stdout__


def init(stream):
    global _out
    _out = stream


def send(obj):
    data = json.dumps(obj, ensure_ascii=False, default=str)
    with _lock:
        _out.write(data + "\n")
        _out.flush()


def emit(event, data=None):
    send({"event": event, "data": data or {}})


def log(*args):
    print(*args, file=sys.stderr, flush=True)
