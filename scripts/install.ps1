[CmdletBinding()]
param(
    [ValidateSet('Server', 'Desktop')][string]$Mode = 'Server',
    [switch]$Update
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'The Windows release requires Windows x64.'
}

$repo = $env:SCIFLEET_REPO
if (-not $repo) { $repo = 'wjixiang/autonomics' }
$repoPattern = '[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*'
if ($repo -cnotmatch "^$repoPattern$") { throw "Invalid release repository '$repo'." }

$version = $env:SCIFLEET_VERSION
if (-not $version) { $version = 'latest' }
$desktop = $Mode -eq 'Desktop'
$installDir = $env:SCIFLEET_INSTALL_DIR
if (-not $installDir) {
    $subdir = if ($desktop) { 'SciFleet\desktop' } else { 'SciFleet\bin' }
    $installDir = Join-Path $env:LOCALAPPDATA $subdir
}
$installDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($installDir)
$binary = Join-Path $installDir 'scifleet.exe'
$installedPath = if ($desktop) { Join-Path $installDir 'desktop-release.txt' } else { $binary }
$alreadyInstalled = Test-Path -LiteralPath $installedPath -PathType Leaf
if ($Update -and -not $alreadyInstalled) { throw "No $Mode installation found in '$installDir'." }

$transferTimeout = if ($desktop) { '900' } else { '180' }
$curlOptions = @('--proto', '=https', '--proto-redir', '=https', '--fail', '--location',
    '--connect-timeout', '15', '--max-time', $transferTimeout, '--retry', '3', '--retry-delay', '2',
    '--retry-max-time', $transferTimeout, '--silent', '--show-error')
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
$asset = if ($desktop) { 'scifleet-desktop-x86_64-pc-windows-msvc.zip' } else { 'scifleet-x86_64-pc-windows-msvc.zip' }
$staging = Join-Path $installDir ".scifleet-install-$([Guid]::NewGuid())"
[void][IO.Directory]::CreateDirectory($staging)
try {
    foreach ($file in @('SHA256SUMS', $asset)) {
        if ($env:SCIFLEET_PACKAGE_DIR) {
            Copy-Item -LiteralPath (Join-Path $env:SCIFLEET_PACKAGE_DIR $file) -Destination $staging
            continue
        }
        Write-Verbose "Downloading '$file' for $version."
        & curl.exe @curlOptions "$releaseBase/$file" --output (Join-Path $staging $file)
        if ($LASTEXITCODE -ne 0) { throw "Could not download '$file' for $version." }
    }
    $archive = Join-Path $staging $asset
    $checksumLine = @(Get-Content -LiteralPath (Join-Path $staging 'SHA256SUMS') |
        Where-Object { $_ -cmatch "^[a-fA-F0-9]{64}\s+\*?$([regex]::Escape($asset))$" })
    if ($checksumLine.Count -ne 1) { throw "Checksum entry missing or duplicated for '$asset'." }
    $checksum = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
    if ($checksum -ne $checksumLine[0].Substring(0, 64)) {
        throw "Checksum mismatch for '$asset'."
    }

    Write-Verbose 'Extracting the verified archive.'
    if ($desktop) {
        $releaseDir = Join-Path $installDir "$version-$checksum"
        if (-not (Test-Path -LiteralPath $releaseDir -PathType Container)) {
            Expand-Archive -LiteralPath $archive -DestinationPath $staging
            $bundles = @(Get-ChildItem -LiteralPath $staging -Directory -Filter '*-win32-x64')
            if ($bundles.Count -ne 1) { throw 'Archive does not contain a Windows desktop bundle.' }
            $appName = ($bundles[0].Name -replace '-win32-x64$', '') + '.exe'
            if (-not (Test-Path -LiteralPath (Join-Path $bundles[0].FullName $appName) -PathType Leaf)) {
                throw 'Archive is missing the desktop executable.'
            }
            if (-not (Test-Path -LiteralPath (Join-Path $bundles[0].FullName 'resources\scifleet.exe') -PathType Leaf)) {
                throw 'Archive is missing the bundled gateway.'
            }
            try {
                [IO.Directory]::Move($bundles[0].FullName, $releaseDir)
            } catch [IO.IOException] {
                if (-not (Test-Path -LiteralPath $releaseDir -PathType Container)) { throw }
            }
        }
        $apps = @(Get-ChildItem -LiteralPath $releaseDir -File -Filter 'SciFleet*.exe')
        if ($apps.Count -ne 1) { throw "Could not locate the desktop executable in '$releaseDir'." }
        $programs = [Environment]::GetFolderPath('Programs', 'DoNotVerify')
        $shortcut = Join-Path $programs 'SciFleet.lnk'
        $temporaryShortcut = Join-Path $programs ".scifleet-$([Guid]::NewGuid()).lnk"
        [void][IO.Directory]::CreateDirectory($programs)
        try {
            $shell = New-Object -ComObject WScript.Shell
            $link = $shell.CreateShortcut($temporaryShortcut)
            $link.TargetPath = $apps[0].FullName
            $link.WorkingDirectory = $releaseDir
            $link.Save()
            if (Test-Path -LiteralPath $shortcut) {
                [IO.File]::Replace($temporaryShortcut, $shortcut, [NullString]::Value)
            } else {
                [IO.File]::Move($temporaryShortcut, $shortcut)
            }
        } finally {
            if (Test-Path -LiteralPath $temporaryShortcut) { Remove-Item -LiteralPath $temporaryShortcut }
        }
        Set-Content -LiteralPath $installedPath -Value $releaseDir
        Write-Output "Installed SciFleet desktop $version. Open SciFleet from the Start menu."
        return
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $staging
    $candidate = Join-Path $staging 'scifleet.exe'
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw 'Archive is missing scifleet.exe.' }
    & $candidate --help | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "The $version binary cannot run on this system." }

    $worker = Join-Path $staging 'scifleet-embed-worker.exe'
    $installedWorker = Join-Path $installDir 'scifleet-embed-worker.exe'
    $replaceWorker = $false
    if (Test-Path -LiteralPath $worker -PathType Leaf) {
        Copy-Item -LiteralPath (Join-Path $staging 'embedding-licenses') -Destination $installDir -Recurse -Force
        $replaceWorker = !(Test-Path -LiteralPath $installedWorker -PathType Leaf) -or
            (Get-FileHash -LiteralPath $worker).Hash -ne (Get-FileHash -LiteralPath $installedWorker).Hash
    }
    $gpuWorker = Join-Path $staging 'scifleet-embed-worker-gpu.exe'
    $installedGpu = Join-Path $installDir 'scifleet-embed-worker-gpu.exe'
    $replaceGpu = (Test-Path -LiteralPath $gpuWorker -PathType Leaf) -and (
        !(Test-Path -LiteralPath $installedGpu -PathType Leaf) -or
        (Get-FileHash -LiteralPath $gpuWorker).Hash -ne (Get-FileHash -LiteralPath $installedGpu).Hash)
    if (!$replaceGpu -and !$replaceWorker -and $alreadyInstalled -and (Get-FileHash -LiteralPath $binary).Hash -eq (Get-FileHash -LiteralPath $candidate).Hash) {
        Write-Output "Already installed scifleet $version at $binary"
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
            if ($replaceGpu) {
                [IO.File]::Copy($gpuWorker, $installedGpu, $true)
            }
            if ($replaceWorker) {
                [IO.File]::Copy($worker, $installedWorker, $true)
            }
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
                if ($LASTEXITCODE -ne 0) { throw 'Could not restart the gateway. Run scifleet serve to see the startup error.' }
            }
        }
        Write-Output "Installed scifleet $version to $binary"
    }
    if ($installDir -notin ($env:Path -split ';')) {
        $env:Path = "$installDir;$env:Path"
        Write-Output 'SciFleet is on PATH for this PowerShell session.'
    }
} finally {
    Remove-Item -LiteralPath $staging -Recurse -Force
}
