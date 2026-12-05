# Relinker pack.ps1 — gera o ZIP Windows de forma deterministica e calcula SHA-256.
# Uso: powershell -NoProfile -ExecutionPolicy Bypass -File tools\pack.ps1
# Por padrao grava em Relinker\release\Relinker\vX.Y.Z\ e recusa sobrescrever pacotes.
[CmdletBinding()]
param(
  [string]$Version = '',
  [string]$OutputRoot = ''
)

$ErrorActionPreference = 'Stop'
$ExtensionId = 'com.noevfx.relinker'
$Product = 'Relinker'

function Get-Sha256HexBytes {
  param([byte[]]$Bytes)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    return ([System.BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant()
  }
  finally {
    $sha.Dispose()
  }
}

function Sort-ObjectsOrdinal {
  param([object[]]$Items, [string]$Property)
  for ($i = 1; $i -lt $Items.Count; $i++) {
    $cur = $Items[$i]
    $j = $i - 1
    while ($j -ge 0 -and [string]::CompareOrdinal([string]$Items[$j].$Property, [string]$cur.$Property) -gt 0) {
      $Items[$j + 1] = $Items[$j]
      $j--
    }
    $Items[$j + 1] = $cur
  }
  return $Items
}

function Test-ExcludedRelative {
  param([string]$Rel)
  $parts = $Rel -split '[/\\]'
  foreach ($part in $parts) {
    $p = $part.ToLowerInvariant()
    if ($p -eq '__pycache__' -or $p -eq '.git') { return $true }
  }
  $name = $parts[$parts.Count - 1].ToLowerInvariant()
  if ($name -eq '.ds_store' -or $name -eq 'thumbs.db') { return $true }
  if ($name.EndsWith('.pyc') -or $name.EndsWith('.pyo') -or $name.EndsWith('.log') -or $name.EndsWith('.bak') -or $name.EndsWith('.tmp') -or $name.EndsWith('.swp')) { return $true }
  return $false
}

function Add-ZipEntryBytes {
  param(
    [System.IO.Compression.ZipArchive]$Zip,
    [System.IO.Compression.CompressionLevel]$Level,
    [System.DateTimeOffset]$FixedTime,
    [string]$Name,
    [byte[]]$Bytes
  )
  $entry = $Zip.CreateEntry($Name, $Level)
  $entry.LastWriteTime = $FixedTime
  $stream = $entry.Open()
  try {
    if ($Bytes.Length -gt 0) { $stream.Write($Bytes, 0, $Bytes.Length) }
  }
  finally {
    $stream.Dispose()
  }
}

$root = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path)
if (-not $Version) {
  $versionFile = Join-Path $root 'VERSION'
  if (-not (Test-Path -LiteralPath $versionFile)) { throw 'VERSION ausente na raiz do Relinker.' }
  $Version = (Get-Content -LiteralPath $versionFile -Raw -Encoding UTF8).Trim()
}
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Versao invalida: $Version" }

$src = Join-Path $root 'extension'
$manifestPath = Join-Path $src 'CSXS\manifest.xml'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw 'extension\CSXS\manifest.xml ausente.' }
$manifestXml = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8
if ($manifestXml -notmatch 'ExtensionBundleId\s*=\s*"com\.noevfx\.relinker"') {
  throw 'ExtensionBundleId incorreto no manifest.xml.'
}
if ($manifestXml -notmatch ('ExtensionBundleVersion\s*=\s*"' + [regex]::Escape($Version) + '"')) {
  throw "VERSION $Version nao confere com ExtensionBundleVersion do manifest.xml."
}

$required = @(
  'CSXS/manifest.xml',
  'index.html',
  'js/main.js',
  'js/update.js',
  'jsx/host.jsx',
  'core/relinker_core.py'
)

$srcRoot = [System.IO.Path]::GetFullPath($src).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
$srcPrefix = $srcRoot + '\'
$payloads = @()
Get-ChildItem -LiteralPath $srcRoot -Recurse -Force -File | ForEach-Object {
  $full = [System.IO.Path]::GetFullPath($_.FullName)
  if (-not $full.StartsWith($srcPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Arquivo fora da origem: $full"
  }
  if (($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Link simbolico/juncao recusado no pacote: $full"
  }
  $rel = $full.Substring($srcPrefix.Length).Replace('\', '/')
  if ($rel -eq '.noevfx-install.json') { return }
  if (Test-ExcludedRelative $rel) { return }
  $bytes = [System.IO.File]::ReadAllBytes($full)
  $payloads += [pscustomobject]@{
    Rel = $rel
    FullName = $full
    Bytes = $bytes
    Size = $bytes.Length
    Sha256 = (Get-Sha256HexBytes $bytes)
  }
}

$payloads = Sort-ObjectsOrdinal -Items $payloads -Property Rel
$relSet = @{}
foreach ($p in $payloads) { $relSet[$p.Rel.ToLowerInvariant()] = $true }
foreach ($req in $required) {
  if (-not $relSet.ContainsKey($req.ToLowerInvariant())) {
    throw "Arquivo obrigatorio ausente do pacote: $req"
  }
}

$manifestFiles = @()
foreach ($p in $payloads) {
  $manifestFiles += [ordered]@{
    path = $p.Rel
    size = $p.Size
    sha256 = $p.Sha256
  }
}
$installManifest = [ordered]@{
  product = $Product
  extensionId = $ExtensionId
  version = $Version
  platform = 'windows'
  generator = 'tools/pack.ps1'
  files = $manifestFiles
}
$utf8NoBom = New-Object System.Text.UTF8Encoding -ArgumentList $false
$installManifestBytes = $utf8NoBom.GetBytes(($installManifest | ConvertTo-Json -Depth 6 -Compress))

$installSource = Join-Path $root 'tools\install.ps1'
if (-not (Test-Path -LiteralPath $installSource)) { throw 'tools\install.ps1 ausente.' }
$installBytes = [System.IO.File]::ReadAllBytes($installSource)

$readmeText = @"
Relinker $Version — Windows

INSTALAR MANUALMENTE
  1. Extraia este ZIP em uma pasta temporaria.
  2. De dois cliques em INSTALAR.bat — ele instala tudo sozinho (nao precisa de administrador).
  3. Reabra o Premiere Pro e abra Janela > Extensões > Relinker.

O instalador move uma versao anterior para Adobe\CEP\extensions\_backups\
em vez de apaga-la.

AUTOATUALIZACAO
  A partir desta estrutura, o painel consulta as releases do repositorio
  noevfx/Premiere com tag premiere-relinker-vX.Y.Z. O ZIP precisa vir
  acompanhado do SHA-256 no campo digest do asset ou em uma linha do texto
  da release no formato:

  <sha256>  Relinker $Version (Windows).zip
"@
$readmeBytes = $utf8NoBom.GetBytes($readmeText)

$entries = @()
foreach ($p in $payloads) {
  $entries += [pscustomobject]@{
    ZipName = "$ExtensionId/$($p.Rel)"
    Bytes = $p.Bytes
  }
}
$entries += [pscustomobject]@{ ZipName = "$ExtensionId/.noevfx-install.json"; Bytes = $installManifestBytes }
$entries += [pscustomobject]@{ ZipName = 'install.ps1'; Bytes = $installBytes }
$batSource = Join-Path $root 'tools\INSTALAR.bat'
if (Test-Path -LiteralPath $batSource) {
  $batBytes = [System.IO.File]::ReadAllBytes($batSource)
  $entries += [pscustomobject]@{ ZipName = 'INSTALAR.bat'; Bytes = $batBytes }
}
$entries += [pscustomobject]@{ ZipName = 'LEIA-ME.txt'; Bytes = $readmeBytes }
$entries = Sort-ObjectsOrdinal -Items $entries -Property ZipName

$seen = @{}
foreach ($e in $entries) {
  $key = $e.ZipName.ToLowerInvariant()
  if ($seen.ContainsKey($key)) { throw "Entrada duplicada no ZIP: $($e.ZipName)" }
  $seen[$key] = $true
  if ($e.ZipName.IndexOf('\') -ge 0 -or $e.ZipName.StartsWith('/') -or $e.ZipName.IndexOf('..') -ge 0) {
    throw "Nome inseguro no ZIP: $($e.ZipName)"
  }
}

if (-not $OutputRoot) {
  $OutputRoot = Join-Path $root 'release'
} elseif (-not [System.IO.Path]::IsPathRooted($OutputRoot)) {
  $OutputRoot = Join-Path $root $OutputRoot
}
$outDir = Join-Path ([System.IO.Path]::GetFullPath($OutputRoot)) "Relinker\v$Version"
$zipFileName = "Relinker $Version (Windows).zip"
$zipPath = Join-Path $outDir $zipFileName
$shaPath = "$zipPath.sha256"

if (Test-Path -LiteralPath $zipPath) { throw "Pacote ja existe e releases sao imutaveis: $zipPath" }
if (Test-Path -LiteralPath $shaPath) { throw "Arquivo SHA-256 ja existe: $shaPath" }
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$level = [System.IO.Compression.CompressionLevel]::Optimal
if ([System.Enum]::IsDefined([System.IO.Compression.CompressionLevel], 'NoCompression')) {
  $level = [System.IO.Compression.CompressionLevel]::NoCompression
}
$fixedTime = New-Object System.DateTimeOffset -ArgumentList 1980, 1, 1, 0, 0, 0, ([System.TimeSpan]::Zero)

$zipCreated = $false
try {
  $fs = New-Object System.IO.FileStream($zipPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  $zipCreated = $true
  try {
    $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false)
    try {
      foreach ($e in $entries) {
        Add-ZipEntryBytes -Zip $zip -Level $level -FixedTime $fixedTime -Name $e.ZipName -Bytes $e.Bytes
      }
    }
    finally {
      $zip.Dispose()
    }
  }
  finally {
    $fs.Dispose()
  }
}
catch {
  if ($zipCreated -and (Test-Path -LiteralPath $zipPath)) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  }
  throw
}

$zipBytes = [System.IO.File]::ReadAllBytes($zipPath)
$sha = (Get-Sha256HexBytes $zipBytes)
$shaLine = "$sha  $zipFileName"
[System.IO.File]::WriteAllText($shaPath, $shaLine + [System.Environment]::NewLine, $utf8NoBom)

Write-Host "Pacote: $zipPath"
Write-Host "SHA256: $shaLine"
[pscustomobject]@{
  Version = $Version
  ZipPath = $zipPath
  Sha256Path = $shaPath
  Sha256 = $sha
  Bytes = $zipBytes.Length
  Files = $entries.Count
}
