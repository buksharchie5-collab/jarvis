"""Offline wake word detection with openWakeWord."""
import numpy as np

from . import models, rpc


class WakeWord:
    def __init__(self, model_name="hey_jarvis", threshold=0.3):
        self.model_name = model_name
        self.threshold = float(threshold)
        self.model = None
        self.key = None

    def load(self):
        from openwakeword.model import Model

        ww, mel, emb = models.wakeword_models(self.model_name)
        try:
            self.model = Model(
                wakeword_models=[ww],
                inference_framework="onnx",
                melspec_model_path=mel,
                embedding_model_path=emb,
            )
        except TypeError:
            # Older openWakeWord without custom feature-model paths.
            import openwakeword.utils

            openwakeword.utils.download_models()
            self.model = Model(wakeword_models=[ww], inference_framework="onnx")
        self.key = next(iter(self.model.models.keys()))
        rpc.log(f"wake word loaded: {self.key}")
        return self

    def score(self, frame_int16: np.ndarray) -> float:
        """frame: 1280 samples (80 ms) of 16 kHz int16 audio."""
        if self.model is None:
            return 0.0
        preds = self.model.predict(frame_int16)
        return float(preds.get(self.key, 0.0))

    def reset(self):
        if self.model is not None:
            try:
                self.model.reset()
            except Exception:
                pass
