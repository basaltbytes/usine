param(
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][string]$Version
)
$ErrorActionPreference = 'Stop'
$data = "$env:LOCALAPPDATA\usine-rune"
$versionDir = "$data\versions\$Version"
$exe = "$versionDir\usine-rune.exe"
$shortcut = "$([Environment]::GetFolderPath('Programs'))\Usine.lnk"
$protocol = 'HKCU:\Software\Classes\usine-desktop'
$registration = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{DA1DA465-0C9F-417D-8F05-773258ED0C1D}_is1'
$managed = @("$data\versions", "$data\install.json", "$data\uninstall", $protocol, $shortcut, $registration)
$preserved = @("$env:APPDATA\usine-rune\config.json", "$data\logs\keep", "$data\instance\keep")

function Invoke-SilentSetup($File) {
    $process = Start-Process -FilePath $File -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

foreach ($path in ($managed + $preserved)) {
    if (Test-Path -LiteralPath $path) { throw "Installer test requires a clean profile. Found $path" }
}
Invoke-SilentSetup $Setup
$uninstaller = "$data\uninstall\unins000.exe"
try {
    foreach ($path in ($managed + @($exe, $uninstaller))) {
        if (!(Test-Path -LiteralPath $path)) { throw "Missing $path" }
    }
    $receipt = Get-Content -LiteralPath "$data\install.json" -Raw | ConvertFrom-Json
    $channel = if ($Version.Contains('-')) { 'next' } else { 'stable' }
    $zip = $Setup -replace '-setup\.exe$', '.zip'
    if ($receipt.version -ne $Version -or $receipt.channel -ne $channel -or
        $receipt.sha256 -ne (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash) {
        throw 'Incorrect installation receipt'
    }
    if ((Get-ItemPropertyValue -LiteralPath $registration -Name DisplayVersion) -ne $Version) {
        throw 'Incorrect Apps & Features version'
    }
    if ((Get-Item -LiteralPath $protocol).GetValue('URL Protocol') -ne '' -or
        (Get-Item -LiteralPath "$protocol\shell\open\command").GetValue('') -ne "`"$exe`" `"%1`"") {
        throw 'Incorrect usine-desktop protocol registration'
    }
    if ((New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath -ne $exe) {
        throw 'Incorrect Start Menu target'
    }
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
