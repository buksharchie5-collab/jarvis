"""Speech to text: faster-whisper locally (CUDA if available, CPU fallback) or Groq Whisper in the cloud."""
import io
import os
import re
import sys
import wave

import numpy as np
import requests

from . import models, rpc

# Whisper likes to "hear" these in silence/noise.
HALLUCINATIONS = {
    "", "you", "thank you", "thank you.", "thanks for watching", "thanks for watching!", "bye", "bye.",
    "thank you for watching", "subtitles by the amara.org community", ".", "...", "okay.", "so",
}


def _add_cuda_dll_dirs():
    """Make DLLs from the nvidia-cublas/cudnn pip wheels visible to CTranslate2 on Windows."""
    if sys.platform != "win32":
        return
    import site

    roots = list(site.getsitepackages()) + [site.getusersitepackages()]
    # The installer leaves the ~1 GB CUDA libraries out (NSIS caps installers at
    # 2 GB); pick them up from the dev venv or JARVIS_CUDA_LIBS when present.
    home = os.path.expanduser("~")
    roots.append(os.path.join(home, ".jarvis", "venv", "Lib", "site-packages"))
    if os.environ.get("JARVIS_CUDA_LIBS"):
        roots.append(os.environ["JARVIS_CUDA_LIBS"])
    if getattr(sys, "frozen", False):
        roots.append(getattr(sys, "_MEIPASS", os.path.dirname(sys.executable)))
    for root in roots:
        for sub in ("cublas", "cudnn", "cuda_runtime", "cuda_nvrtc"):
            d = os.path.join(root, "nvidia", sub, "bin")
            if os.path.isdir(d):
                try:
                    os.add_dll_directory(d)
                    os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
                except Exception:
                    pass


def _wav_bytes(audio_int16, sr=16000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(audio_int16.tobytes())
    return buf.getvalue()


class STT:
    def __init__(self):
        self.engine = "local"
        self.model_name = "small.en"
        self.device_pref = "auto"
        self.model = None
        self.device = None
        self.groq_key = ""

    def configure(self, cfg, keys):
        stt = (cfg or {}).get("stt", {})
        new = (stt.get("engine", "local"), stt.get("model", "small.en"), stt.get("device", "auto"))
        changed = new != (self.engine, self.model_name, self.device_pref)
        self.engine, self.model_name, self.device_pref = new
        self.groq_key = (keys or {}).get("groq", "")
        if changed:
            self.model = None

    def load(self):
        if self.engine != "local" or self.model is not None:
            return
        _add_cuda_dll_dirs()
        from faster_whisper import WhisperModel

        root = models.path("whisper", ".keep").rsplit(".keep", 1)[0]
        want_cuda = self.device_pref in ("auto", "cuda")
        if want_cuda:
            try:
                import ctranslate2

                if ctranslate2.get_cuda_device_count() > 0:
                    self.model = WhisperModel(self.model_name, device="cuda", compute_type="float16", download_root=root)
                    self.device = "cuda"
            except Exception as e:  # missing cuBLAS/cuDNN etc.
                rpc.log(f"CUDA whisper failed, falling back to CPU: {e}")
                self.model = None
        if self.model is None:
            self.model = WhisperModel(self.model_name, device="cpu", compute_type="int8", download_root=root)
            self.device = "cpu"
        rpc.emit("status", {"stt": f"faster-whisper {self.model_name} on {self.device}"})

    def transcribe(self, audio_int16: np.ndarray) -> str:
        if audio_int16.size < 16000 * 0.3:
            return ""
        if self.engine == "groq":
            text = self._groq(audio_int16)
        else:
            self.load()
            audio = audio_int16.astype(np.float32) / 32768.0
            segments, _info = self.model.transcribe(
                audio,
                language="en",
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
                initial_prompt="Jarvis, open Spotify. Play my liked songs. Set a timer.",
            )
            text = " ".join(s.text for s in segments)
        text = re.sub(r"\s+", " ", text).strip()
        if text.lower().strip(" .!?") in {h.strip(" .!?") for h in HALLUCINATIONS}:
            return ""
        return text

    def _groq(self, audio_int16):
        if not self.groq_key:
            raise RuntimeError("Cloud speech-to-text needs a Groq API key (Settings > AI).")
        r = requests.post(
            "https://api.groq.com/openai/v1/audio/transcriptions",
            headers={"Authorization": f"Bearer {self.groq_key}"},
            files={"file": ("speech.wav", _wav_bytes(audio_int16), "audio/wav")},
            data={"model": "whisper-large-v3-turbo", "language": "en", "response_format": "json"},
            timeout=30,
        )
        r.raise_for_status()
        return r.json().get("text", "")
