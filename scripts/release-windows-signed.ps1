<#
.SYNOPSIS
  Builds the Windows installers on this machine, Authenticode-signed with the Certum cloud
  certificate, and replaces the unsigned Windows assets of the tag's draft GitHub release.

.DESCRIPTION
  Local signing path (DECISIONS 142). The certificate's key lives in Certum's SimplySign cloud and
  is unlocked from SimplySign Desktop with a code from the phone, so CI cannot sign. The vX.Y.Z tag
  still runs release.yml (all platforms, unsigned Windows installers, latest.json, draft release);
  this script then, on the tagged commit:

    1. checks: HEAD is the tag and the tree is clean, the draft has its Windows assets and
       latest.json, the certificate is in Cert:\CurrentUser\My (SimplySign Desktop logged in),
       the updater key exists, and one canary signature works, so a locked SimplySign session
       fails before the long build;
    2. runs `pnpm tauri build --bundles nsis,msi` with a --config overlay that sets
       bundle.windows.signCommand to scripts/sign.ps1: Tauri signs the app exe, the NSIS plugins,
       the uninstaller, the installer and the MSI, then makes the updater .sig files from the
       signed files;
    3. verifies both installers (valid signature, our certificate, timestamp), unpacks them with
       7-Zip and checks every PE file inside, and checks that each .sig was made with the key
       whose public half is plugins.updater.pubkey in tauri.conf.json;
    4. uploads the installers and .sig files over the draft's unsigned copies, patches the
       signatures of every windows-* entry in latest.json, and swaps the "not code-signed" note
       in the release body for a signed one.

  Publishing the draft stays a manual step. With -NoUpload nothing is uploaded; such a dry run
  only warns when HEAD is not the tag or the tree is not clean, and builds the current tree.

  Prerequisites:
    - PowerShell 7 (pwsh), the Windows SDK (signtool), Rust stable (MSVC), Node + pnpm with
      `pnpm install` done.
    - SimplySign Desktop installed and logged in.
    - The updater key: TAURI_SIGNING_PRIVATE_KEY, or the file -UpdaterKeyPath
      (default ~\.tauri\kotilo-deck.key, empty password).
    - 7-Zip (`winget install 7zip.7zip`).
    - GitHub CLI logged in with write access (not needed with -NoUpload).

.EXAMPLE
  ./scripts/release-windows-signed.ps1
  ./scripts/release-windows-signed.ps1 -NoUpload
#>
#requires -Version 7
param(
    [string] $Tag,
    [string] $Thumbprint,
    [string] $UpdaterKeyPath,
    [switch] $NoUpload
)

$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$tauriDir = Join-Path $root 'src-tauri'
$tauriConf = Get-Content (Join-Path $tauriDir 'tauri.conf.json') -Raw | ConvertFrom-Json
$version = $tauriConf.version
if (-not $Tag) { $Tag = "v$version" }
$cargoTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $tauriDir 'target' }
$bundleDir = Join-Path $cargoTarget 'release\bundle'
$workDir = Join-Path $cargoTarget 'release-signed'
$codeSigningOid = '1.3.6.1.5.5.7.3.3'
# The release body note written by release.yml sits between these markers.
$noteStart = '<!-- windows-signing -->'
$noteEnd = '<!-- /windows-signing -->'

function Write-Step([string] $Text) { Write-Host "==> $Text" -ForegroundColor Cyan }

function Invoke-Checked([string] $Step, [scriptblock] $Command) {
    $global:LASTEXITCODE = 0
    $out = & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit code $LASTEXITCODE)" }
    $out
}

# Minisign key id: bytes 2..9 of the base64 payload on the second line (public key and signature
# alike). Tauri stores both base64-encoded once more.
function Get-MinisignKeyId([string] $TauriBase64) {
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TauriBase64.Trim()))
    $payload = ($text -split "`n" | Where-Object { $_ -and $_ -notmatch '^(untrusted|trusted) comment:' } | Select-Object -First 1).Trim()
    $bytes = [Convert]::FromBase64String($payload)
    ($bytes[2..9] | ForEach-Object { $_.ToString('X2') }) -join ''
}

function Test-OurSignature([string] $File, [string] $ExpectedThumbprint, [string] $Label = $File) {
    if (-not (Test-Path -LiteralPath $File)) { throw "verify: file not found: $File" }
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    if ($sig.Status -ne 'Valid') { throw "verify: $Label signature is $($sig.Status): $($sig.StatusMessage)" }
    if ($sig.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
        throw "verify: $Label is signed by $($sig.SignerCertificate.Subject), not by the release certificate"
    }
    if (-not $sig.TimeStamperCertificate) { throw "verify: $Label has no timestamp" }
    Write-Host "  ok  $Label"
}

function Test-IsPortableExecutable([string] $File) {
    $stream = [IO.File]::OpenRead($File)
    try {
        if ($stream.Length -lt 64) { return $false }
        $head = [byte[]]::new(2)
        [void]$stream.Read($head, 0, 2)
        return $head[0] -eq 0x4D -and $head[1] -eq 0x5A
    } finally { $stream.Dispose() }
}

# Unpacks an installer (and any cabinet inside an MSI) and checks every PE file in it: ours must
# carry the release signature; a file already signed by Microsoft is accepted as is.
function Test-PackedFiles([string] $Installer, [string] $SevenZip, [string] $ExpectedThumbprint, [string[]] $MustContain) {
    $unpacked = Join-Path $workDir ("unpacked-" + [IO.Path]::GetFileNameWithoutExtension($Installer).Replace(' ', '_'))
    Remove-Item $unpacked -Recurse -Force -ErrorAction SilentlyContinue
    Invoke-Checked "unpack $(Split-Path $Installer -Leaf)" { & $SevenZip x -y -bso0 -bsp0 "-o$unpacked" $Installer } | Out-Null
    foreach ($cab in @(Get-ChildItem $unpacked -Recurse -File | Where-Object { $_.Extension -eq '.cab' -or $_.Name -like '*.cab' })) {
        Invoke-Checked "unpack $($cab.Name)" { & $SevenZip x -y -bso0 -bsp0 "-o$($cab.FullName).d" $cab.FullName } | Out-Null
    }
    $all = @(Get-ChildItem $unpacked -Recurse -File)
    foreach ($name in $MustContain) {
        if (-not ($all | Where-Object Name -like $name)) { throw "verify: $name is missing from $(Split-Path $Installer -Leaf)" }
    }
    $pe = @($all | Where-Object { Test-IsPortableExecutable $_.FullName })
    if ($pe.Count -eq 0) { throw "verify: no executables found inside $(Split-Path $Installer -Leaf)" }
    foreach ($f in $pe) {
        $rel = $f.FullName.Substring($unpacked.Length + 1)
        $sig = Get-AuthenticodeSignature -LiteralPath $f.FullName
        if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match '^CN=Microsoft Corporation,') {
            Write-Host "  ok  $rel (Microsoft)"
        } else {
            Test-OurSignature $f.FullName $ExpectedThumbprint "$(Split-Path $Installer -Leaf) > $rel"
        }
    }
    Write-Host "  $($pe.Count) executables in $(Split-Path $Installer -Leaf) checked"
    Remove-Item $unpacked -Recurse -Force
}

# Environment this script changes is restored at the end, also when it is dot-run in the current
# session or fails half way: secrets are removed, CC/CXX come back.
$envSet = [Collections.Generic.List[string]]::new()
$envRestore = @{}
Push-Location $root
try {
    # --- 1. Checks ------------------------------------------------------------------------------
    Write-Step "checks for $Tag"

    if ($Tag -ne "v$version") { throw "tag $Tag does not match tauri.conf.json version $version" }
    function Assert-ReleaseTree([string] $Problem) {
        if ($NoUpload) { Write-Warning "$Problem (dry run: building the current tree)" } else { throw $Problem }
    }
    $global:LASTEXITCODE = 0
    $tagCommit = git -C $root rev-parse --verify --quiet "$Tag^{commit}"
    if ($LASTEXITCODE -ne 0 -or -not $tagCommit) {
        Assert-ReleaseTree "tag $Tag does not exist"
    } else {
        $head = Invoke-Checked 'git rev-parse HEAD' { git -C $root rev-parse HEAD }
        if ($tagCommit -ne $head) { Assert-ReleaseTree "HEAD ($head) is not the commit of $Tag ($tagCommit); run: git checkout $Tag" }
    }
    # Any tracked change counts (package.json, lockfile, configs feed the build); untracked files
    # only where the build picks them up.
    $dirty = @(Invoke-Checked 'git status' { git -C $root status --porcelain } | Where-Object {
            $_ -notlike '`?`? *' -or $_ -match '^\?\? (src|src-tauri|static)/'
        })
    if ($dirty) { Assert-ReleaseTree "working tree differs from the tag; a signed release must match it exactly:`n$($dirty -join "`n")" }

    $setupPattern = "*_$($version)_x64-setup.exe"
    $msiPattern = "*_$($version)_x64_en-US.msi"
    if (-not $NoUpload) {
        $release = Invoke-Checked 'gh release view' { gh release view $Tag --json isDraft,assets } | ConvertFrom-Json
        if (-not $release.isDraft) { throw "release $Tag is already published; signed assets go into the draft before publishing" }
        $names = @($release.assets | ForEach-Object name)
        foreach ($p in @($setupPattern, $msiPattern, 'latest.json')) {
            if (-not ($names | Where-Object { $_ -like $p })) { throw "draft $Tag has no $p yet; wait for the Release workflow to finish" }
        }
    }

    $sevenZip = (Get-Command 7z -ErrorAction SilentlyContinue).Source
    if (-not $sevenZip) { $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe' }
    if (-not (Test-Path $sevenZip)) { throw '7-Zip is needed to check the files inside the installers: winget install 7zip.7zip' }
    if (-not (Get-Command pwsh -ErrorAction SilentlyContinue)) { throw 'Tauri runs sign.ps1 with PowerShell 7 (pwsh), which is not on PATH: winget install Microsoft.PowerShell' }

    # A running dev build locks target\release\kotilo-deck.exe.
    $locked = @(Get-Process kotilo-deck -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($cargoTarget, [StringComparison]::OrdinalIgnoreCase) })
    if ($locked) { throw "close the Kotilo Deck build running from $cargoTarget (pid $($locked.Id -join ', ')) first" }

    if (-not $Thumbprint) { $Thumbprint = $env:KOTILO_DECK_SIGN_THUMBPRINT }
    if (-not $Thumbprint) {
        $now = Get-Date
        $certs = @(Get-ChildItem Cert:\CurrentUser\My | Where-Object {
                $_.HasPrivateKey -and $_.NotAfter -gt $now -and $_.NotBefore -le $now -and
                ($_.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq $codeSigningOid }) -and
                $_.Subject -like '*Open Source Developer*'
            })
        if ($certs.Count -eq 0) {
            throw 'no valid code-signing certificate in Cert:\CurrentUser\My; is SimplySign Desktop running and logged in?'
        }
        if ($certs.Count -gt 1) {
            throw "several code-signing certificates found; pass -Thumbprint:`n$(($certs | ForEach-Object { "$($_.Thumbprint)  $($_.Subject)  until $($_.NotAfter)" }) -join "`n")"
        }
        $Thumbprint = $certs[0].Thumbprint
    }
    # certmgr copies thumbprints with invisible marks (U+200E); keep only hex digits.
    $Thumbprint = $Thumbprint.ToUpperInvariant() -replace '[^0-9A-F]', ''
    $cert = Get-Item "Cert:\CurrentUser\My\$Thumbprint" -ErrorAction SilentlyContinue
    if (-not $cert) { throw "certificate $Thumbprint not found in Cert:\CurrentUser\My" }
    Write-Host "  certificate: $($cert.Subject), valid until $($cert.NotAfter)"

    if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
        if (-not $UpdaterKeyPath) { $UpdaterKeyPath = Join-Path $HOME '.tauri\kotilo-deck.key' }
        if (-not (Test-Path $UpdaterKeyPath)) { throw "updater key not found: $UpdaterKeyPath (set TAURI_SIGNING_PRIVATE_KEY or -UpdaterKeyPath)" }
        $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $UpdaterKeyPath -Raw).Trim()
        $envSet.Add('TAURI_SIGNING_PRIVATE_KEY')
    }
    # The Kotilo Deck key has an empty password: with TAURI_SIGNING_PRIVATE_KEY_PASSWORD unset the
    # CLI signs without asking. A key with a password needs that variable set before the run.
    $expectedKeyId = Get-MinisignKeyId $tauriConf.plugins.updater.pubkey

    if ($env:KOTILO_DECK_SIGN_THUMBPRINT -ne $Thumbprint) {
        $envRestore['KOTILO_DECK_SIGN_THUMBPRINT'] = $env:KOTILO_DECK_SIGN_THUMBPRINT
        $env:KOTILO_DECK_SIGN_THUMBPRINT = $Thumbprint
    }
    $signScript = Join-Path $root 'scripts\sign.ps1'

    # Canary: one signature on a throwaway file, so a logged-out SimplySign session shows up now
    # and not after the Rust build. A script of our own, not a copy of a system binary
    # (re-signing those looks like masquerading to endpoint security tools).
    Write-Step 'canary signature (SimplySign may ask for the code from your phone)'
    New-Item -ItemType Directory -Force $workDir | Out-Null
    $canary = Join-Path $workDir 'canary.ps1'
    [IO.File]::WriteAllText($canary, "# kotilo-deck signing canary $(Get-Date -Format o)`r`n")
    & $signScript $canary
    Test-OurSignature $canary $Thumbprint
    Remove-Item $canary -Force

    # --- 2. Build -------------------------------------------------------------------------------
    Write-Step 'build x64 (signed): pnpm tauri build --bundles nsis,msi'
    # Stale bundles from an earlier build must not be picked up below.
    foreach ($d in @('nsis', 'msi')) { Remove-Item (Join-Path $bundleDir $d) -Recurse -Force -ErrorAction SilentlyContinue }
    # A gcc CC/CXX (MinGW on PATH) makes cargo build the C dependencies with gcc, and the MSVC link
    # then fails; let the cc crate pick MSVC.
    foreach ($name in @('CC', 'CXX')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($null -ne $value) { $envRestore[$name] = $value; Remove-Item "Env:$name" }
    }
    # PowerShell 7, never `-ExecutionPolicy Bypass` (endpoint security tools watch for that flag):
    # pwsh defaults to RemoteSigned, which runs a local script.
    $overlay = Join-Path $workDir 'tauri.signing.json'
    $overlayJson = @{ bundle = @{ windows = @{ signCommand = [ordered]@{
                    cmd  = 'pwsh'
                    args = @('-NoProfile', '-NonInteractive', '-File', $signScript, '%1')
                } } } } | ConvertTo-Json -Depth 6
    # UTF-8 without BOM.
    [IO.File]::WriteAllText($overlay, $overlayJson)
    # Quoted: a bare nsis,msi is a PowerShell array and reaches the CLI as "nsis msi".
    Invoke-Checked 'tauri build' { pnpm tauri build --bundles 'nsis,msi' --config $overlay | Out-Host }

    # --- 3. Verify ------------------------------------------------------------------------------
    Write-Step 'verify'
    $setup = Get-ChildItem (Join-Path $bundleDir 'nsis') -File -Filter $setupPattern | Select-Object -First 1
    $msi = Get-ChildItem (Join-Path $bundleDir 'msi') -File -Filter $msiPattern | Select-Object -First 1
    if (-not $setup) { throw "verify: no $setupPattern in $bundleDir\nsis" }
    if (-not $msi) { throw "verify: no $msiPattern in $bundleDir\msi" }
    Test-OurSignature $setup.FullName $Thumbprint
    Test-OurSignature $msi.FullName $Thumbprint
    # What ships is what counts: Tauri signs copies, so check inside the installers.
    Test-PackedFiles $setup.FullName $sevenZip $Thumbprint @('kotilo-deck.exe', 'uninstall.exe')
    Test-PackedFiles $msi.FullName $sevenZip $Thumbprint @()

    $uploads = @()
    $sigByAsset = @{}
    foreach ($file in @($setup, $msi)) {
        $sigFile = "$($file.FullName).sig"
        if (-not (Test-Path $sigFile)) { throw "verify: updater signature missing: $sigFile" }
        $sigText = (Get-Content $sigFile -Raw).Trim()
        $keyId = Get-MinisignKeyId $sigText
        if ($keyId -ne $expectedKeyId) {
            throw "verify: $sigFile was made with key $keyId, but tauri.conf.json trusts $expectedKeyId; wrong updater key"
        }
        Write-Host "  ok  $sigFile (updater key $keyId)"
        # GitHub turns spaces in asset names into dots (as tauri-action's uploads show).
        $sigByAsset[$file.Name -replace ' ', '.'] = $sigText
        $uploads += @($file.FullName, $sigFile)
    }
    # The updater key is not needed past the build; keep it away from gh.
    if ($envSet.Contains('TAURI_SIGNING_PRIVATE_KEY')) { Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue }

    # --- 4. Upload ------------------------------------------------------------------------------
    if ($NoUpload) {
        Write-Step 'done (-NoUpload): signed files'
        $uploads | ForEach-Object { Write-Host "  $_" }
        return
    }

    Write-Step "upload to draft $Tag"
    $upload = Join-Path $workDir 'upload'
    Remove-Item $upload -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $upload | Out-Null
    $files = foreach ($f in $uploads) {
        $dest = Join-Path $upload ((Split-Path $f -Leaf) -replace ' ', '.')
        Copy-Item -LiteralPath $f $dest -Force
        $dest
    }

    Invoke-Checked 'gh release download latest.json' { gh release download $Tag --pattern latest.json --dir $upload --clobber }
    $latestPath = Join-Path $upload 'latest.json'
    $latest = Get-Content $latestPath -Raw | ConvertFrom-Json
    $windowsKeys = @($latest.platforms.PSObject.Properties | Where-Object Name -like 'windows-*')
    if ($windowsKeys.Count -eq 0) { throw 'latest.json has no windows-* entry' }
    foreach ($p in $windowsKeys) {
        $assetName = ($p.Value.url -split '/')[-1]
        if (-not $sigByAsset.ContainsKey($assetName)) { throw "latest.json $($p.Name) points at $assetName, which this build did not produce" }
        $p.Value.signature = $sigByAsset[$assetName]
        Write-Host "  latest.json $($p.Name) -> $assetName"
    }
    [IO.File]::WriteAllText($latestPath, ($latest | ConvertTo-Json -Depth 6))

    Invoke-Checked 'gh release upload' { gh release upload $Tag @files $latestPath --clobber }

    # Release body: swap the "not code-signed" note release.yml wrote for the signed one.
    $body = Invoke-Checked 'gh release view body' { gh release view $Tag --json body --jq .body }
    $body = $body -join "`n"
    $start = $body.IndexOf($noteStart)
    $end = $body.IndexOf($noteEnd)
    if ($start -ge 0 -and $end -gt $start) {
        $signedNote = "$noteStart`n**Windows installers are code-signed** by `"Open Source Developer MUSTAFA SADIK`" (Certum). The certificate is new, so SmartScreen may still warn for a while: choose *More info ▸ Run anyway*. See [docs/install.md](https://github.com/kotilo-dev/kotilo-deck/blob/main/docs/install.md).`n$noteEnd"
        $body = $body.Substring(0, $start) + $signedNote + $body.Substring($end + $noteEnd.Length)
        $notesFile = Join-Path $upload 'notes.md'
        [IO.File]::WriteAllText($notesFile, $body)
        Invoke-Checked 'gh release edit notes' { gh release edit $Tag --notes-file $notesFile } | Out-Null
        Write-Host '  release notes: Windows signing note updated'
    } else {
        Write-Warning "release body has no $noteStart note; check its Windows text by hand"
    }

    Write-Step "done: draft $Tag now has the signed Windows installers"
    Write-Host "  Check the draft, then publish it: gh release edit $Tag --draft=false"
} finally {
    foreach ($name in $envSet) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    foreach ($name in $envRestore.Keys) {
        if ($null -eq $envRestore[$name]) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $envRestore[$name] }
    }
    Pop-Location
}
