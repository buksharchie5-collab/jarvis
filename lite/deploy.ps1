# Puts JARVIS Lite on your free Cloudflare account. Run from the lite folder:
#   powershell -NoProfile -ExecutionPolicy Bypass -File deploy.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Test-Path node_modules)) { npm install --no-fund --no-audit }
$who = npx wrangler whoami 2>&1 | Out-String
if ($who -notmatch 'You are logged in') {
  Write-Host 'A browser window will open: sign in to Cloudflare and press Allow.'
  npx wrangler login
}
$toml = Get-Content wrangler.toml -Raw
if ($toml -match 'REPLACE_WITH_KV_ID') {
  $out = npx wrangler kv namespace create JARVIS 2>&1 | Out-String
  if ($out -notmatch 'id = "([0-9a-f]{32})"' -and $out -notmatch '"id":\s*"([0-9a-f]{32})"') { Write-Host $out; throw 'Could not create the storage.' }
  $toml.Replace('REPLACE_WITH_KV_ID', $Matches[1]) | Set-Content wrangler.toml -NoNewline
}
$dep = npx wrangler deploy 2>&1 | Out-String
Write-Host $dep
if ($dep -match '(https://jarvis-lite\.[a-z0-9-]+\.workers\.dev)') {
  Write-Host ''
  Write-Host "JARVIS Lite address: $($Matches[1])" -ForegroundColor Cyan
  Write-Host 'Paste it into JARVIS > Settings > Phone > Cloud JARVIS, tick "Cloud JARVIS on", then press Check link.'
}
