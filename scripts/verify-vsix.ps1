#Requires -Version 7.0
param(
  [Parameter(Mandatory = $true)]
  [string]$VsixPath,

  [Parameter(Mandatory = $true)]
  [string]$ExpectedVersion,

  [string]$Sha256Path
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $VsixPath -PathType Leaf)) {
  throw "VSIX file not found: $VsixPath"
}

$vsixInfo = Get-Item -LiteralPath $VsixPath
if ($vsixInfo.Length -le 0) {
  throw "VSIX file is empty: $VsixPath"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($VsixPath)
try {
  $entryMap = @{}
  $entryNames = [System.Collections.Generic.List[string]]::new()

  foreach ($entry in $zip.Entries) {
    $normalized = ($entry.FullName -replace '\\', '/').TrimStart('/')
    $entryNames.Add($normalized)
    $entryMap[$normalized] = $entry
  }

  $forbidden = @(
    $entryNames | Where-Object {
      $_ -match '(^|/)node_modules(/|$)' -or
      $_ -match '^extension/(src|test|docs|scripts|\.vscode-test|\.github)/' -or
      $_ -match '^extension/(AGENTS\.md|CONTRIBUTING\.md|package-lock\.json)$' -or
      $_ -match '\.(map|vsix)$' -or
      $_ -match '(^|/)\.env(\.|$)' -or
      $_ -match '(^|/)\.credentials\.ya?ml$'
    }
  )
  if ($forbidden.Count -gt 0) {
    throw "Forbidden files found in VSIX:`n$($forbidden -join "`n")"
  }

  $requiredExactNonEmpty = @(
    'extension.vsixmanifest',
    '[Content_Types].xml',
    'extension/package.json',
    'extension/package.nls.json',
    'extension/package.nls.zh-cn.json',
    'extension/dist/extension.js',
    'extension/dist/webview/assets/index.js',
    'extension/dist/webview/assets/index.css',
    'extension/media/dsh-icon.svg',
    'extension/media/icon.png'
  )

  $missingOrEmpty = [System.Collections.Generic.List[string]]::new()
  foreach ($req in $requiredExactNonEmpty) {
    if (-not $entryMap.ContainsKey($req)) {
      $missingOrEmpty.Add("$req (missing)")
    } elseif ($entryMap[$req].Length -le 0) {
      $missingOrEmpty.Add("$req (empty)")
    }
  }

  $requiredCaseInsensitive = @(
    @{ Label = 'extension/README.md'; Pattern = '^extension/readme\.md$' },
    @{ Label = 'extension/README.zh-CN.md'; Pattern = '^extension/readme\.zh-cn\.md$' },
    @{ Label = 'extension/CHANGELOG.md'; Pattern = '^extension/changelog\.md$' },
    @{ Label = 'extension/SECURITY.md'; Pattern = '^extension/security\.md$' },
    @{ Label = 'extension/LICENSE(.txt)'; Pattern = '^extension/license(\.txt)?$' }
  )

  foreach ($item in $requiredCaseInsensitive) {
    $matched = @($entryNames | Where-Object { $_ -imatch $item.Pattern })
    if ($matched.Count -eq 0) {
      $missingOrEmpty.Add("$($item.Label) (missing)")
    } elseif ($entryMap[$matched[0]].Length -le 0) {
      $missingOrEmpty.Add("$($matched[0]) (empty)")
    }
  }

  if ($missingOrEmpty.Count -gt 0) {
    throw "Required VSIX entries missing or empty:`n$($missingOrEmpty -join "`n")"
  }

  # Validate extension/package.json version and main entry point.
  $pkgReader = [System.IO.StreamReader]::new($entryMap['extension/package.json'].Open())
  try {
    $pkg = $pkgReader.ReadToEnd() | ConvertFrom-Json
  }
  finally {
    $pkgReader.Dispose()
  }

  if ($pkg.version -ne $ExpectedVersion) {
    throw "VSIX package.json version ($($pkg.version)) does not match expected version ($ExpectedVersion)."
  }

  if (-not $pkg.main) {
    throw 'VSIX package.json is missing a main entry point.'
  }
  $mainNormalized = 'extension/' + (($pkg.main -replace '\\', '/') -replace '^\./', '')
  if (-not $entryMap.ContainsKey($mainNormalized) -or $entryMap[$mainNormalized].Length -le 0) {
    throw "VSIX package.json main entry missing or empty: $mainNormalized"
  }

  # Validate extension.vsixmanifest Identity Version.
  $manifestReader = [System.IO.StreamReader]::new($entryMap['extension.vsixmanifest'].Open())
  try {
    [xml]$manifest = $manifestReader.ReadToEnd()
  }
  finally {
    $manifestReader.Dispose()
  }
  $ns = [System.Xml.XmlNamespaceManager]::new($manifest.NameTable)
  $ns.AddNamespace('m', 'http://schemas.microsoft.com/developer/vsx-schema/2011')
  $identity = $manifest.SelectSingleNode('/m:PackageManifest/m:Metadata/m:Identity', $ns)
  if (-not $identity) {
    throw 'extension.vsixmanifest is missing Metadata/Identity.'
  }
  if ($identity.GetAttribute('Version') -ne $ExpectedVersion) {
    throw "extension.vsixmanifest version ($($identity.GetAttribute('Version'))) does not match expected version ($ExpectedVersion)."
  }

  $entryCount = $entryNames.Count
}
finally {
  $zip.Dispose()
}

$hash = (Get-FileHash -LiteralPath $VsixPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($Sha256Path) {
  $shaDir = Split-Path -Parent $Sha256Path
  if ($shaDir -and -not (Test-Path -LiteralPath $shaDir)) {
    New-Item -ItemType Directory -Path $shaDir -Force | Out-Null
  }
  $fileName = [System.IO.Path]::GetFileName($VsixPath)
  "$hash  $fileName" | Set-Content -LiteralPath $Sha256Path -NoNewline -Encoding ascii
}

Write-Host "Verified VSIX: $entryCount entries, version $ExpectedVersion, SHA-256 $hash."
