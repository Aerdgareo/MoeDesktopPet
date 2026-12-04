; MoeDesktopPet —— Inno Setup 打包脚本（方案：用其它打包工具满足“选目录后地址栏可见补 MoeDesktopPet”）
; 用 win-unpacked（electron-builder 产出的解包目录）作为载荷。
; 覆盖升级：安装前检测旧版 DesktopPetWeb/DesktopPet，静默卸载并清理旧默认目录/进程/快捷方式。

#define AppVer "2.0.0"

; 可用 ISCC /DSRC=... /DARCH=... 覆盖（默认 x64）；x86 用 /DSRC=win-ia32-unpacked /DARCH=x86
#ifndef SRC
  #define SRC "win-unpacked"
#endif
#ifndef ARCH
  #define ARCH "x64"
#endif

[Setup]
AppId={{8E2A5C41-7B3D-4F9A-8C21-5D6E7F8091A2}
AppName=MoeDesktopPet
AppVersion={#AppVer}
AppPublisher=Aerdgareo
VersionInfoVersion=2.0.0.0
VersionInfoProductVersion=2.0.0
VersionInfoProductName=MoeDesktopPet
VersionInfoCompany=Aerdgareo
VersionInfoDescription=MoeDesktopPet 安装程序
DefaultDirName=D:\MoeDesktopPet
DisableProgramGroupPage=yes
DisableDirPage=no
UninstallDisplayIcon={app}\MoeDesktopPet.exe
OutputDir=..\dist-inno
OutputBaseFilename=MoeDesktopPet.Setup.{#AppVer}.{#ARCH}
Compression=lzma2
SolidCompression=yes
SetupIconFile=icon.ico
CloseApplications=yes
RestartApplications=no
WizardStyle=modern


[Languages]
Name: "chinese"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加图标："

[Files]
Source: "..\dist\{#SRC}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\MoeDesktopPet"; Filename: "{app}\MoeDesktopPet.exe"
Name: "{autodesktop}\MoeDesktopPet"; Filename: "{app}\MoeDesktopPet.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\MoeDesktopPet.exe"; Description: "启动 MoeDesktopPet"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; 卸载开始前强杀正在运行的应用（避免文件被占用导致残留）
Filename: "{cmd}"; Parameters: "/c taskkill /f /im MoeDesktopPet.exe"; Flags: runhidden; RunOnceId: "KillDesktopPetOnUninstall"

[UninstallDelete]
; 强制清理（含旧版 NSIS 安装残留的 resources/ 等）：递归删除安装目录
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\models"
Type: filesandordirs; Name: "{app}\locales"
Type: filesandordirs; Name: "{app}\swiftshader"
Type: filesandordirs; Name: "{app}"

[Registry]
; 供「模型安装包」自动定位主程序安装目录（与 NSIS 版同一键；卸载时删除该值）
Root: HKCU; Subkey: "Software\MoeDesktopPet"; ValueType: string; ValueName: "InstallDir"; ValueData: "{app}"; Flags: uninsdeletevalue

[Code]
var
  InDirChange: Boolean;
  PrevAppDir: String;      // 旧版本安装目录（若检测到）
  UsePrevDir: Boolean;     // 用户是否选择沿用上次目录
  { ---- 旧版 DesktopPetWeb / DesktopPet 覆盖升级检测 ---- }
  OldVersionFound: Boolean;
  OldUninstallers: TStringList;  // 旧版卸载命令行（已补静默参数），InitializeSetup 中创建

{ ================= 通用小工具 ================= }

function NormalizePath(const P: String): String;
begin
  Result := Trim(P);
  while (Length(Result) > 1) and (Result[Length(Result)] = '\') do
    Delete(Result, Length(Result), 1);
end;

{ 路径比较（大小写不敏感，忽略末尾反斜杠），用于保护当前安装目录 }
function SamePath(const A, B: String): Boolean;
begin
  Result := CompareText(NormalizePath(A), NormalizePath(B)) = 0;
end;

{ Child 是否位于 Parent 目录之下（用于避免清理旧目录时误删当前安装目录的上级） }
function IsSubPathOf(const Child, Parent: String): Boolean;
var
  C, P: String;
begin
  C := NormalizePath(Child);
  P := NormalizePath(Parent);
  Result := (Length(C) > Length(P))
            and SamePath(Copy(C, 1, Length(P)), P)
            and (Copy(C, Length(P) + 1, 1) = '\');
end;

{ 判断命令行里是否已有某个独立参数（避免重复追加） }
function HasArg(const Cmd, Arg: String): Boolean;
var
  Haystack: String;
begin
  Haystack := ' ' + Uppercase(Cmd) + ' ';
  Result := Pos(' ' + Uppercase(Arg) + ' ', Haystack) > 0;
end;

function AppendArgIfMissing(const Cmd, Arg: String): String;
begin
  Result := Trim(Cmd);
  if HasArg(Result, Arg) then Exit;
  Result := Result + ' ' + Arg;
end;

{ 判断是否为 Inno 自带卸载器（unins000.exe 这类：UNINS 后紧跟数字）
  NSIS 的 Uninstall*.exe 虽然也含 UNINS 子串，但后面不是数字，需要 /S 而不是 /VERYSILENT }
function LooksLikeInnoUninstaller(const Cmd: String): Boolean;
var
  U: String;
  i: Integer;
begin
  U := Uppercase(Cmd);
  Result := False;
  for i := 1 to Length(U) - 5 do
    if Copy(U, i, 5) = 'UNINS' then
      if Pos(Copy(U, i + 5, 1), '0123456789') > 0 then
      begin
        Result := True;
        Exit;
      end;
end;

{ 给旧版卸载命令补齐静默参数。
  Inno 旧版：/VERYSILENT /SUPPRESSMSGBOXES /NORESTART
  NSIS 旧版：额外 /S（否则会弹交互界面阻塞安装）
  MSI 旧版：使用 /qn /norestart（MSI 不认 /VERYSILENT） }
function BuildSilentCommand(const Cmd: String): String;
var
  U: String;
begin
  Result := Trim(Cmd);
  U := Uppercase(Result);
  if Pos('MSIEXEC', U) > 0 then
  begin
    Result := AppendArgIfMissing(Result, '/qn');
    Result := AppendArgIfMissing(Result, '/norestart');

    Exit;
  end;
  Result := AppendArgIfMissing(Result, '/VERYSILENT');
  Result := AppendArgIfMissing(Result, '/SUPPRESSMSGBOXES');
  Result := AppendArgIfMissing(Result, '/NORESTART');
  if (Pos('UNINSTALL', U) > 0) and (not LooksLikeInnoUninstaller(Result)) then
    Result := AppendArgIfMissing(Result, '/S');
end;

{ 拆分 "带引号的 exe 路径 + 参数" 为 Exec 需要的两个参数 }
procedure SplitCommand(const Cmd: String; var ExeName, Params: String);
var
  S: String;
  P: Integer;
begin
  S := Trim(Cmd);
  ExeName := '';
  Params := '';
  if S = '' then Exit;
  if S[1] = '"' then
  begin
    Delete(S, 1, 1);
    P := Pos('"', S);
    if P > 0 then
    begin
      ExeName := Copy(S, 1, P - 1);
      Params := Trim(Copy(S, P + 1, Length(S) - P));
    end
    else
      ExeName := S;
  end
  else
  begin
    P := Pos(' ', S);
    if P > 0 then
    begin
      ExeName := Copy(S, 1, P - 1);
      Params := Trim(Copy(S, P + 1, Length(S) - P));
    end
    else
      ExeName := S;
  end;
end;

{ 旧版显示名：包含 DesktopPetWeb 或 DesktopPet，且不含 MoeDesktopPet（保护自身） }
function IsOldDisplayName(const DisplayName: String): Boolean;
var
  U: String;
begin
  U := Uppercase(DisplayName);
  Result := (Pos('MOEDESKTOPPET', U) = 0)
            and ((Pos('DESKTOPPETWEB', U) > 0) or (Pos('DESKTOPPET', U) > 0));
end;

procedure AddOldUninstaller(const Cmd: String);
var
  i: Integer;
begin
  if Trim(Cmd) = '' then Exit;
  for i := 0 to OldUninstallers.Count - 1 do
    if CompareText(OldUninstallers[i], Cmd) = 0 then Exit;
  OldUninstallers.Add(Cmd);
  Log('Detected legacy uninstaller command: ' + Cmd);
end;

{ Win32 FindWindow（Inno Pascal Script 未内置，通过 user32.dll 导入） }
function FindWindowW(lpClassName, lpWindowName: String): Cardinal;
  external 'FindWindowW@user32.dll stdcall';

{ 通过 tasklist 判断旧版进程是否存在（不杀 MoeDesktopPet.exe） }
function IsTaskRunning(const ExeName: String): Boolean;
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{cmd}'),
    '/c tasklist /FI "IMAGENAME eq ' + ExeName + '" /NH | find /I "' + ExeName + '" >nul 2>&1',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := ResultCode = 0;
end;

procedure KillOldProcesses();
var
  ResultCode: Integer;
begin
  { 仅终止旧名进程；绝不终止 MoeDesktopPet.exe }
  Exec(ExpandConstant('{cmd}'), '/c taskkill /F /T /IM "DesktopPetWeb.exe" >nul 2>&1',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec(ExpandConstant('{cmd}'), '/c taskkill /F /T /IM "DesktopPet.exe" >nul 2>&1',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

{ 旧快捷方式路径清单：桌面 / 开始菜单根 / 开始菜单旧组目录（仅旧名） }
function GetOldShortcutPath(Index: Integer): String;
begin
  case Index of
    0: Result := '{userdesktop}\DesktopPetWeb.lnk';
    1: Result := '{userdesktop}\DesktopPet.lnk';
    2: Result := '{commondesktop}\DesktopPetWeb.lnk';
    3: Result := '{commondesktop}\DesktopPet.lnk';
    4: Result := '{userprograms}\DesktopPetWeb.lnk';
    5: Result := '{userprograms}\DesktopPet.lnk';
    6: Result := '{commonprograms}\DesktopPetWeb.lnk';
    7: Result := '{commonprograms}\DesktopPet.lnk';
    8: Result := '{userprograms}\DesktopPetWeb\DesktopPetWeb.lnk';
    9: Result := '{userprograms}\DesktopPet\DesktopPet.lnk';
    10: Result := '{commonprograms}\DesktopPetWeb\DesktopPetWeb.lnk';
    11: Result := '{commonprograms}\DesktopPet\DesktopPet.lnk';
  else
    Result := '';
  end;
end;

{ 旧快捷方式（仅旧名）是否存在 }
function OldShortcutExists(): Boolean;
var
  i: Integer;
  P: String;
begin
  Result := False;
  for i := 0 to 11 do
  begin
    P := ExpandConstant(GetOldShortcutPath(i));
    if (P <> '') and FileExists(P) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

{ 枚举一个注册表根下的 Uninstall 子键，识别旧版显示名并收集卸载命令 }
procedure ScanUninstallRoot(RootKey: Integer);
var
  SubKeys: TArrayOfString;
  i: Integer;
  SubPath, DisplayName, Cmd: String;
begin
  if not RegGetSubkeyNames(RootKey,
      'Software\Microsoft\Windows\CurrentVersion\Uninstall', SubKeys) then Exit;
  for i := 0 to GetArrayLength(SubKeys) - 1 do
  begin
    SubPath := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + SubKeys[i];
    if RegQueryStringValue(RootKey, SubPath, 'DisplayName', DisplayName) then
    begin
      if IsOldDisplayName(DisplayName) then
      begin
        OldVersionFound := True;
        if RegQueryStringValue(RootKey, SubPath, 'QuietUninstallString', Cmd) and (Trim(Cmd) <> '') then
          AddOldUninstaller(BuildSilentCommand(Cmd))
        else if RegQueryStringValue(RootKey, SubPath, 'UninstallString', Cmd) and (Trim(Cmd) <> '') then
          AddOldUninstaller(BuildSilentCommand(Cmd))
        else
          Log('Legacy uninstall entry has no uninstall command: ' + SubPath);
      end;
    end;
  end;
end;

{ 已知旧壳 AppId GUID 加速探测；仍以 DisplayName 排除 MoeDesktopPet 自身 }
procedure ProbeOldGuid(RootKey: Integer; const GuidSubKey: String);
var
  SubPath, DisplayName, Cmd: String;
begin
  SubPath := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + GuidSubKey;
  if not RegKeyExists(RootKey, SubPath) then Exit;
  if not RegQueryStringValue(RootKey, SubPath, 'DisplayName', DisplayName) then Exit;
  if not IsOldDisplayName(DisplayName) then Exit;
  OldVersionFound := True;
  if RegQueryStringValue(RootKey, SubPath, 'QuietUninstallString', Cmd) and (Trim(Cmd) <> '') then
    AddOldUninstaller(BuildSilentCommand(Cmd))
  else if RegQueryStringValue(RootKey, SubPath, 'UninstallString', Cmd) and (Trim(Cmd) <> '') then
    AddOldUninstaller(BuildSilentCommand(Cmd));
end;

{ 安装开始前检测旧版：注册表卸载项 / 已知 GUID / 旧默认目录 / 旧注册表键 / 旧进程 / 旧快捷方式 }
procedure DetectOldVersions();
begin
  OldVersionFound := False;
  OldUninstallers.Clear;

  { 旧注册表键（仅检测，不强制删除；机器级键交给旧卸载程序处理） }
  if RegKeyExists(HKCU, 'Software\DesktopPetWeb') or RegKeyExists(HKCU, 'Software\DesktopPet')
     or RegKeyExists(HKLM32, 'Software\DesktopPetWeb') or RegKeyExists(HKLM32, 'Software\DesktopPet') then
    OldVersionFound := True;
  if IsWin64 and (RegKeyExists(HKLM64, 'Software\DesktopPetWeb')
     or RegKeyExists(HKLM64, 'Software\DesktopPet')) then
    OldVersionFound := True;

  { 主检测路径：Uninstall 项的 DisplayName }
  ScanUninstallRoot(HKCU);
  ScanUninstallRoot(HKLM32);
  if IsWin64 then
    ScanUninstallRoot(HKLM64);

  { 已知旧壳 AppId GUID（加速匹配） }
  ProbeOldGuid(HKCU, '{8E2A5C41-7B3D-4F9A-8C21-5D6E7F8091A2}_is1');
  ProbeOldGuid(HKCU, '{4C7D9E12-6A8B-4F30-9D51-2B7E8C0A6F13}_is1');
  ProbeOldGuid(HKLM32, '{8E2A5C41-7B3D-4F9A-8C21-5D6E7F8091A2}_is1');
  ProbeOldGuid(HKLM32, '{4C7D9E12-6A8B-4F30-9D51-2B7E8C0A6F13}_is1');
  if IsWin64 then
  begin
    ProbeOldGuid(HKLM64, '{8E2A5C41-7B3D-4F9A-8C21-5D6E7F8091A2}_is1');
    ProbeOldGuid(HKLM64, '{4C7D9E12-6A8B-4F30-9D51-2B7E8C0A6F13}_is1');
  end;

  { 旧默认目录 }
  if DirExists('D:\DesktopPetWeb') or DirExists('D:\DesktopPet') then
    OldVersionFound := True;

  { 旧进程：tasklist + 窗口探测（FindWindow） }
  if IsTaskRunning('DesktopPetWeb.exe') or IsTaskRunning('DesktopPet.exe') then
    OldVersionFound := True;
  if (FindWindowW('', 'DesktopPetWeb') <> 0) or (FindWindowW('', 'DesktopPet') <> 0) then
    OldVersionFound := True;

  { 旧快捷方式 }
  if OldShortcutExists() then
    OldVersionFound := True;

  if OldVersionFound then
    Log('Legacy DesktopPetWeb/DesktopPet detected. uninstallers=' + IntToStr(OldUninstallers.Count))
  else
    Log('No legacy DesktopPetWeb/DesktopPet detected.');
end;

{ 带重试删除目录（卸载程序刚退出时文件可能仍短暂被占用） }
function DeleteDirWithRetry(const Dir: String): Boolean;
var
  i: Integer;
begin
  Result := False;
  if not DirExists(Dir) then
  begin
    Result := True;
    Exit;
  end;
  for i := 0 to 7 do
  begin
    DelTree(Dir, True, True, True);
    if not DirExists(Dir) then
    begin
      Result := True;
      Exit;
    end;
    Sleep(500);
  end;
end;

{ 仅删除旧名快捷方式；不触碰 MoeDesktopPet.lnk }
procedure DeleteOldShortcuts();
var
  i: Integer;
  P: String;
begin
  for i := 0 to 11 do
  begin
    P := ExpandConstant(GetOldShortcutPath(i));
    if (P <> '') and FileExists(P) then
      if not DeleteFile(P) then
        Log('Failed to delete legacy shortcut: ' + P);
  end;
  { 仅删除旧的开始菜单空组目录；非空则 RemoveDir 会自动失败并保留 }
  RemoveDir(ExpandConstant('{userprograms}\DesktopPetWeb'));
  RemoveDir(ExpandConstant('{userprograms}\DesktopPet'));
  RemoveDir(ExpandConstant('{commonprograms}\DesktopPetWeb'));
  RemoveDir(ExpandConstant('{commonprograms}\DesktopPet'));
end;

{ 可读错误提示并中止安装（发生在复制新文件之前，绝不直接覆盖旧版） }
procedure FailOldRemoval(const Reason: String);
begin
  MsgBox('检测到旧版 DesktopPetWeb / DesktopPet，但无法自动卸载。' + #13#10#13#10 +
         Reason + #13#10#13#10 +
         '安装已中止。请先手动关闭并卸载旧版，然后再运行本安装程序。',
         mbError, MB_OK);
  Abort;
end;

{ 终止旧版进程并确认已退出；仍无法结束则中止安装 }
procedure StopOldProcessesOrFail();
var
  Attempts: Integer;
begin
  KillOldProcesses();
  Sleep(500);
  Attempts := 0;
  while (Attempts < 9) and (IsTaskRunning('DesktopPetWeb.exe') or IsTaskRunning('DesktopPet.exe')) do
  begin
    Inc(Attempts);
    KillOldProcesses();
    Sleep(500);
  end;
  if IsTaskRunning('DesktopPetWeb.exe') or IsTaskRunning('DesktopPet.exe') then
    FailOldRemoval('无法终止旧版进程（DesktopPetWeb.exe / DesktopPet.exe），请手动关闭后重试。');
end;

{ 静默卸载旧版并清理旧默认目录/进程/快捷方式；保留 %APPDATA% 旧用户数据 }
procedure RemoveOldVersions();
var
  i, ResultCode: Integer;
  ExeName, Params, AppDir, Dir: String;
  Ok: Boolean;
begin
  AppDir := ExpandConstant('{app}');
  Log('Removing legacy versions before install. Current app dir=' + AppDir);

  StopOldProcessesOrFail();

  for i := 0 to OldUninstallers.Count - 1 do
  begin
    SplitCommand(OldUninstallers[i], ExeName, Params);
    Log('Running legacy uninstaller: ' + ExeName + ' ' + Params);
    Ok := Exec(ExeName, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    if not Ok then
      FailOldRemoval('无法启动旧版卸载程序：' + ExeName);
    { 0=成功；3010/1641=需要重启；1605=产品已不存在，可视为已卸载 }
    if (ResultCode <> 0) and (ResultCode <> 3010) and (ResultCode <> 1641) and (ResultCode <> 1605) then
      FailOldRemoval('旧版卸载程序返回错误码 ' + IntToStr(ResultCode) + '：' + ExeName);
    Sleep(800);
  end;

  { 卸载程序可能留下仍在运行的旧进程 }
  StopOldProcessesOrFail();

  { 仅清理旧默认目录；若与当前安装目录相同则跳过，绝不删除当前 app 目录 }
  for i := 0 to 1 do
  begin
    if i = 0 then
      Dir := 'D:\DesktopPetWeb'
    else
      Dir := 'D:\DesktopPet';
    if DirExists(Dir) then
    begin
      if SamePath(Dir, AppDir) or IsSubPathOf(AppDir, Dir) then
        Log('Skip legacy directory equal to/enclosing current install dir: ' + Dir)
      else if not DeleteDirWithRetry(Dir) then
        FailOldRemoval('旧版目录无法删除（可能仍被占用）：' + Dir);
    end;
  end;

  { 只删旧名快捷方式；不删除 %APPDATA%\DesktopPetWeb 等旧用户数据目录 }
  DeleteOldShortcuts();
  Log('Legacy version removal finished.');
end;

{ ================= 既有向导逻辑 ================= }

{ 地址栏变更：若所选/输入的目录是“已存在目录”且末级名不是 MoeDesktopPet，则就地补 \MoeDesktopPet（可见） }
procedure DirChanged(Sender: TObject);
var
  s: string;
begin
  if InDirChange then Exit;
  s := WizardForm.DirEdit.Text;
  if (s <> '') and DirExists(s) and (CompareText(ExtractFileName(s), 'MoeDesktopPet') <> 0) then
  begin
    InDirChange := True;
    WizardForm.DirEdit.Text := AddBackslash(s) + 'MoeDesktopPet';
    InDirChange := False;
  end;
end;

procedure InitializeWizard();
begin
  if UsePrevDir and (PrevAppDir <> '') then
    WizardForm.DirEdit.Text := PrevAppDir
  else
    WizardForm.DirEdit.Text := 'D:\MoeDesktopPet';
  WizardForm.DirEdit.OnChange := @DirChanged;
end;

{ 结束正在运行的桌宠（静默卸载时直接杀；交互式卸载时先确认） }
procedure KillDesktopPet();
var
  ResultCode: Integer;
begin
  Exec('cmd.exe', '/c taskkill /f /im MoeDesktopPet.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(600);
end;

{ 卸载前：确保能完全删除（否则文件被占用会残留） }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    if UninstallSilent then
      KillDesktopPet()
    else if MsgBox('要彻底删除本应用，需先关闭正在运行的 MoeDesktopPet（它会占用文件）。' + #13#10 + '是否现在终止它并继续卸载？', mbConfirmation, MB_YESNO) = IDYES then
      KillDesktopPet();
  end;
end;

{ 复制新文件之前：若检测到旧版，先 taskkill 旧进程、静默卸载旧版并清理旧目录/快捷方式；
  卸载失败则弹可读提示并 Abort，绝不直接覆盖旧版文件。 }
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    if OldVersionFound then
      RemoveOldVersions();
  end;
end;

{ 旧版覆盖升级：初始化时检测旧版 DesktopPetWeb/DesktopPet，但不在此时卸载 }
function InitializeSetup(): Boolean;
begin
  OldUninstallers := TStringList.Create;
  OldVersionFound := False;
  UsePrevDir := False;
  PrevAppDir := '';
  DetectOldVersions();
  Result := True;
end;