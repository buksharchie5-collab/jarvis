"""Model locations and downloads (Piper voices, wake word models, Whisper cache)."""
import os
import threading
import tempfile

import requests

from . import rpc

MODELS_DIR = os.environ.get("JARVIS_MODELS_DIR") or os.path.join(os.path.expanduser("~"), ".jarvis", "models")

PIPER_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main"
OWW_BASE = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1"


def path(*parts):
    p = os.path.join(MODELS_DIR, *parts)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    return p


_locks = {}
_locks_guard = threading.Lock()


def download(url, dest, name=None):
    """Download url to dest atomically, emitting progress events. Callers asking for the
    same file at the same time wait for one download instead of each fetching it."""
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return dest
    with _locks_guard:
        lock = _locks.setdefault(dest, threading.Lock())
    with lock:
        return _download(url, dest, name)


def _download(url, dest, name=None):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return dest
    name = name or os.path.basename(dest)
    rpc.log(f"downloading {url}")
    with requests.get(url, stream=True, timeout=60) as r:
        r.raise_for_status()
        total = int(r.headers.get("content-length") or 0)
        done = 0
        last_pct = -1
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dest), suffix=".part")
        try:
            with os.fdopen(fd, "wb") as f:
                for chunk in r.iter_content(chunk_size=1 << 16):
                    f.write(chunk)
                    done += len(chunk)
                    if total:
                        pct = int(done * 100 / total)
                        if pct >= last_pct + 10:
                            last_pct = pct
                            rpc.emit("model_download", {"name": name, "percent": pct})
            os.replace(tmp, dest)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
    return dest


def piper_voice(voice):
    """e.g. en_GB-alan-medium -> (onnx_path, json_path), downloading if needed."""
    try:
        lang_region, name, quality = voice.split("-", 2)
    except ValueError as e:
        raise ValueError(f"Bad Piper voice name {voice!r}; expected like en_GB-alan-medium") from e
    lang = lang_region.split("_")[0]
    rel = f"{lang}/{lang_region}/{name}/{quality}/{voice}"
    onnx = path("piper", f"{voice}.onnx")
    cfg = path("piper", f"{voice}.onnx.json")
    download(f"{PIPER_BASE}/{rel}.onnx", onnx, f"voice {voice}")
    download(f"{PIPER_BASE}/{rel}.onnx.json", cfg, f"voice {voice} config")
    return onnx, cfg


KOKORO_BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"


def kokoro_files():
    """(model_path, voices_path) for kokoro-onnx, downloading if needed."""
    onnx = download(f"{KOKORO_BASE}/kokoro-v1.0.int8.onnx", path("kokoro", "kokoro-v1.0.int8.onnx"), "Kokoro voice model")
    voices = download(f"{KOKORO_BASE}/voices-v1.0.bin", path("kokoro", "voices-v1.0.bin"), "Kokoro voices")
    return onnx, voices


def wakeword_models(model_name):
    """Return (wakeword_path, melspec_path, embedding_path)."""
    mel = download(f"{OWW_BASE}/melspectrogram.onnx", path("openwakeword", "melspectrogram.onnx"), "wake word features")
    emb = download(f"{OWW_BASE}/embedding_model.onnx", path("openwakeword", "embedding_model.onnx"), "wake word embeddings")
    if model_name.lower().endswith(".onnx") and os.path.exists(model_name):
        ww = model_name  # user-trained custom model, e.g. a plain "jarvis" model
    else:
        fname = {"hey_jarvis": "hey_jarvis_v0.1.onnx"}.get(model_name, f"{model_name}.onnx")
        ww = download(f"{OWW_BASE}/{fname}", path("openwakeword", fname), "wake word model")
    return ww, mel, emb
