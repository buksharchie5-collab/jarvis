"""Voice engine: always-on mic -> wake word -> VAD-bounded capture -> STT, plus TTS playback.

Barge-in: the wake word stays active while JARVIS is speaking (with a slightly higher
threshold to resist echo). Saying "Hey Jarvis" or pressing push-to-talk stops speech instantly.
"""
import queue
import re
import threading
import time

import numpy as np
import sounddevice as sd

from . import rpc
from .stt import STT
from .tts import TTS, Player
from .wake import WakeWord

# Heavy libraries (openwakeword -> scikit-learn/scipy, faster-whisper -> PyAV, pywinauto)
# deadlock if two threads import them at the same time. Import them once, in order, on a
# single thread; everything that needs them waits for this.
IMPORTS_READY = threading.Event()
PREROLL_FRAMES = 6  # 6 x 80 ms = about half a second kept from before the wake word fires


def _preload_imports():
    t = time.time()
    for mod in ("openwakeword.model", "faster_whisper", "piper", "kokoro_onnx"):
        try:
            __import__(mod)
        except Exception as e:  # noqa: BLE001
            rpc.log(f"preload {mod}: {e}")
    IMPORTS_READY.set()
    rpc.log(f"voice libraries loaded in {time.time() - t:.1f}s")


threading.Thread(target=_preload_imports, daemon=True, name="preload").start()

SR = 16000
FRAME = 1280  # 80 ms - what openWakeWord expects
SUB = 320     # 20 ms - what webrtcvad expects

try:
    import webrtcvad
except Exception:  # optional dependency
    webrtcvad = None


def _device_index(value, output=False):
    if value is None or value == "":
        return None
    if isinstance(value, int):
        return value
    try:
        return int(value)
    except (TypeError, ValueError):
        pass
    key = "max_output_channels" if output else "max_input_channels"
    for i, d in enumerate(sd.query_devices()):
        if d[key] > 0 and str(value).lower() in d["name"].lower():
            return i
    return None


def _input_candidates(value):
    """Device indexes to try for a chosen microphone, best first.

    Windows lists every mic once per audio API (MME, DirectSound, WASAPI, WDM-KS) and
    only some copies accept 16 kHz mono, so try the ones that do, default API first.
    """
    if value is None or value == "":
        return []
    try:
        return [int(value)]
    except (TypeError, ValueError):
        pass
    want = str(value).lower()
    devs = sd.query_devices()
    try:
        default_api = devs[sd.default.device[0]]["hostapi"]
    except Exception:
        default_api = None
    apis = sd.query_hostapis()
    order = {"MME": 1, "Windows DirectSound": 2, "Windows WASAPI": 3, "Windows WDM-KS": 4}
    found = []
    for i, d in enumerate(devs):
        if d["max_input_channels"] <= 0:
            continue
        name = d["name"].lower()
        # MME truncates names to 31 characters, so match either way round.
        if want in name or (len(name) >= 20 and name in want):
            rank = 0 if d["hostapi"] == default_api else order.get(apis[d["hostapi"]]["name"], 5)
            found.append((rank, i))
    out = []
    for _r, i in sorted(found):
        try:
            sd.check_input_settings(device=i, samplerate=SR, channels=1, dtype="int16")
            out.append(i)
        except Exception:
            continue
    return out


class VoiceEngine:
    def __init__(self):
        self._recent = []
        self.cfg = {}
        self.keys = {}
        self.enabled = False
        self.stt = STT()
        self.tts = TTS()
        self.player = Player()
        self.wake = None
        self._wake_loading = False
        self.q = queue.Queue(maxsize=300)
        self.stream = None
        self.device = None
        self.running = False
        self.loop_thread = None
        self.vad = webrtcvad.Vad(3) if webrtcvad else None   # 3 = least fooled by music, games and other voices
        self.capturing = False
        self.capture_reason = None
        self._cap = []
        self._speech_ms = self._silence_ms = self._elapsed_ms = 0
        self._started = False
        self._last_level = 0.0
        self._cooldown_until = 0.0
        self._level_hooks = []
        self._peak_hist = []      # recent frame peaks, for automatic gain on quiet mics
        self._last_frame_at = 0.0
        self._wanted_input = None
        self.speak_gen = 0
        self._speak_thread = None
        self._speak_queue = []
        self._speak_lock = threading.Lock()
        self._speaking_now = False

    # ------------------------------------------------------------ config
    def configure(self, p):
        voice = p.get("voice") or {}
        keys = p.get("keys") or {}
        self.cfg, self.keys = voice, keys
        self.enabled = bool(voice.get("enabled", True))
        self.stt.configure(voice, keys)
        self.tts.configure(voice, keys)
        self.player.device = _device_index(voice.get("outputDevice"), output=True)

        if self.enabled and voice.get("wakeWord", True):
            name = voice.get("wakeModel") or "hey_jarvis"
            th = float(voice.get("wakeThreshold", 0.3))
            if self.wake is None or self.wake.model_name != name:
                self._load_wake(name, th)
            else:
                self.wake.threshold = th
        else:
            self.wake = None

        if self.enabled:
            self._open_input(voice.get("inputDevice"))
        else:
            self._stop_mic()
        threading.Thread(target=self._warm, daemon=True, name="warm").start()
        return self.status()

    def _load_wake(self, name, th):
        if self._wake_loading:
            return
        self._wake_loading = True

        def run():
            IMPORTS_READY.wait(180)
            try:
                self.wake = WakeWord(name, th).load()
                rpc.emit("status", {"wake": f"listening for '{name}'"})
            except Exception as e:
                self.wake = None
                rpc.emit("error", {"message": f"Wake word unavailable ({e}). Use push-to-talk instead."})
            finally:
                self._wake_loading = False

        threading.Thread(target=run, daemon=True, name="wake-load").start()

    def _warm(self):
        IMPORTS_READY.wait(180)
        self.tts.warm()
        try:
            self.stt.load()
        except Exception as e:
            rpc.emit("error", {"message": f"Speech recognition failed to load: {e}"})

    # ------------------------------------------------------------ mic
    def _start_mic(self, dev):
        if self.stream is not None and dev == self.device:
            return
        self._stop_mic()
        self.stream = sd.InputStream(samplerate=SR, channels=1, dtype="int16", blocksize=FRAME, device=dev, callback=self._on_audio)
        self.stream.start()
        self.device = dev
        self._last_frame_at = time.time()
        self._peak_hist = []
        name = sd.query_devices(dev if dev is not None else sd.default.device[0])["name"]
        rpc.emit("status", {"mic": name})
        if not self.running:
            self.running = True
            self.loop_thread = threading.Thread(target=self._loop, daemon=True, name="voice-loop")
            self.loop_thread.start()

    def _open_input(self, wanted):
        """Open the chosen mic; if it fails or is missing, fall back to the system default."""
        self._wanted_input = wanted
        tried = _input_candidates(wanted)
        last_err = None
        for dev in tried:
            try:
                self._start_mic(dev)
                return True
            except Exception as e:
                last_err = e
        try:
            self._start_mic(None)
            if wanted:
                rpc.emit("error", {"message": f"Couldn't use the microphone \"{wanted}\"{' (' + str(last_err) + ')' if last_err else ' (is it plugged in?)'}. Using the default microphone instead."})
            return True
        except Exception as e:
            rpc.emit("error", {"message": f"Microphone error: {e}. Check Settings > Voice and Windows microphone privacy settings."})
            return False

    def _reopen_if_dead(self):
        """Mic unplugged or the audio driver restarted: refresh the device list and reopen."""
        if self.stream is None or not self.enabled or time.time() - self._last_frame_at < 3.0:
            return
        rpc.log("microphone stopped delivering audio - reopening")
        self._stop_mic()
        self.device = None
        self._last_frame_at = time.time()
        self._open_input(self._wanted_input)

    def _gain(self, frame):
        """Boost quiet microphones (webcam/laptop mics) so the wake word and speech-to-text hear them."""
        peak = float(np.abs(frame).max()) if len(frame) else 0.0
        self._peak_hist.append(peak)
        if len(self._peak_hist) > 50:  # ~4 s
            self._peak_hist.pop(0)
        loud = sorted(self._peak_hist)[int(len(self._peak_hist) * 0.9)] if self._peak_hist else 0.0
        if loud <= 0 or loud >= 6000:
            return frame
        g = min(6.0, 6000.0 / max(loud, 300.0))
        if g <= 1.05:
            return frame
        return np.clip(frame.astype(np.float32) * g, -32768, 32767).astype(np.int16)

    def _stop_mic(self):
        if self.stream is not None:
            try:
                self.stream.stop()
                self.stream.close()
            except Exception:
                pass
        self.stream = None

    def _on_audio(self, indata, _frames, _time, status):
        if status:
            rpc.log(f"audio status: {status}")
        try:
            self.q.put_nowait(indata[:, 0].copy())
        except queue.Full:
            pass

    def _loop(self):
        last_emit = 0.0
        while self.running:
            try:
                frame = self.q.get(timeout=0.5)
            except queue.Empty:
                self._reopen_if_dead()
                continue
            self._last_frame_at = time.time()
            frame = self._gain(frame)
            rms = float(np.sqrt(np.mean(frame.astype(np.float32) ** 2)))
            level = min(1.0, rms / 4000.0)
            self._last_level = level
            for hook in list(self._level_hooks):
                hook(level)
            now = time.time()
            if now - last_emit > 0.066:
                last_emit = now
                rpc.emit("level", {"level": round(level, 3), "capturing": self.capturing, "speaking": self.player.playing})

            if self.capturing:
                self._feed(frame)
                continue
            self._recent.append(frame)
            if len(self._recent) > PREROLL_FRAMES:
                self._recent.pop(0)
            w = self.wake
            if w is not None and w.model is not None and now >= self._cooldown_until:
                try:
                    th = w.threshold + (0.15 if self.player.playing else 0.0)
                    s = w.score(frame)
                    if s >= th:
                        self._on_wake(s)
                except Exception as e:
                    rpc.log(f"wake error: {e}")

    def _on_wake(self, score):
        self._cooldown_until = time.time() + 2.0
        if self.wake:
            self.wake.reset()
        if self.player.playing:
            self.stop_speaking()  # barge-in
        rpc.emit("wake", {"score": round(score, 3)})
        # The wake word is detected a moment after it is said, so people who say the
        # command straight away ("Hey Jarvis open Fortnite") lose its first word. Start
        # the recording with the last half-second of audio so nothing is cut off.
        preroll = list(self._recent)
        self._start_capture("wake")
        self._cap = preroll

    # ------------------------------------------------------------ capture
    def _start_capture(self, reason):
        self._recent = []
        self._cap = []
        self._speech_ms = self._silence_ms = self._elapsed_ms = 0
        self._started = False
        self._partial_at = 0
        self._partial_busy = False
        self._partial_last = ""
        self._partial_same = 0
        self._capture_id = getattr(self, "_capture_id", 0) + 1
        self.capture_reason = reason
        self.capturing = True
        rpc.emit("listening", {"reason": reason})

    def _is_speech(self, sub):
        if self.vad is not None:
            try:
                return self.vad.is_speech(sub.tobytes(), SR)
            except Exception:
                pass
        return float(np.sqrt(np.mean(sub.astype(np.float32) ** 2))) > 600

    def _feed(self, frame):
        self._cap.append(frame)
        self._elapsed_ms += 80
        for i in range(0, len(frame) - SUB + 1, SUB):
            if self._is_speech(frame[i: i + SUB]):
                self._speech_ms += 20
                self._silence_ms = 0
                if self._speech_ms >= 160:
                    self._started = True
            elif self._started:
                self._silence_ms += 20
        no_speech_limit = {"confirm": 8000, "followup": 5000}.get(self.capture_reason, 5000)
        if self._started and self._silence_ms >= (1100 if self.capture_reason == "confirm" else 600):
            self._finish(True)
        elif not self._started and self._elapsed_ms >= no_speech_limit:
            self._finish(False)
        elif self._elapsed_ms >= 12000:
            self._finish(self._started)
        elif self._started and self.capture_reason != "confirm":
            self._maybe_partial()

    # Live partial transcripts while you are still talking (GPU only). In a noisy room the
    # recording may not end by itself, so JARVIS reads along: once what you said is a
    # simple command that stays the same for a moment, it acts without waiting for silence.
    def _maybe_partial(self):
        if self._partial_busy or self._elapsed_ms - self._partial_at < 800 or self._elapsed_ms < 1200:
            return
        if not str(getattr(self.stt, "device", "")).startswith("cuda"):
            return
        self._partial_at = self._elapsed_ms
        self._partial_busy = True
        audio = np.concatenate(self._cap)
        cid, reason = self._capture_id, self.capture_reason

        def run():
            try:
                text = self.stt.transcribe(audio, quick=True)
                if text and self.capturing and cid == self._capture_id:
                    rpc.emit("partial", {"text": text, "reason": reason, "capture": cid})
                    # No new words for about 1.6 s (3 readings in a row agree): you've finished,
                    # even if the room is too noisy for the silence detector to notice.
                    norm = re.sub(r"[^a-z0-9 ]", "", text.lower()).strip()
                    self._partial_same = self._partial_same + 1 if norm and norm == self._partial_last else 0
                    self._partial_last = norm
                    if self._partial_same >= 2:
                        self.commit(text, cid)
            except Exception:
                pass
            finally:
                self._partial_busy = False

        threading.Thread(target=run, daemon=True, name="stt-partial").start()

    def commit(self, text, capture=None):
        """Main process recognised a complete command in a partial: stop recording and use it."""
        if not self.capturing or (capture is not None and capture != self._capture_id):
            return {"ok": False}
        self.capturing = False
        reason = self.capture_reason
        self._cap = []
        if self.wake:
            self.wake.reset()
        rpc.emit("listen_end", {"got_speech": True, "reason": reason})
        rpc.emit("transcript", {"text": text, "reason": reason, "early": True})
        return {"ok": True}

    def _finish(self, got_speech):
        self.capturing = False
        reason = self.capture_reason
        audio = np.concatenate(self._cap) if self._cap else np.zeros(0, dtype=np.int16)
        self._cap = []
        if self.wake:
            self.wake.reset()
        rpc.emit("listen_end", {"got_speech": got_speech, "reason": reason})
        if got_speech:
            threading.Thread(target=self._transcribe, args=(audio, reason), daemon=True, name="stt").start()
        elif reason == "confirm":
            rpc.emit("transcript", {"text": "(no answer)", "reason": reason})

    def _transcribe(self, audio, reason):
        try:
            text = self.stt.transcribe(audio)
        except Exception as e:
            rpc.emit("error", {"message": f"Speech recognition error: {e}"})
            text = ""
        if reason == "confirm" and not text:
            text = "(unclear answer)"
        rpc.emit("transcript", {"text": text, "reason": reason})

    def listen(self, reason="ptt"):
        if not self.enabled:
            raise RuntimeError("Voice is disabled in settings")
        if self.stream is None:
            raise RuntimeError("Microphone is not available. Check Settings > Voice and Windows microphone privacy settings.")
        self.stop_speaking()
        self._start_capture(reason)
        return {"listening": True, "reason": reason}

    def cancel_listen(self):
        if self.capturing:
            self.capturing = False
            self._cap = []
            rpc.emit("listen_end", {"got_speech": False, "reason": "cancelled"})
        return {"ok": True}

    # ------------------------------------------------------------ speech
    def render_voice_note(self, text):
        """Speak text into an OGG/Opus file (a Telegram voice note) instead of the speakers."""
        import os
        import tempfile

        import av

        text = (text or "").strip()[:1500]
        if not text:
            raise ValueError("Nothing to say")
        IMPORTS_READY.wait(180)
        pcm, sr = [], 24000
        for chunk, rate in self.tts.stream(text, lambda: False):
            pcm.append(np.asarray(chunk, dtype=np.int16))
            sr = rate
        audio = np.concatenate(pcm) if pcm else np.zeros(sr // 2, dtype=np.int16)
        fd, out = tempfile.mkstemp(prefix="jarvis-voice-", suffix=".ogg")
        os.close(fd)
        o = av.open(out, "w", format="ogg")
        s = o.add_stream("libopus", rate=48000)
        s.layout = "mono"
        frame = av.AudioFrame.from_ndarray(audio.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = sr
        rs = av.AudioResampler(format="s16", layout="mono", rate=48000)
        for f in rs.resample(frame) + rs.resample(None):
            for p in s.encode(f):
                o.mux(p)
        for p in s.encode(None):
            o.mux(p)
        o.close()
        return {"path": out, "seconds": round(len(audio) / sr, 1)}

    def speak(self, text, listen_after=False, listen_reason="confirm", append=False):
        text = (text or "").strip()
        # append: add to what is being said now (a reply spoken sentence by sentence as it arrives).
        # An empty append with listen_after means "listen once you have finished speaking".
        if append:
            with self._speak_lock:
                if self._speaking_now:
                    self._speak_queue.append((text, listen_after, listen_reason))
                    return {"ok": True, "queued": True}
            if not text:
                if listen_after and self.stream is not None and not self.capturing:
                    self._start_capture(listen_reason)
                return {"ok": True}
        if not text:
            return {"ok": False}
        self.stop_speaking()
        if self._speak_thread is not None and self._speak_thread.is_alive():
            self._speak_thread.join(timeout=1.0)
        self.speak_gen += 1
        gen = self.speak_gen
        with self._speak_lock:
            self._speak_queue = [(text, listen_after, listen_reason)]
            self._speaking_now = True

        def run():
            self.player.reset()
            rpc.emit("tts_start", {})
            ok = True
            last = (text, listen_after, listen_reason)
            try:
                while ok and gen == self.speak_gen:
                    with self._speak_lock:
                        if not self._speak_queue:
                            self._speaking_now = False
                            break
                        last = self._speak_queue.pop(0)
                    if not last[0]:
                        continue
                    ok = self.player.play(self.tts.stream(last[0], lambda: self.player.stopped or gen != self.speak_gen))
            except Exception as e:
                ok = False
                rpc.emit("error", {"message": f"Text-to-speech error: {e}"})
            finally:
                with self._speak_lock:
                    if gen == self.speak_gen:
                        self._speaking_now = False
                        self._speak_queue = []
                rpc.emit("tts_end", {"interrupted": not ok})
            if ok and last[1] and gen == self.speak_gen and self.stream is not None:
                time.sleep(0.15)
                self._start_capture(last[2])

        self._speak_thread = threading.Thread(target=run, daemon=True, name="tts")
        self._speak_thread.start()
        return {"ok": True, "queued": True}

    def stop_speaking(self):
        with self._speak_lock:
            self._speak_queue = []
            self._speaking_now = False
        self.speak_gen += 1
        self.player.stop()
        return {"ok": True}

    # ------------------------------------------------------------ utilities
    def devices(self):
        devs = sd.query_devices()
        try:
            default_in, default_out = sd.default.device
            api = devs[default_in]["hostapi"] if default_in is not None and default_in >= 0 else None
        except Exception:
            default_in = default_out = None
            api = None
        apis = sd.query_hostapis()
        inputs, outputs = [], []
        for i, d in enumerate(devs):
            if api is not None and d["hostapi"] != api:
                continue  # Windows lists each device once per host API; show one set
            entry = {"index": i, "name": d["name"], "api": apis[d["hostapi"]]["name"]}
            if d["max_input_channels"] > 0:
                inputs.append({**entry, "default": i == default_in})
            if d["max_output_channels"] > 0:
                outputs.append({**entry, "default": i == default_out})
        return {"inputs": inputs, "outputs": outputs}

    def test_mic(self, seconds=3.0):
        temp = False
        if self.stream is None:
            self._open_input(self.cfg.get("inputDevice"))
            temp = not self.enabled
        levels = []
        self._level_hooks.append(levels.append)
        try:
            time.sleep(max(1.0, min(10.0, seconds)))
        finally:
            self._level_hooks.remove(levels.append)
            if temp:
                self._stop_mic()
        peak = max(levels) if levels else 0.0
        avg = float(np.mean(levels)) if levels else 0.0
        dev = self.device if self.device is not None else sd.default.device[0]
        return {
            "ok": peak > 0.04,
            "peak": round(peak, 3),
            "average": round(avg, 3),
            "frames": len(levels),
            "device": sd.query_devices(dev)["name"] if dev is not None and dev >= 0 else "default",
        }

    def status(self):
        return {
            "enabled": self.enabled,
            "mic": self.stream is not None,
            "wake": bool(self.wake and self.wake.model),
            "stt": f"{self.stt.engine}:{self.stt.model_name}:{self.stt.device or 'not loaded'}",
            "tts": self.tts.engine,
            "speaking": self.player.playing,
            "capturing": self.capturing,
        }

    def shutdown(self):
        self.stop_speaking()
        self.running = False
        self._stop_mic()
