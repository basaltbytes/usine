#Requires -Version 7.4

[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$')][string]$Version,
    [Parameter(Mandatory)][ValidateSet('stable', 'next')][string]$Channel,
    [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Arch,
    [Parameter(Mandatory)][string]$Executable,
    [string]$ResourcesDir,
    [Parameter(Mandatory)][string]$OutDir,
    [string]$SignedEngineDir,
    [switch]$ExtractSignedEngine
)
$ErrorActionPreference = 'Stop'
$requiredVersion = '6.7.1'

function Find-Compiler {
    $installed = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
    if (Test-Path -LiteralPath $installed) { return $installed }
    return (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
}

function Get-CompilerVersion($Compiler) {
    # Only a compile prints the full engine version. Disable output for this probe.
    $probe = [IO.Directory]::CreateTempSubdirectory('usine-iscc-').FullName
    try {
        "[Setup]`nAppName=Probe`nAppVersion=1`nDefaultDirName={tmp}\probe" |
            Set-Content -LiteralPath "$probe/probe.iss" -Encoding ascii
        $banner = & $Compiler /O- "$probe/probe.iss"
        if ($LASTEXITCODE -ne 0 -or ($banner -join "`n") -notmatch 'Compiler engine version: .*?(\d+\.\d+\.\d+)\b') {
            throw "Cannot identify Inno Setup compiler at $Compiler"
        }
        return $Matches[1]
    } finally {
        Remove-Item -LiteralPath $probe -Recurse -Force
    }
}

$iscc = Find-Compiler
if (!$iscc) {
    choco install innosetup --version=6.7.1 -y
} elseif ((Get-CompilerVersion $iscc) -ne $requiredVersion) {
    choco upgrade innosetup --version=6.7.1 --allow-downgrade -y
}
$iscc = Find-Compiler
if (!$iscc -or (Get-CompilerVersion $iscc) -ne $requiredVersion) {
    throw "Inno Setup $requiredVersion is required"
}

$out = [IO.Directory]::CreateDirectory($OutDir).FullName
$base = "usine-$Version-windows-$Arch"
$allowed = if ($Arch -eq 'x64') { 'x64os' } else { 'arm64' }
$scriptFile = Join-Path $PSScriptRoot '../packaging/windows/usine.iss'
$options = @("/DReleaseVersion=$Version", "/DAllowedArch=$allowed", "/O$out", "/F$base-setup")
$work = [IO.Directory]::CreateTempSubdirectory('usine-package-').FullName
try {
    if ($ExtractSignedEngine) {
        # ISCC stops after writing the unsigned engine for external signing.
        & $iscc @options "/DEngineDir=$work" /DEngineOnly $scriptFile
        $engines = @(Get-ChildItem -LiteralPath $work -Filter 'uninst-*.e32' -File)
        if ($LASTEXITCODE -eq 0 -or $engines.Count -ne 1) { throw 'Expected one unsigned Inno Setup engine' }
        Move-Item -LiteralPath $engines[0].FullName -Destination $out
        exit 0
    }

    $payload = [IO.Directory]::CreateDirectory("$work/payload").FullName
    Copy-Item -LiteralPath $Executable -Destination "$payload/usine-rune.exe"
    if ($ResourcesDir) {
        Copy-Item -LiteralPath $ResourcesDir -Destination "$payload/resources" -Recurse -Force
    }
    $zip = "$out/$base.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip)
    $receipt = @{
        version = $Version
        channel = $Channel
        sha256 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $receipt | ConvertTo-Json | Set-Content -LiteralPath "$work/install.json" -Encoding utf8NoBOM
    if ($SignedEngineDir) {
        $options += "/DEngineDir=$((Resolve-Path -LiteralPath $SignedEngineDir).Path)"
    }
    & $iscc @options "/DPayload=$payload" "/DReceipt=$work/install.json" $scriptFile
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed ($LASTEXITCODE)" }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
