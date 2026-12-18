#Requires -Version 7.4

param(
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidateSet('stable', 'next')][string]$Channel,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$UpdateVersion
)
$ErrorActionPreference = 'Stop'
$data = "$env:LOCALAPPDATA\usine-rune"
$versionDir = "$data\versions\$Version"
$exe = "$versionDir\usine-rune.exe"
$shortcut = "$([Environment]::GetFolderPath('Programs'))\Usine.lnk"
$protocol = 'HKCU:\Software\Classes\usine-desktop'
$registration = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{DA1DA465-0C9F-417D-8F05-773258ED0C1D}_is1'
$staged = "$data\updates\staged-update.json"
$managed = @("$data\versions", "$data\install.json", "$data\uninstall", $protocol, $shortcut, $registration)
$preserved = @("$env:APPDATA\usine-rune\config.json", "$data\logs\keep", "$data\instance\keep")

function Invoke-SilentSetup($File) {
    $process = Start-Process -FilePath $File -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

function Assert-Registration($ExpectedVersion, $ExpectedExe) {
    if ((Get-ItemPropertyValue -LiteralPath $registration -Name DisplayVersion) -ne $ExpectedVersion) {
        throw 'Incorrect Apps & Features version'
    }
    if ((Get-Item -LiteralPath $protocol).GetValue('URL Protocol') -ne '' -or
        (Get-Item -LiteralPath "$protocol\shell\open\command").GetValue('') -ne "`"$ExpectedExe`" `"%1`"") {
        throw 'Incorrect usine-desktop protocol registration'
    }
    if ((New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath -ne $ExpectedExe) {
        throw 'Incorrect Start Menu target'
    }
}

function Test-UpdateLaunch($Zip, $Receipt) {
    # Reuse the debug payload as the update. Its built-in version matches UpdateVersion.
    $target = "$data\versions\$UpdateVersion"
    $updatedExe = "$target\usine-rune.exe"
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $target)
    $Receipt.version = $UpdateVersion
    $Receipt | ConvertTo-Json | Set-Content -LiteralPath "$data\install.json" -Encoding utf8NoBOM
    [IO.Directory]::CreateDirectory("$data\updates") | Out-Null
    @{
        version = $UpdateVersion
        channel = $Channel
        sha256 = $Receipt.sha256
        staged_path = $updatedExe
        installed_path = "$data\install.json"
        staged_at = [DateTime]::UtcNow.ToString('o')
    } | ConvertTo-Json | Set-Content -LiteralPath $staged -Encoding utf8NoBOM

    # A normal launch runs the updater. Use a loopback origin to avoid starting a local server.
    $app = Start-Process -FilePath $updatedExe -ArgumentList '--origin http://127.0.0.1:1' -PassThru
    try {
        $deadline = [DateTime]::UtcNow.AddMinutes(1)
        while ((Test-Path -LiteralPath $staged) -or (Test-Path -LiteralPath $versionDir)) {
            if ($app.HasExited) { throw "Updated app exited early ($($app.ExitCode))" }
            if ([DateTime]::UtcNow -ge $deadline) { throw 'Update did not clear the receipt and prune the previous version' }
            Start-Sleep -Milliseconds 250
        }
        Assert-Registration $UpdateVersion $updatedExe
    } finally {
        if (!$app.HasExited) {
            $app.Kill($true)
            $app.WaitForExit()
        }
        Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
    }
}

foreach ($path in ($managed + $preserved + $staged)) {
    if (Test-Path -LiteralPath $path) { throw "Installer test requires a clean profile. Found $path" }
}
Invoke-SilentSetup $Setup
$uninstaller = "$data\uninstall\unins000.exe"
try {
    foreach ($path in ($managed + @($exe, $uninstaller))) {
        if (!(Test-Path -LiteralPath $path)) { throw "Missing $path" }
    }
    $receipt = Get-Content -LiteralPath "$data\install.json" -Raw | ConvertFrom-Json
    $zip = $Setup -replace '-setup\.exe$', '.zip'
    if ($receipt.version -ne $Version -or $receipt.channel -ne $Channel -or
        $receipt.sha256 -ne (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash) {
        throw 'Incorrect installation receipt'
    }
    Assert-Registration $Version $exe
    if ($env:USINE_WINDOWS_PUBLISHER) {
        foreach ($file in @($uninstaller, $exe)) {
            & "$PSScriptRoot/../../../.github/release/verify-authenticode.ps1" -Path $file -Publisher $env:USINE_WINDOWS_PUBLISHER
        }
    }
    if (!$env:USINE_SERVER_ENTRY) {
        foreach ($file in @('node\node.exe', 'server\node_modules\@usine\server\dist\main.js')) {
            if (!(Test-Path -LiteralPath "$versionDir\resources\$file")) { throw "Missing bundled $file" }
        }
    }
    & $exe --smoke-test "$env:RUNNER_TEMP\installed-smoke"
    if ($LASTEXITCODE -ne 0) { throw 'Installed desktop smoke test failed' }
    if ($UpdateVersion) { Test-UpdateLaunch $zip $receipt }

    foreach ($path in ($preserved + "$data\versions\old\stale.exe")) {
        New-Item -ItemType File -Path $path -Value 'preserve' -Force | Out-Null
    }
} finally {
    Invoke-SilentSetup $uninstaller
}
foreach ($path in $managed) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
foreach ($path in $preserved) {
    if ((Get-Content -LiteralPath $path -Raw) -ne 'preserve') { throw "Uninstall changed $path" }
    Remove-Item -LiteralPath $path
}
