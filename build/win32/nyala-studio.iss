; Current-user preview. No elevated install, shell hooks, updater, file
; associations, PATH changes, or recursive cleanup of application directories.
[Setup]
AppId={#UserAppId}
AppName=Nyala Studio
AppVersion={#Version}
AppPublisher=Nyala Studio
AppMutex={#Mutex}
SetupMutex={#Mutex}-setup
DefaultDirName={localappdata}\Programs\Nyala Studio
DisableDirPage=yes
UsePreviousAppDir=no
DisableProgramGroupPage=yes
DisableReadyPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
AllowUNCPath=no
CloseApplications=no
RestartApplications=no
WizardStyle=modern
UninstallDisplayIcon={app}\Nyala Studio.exe
OutputBaseFilename=NyalaStudioSetup-x64
Compression=lzma2/fast
SolidCompression=yes

[Files]
Source: "{#SourceRoot}\*"; DestDir: "{app}"; Excludes: "\bin\copilot-shim\*,\tools\*,\appx\*,\data\*"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Nyala Studio"; Filename: "{app}\Nyala Studio.exe"; AppUserModelID: "{#ModelId}"; WorkingDir: "{app}"

[Run]
Filename: "{app}\Nyala Studio.exe"; Description: "Open Nyala Studio"; Flags: postinstall nowait skipifsilent

[Code]
function Attributes(Path: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function HasLink(Path: String): Boolean;
var
  Bits: LongWord;
begin
  Bits := Attributes(Path);
  Result := (Bits <> $FFFFFFFF) and ((Bits and $400) <> 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Target: String;
  Entry: TFindRec;
begin
  Target := ExpandConstant('{localappdata}\Programs\Nyala Studio');
  Result := 'Nyala Studio requires its local per-user installation directory.';
  if (CompareText(ExpandConstant('{app}'), Target) <> 0) or
     HasLink(ExtractFileDir(Target)) or HasLink(Target) then Exit;
  { A fresh install must not merge into a foreign tree, follow nested
    junctions, or consume portable data. Uninstall keeps user files. }
  Result := 'The destination is occupied. Uninstall the app first and preserve any remaining files.';
  if FileExists(Target) then Exit;
  if FindFirst(Target + '\*', Entry) then
  try
    repeat
      if (Entry.Name <> '.') and (Entry.Name <> '..') then Exit;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
  Result := '';
end;
