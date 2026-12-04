<#
.SYNOPSIS
  Authenticode-signs files with a code-signing certificate from the current user's store.

.DESCRIPTION
  Used by scripts/release-windows-signed.ps1 as Tauri's bundle.windows.signCommand: the bundler
  calls it for the app exe, the NSIS plugins, the uninstaller, the installer and the MSI, before it
  writes the updater .sig files (DECISIONS 142).

  Environment:
    KOTILO_DECK_SIGN_THUMBPRINT     SHA-1 thumbprint of the certificate. Unset: a warning is
                                    printed and nothing is signed (exit code 0).
    KOTILO_DECK_SIGN_TIMESTAMP_URL  RFC 3161 timestamp server (default http://time.certum.pl).
    KOTILO_DECK_SIGNTOOL            Full path to signtool.exe (default: PATH, then the newest
                                    Windows 10/11 SDK).

.EXAMPLE
  $env:KOTILO_DECK_SIGN_THUMBPRINT = '0123...'; ./scripts/sign.ps1 path\to\file.exe
#>
param(
    [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)]
    [string[]] $Path
)

$ErrorActionPreference = 'Stop'

$thumbprint = $env:KOTILO_DECK_SIGN_THUMBPRINT
if ([string]::IsNullOrWhiteSpace($thumbprint)) {
    Write-Warning "sign: KOTILO_DECK_SIGN_THUMBPRINT is not set; leaving unsigned: $($Path -join ', ')"
    exit 0
}

$timestampUrl = if ($env:KOTILO_DECK_SIGN_TIMESTAMP_URL) { $env:KOTILO_DECK_SIGN_TIMESTAMP_URL } else { 'http://time.certum.pl' }

function Find-SignTool {
    if ($env:KOTILO_DECK_SIGNTOOL) {
        if (-not (Test-Path $env:KOTILO_DECK_SIGNTOOL)) { throw "sign: KOTILO_DECK_SIGNTOOL not found: $env:KOTILO_DECK_SIGNTOOL" }
        return $env:KOTILO_DECK_SIGNTOOL
    }
    $onPath = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $hostArch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $found = Get-ChildItem -Path $kits -Directory -Filter '10.*' -ErrorAction SilentlyContinue |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName "$hostArch\signtool.exe" } |
        Where-Object { Test-Path $_ } |
        Select-Object -First 1
    if (-not $found) { throw 'sign: signtool.exe not found (install the Windows SDK or set KOTILO_DECK_SIGNTOOL)' }
    return $found
}

$signtool = Find-SignTool
foreach ($file in $Path) {
    if (-not (Test-Path -LiteralPath $file)) { throw "sign: file not found: $file" }
    & $signtool sign /sha1 $thumbprint /fd SHA256 /tr $timestampUrl /td SHA256 /q $file
    if ($LASTEXITCODE -ne 0) { throw "sign: signtool failed ($LASTEXITCODE) for $file" }
    Write-Host "sign: signed $file"
}
