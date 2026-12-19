# Creates python/.venv and installs the sidecar dependencies.
#   powershell -ExecutionPolicy Bypass -File python/setup-venv.ps1          (CPU)
#   powershell -ExecutionPolicy Bypass -File python/setup-venv.ps1 -Cuda    (NVIDIA GPU speech recognition)
#   powershell -ExecutionPolicy Bypass -File python/setup-venv.ps1 -Kokoro  (optional Kokoro voice)
param(
    [switch]$Cuda,
    [switch]$Kokoro
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

function Find-Python {
    foreach ($v in @('3.11', '3.12', '3.10')) {
        try {
            $exe = & py "-$v" -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $exe) { return $exe.Trim() }
        } catch { }
    }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -notlike '*WindowsApps*') { return $cmd.Source }
    throw 'Python 3.10-3.12 not found. Install Python 3.11 from https://www.python.org/downloads/ (tick "Add python.exe to PATH").'
}

$python = Find-Python
Write-Host "Using Python: $python" -ForegroundColor Cyan

# Windows cannot load some native DLLs (CUDA, cffi) from very deep folders
# (260-character path limit). If the project lives in a long path, keep the
# venv in a short one under the user profile and record where it is.
$venvDir = Join-Path $here '.venv'
if ($here.Length -gt 70) {
    $venvDir = Join-Path $HOME '.jarvis\venv'
    Write-Host "Project path is long; creating the venv at $venvDir instead." -ForegroundColor Yellow
}
if (-not (Test-Path $venvDir)) {
    & $python -m venv $venvDir
}
Set-Content -Path (Join-Path $here 'venv-path.txt') -Value $venvDir -Encoding ascii
$venvPy = Join-Path $venvDir 'Scripts\python.exe'

& $venvPy -m pip install --upgrade pip wheel
& $venvPy -m pip install -r requirements.txt
if ($Cuda)   { & $venvPy -m pip install -r requirements-cuda.txt }
if ($Kokoro) { & $venvPy -m pip install -r requirements-kokoro.txt }

Write-Host ''
Write-Host 'Checking imports...' -ForegroundColor Cyan
& $venvPy -c "import sounddevice, openwakeword, faster_whisper, piper, pyautogui, pywinctl, mss, PIL; print('Sidecar dependencies OK')"
& $venvPy -c "import ctranslate2; n = ctranslate2.get_cuda_device_count(); print('CUDA devices visible to faster-whisper:', n)"
Write-Host 'Done. Run "npm run dev" from the project root.' -ForegroundColor Green
