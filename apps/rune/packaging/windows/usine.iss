#define VersionDir "{app}\versions\" + ReleaseVersion
#define AppExe VersionDir + "\usine-rune.exe"

[Setup]
AppId={{DA1DA465-0C9F-417D-8F05-773258ED0C1D}
AppName=Usine
AppVersion={#ReleaseVersion}
AppVerName=Usine {#ReleaseVersion}
PrivilegesRequired=lowest
ArchitecturesAllowed={#AllowedArch}
DefaultDirName={localappdata}\usine-rune
DisableDirPage=yes
DisableProgramGroupPage=yes
UsePreviousAppDir=no
SetupIconFile=AppIcon.ico
UninstallFilesDir={app}\uninstall
UninstallDisplayIcon={#AppExe}
ChangesAssociations=yes
Compression=lzma2/fast
SolidCompression=yes
#ifdef EngineDir
SignedUninstaller=yes
SignedUninstallerDir={#EngineDir}
#endif

#ifndef EngineOnly
[Files]
Source: "{#Payload}\*"; DestDir: "{#VersionDir}"; Flags: ignoreversion recursesubdirs
Source: "{#Receipt}"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Usine"; Filename: "{#AppExe}"; WorkingDir: "{#VersionDir}"

[Registry]
Root: HKCU; Subkey: "Software\Classes\usine-desktop"; ValueType: string; ValueData: "URL:Usine Desktop"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\usine-desktop"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\usine-desktop\shell\open\command"; ValueType: string; ValueData: """{#AppExe}"" ""%1"""

[UninstallDelete]
Type: filesandordirs; Name: "{app}\versions"
Type: dirifempty; Name: "{app}\uninstall"
#endif
