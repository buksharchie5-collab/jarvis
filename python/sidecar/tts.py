"""Text to speech with instant interruption.

Engines: Piper (offline, default voice en_GB-alan-medium), Kokoro (offline, bm_george),
ElevenLabs (cloud, streaming PCM). Text is synthesised sentence by sentence so speech
starts quickly, and playback is written in ~50 ms slices so stop() cuts it off at once.
"""
import re
import threading

import numpy as np
import requests
import sounddevice as sd

from . import models, rpc


def split_sentences(text):
    text = re.sub(r"\s+", " ", text or "").strip()
    parts = re.split(r"(?<=[.!?;:])\s+(?=[A-Z0-9\"'])", text)
    out = []
    for p in parts:
        while len(p) > 280:  # keep chunks short for low latency
            cut = p.rfind(",", 0, 280)
            cut = cut if cut > 80 else 280
            out.append(p[: cut + 1].strip())
            p = p[cut + 1:].strip()
        if p:
            out.append(p)
    return out


class Player:
    def __init__(self):
        self._stop = threading.Event()
        self._stream = None
        self._lock = threading.Lock()
        self.playing = False
        self.device = None

    def stop(self):
        self._stop.set()
        with self._lock:
            s = self._stream
        if s is not None:
            try:
                s.abort()
            except Exception:
                pass

    def reset(self):
        self._stop.clear()

    @property
    def stopped(self):
        return self._stop.is_set()

    def play(self, chunks):
        """chunks: iterable of (int16 ndarray, sample_rate). Returns False if interrupted."""
        stream = None
        sr_open = None
        self.playing = True
        try:
            for audio, sr in chunks:
                if self._stop.is_set():
                    return False
                if stream is None or sr != sr_open:
                    if stream is not None:
                        stream.stop()
                        stream.close()
                    stream = sd.RawOutputStream(samplerate=sr, channels=1, dtype="int16", device=self.device, blocksize=0)
                    stream.start()
                    sr_open = sr
                    with self._lock:
                        self._stream = stream
                step = max(256, sr // 20)
                for i in range(0, len(audio), step):
                    if self._stop.is_set():
                        return False
                    stream.write(audio[i: i + step].tobytes())
            if stream is not None and not self._stop.is_set():
                stream.stop()  # drains remaining buffered audio
            return not self._stop.is_set()
        finally:
            with self._lock:
                self._stream = None
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass
            self.playing = False


class TTS:
    def __init__(self):
        self.engine = "piper"
        self.piper_voice_name = "en_GB-alan-medium"
        self.kokoro_voice = "bm_george"
        self.eleven_voice = "JBFqnCBsd6RMkjVDRZzb"
        self.rate = 1.0
        self.eleven_key = ""
        self._piper = None
        self._piper_loaded = None
        self._kokoro = None
        self._load_lock = threading.Lock()

    def configure(self, cfg, keys):
        t = (cfg or {}).get("tts", {})
        self.engine = t.get("engine", "piper")
        self.piper_voice_name = t.get("piperVoice", self.piper_voice_name)
        self.kokoro_voice = t.get("kokoroVoice", self.kokoro_voice)
        self.eleven_voice = t.get("elevenVoiceId", self.eleven_voice)
        self.rate = float(t.get("rate", 1.0) or 1.0)
        self.eleven_key = (keys or {}).get("elevenlabs", "")

    def warm(self):
        try:
            if self.engine == "piper":
                self._load_piper()
            elif self.engine == "kokoro":
                self._load_kokoro()
        except Exception as e:
            rpc.emit("error", {"message": f"TTS load failed: {e}"})

    # ---------------- Piper
    def _load_piper(self):
        if self._piper is not None and self._piper_loaded == self.piper_voice_name:
            return self._piper
        from piper import PiperVoice

        onnx, cfg = models.piper_voice(self.piper_voice_name)
        self._piper = PiperVoice.load(onnx, config_path=cfg)
        self._piper_loaded = self.piper_voice_name
        return self._piper

    def _piper_chunks(self, sentence):
        voice = self._load_piper()
        length_scale = 1.0 / max(0.5, min(2.0, self.rate))
        sr = voice.config.sample_rate
        if hasattr(voice, "synthesize_stream_raw"):  # piper-tts 1.2.x
            for raw in voice.synthesize_stream_raw(sentence, length_scale=length_scale):
                yield np.frombuffer(raw, dtype=np.int16), sr
            return
        try:  # piper-tts >= 1.3
            from piper import SynthesisConfig

            syn = SynthesisConfig(length_scale=length_scale)
            chunks = voice.synthesize(sentence, syn_config=syn)
        except ImportError:
            chunks = voice.synthesize(sentence)
        for ch in chunks:
            yield np.frombuffer(ch.audio_int16_bytes, dtype=np.int16), ch.sample_rate

    # ---------------- Kokoro
    def _load_kokoro(self):
        # kokoro-onnx: the natural-sounding Kokoro voices on onnxruntime (no PyTorch),
        # ~120 MB of model files downloaded on first use.
        with self._load_lock:
            return self._load_kokoro_locked()

    def _load_kokoro_locked(self):
        if self._kokoro is None:
            from kokoro_onnx import Kokoro

            onnx, voices = models.kokoro_files()
            self._kokoro = Kokoro(onnx, voices)
        return self._kokoro

    def _kokoro_chunks(self, sentence):
        k = self._load_kokoro()
        audio, sr = k.create(sentence, voice=self.kokoro_voice, speed=max(0.5, min(2.0, self.rate)), lang="en-gb")
        yield (np.clip(audio, -1, 1) * 32767).astype(np.int16), sr

    # ---------------- ElevenLabs
    def _eleven_chunks(self, sentence, stop_flag):
        if not self.eleven_key:
            raise RuntimeError("ElevenLabs needs an API key (Settings > Voice).")
        url = f"https://api.elevenlabs.io/v1/text-to-speech/{self.eleven_voice}/stream?output_format=pcm_22050"
        with requests.post(
            url,
            headers={"xi-api-key": self.eleven_key, "Content-Type": "application/json"},
            json={"text": sentence, "model_id": "eleven_flash_v2_5", "voice_settings": {"stability": 0.55, "similarity_boost": 0.75}},
            stream=True,
            timeout=30,
        ) as r:
            r.raise_for_status()
            leftover = b""
            for chunk in r.iter_content(chunk_size=4096):
                if stop_flag():
                    return
                data = leftover + chunk
                cut = len(data) - (len(data) % 2)
                leftover = data[cut:]
                if cut:
                    yield np.frombuffer(data[:cut], dtype=np.int16), 22050

    def stream(self, text, stop_flag):
        """Yield (int16 audio, sample_rate) for the whole text, sentence by sentence."""
        for sentence in split_sentences(text):
            if stop_flag():
                return
            if self.engine == "kokoro":
                gen = self._kokoro_chunks(sentence)
            elif self.engine == "elevenlabs":
                gen = self._eleven_chunks(sentence, stop_flag)
            else:
                gen = self._piper_chunks(sentence)
            for item in gen:
                if stop_flag():
                    return
                yield item
