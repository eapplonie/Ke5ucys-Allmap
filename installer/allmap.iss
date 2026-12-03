; Ke5ucy's Allmap - Inno Setup script. Build with installer\build.ps1, which
; prepares installer\stage first. Compiled twice:
;   ISCC allmap.iss          -> "Ke5ucy's Allmap Setup.exe"       (downloads Node.js / .NET while installing)
;   ISCC /DFULL allmap.iss   -> "Ke5ucy's Allmap Setup Full.exe"  (everything inside, no internet needed)

#define AppName "Ke5ucy's Allmap"
#define AppExe "Ke5ucy's Allmap.exe"
; apostrophes doubled for use inside [Code] strings
#define AppNameP StringChange(AppName, "'", "''")
#define AppExeP StringChange(AppExe, "'", "''")
#define VerFile FileOpen(AddBackslash(SourcePath) + "..\VERSION.txt")
#define AppVersion Trim(FileRead(VerFile))
#expr FileClose(VerFile)
#define Stage AddBackslash(SourcePath) + "stage"
#define Cache AddBackslash(SourcePath) + "cache"

; Node.js copy used by the online setup (must match cache\node.exe)
#define NodeUrl "https://nodejs.org/dist/v20.17.0/win-x64/node.exe"
#define NodeSha "0740b4a681b320f966b57f51c87c11f897e8605064b6ae62d03e177bc66f01b9"
#define DotNetUrl "https://aka.ms/dotnet/8.0/windowsdesktop-runtime-win-x64.exe"

[Setup]
AppId={{C0554343-38CE-4990-A734-CAABB065FFE9}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=KE5UCY
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableDirPage=auto
UsePreviousAppDir=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
Compression=lzma2/ultra64
SolidCompression=yes
OutputDir=output
#ifdef FULL
OutputBaseFilename={#AppName} Setup Full
#else
OutputBaseFilename={#AppName} Setup
#endif
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
CloseApplications=no
SetupLogging=yes

[Types]
Name: "custom"; Description: "Choose what to install"; Flags: iscustom

[Components]
Name: "program"; Description: "{#AppName} (map, launcher, Node.js)"; Types: custom; Flags: fixed
Name: "modules"; Description: "Modules"; Types: custom
Name: "modules\adsb"; Description: "ADS-B: aircraft from an RTL-SDR (1090 / 978 MHz) or online"; Types: custom
Name: "modules\aprs"; Description: "APRS: RF and APRS-IS, messages"; Types: custom
Name: "modules\audioRouting"; Description: "Audio Routing: send radio audio to speakers"; Types: custom
Name: "modules\ft8"; Description: "FT8"; Types: custom
Name: "modules\gps"; Description: "GPS: position and clock"; Types: custom
Name: "modules\js8"; Description: "JS8"; Types: custom
Name: "modules\mapAutoTune"; Description: "Map Auto Tune: right-click a frequency on the map to tune"; Types: custom
Name: "modules\mapPainter"; Description: "Map Painter: draw on the map"; Types: custom
Name: "modules\radioControl"; Description: "Radio Control: CAT control, RTL-SDR radios"; Types: custom
Name: "modules\fisb"; Description: "FIS-B Weather: radar, METARs, TAFs from an SDR on 978 MHz"; Types: custom
Name: "modules\goes"; Description: "GOES Satellite: full-disk pictures and NWS text (EMWIN) by dish + SDR"; Types: custom
Name: "modules\hfWeather"; Description: "HF Weather: radiofax charts, SITOR-B, NAVTEX, RTTY"; Types: custom
Name: "modules\meteor"; Description: "Meteor Satellites: weather satellite pictures on 137 MHz"; Types: custom
Name: "modules\nwrAlerts"; Description: "Weather Radio Alerts: NOAA Weather Radio SAME alerts"; Types: custom
Name: "modules\winlink"; Description: "Winlink: radio email, weather by request"; Types: custom
Name: "profiles"; Description: "Radio profiles (used by Radio Control)"; Types: custom
Name: "profiles\ft817"; Description: "Yaesu FT-817 / FT-817ND"; Types: custom
Name: "profiles\ft857"; Description: "Yaesu FT-857"; Types: custom
Name: "profiles\ft891"; Description: "Yaesu FT-891"; Types: custom
Name: "profiles\ft950"; Description: "Yaesu FT-950"; Types: custom
Name: "profiles\ft991a"; Description: "Yaesu FT-991A"; Types: custom
Name: "profiles\ftdx10"; Description: "Yaesu FTDX10"; Types: custom
Name: "profiles\ftm400"; Description: "Yaesu FTM-400XDR / FTM-400DR (DigiRig: audio + PTT, no CAT)"; Types: custom
Name: "profiles\qdx"; Description: "QRP Labs QDX"; Types: custom
Name: "profiles\trusdx"; Description: "(tr)uSDX"; Types: custom
Name: "drivers"; Description: "USB drivers (only needed if Windows doesn't set the device up by itself)"
Name: "drivers\rtlsdr"; Description: "RTL-SDR dongle: Zadig (WinUSB), opens after setup"
Name: "drivers\cp210x"; Description: "Silicon Labs CP210x: Yaesu FTDX10 / FT-991A / FT-891, DigiRig"
Name: "drivers\ftdi"; Description: "FTDI: many CAT / programming cables"
Name: "drivers\ch340"; Description: "WCH CH340 / CH343: (tr)uSDX, low-cost cables"
Name: "drivers\prolific"; Description: "Prolific PL2303: older CAT and GPS cables"

[Tasks]
Name: "desktopicon"; Description: "Desktop shortcut"; GroupDescription: "Shortcuts:"

[Dirs]
; The program writes its settings, logs and map cache inside its own folder
Name: "{app}"; Permissions: users-modify
Name: "{app}\modules\radioControl\catProfiles"; Components: modules\radioControl

[Files]
; ---- program
Source: "{#Stage}\app\*"; DestDir: "{app}"; Components: program; Flags: ignoreversion recursesubdirs createallsubdirs
; ---- base map and reference data: only when missing, so Update never replaces them
Source: "{#Stage}\basemap\*"; DestDir: "{app}\public\maps"; Components: program; Flags: onlyifdoesntexist uninsneveruninstall
Source: "{#Stage}\refdata\*"; DestDir: "{app}\data"; Components: program; Flags: onlyifdoesntexist uninsneveruninstall recursesubdirs createallsubdirs
; ---- Node.js (private copy)
#ifdef FULL
Source: "{#Cache}\node.exe"; DestDir: "{app}\node"; Components: program; Flags: ignoreversion
Source: "{#Cache}\windowsdesktop-runtime-8-win-x64.exe"; DestDir: "{tmp}"; DestName: "dotnet-desktop-runtime.exe"; Flags: deleteafterinstall; Check: NeedsDotNet
#else
Source: "{tmp}\node.exe"; DestDir: "{app}\node"; Components: program; Flags: external ignoreversion; Check: NodeDownloaded
#endif
; ---- modules
Source: "{#Stage}\modules\adsb\*"; DestDir: "{app}\modules\adsb"; Components: modules\adsb; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\aprs\*"; DestDir: "{app}\modules\aprs"; Components: modules\aprs; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\audioRouting\*"; DestDir: "{app}\modules\audioRouting"; Components: modules\audioRouting; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\ft8\*"; DestDir: "{app}\modules\ft8"; Components: modules\ft8; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\gps\*"; DestDir: "{app}\modules\gps"; Components: modules\gps; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\js8\*"; DestDir: "{app}\modules\js8"; Components: modules\js8; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\mapAutoTune\*"; DestDir: "{app}\modules\mapAutoTune"; Components: modules\mapAutoTune; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\mapPainter\*"; DestDir: "{app}\modules\mapPainter"; Components: modules\mapPainter; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\radioControl\*"; DestDir: "{app}\modules\radioControl"; Components: modules\radioControl; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\fisb\*"; DestDir: "{app}\modules\fisb"; Components: modules\fisb; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\goes\*"; DestDir: "{app}\modules\goes"; Components: modules\goes; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\hfWeather\*"; DestDir: "{app}\modules\hfWeather"; Components: modules\hfWeather; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\meteor\*"; DestDir: "{app}\modules\meteor"; Components: modules\meteor; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\nwrAlerts\*"; DestDir: "{app}\modules\nwrAlerts"; Components: modules\nwrAlerts; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\modules\winlink\*"; DestDir: "{app}\modules\winlink"; Components: modules\winlink; Flags: ignoreversion recursesubdirs createallsubdirs
; ---- radio profiles
Source: "{#Stage}\profiles\ft817.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ft817; Flags: ignoreversion
Source: "{#Stage}\profiles\ft857.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ft857; Flags: ignoreversion
Source: "{#Stage}\profiles\ft891.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ft891; Flags: ignoreversion
Source: "{#Stage}\profiles\ft950.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ft950; Flags: ignoreversion
Source: "{#Stage}\profiles\ft991a.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ft991a; Flags: ignoreversion
Source: "{#Stage}\profiles\ftdx10.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ftdx10; Flags: ignoreversion
Source: "{#Stage}\profiles\ftm400.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\ftm400; Flags: ignoreversion
Source: "{#Stage}\profiles\qdx.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\qdx; Flags: ignoreversion
Source: "{#Stage}\profiles\trusdx.json"; DestDir: "{app}\modules\radioControl\catProfiles"; Components: profiles\trusdx; Flags: ignoreversion
; ---- drivers
Source: "{#Cache}\zadig.exe"; DestDir: "{app}\drivers"; Components: drivers\rtlsdr; Flags: ignoreversion
Source: "{#Cache}\drivers\cp210x\*"; DestDir: "{tmp}\drivers\cp210x"; Components: drivers\cp210x; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\ftdi-bus\*"; DestDir: "{tmp}\drivers\ftdi-bus"; Components: drivers\ftdi; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\ftdi-port\*"; DestDir: "{tmp}\drivers\ftdi-port"; Components: drivers\ftdi; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\ch340\*"; DestDir: "{tmp}\drivers\ch340"; Components: drivers\ch340; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\ch343\*"; DestDir: "{tmp}\drivers\ch343"; Components: drivers\ch340; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\prolific\*"; DestDir: "{tmp}\drivers\prolific"; Components: drivers\prolific; Flags: recursesubdirs deleteafterinstall
Source: "{#Cache}\drivers\prolific-new\*"; DestDir: "{tmp}\drivers\prolific-new"; Components: drivers\prolific; Flags: recursesubdirs deleteafterinstall

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autoprograms}\Zadig (RTL-SDR driver)"; Filename: "{app}\drivers\zadig.exe"; Components: drivers\rtlsdr
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{tmp}\dotnet-desktop-runtime.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "Installing the .NET 8 Desktop Runtime..."; Flags: waituntilterminated; Check: NeedsDotNet
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\cp210x\*.inf"" /install"; StatusMsg: "Installing the CP210x driver..."; Components: drivers\cp210x; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\ftdi-bus\*.inf"" /install"; StatusMsg: "Installing the FTDI driver..."; Components: drivers\ftdi; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\ftdi-port\*.inf"" /install"; StatusMsg: "Installing the FTDI driver..."; Components: drivers\ftdi; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\ch340\*.inf"" /install"; StatusMsg: "Installing the CH340 driver..."; Components: drivers\ch340; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\ch343\*.inf"" /install"; StatusMsg: "Installing the CH343 driver..."; Components: drivers\ch340; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\prolific\*.inf"" /install"; StatusMsg: "Installing the Prolific driver..."; Components: drivers\prolific; Flags: runhidden waituntilterminated
Filename: "{sys}\pnputil.exe"; Parameters: "/add-driver ""{tmp}\drivers\prolific-new\*.inf"" /install"; StatusMsg: "Installing the Prolific driver..."; Components: drivers\prolific; Flags: runhidden waituntilterminated
Filename: "{app}\drivers\zadig.exe"; Description: "Open Zadig to set up the RTL-SDR dongle (plug it in first)"; Components: drivers\rtlsdr; Flags: postinstall shellexec skipifsilent nowait runascurrentuser unchecked
Filename: "{app}\{#AppExe}"; Description: "Start {#AppName}"; Flags: postinstall nowait skipifsilent

[Code]
const
  UninstKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{C0554343-38CE-4990-A734-CAABB065FFE9}_is1';
  ModuleIds = 'adsb,aprs,audioRouting,fisb,ft8,goes,gps,hfWeather,js8,mapAutoTune,mapPainter,meteor,nwrAlerts,radioControl,winlink';
  ProfileIds = 'ft817,ft857,ft891,ft950,ft991a,ftdx10,ftm400,qdx,trusdx';

var
  PrevInstalled: Boolean;
  PrevDir, PrevUninstaller: String;
  ModePage: TInputOptionWizardPage;
  ForceClose: Boolean;
  DotNetMissing: Boolean;
  NodeIsDownloaded: Boolean;
#ifndef FULL
  DownloadPage: TDownloadWizardPage;
#endif
  DeleteDataBox: TNewCheckBox;
  DeleteData: Boolean;

// ---------- helpers

function SplitNext(var S: String): String;
var P: Integer;
begin
  P := Pos(',', S);
  if P = 0 then begin Result := S; S := ''; end
  else begin Result := Copy(S, 1, P - 1); Delete(S, 1, P); end;
end;

function HasParam(const Name: String): Boolean;
var I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then Result := True;
end;

function DesktopRuntime8Installed: Boolean;
var FindRec: TFindRec;
begin
  Result := False;
  if FindFirst(ExpandConstant('{commonpf64}\dotnet\shared\Microsoft.WindowsDesktop.App\8.*'), FindRec) then
  begin
    Result := True;
    FindClose(FindRec);
  end;
end;

function NeedsDotNet: Boolean;
begin
  Result := DotNetMissing;
end;

function NodeDownloaded: Boolean;
begin
  Result := NodeIsDownloaded;
end;

// Stops a running launcher and its server - only programs running from this
// install folder (launcher first, so it can't restart the server)
procedure StopRunningCopy(const Dir: String);
var Code: Integer; Pattern: String;
begin
  Pattern := AddBackslash(Dir) + '*';
  StringChangeEx(Pattern, '''', '?', True);   // apostrophe -> wildcard, keeps the PowerShell quoting simple
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -Command "$p = @(Get-Process | Where-Object { ($_.Path -like ''' + Pattern + ''') -and ($_.Name -notlike ''unins*'') }); ' +
    '$p | Where-Object { $_.Name -ne ''node'' } | Stop-Process -Force -ErrorAction SilentlyContinue; ' +
    '$p | Stop-Process -Force -ErrorAction SilentlyContinue"',
    '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

// Removes a module's program files but keeps its data folder (moved aside,
// put back if the module is installed again later)
procedure RemoveModuleKeepData(const Id: String);
var Dir, Kept: String;
begin
  Dir := ExpandConstant('{app}\modules\') + Id;
  if not DirExists(Dir) then Exit;
  Kept := ExpandConstant('{app}\removed-module-data\') + Id;
  if DirExists(Dir + '\data') then
  begin
    ForceDirectories(ExpandConstant('{app}\removed-module-data'));
    if DirExists(Kept) then DelTree(Kept, True, True, True);
    RenameFile(Dir + '\data', Kept);
  end;
  DelTree(Dir, True, True, True);
end;

procedure RestoreModuleData(const Id: String);
var Dir, Kept: String;
begin
  Kept := ExpandConstant('{app}\removed-module-data\') + Id;
  Dir := ExpandConstant('{app}\modules\') + Id;
  if DirExists(Kept) and DirExists(Dir) and not DirExists(Dir + '\data') then
    RenameFile(Kept, Dir + '\data');
end;

// ---------- setup

function InitializeSetup: Boolean;
begin
  PrevInstalled := RegQueryStringValue(HKLM, UninstKey, 'Inno Setup: App Path', PrevDir)
               and RegQueryStringValue(HKLM, UninstKey, 'UninstallString', PrevUninstaller);
  DotNetMissing := not DesktopRuntime8Installed;
  Result := True;
end;

procedure InitializeWizard;
begin
  if PrevInstalled then
  begin
    ModePage := CreateInputOptionPage(wpWelcome,
      '{#AppNameP} is already installed',
      'Found in ' + PrevDir,
      'What do you want to do?', True, False);
    ModePage.Add('Update - install this version, keep all settings, logs, heard stations and map data');
    ModePage.Add('Change - pick which modules, radio profiles and drivers are installed');
    ModePage.Add('Uninstall');
    ModePage.SelectedValueIndex := 0;
  end;
#ifndef FULL
  DownloadPage := CreateDownloadPage(SetupMessage(msgWizardPreparing), 'Downloading the parts this setup doesn''t carry...', nil);
#endif
end;

function UpdateMode: Boolean;
begin
  Result := PrevInstalled and (ModePage.SelectedValueIndex = 0);
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PrevInstalled then
  begin
    // /UPDATE (from the launcher's update button) goes straight to the Install button
    if HasParam('/UPDATE') and ((PageID = wpWelcome) or (PageID = ModePage.ID)) then Result := True;
    if UpdateMode and ((PageID = wpSelectComponents) or (PageID = wpSelectTasks)) then Result := True;
  end;
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if ForceClose then Confirm := False;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var Code: Integer;
#ifndef FULL
  NodePath: String;
#endif
begin
  Result := True;

  if PrevInstalled and (CurPageID = ModePage.ID) and (ModePage.SelectedValueIndex = 2) then
  begin
    Exec(RemoveQuotes(PrevUninstaller), '', '', SW_SHOW, ewNoWait, Code);
    ForceClose := True;
    WizardForm.Close;
    Result := False;
    Exit;
  end;

  if (CurPageID = wpSelectComponents) and WizardIsComponentSelected('profiles') and not WizardIsComponentSelected('modules\radioControl') then
    if MsgBox('Radio profiles are only used by the Radio Control module, which isn''t ticked. Continue anyway?', mbConfirmation, MB_YESNO) = IDNO then
      Result := False;

#ifndef FULL
  if CurPageID = wpReady then
  begin
    DownloadPage.Clear;
    NodePath := AddBackslash(WizardDirValue) + 'node\node.exe';
    NodeIsDownloaded := False;
    if not (FileExists(NodePath) and (GetSHA256OfFile(NodePath) = '{#NodeSha}')) then
    begin
      DownloadPage.Add('{#NodeUrl}', 'node.exe', '{#NodeSha}');
      NodeIsDownloaded := True;
    end;
    if DotNetMissing then
      DownloadPage.Add('{#DotNetUrl}', 'dotnet-desktop-runtime.exe', '');
    if NodeIsDownloaded or DotNetMissing then
    begin
      DownloadPage.Show;
      try
        try
          DownloadPage.Download;
        except
          if DownloadPage.AbortedByUser then
            Log('Download aborted by user')
          else
            SuppressibleMsgBox('Download failed: ' + GetExceptionMessage + #13#10#13#10 +
              'Check the internet connection, or use "{#AppNameP} Setup Full.exe", which needs no internet.', mbCriticalError, MB_OK, IDOK);
          Result := False;
        end;
      finally
        DownloadPage.Hide;
      end;
    end;
  end;
#endif
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningCopy(WizardDirValue);
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var S, Id: String;
begin
  if CurStep = ssInstall then
  begin
    // Change: take away modules / profiles that were unticked (module data is kept)
    S := ModuleIds;
    while S <> '' do
    begin
      Id := SplitNext(S);
      if not WizardIsComponentSelected('modules\' + Id) then RemoveModuleKeepData(Id);
    end;
    S := ProfileIds;
    while S <> '' do
    begin
      Id := SplitNext(S);
      if not WizardIsComponentSelected('profiles\' + Id) then
        DeleteFile(ExpandConstant('{app}\modules\radioControl\catProfiles\') + Id + '.json');
    end;
  end;
  if CurStep = ssPostInstall then
  begin
    S := ModuleIds;
    while S <> '' do RestoreModuleData(SplitNext(S));
  end;
end;

// ---------- uninstall

function InitializeUninstall: Boolean;
var Form: TSetupForm; Msg: TNewStaticText; OkBtn, CancelBtn: TNewButton;
begin
  Result := True;
  // Silent uninstall keeps data unless /DELETEDATA is given
  DeleteData := UninstallSilent and HasParam('/DELETEDATA');
  if not UninstallSilent then
  begin
    Form := CreateCustomForm(ScaleX(420), ScaleY(170), False, True);
    try
      Form.Caption := 'Uninstall {#AppNameP}';
      Msg := TNewStaticText.Create(Form);
      Msg.Parent := Form;
      Msg.Left := ScaleX(16); Msg.Top := ScaleY(16);
      Msg.Width := Form.ClientWidth - ScaleX(32);
      Msg.AutoSize := False; Msg.WordWrap := True; Msg.Height := ScaleY(40);
      Msg.Caption := 'This removes {#AppNameP} from ' + ExpandConstant('{app}') + '.';
      DeleteDataBox := TNewCheckBox.Create(Form);
      DeleteDataBox.Parent := Form;
      DeleteDataBox.Left := ScaleX(16); DeleteDataBox.Top := ScaleY(62);
      DeleteDataBox.Width := Form.ClientWidth - ScaleX(32); DeleteDataBox.Height := ScaleY(34);
      DeleteDataBox.Caption := 'Also delete my data (settings, logs, heard stations, map data and downloaded maps)';
      DeleteDataBox.Checked := False;
      OkBtn := TNewButton.Create(Form);
      OkBtn.Parent := Form;
      OkBtn.Caption := 'Uninstall';
      OkBtn.ModalResult := mrOk;
      OkBtn.Width := ScaleX(90); OkBtn.Height := ScaleY(26);
      OkBtn.Left := Form.ClientWidth - ScaleX(16 + 90 + 8 + 90); OkBtn.Top := Form.ClientHeight - ScaleY(42);
      CancelBtn := TNewButton.Create(Form);
      CancelBtn.Parent := Form;
      CancelBtn.Caption := 'Cancel';
      CancelBtn.ModalResult := mrCancel;
      CancelBtn.Cancel := True;
      CancelBtn.Width := ScaleX(90); CancelBtn.Height := ScaleY(26);
      CancelBtn.Left := Form.ClientWidth - ScaleX(16 + 90); CancelBtn.Top := Form.ClientHeight - ScaleY(42);
      Form.ActiveControl := OkBtn;
      if Form.ShowModal <> mrOk then
        Result := False
      else
        DeleteData := DeleteDataBox.Checked;
    finally
      Form.Free;
    end;
  end;
  if Result then StopRunningCopy(ExpandConstant('{app}'));
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and DeleteData then
    DelTree(ExpandConstant('{app}'), True, True, True);
end;
