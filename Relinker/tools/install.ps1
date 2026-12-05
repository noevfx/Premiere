# Relinker install.ps1 — instala o painel CEP sem apagar a versao anterior.
# Funciona em dois layouts:
#   dev:      Relinker\tools\install.ps1  (fonte em ..\extension)
#   pacote:   install.ps1 ao lado da pasta com.noevfx.relinker
[CmdletBinding()]
param(
  [string]$Source = ''
)

$ErrorActionPreference = 'Stop'
$ExtensionId = 'com.noevfx.relinker'

function Resolve-ExtensionSource {
  param([string]$Given)

  if ($Given) {
    $p = [System.IO.Path]::GetFullPath($Given)
    if (Test-Path -LiteralPath (Join-Path $p 'CSXS\manifest.xml')) { return $p }
    throw "Fonte invalida: $p (CSXS\manifest.xml ausente)."
  }

  $packaged = Join-Path $PSScriptRoot $ExtensionId
  if (Test-Path -LiteralPath (Join-Path $packaged 'CSXS\manifest.xml')) {
    return [System.IO.Path]::GetFullPath($packaged)
  }

  $dev = Join-Path $PSScriptRoot '..\extension'
  if (Test-Path -LiteralPath (Join-Path $dev 'CSXS\manifest.xml')) {
    return [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $dev).Path)
  }

  throw 'Nao encontrei a pasta da extensao (nem layout de pacote, nem ..\extension).'
}

function Get-ManifestVersion {
  param([string]$Dir)
  $manifest = Join-Path $Dir 'CSXS\manifest.xml'
  if (-not (Test-Path -LiteralPath $manifest)) { return $null }
  $xml = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8
  if ($xml -match 'ExtensionBundleVersion\s*=\s*"(\d+\.\d+\.\d+)"') { return $Matches[1] }
  return $null
}

function Test-SourceManifest {
  param([string]$Dir)
  $manifest = Join-Path $Dir 'CSXS\manifest.xml'
  if (-not (Test-Path -LiteralPath $manifest)) { throw 'CSXS\manifest.xml ausente na fonte.' }
  $xml = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8
  if ($xml -notmatch 'ExtensionBundleId\s*=\s*"com\.noevfx\.relinker"') {
    throw 'ExtensionBundleId incorreto na fonte; instalacao cancelada.'
  }
  $v = Get-ManifestVersion -Dir $Dir
  if (-not $v) { throw 'ExtensionBundleVersion ausente ou invalida na fonte.' }
  return $v
}

function Test-SafeRelativePath {
  param([string]$Rel)
  if ([string]::IsNullOrWhiteSpace($Rel)) { return $false }
  if ($Rel -match '^[A-Za-z]:' -or $Rel.StartsWith('/') -or $Rel.StartsWith('\')) { return $false }
  if ($Rel.IndexOf([char]0) -ge 0) { return $false }
  $parts = $Rel -split '[/\\]'
  foreach ($part in $parts) {
    if ([string]::IsNullOrEmpty($part) -or $part -eq '.' -or $part -eq '..') { return $false }
  }
  return $true
}

function Test-InstallManifest {
  param([string]$Dir, [string]$ExpectedVersion)
  $file = Join-Path $Dir '.noevfx-install.json'
  if (-not (Test-Path -LiteralPath $file)) { return }

  $meta = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($meta.extensionId -ne $ExtensionId -or [string]$meta.version -ne $ExpectedVersion) {
    throw 'Manifesto .noevfx-install.json nao confere com a extensao.'
  }

  $root = [System.IO.Path]::GetFullPath($Dir).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + '\'
  $listed = @{}
  foreach ($f in @($meta.files)) {
    $rel = [string]$f.path
    if (-not (Test-SafeRelativePath $rel)) { throw "Caminho inseguro no manifesto: $rel" }
    $full = [System.IO.Path]::GetFullPath((Join-Path $Dir $rel))
    if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Caminho fora da extensao no manifesto: $rel"
    }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Arquivo ausente no pacote: $rel" }
    $item = Get-Item -LiteralPath $full -Force
    if ([int64]$f.size -ne [int64]$item.Length) { throw "Tamanho nao confere em $rel." }
    $hash = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne ([string]$f.sha256).ToLowerInvariant()) { throw "SHA-256 nao confere em $rel." }
    $relKey = ($rel -replace '[\\/]', '/').ToLowerInvariant()
    if ($listed.ContainsKey($relKey)) { throw "Arquivo duplicado no manifesto: $rel" }
    $listed[$relKey] = $true
  }

  # Um pacote assinado pelo manifesto nao pode trazer arquivo extra escondido.
  foreach ($file in (Get-ChildItem -LiteralPath $Dir -Recurse -Force -File)) {
    $full = [System.IO.Path]::GetFullPath($file.FullName)
    if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    $relFs = $full.Substring($root.Length).Replace('\', '/')
    if (Test-ExcludedRelative $relFs) { continue }
    if ($relFs -eq '.noevfx-install.json') { continue }
    if (-not $listed.ContainsKey($relFs.ToLowerInvariant())) {
      throw "Arquivo fora do manifesto de instalacao: $relFs"
    }
  }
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

function Copy-ExtensionTree {
  param([string]$From, [string]$To)

  $fromRoot = [System.IO.Path]::GetFullPath($From).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  $fromPrefix = $fromRoot + '\'
  if (Test-Path -LiteralPath $To) { throw "Pasta de preparacao ja existe: $To" }
  New-Item -ItemType Directory -Path $To -Force | Out-Null

  $files = Get-ChildItem -LiteralPath $fromRoot -Recurse -Force -File
  foreach ($file in $files) {
    if (($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Link simbolico/juncao recusado na fonte: $($file.FullName)"
    }
    $full = [System.IO.Path]::GetFullPath($file.FullName)
    if (-not $full.StartsWith($fromPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Arquivo fora da origem: $full"
    }
    $rel = $full.Substring($fromPrefix.Length)
    if (Test-ExcludedRelative $rel) { continue }
    $target = Join-Path $To $rel
    $parent = Split-Path -Path $target -Parent
    if (-not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Copy-Item -LiteralPath $file.FullName -Destination $target -Force
  }
}

function New-UniqueBackupPath {
  param([string]$ExtensionsRoot, [string]$OldVersion)
  $safe = ([string]$OldVersion) -replace '[^0-9A-Za-z._-]', '_'
  if (-not $safe) { $safe = 'desconhecida' }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $base = Join-Path $ExtensionsRoot "_backups\$ExtensionId\$ExtensionId-$safe-$stamp"
  if (-not (Test-Path -LiteralPath $base)) { return $base }
  return "$base-$([Guid]::NewGuid().ToString('N').Substring(0, 6))"
}

if (-not $env:APPDATA) { throw 'APPDATA nao encontrado; este instalador e para Windows.' }

$src = Resolve-ExtensionSource -Given $Source
$version = Test-SourceManifest -Dir $src
Test-InstallManifest -Dir $src -ExpectedVersion $version

$extensionsRoot = [System.IO.Path]::GetFullPath((Join-Path $env:APPDATA 'Adobe\CEP\extensions'))
$dst = Join-Path $extensionsRoot $ExtensionId
if ((Split-Path -Path $dst -Leaf).ToLowerInvariant() -ne $ExtensionId.ToLowerInvariant()) {
  throw 'Destino calculado incorretamente; instalacao cancelada.'
}
New-Item -ItemType Directory -Path $extensionsRoot -Force | Out-Null

$staging = Join-Path $extensionsRoot (".$ExtensionId.new-$([Guid]::NewGuid().ToString('N'))")
$backupPath = $null
$movedAway = $false
$installed = $false

try {
  Copy-ExtensionTree -From $src -To $staging

  if (Test-Path -LiteralPath $dst) {
    $current = Get-Item -LiteralPath $dst -Force
    if (-not $current.PSIsContainer -or (($current.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      throw 'O destino existe, mas nao e uma pasta normal de extensao; nada foi alterado.'
    }
    $oldVersion = Get-ManifestVersion -Dir $dst
    $backupPath = New-UniqueBackupPath -ExtensionsRoot $extensionsRoot -OldVersion $oldVersion
    New-Item -ItemType Directory -Path (Split-Path -Path $backupPath -Parent) -Force | Out-Null
    Move-Item -LiteralPath $dst -Destination $backupPath
    $movedAway = $true
  }

  try {
    Move-Item -LiteralPath $staging -Destination $dst
    $installed = $true
  }
  catch {
    if ($movedAway -and -not (Test-Path -LiteralPath $dst)) {
      Move-Item -LiteralPath $backupPath -Destination $dst
      $movedAway = $false
    }
    throw
  }
}
finally {
  if (-not $installed -and (Test-Path -LiteralPath $staging)) {
    # So remove a pasta temporaria criada por este script; nunca remove backup nem destino antigo.
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  }
}

foreach ($v in 9..16) {
  $key = "HKCU:\Software\Adobe\CSXS.$v"
  New-Item -Path $key -Force | Out-Null
  New-ItemProperty -Path $key -Name PlayerDebugMode -PropertyType DWord -Value 1 -Force | Out-Null
}

Write-Host "Relinker $version instalado em $dst"
if ($backupPath) { Write-Host "Versao anterior preservada em $backupPath" }
Write-Host 'Reabra o Premiere Pro (ou feche e abra o painel Relinker) para carregar a nova versao.'
