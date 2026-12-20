[CmdletBinding()]
param([switch]$Update)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'The Windows release requires Windows x64.'
}

$repo = $env:AUTONOMICS_REPO
if (-not $repo) { $repo = 'wjixiang/autonomics' }
$repoPattern = '[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*'
if ($repo -cnotmatch "^$repoPattern$") { throw "Invalid release repository '$repo'." }

$version = $env:AUTONOMICS_VERSION
if (-not $version) { $version = 'latest' }
$installDir = $env:AUTONOMICS_INSTALL_DIR
if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'Autonomics\bin' }
$installDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($installDir)
$binary = Join-Path $installDir 'autonomics.exe'
$alreadyInstalled = Test-Path -LiteralPath $binary -PathType Leaf
if ($Update -and -not $alreadyInstalled) { throw "No installation found at '$binary'." }

$curlOptions = @('--proto', '=https', '--proto-redir', '=https', '--fail', '--location',
    '--connect-timeout', '15', '--max-time', '180', '--retry', '3', '--retry-delay', '2',
    '--retry-max-time', '190', '--silent', '--show-error')
if ($version -ceq 'latest') {
    Write-Verbose 'Resolving the latest release.'
    $releaseUrl = & curl.exe @curlOptions --output NUL --write-out '%{url_effective}' "https://github.com/$repo/releases/latest"
    if ($LASTEXITCODE -ne 0 -or $releaseUrl -cnotmatch "^https://github[.]com/($repoPattern)/releases/tag/([A-Za-z0-9._-]+)$") {
        throw 'Could not resolve the latest release.'
    }
    $repo = $Matches[1]
    $version = $Matches[2]
}
if ($version -cnotmatch '^[A-Za-z0-9._-]+$' -or $version -in '.', '..') {
    throw "Invalid release tag '$version'."
}

$releaseBase = "https://github.com/$repo/releases/download/$version"
$asset = 'autonomics-x86_64-pc-windows-msvc.zip'
$staging = Join-Path $installDir ".autonomics-install-$([Guid]::NewGuid())"
[void][IO.Directory]::CreateDirectory($staging)
try {
    foreach ($file in @('SHA256SUMS', $asset)) {
        Write-Verbose "Downloading '$file' for $version."
        & curl.exe @curlOptions "$releaseBase/$file" --output (Join-Path $staging $file)
        if ($LASTEXITCODE -ne 0) { throw "Could not download '$file' for $version." }
    }
    $archive = Join-Path $staging $asset
    $checksumLine = @(Get-Content -LiteralPath (Join-Path $staging 'SHA256SUMS') |
        Where-Object { $_ -cmatch "^[a-fA-F0-9]{64}\s+\*?$([regex]::Escape($asset))$" })
    if ($checksumLine.Count -ne 1) { throw "Checksum entry missing or duplicated for '$asset'." }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $checksumLine[0].Substring(0, 64)) {
        throw "Checksum mismatch for '$asset'."
    }

    Write-Verbose 'Extracting the verified archive.'
    Expand-Archive -LiteralPath $archive -DestinationPath $staging
    $candidate = Join-Path $staging 'autonomics.exe'
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw 'Archive is missing autonomics.exe.' }
    & $candidate --help | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "The $version binary cannot run on this system." }

    if ($alreadyInstalled -and (Get-FileHash -LiteralPath $binary).Hash -eq (Get-FileHash -LiteralPath $candidate).Hash) {
        Write-Output "Already installed autonomics $version at $binary"
    } else {
        $restart = $false
        if ($alreadyInstalled) {
            & $binary serve status | Out-Null
            if ($LASTEXITCODE -eq 0) {
                Write-Verbose 'Stopping the gateway before replacing the binary.'
                & $binary serve stop
                if ($LASTEXITCODE -ne 0) { throw 'Could not stop the running gateway.' }
                $restart = $true
            }
        }
        try {
            if ($alreadyInstalled) {
                $backup = Join-Path $staging 'previous.exe'
                for ($attempt = 0; ; $attempt++) {
                    try {
                        [IO.File]::Replace($candidate, $binary, $backup)
                        break
                    } catch [IO.IOException] {
                        if (-not $restart -or $attempt -ge 39) { throw }
                        Start-Sleep -Milliseconds 250
                    }
                }
            } else {
                [IO.File]::Move($candidate, $binary)
            }
        } finally {
            if ($restart) {
                Write-Verbose 'Starting the gateway after the replacement attempt.'
                & $binary serve
                if ($LASTEXITCODE -ne 0) { throw 'Could not restart the gateway. Run autonomics serve to see the startup error.' }
            }
        }
        Write-Output "Installed autonomics $version to $binary"
    }
    if ($installDir -notin ($env:Path -split ';')) {
        $env:Path = "$installDir;$env:Path"
        Write-Output 'Autonomics is on PATH for this PowerShell session.'
    }
} finally {
    Remove-Item -LiteralPath $staging -Recurse -Force
}
