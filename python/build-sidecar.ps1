# Freezes the Python sidecar into python/dist/jarvis-sidecar/ with PyInstaller (one-folder).
# electron-builder then ships that folder as resources/sidecar (see electron-builder.yml),
# so end users do NOT need Python installed.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

function Get-VenvPy {
    $marker = Join-Path $here 'venv-path.txt'
    $dir = Join-Path $here '.venv'
    if (Test-Path $marker) { $dir = (Get-Content $marker -Raw).Trim() }
    Join-Path $dir 'Scripts\python.exe'
}
$venvPy = Get-VenvPy
if (-not (Test-Path $venvPy)) {
    Write-Host 'No venv found - running setup-venv.ps1 first.' -ForegroundColor Yellow
    & (Join-Path $here 'setup-venv.ps1')
    $venvPy = Get-VenvPy
}

if (Test-Path dist)  { Remove-Item -Recurse -Force dist }

$collect = @('faster_whisper', 'ctranslate2', 'openwakeword', 'onnxruntime', 'piper', 'piper_tts', 'piper_phonemize', 'espeakng_loader', 'kokoro_onnx', 'phonemizer',
             'pywinauto', 'comtypes', 'pycaw', 'screen_brightness_control', 'pywinctl', 'webrtcvad')
$pyiArgs = @('--noconfirm', '--onedir', '--console', '--name', 'jarvis-sidecar', '--paths', '.')
foreach ($m in $collect) {
    $installed = & $venvPy -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('$m') else 1)"
    if ($LASTEXITCODE -eq 0) { $pyiArgs += @('--collect-all', $m) }
}
# CUDA DLL wheels are NOT bundled: they push the installer past NSIS's 2 GB limit.
# The sidecar loads them at runtime from ~/.jarvis/venv or JARVIS_CUDA_LIBS
# (see sidecar/stt.py), and falls back to CPU speech recognition otherwise.
$pyiArgs += @('--exclude-module', 'nvidia')
$pyiArgs += 'jarvis_sidecar.py'

& $venvPy -m PyInstaller @pyiArgs
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller failed' }

Write-Host ''
Write-Host "Sidecar built: $here\dist\jarvis-sidecar\jarvis-sidecar.exe" -ForegroundColor Green
