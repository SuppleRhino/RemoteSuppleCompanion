param(
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$required = @(
  "ANDROID_HOME",
  "SUPPLE_ANDROID_KEYSTORE",
  "SUPPLE_ANDROID_KEY_ALIAS",
  "SUPPLE_ANDROID_KEYSTORE_PASSWORD",
  "SUPPLE_ANDROID_KEY_PASSWORD"
)
foreach ($name in $required) {
  $value = [Environment]::GetEnvironmentVariable($name)
  if ([string]::IsNullOrWhiteSpace($value)) {
    throw "Set $name before running this script. See README.md for release signing."
  }
}

$keystore = [IO.Path]::GetFullPath($env:SUPPLE_ANDROID_KEYSTORE)
if (-not (Test-Path -LiteralPath $keystore)) {
  throw "Release keystore not found: $keystore"
}
if ($keystore -match 'debug\.keystore$') {
  throw "Release builds must not use the Android debug keystore."
}

$buildTools = Join-Path $env:ANDROID_HOME "build-tools\36.0.0"
$zipalign = Join-Path $buildTools "zipalign.exe"
$apksigner = Join-Path $buildTools "apksigner.bat"
$aapt2 = Join-Path $buildTools "aapt2.exe"
foreach ($tool in @($zipalign, $apksigner, $aapt2)) {
  if (-not (Test-Path -LiteralPath $tool)) {
    throw "Android build tool not found: $tool"
  }
}

if (-not $SkipBuild) {
  $npx = (Get-Command npx.cmd -ErrorAction SilentlyContinue).Source
  if (-not $npx) { throw "npx.cmd was not found on PATH." }
  & $npx tauri android build --apk --ci --target aarch64 x86_64
  if ($LASTEXITCODE -ne 0) {
    throw "tauri android build failed with exit code $LASTEXITCODE."
  }
}

$releaseDir = Join-Path $root "src-tauri\gen\android\app\build\outputs\apk\universal\release"
$unsigned = Join-Path $releaseDir "app-universal-release-unsigned.apk"
$aligned = Join-Path $releaseDir "app-universal-release-aligned.apk"
$out = Join-Path $root "dist\Remote Supple Companion.apk"
if (-not (Test-Path -LiteralPath $unsigned)) {
  throw "Unsigned APK not found: $unsigned"
}
New-Item -ItemType Directory -Force (Split-Path -Parent $out) | Out-Null

& $zipalign -f -p 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { throw "zipalign failed with exit code $LASTEXITCODE." }

& $apksigner sign `
  --ks $keystore `
  --ks-key-alias $env:SUPPLE_ANDROID_KEY_ALIAS `
  --ks-pass env:SUPPLE_ANDROID_KEYSTORE_PASSWORD `
  --key-pass env:SUPPLE_ANDROID_KEY_PASSWORD `
  --out $out $aligned
if ($LASTEXITCODE -ne 0) { throw "apksigner failed with exit code $LASTEXITCODE." }

& $apksigner verify --print-certs $out | Select-Object -First 6
if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed." }
& $aapt2 dump badging $out | Select-String -Pattern '^package:' | Select-Object -First 1
Write-Host "Signed APK: $out"
