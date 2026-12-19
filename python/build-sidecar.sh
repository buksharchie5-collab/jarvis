#!/usr/bin/env bash
# macOS/Linux: build python/dist/jarvis-sidecar with PyInstaller.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
  .venv/bin/pip install --upgrade pip wheel
  .venv/bin/pip install -r requirements.txt
fi

rm -rf build dist
ARGS=(--noconfirm --onedir --console --name jarvis-sidecar --paths .)
for m in faster_whisper ctranslate2 openwakeword onnxruntime piper piper_tts piper_phonemize espeakng_loader kokoro_onnx phonemizer pywinctl webrtcvad; do
  if .venv/bin/python -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('$m') else 1)"; then
    ARGS+=(--collect-all "$m")
  fi
done
ARGS+=(--exclude-module nvidia)
.venv/bin/python -m PyInstaller "${ARGS[@]}" jarvis_sidecar.py
echo "Sidecar built: $(pwd)/dist/jarvis-sidecar/jarvis-sidecar"
