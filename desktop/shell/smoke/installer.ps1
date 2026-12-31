# Runs the Windows installer with its window, the way a person does, and takes a picture of every
# page of it and of the uninstaller. For CI (job "windows" of .github/workflows/desktop.yml).
#
#   pwsh desktop/shell/smoke/installer.ps1 -Setup <setup.exe> -Out <folder for the pictures>
#
# It presses the real buttons (every one of them is a Windows control under its picture, see
# installer/ui.nsh) and knows a page by its title, read from installer/lang. It fails when a page
# does not come, when a picture is empty, or when what was ticked is not what is installed.
#
# It installs, uninstalls, writes to the user's PATH and removes %USERPROFILE%\.ghostdev: that is
# why it only runs on a CI machine.
param(
  [Parameter(Mandatory)] [string] $Setup,
  [Parameter(Mandatory)] [string] $Out
)
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'only on a CI machine: this removes the ghostdev of the user who runs it, data included' }

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Win {
  public delegate bool Each(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, Each f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint what);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll", EntryPoint = "SendMessageW")] public static extern IntPtr Send(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint what, int x, int y, int data, IntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out Rect r, int n);
  public static string Text(IntPtr h) { var s = new StringBuilder(2048); SendMessageW(h, 0x0D, (IntPtr)s.Capacity, s); return s.ToString(); }
  public static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassNameW(h, s, 256); return s.ToString(); }
  public static List<IntPtr> Top() { var l = new List<IntPtr>(); EnumWindows((h, x) => { if (IsWindowVisible(h)) l.Add(h); return true; }, IntPtr.Zero); return l; }
  public static List<IntPtr> Children(IntPtr p) { var l = new List<IntPtr>(); EnumChildWindows(p, (h, x) => { l.Add(h); return true; }, IntPtr.Zero); return l; }
}
'@

$problems = [System.Collections.Generic.List[string]]::new()
function Problem($text) { Write-Host "::error::$text"; $problems.Add($text) }

New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path
$Setup = (Resolve-Path $Setup).Path
$dir = Join-Path $env:LOCALAPPDATA 'ghostdev'
$state = Join-Path $env:USERPROFILE '.ghostdev'
$command = Join-Path $dir 'bin\win'
$uninstKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ghostdev'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

# ---- the texts of a language, as the installer has them ----------------------------------------
function Texts($file) {
  $t = @{}
  foreach ($line in Get-Content -Encoding utf8 (Join-Path $PSScriptRoot "../src-tauri/installer/lang/$file.nsh")) {
    if ($line -match '^LangString (\S+) \S+ "(.*)"$') { $t[$Matches[1]] = $Matches[2].Replace('${PRODUCTNAME}', 'ghostdev') }
  }
  $t
}

# ---- the wizard --------------------------------------------------------------------------------
# By what it has inside, not by process: the uninstaller goes on from a copy of itself.
function Wizard {
  foreach ($h in [Win]::Top()) {
    if ([Win]::Class($h) -eq '#32770' -and [Win]::GetDlgItem($h, 1037) -ne [IntPtr]::Zero -and [Win]::GetDlgItem($h, 1038) -ne [IntPtr]::Zero) { return $h }
  }
  [IntPtr]::Zero
}

# A question on top of the wizard ("your sessions are still running"): a picture, then OK.
function AnswerQuestion($wizard, $name) {
  foreach ($h in [Win]::Top()) {
    if ([Win]::Class($h) -eq '#32770' -and [Win]::GetWindow($h, 4) -eq $wizard) {
      $text = ([Win]::Children($h) | ForEach-Object { [Win]::Text($_) } | Where-Object { $_ }) -join ' | '
      Write-Host "question: $text"
      Picture $h "$name-question"
      $ok = [Win]::GetDlgItem($h, 1)
      if ($ok -eq [IntPtr]::Zero) { $ok = [Win]::GetDlgItem($h, 2) }
      [void][Win]::PostMessageW($ok, 0xF5, 0, 0)
      Start-Sleep -Milliseconds 500
    }
  }
}

function Page($title, $sub, $name, $seconds = 60) {
  $deadline = (Get-Date).AddSeconds($seconds)
  $seen = '(no window)'
  while ((Get-Date) -lt $deadline) {
    $w = Wizard
    if ($w -ne [IntPtr]::Zero) {
      $now = [Win]::Text([Win]::GetDlgItem($w, 1037)); $nowSub = [Win]::Text([Win]::GetDlgItem($w, 1038))
      $seen = "$now / $nowSub"
      if ($now -eq $title -and (-not $sub -or $nowSub -eq $sub)) { Start-Sleep -Milliseconds 350; return $w }
      AnswerQuestion $w $name
    }
    Start-Sleep -Milliseconds 60
  }
  Desktop "$name-MISSING"
  throw "the page '$title' ($name) did not come within $seconds s; on the screen: $seen"
}

function Press($window, $id) {
  $b = [Win]::GetDlgItem($window, $id)
  if (-not [Win]::IsWindowVisible($b) -or -not [Win]::IsWindowEnabled($b)) { throw "button $id cannot be pressed on '$([Win]::Text([Win]::GetDlgItem($window, 1037)))'" }
  [void][Win]::PostMessageW($b, 0xF5, 0, 0) # BM_CLICK
}

# A check box or radio button of the page, by its text; leaves it checked.
function Tick($window, $text) {
  $b = [Win]::Children($window) | Where-Object { [Win]::Class($_) -eq 'Button' -and [Win]::Text($_) -eq $text } | Select-Object -First 1
  if (-not $b) { throw "there is no '$text' on the page" }
  if ([Win]::Send($b, 0xF0, 0, 0) -ne 1) { [void][Win]::Send($b, 0xF5, 0, 0) }
  Start-Sleep -Milliseconds 200
  if ([Win]::Send($b, 0xF0, 0, 0) -ne 1) { Problem "'$text' did not get checked" }
}

# Two pages in a row have the same title: a page is also known by a control only it has.
function Control($window, $text, $seconds = 20) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while (-not ([Win]::Children($window) | Where-Object { [Win]::Class($_) -eq 'Button' -and [Win]::Text($_) -eq $text })) {
    if ((Get-Date) -gt $deadline) { Desktop 'control-MISSING'; throw "there is no '$text' on the page" }
    Start-Sleep -Milliseconds 100
  }
}

function Gone($what, $seconds = 30) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Wizard) -ne [IntPtr]::Zero) {
    if ((Get-Date) -gt $deadline) { Desktop 'still-open'; throw "$what did not close" }
    Start-Sleep -Milliseconds 100
  }
}

# ---- pictures ----------------------------------------------------------------------------------
$script:number = 0
function Save($x, $y, $w, $h, $name) {
  $script:number++
  $file = Join-Path $Out ('{0:d2}-{1}.png' -f $script:number, $name)
  $b = [System.Drawing.Bitmap]::new($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($b)
  $g.CopyFromScreen($x, $y, 0, 0, $b.Size)
  $g.Dispose()
  $b.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $colours = [System.Collections.Generic.HashSet[int]]::new()
  for ($i = 0; $i -lt $w; $i += 5) { for ($j = 0; $j -lt $h; $j += 5) { [void]$colours.Add($b.GetPixel($i, $j).ToArgb()) } }
  $b.Dispose()
  Write-Host "picture: $(Split-Path -Leaf $file) (${w}x$h, $($colours.Count) colours)"
  if ($colours.Count -lt 12) { Problem "$(Split-Path -Leaf $file) is empty" }
}

# The whole window with its frame, and what Windows draws around it.
function Picture($window, $name) {
  [void][Win]::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 0x13) # on top, where it is
  [void][Win]::SetForegroundWindow($window)
  [void][Win]::SetCursorPos(2, 2)
  Start-Sleep -Milliseconds 250
  $r = [Win+Rect]::new()
  if ([Win]::DwmGetWindowAttribute($window, 9, [ref]$r, 16) -ne 0) { [void][Win]::GetWindowRect($window, [ref]$r) }
  Save ($r.L - 8) ($r.T - 8) ($r.R - $r.L + 16) ($r.B - $r.T + 16) $name
}

function Desktop($name) {
  $s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  Save 0 0 $s.Width $s.Height $name
}
Add-Type -AssemblyName System.Windows.Forms

# ---- what is on the machine --------------------------------------------------------------------
function UserPath { (Get-Item 'HKCU:\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames') }
function InPath { (UserPath) -split ';' -contains $command }
function Autostart { (Get-ItemProperty $runKey -ErrorAction SilentlyContinue).ghostdev }
$desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'ghostdev.lnk'
$menuLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'ghostdev\ghostdev.lnk'

function CheckInstalled($path, $run) {
  foreach ($f in 'ghostdev.exe', 'ghostdev-host.exe', 'node.exe', 'uninstall.exe', 'server\index.js', 'web\index.html', 'bin\win\ghostdev.cmd') {
    if (-not (Test-Path (Join-Path $dir $f))) { Problem "$f is not installed" }
  }
  $e = Get-ItemProperty $uninstKey
  Write-Host "Installed apps: $($e.DisplayName) $($e.DisplayVersion), $($e.Publisher), $($e.EstimatedSize) KB, $($e.InstallDate)"
  foreach ($v in 'DisplayName', 'DisplayVersion', 'DisplayIcon', 'Publisher', 'EstimatedSize', 'UninstallString', 'QuietUninstallString', 'InstallDate') {
    if (-not $e.$v) { Problem "the entry in Installed apps has no $v" }
  }
  if (-not (Test-Path $desktopLink)) { Problem 'there is no shortcut on the desktop' }
  if (-not (Test-Path $menuLink)) { Problem 'there is no shortcut in the Start menu' }
  if ((InPath) -ne $path) { Problem "the command's folder in PATH: $(InPath), expected $path" }
  if ([bool](Autostart) -ne $run) { Problem "start with Windows: '$(Autostart)', expected $run" }
}

function CheckGone {
  $deadline = (Get-Date).AddSeconds(30)
  while ((Test-Path $dir) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
  if (Test-Path $dir) { Problem "left in ${dir}: $((Get-ChildItem -Recurse -File $dir | Select-Object -First 10 -ExpandProperty FullName) -join ', ')" }
  if (Test-Path $uninstKey) { Problem 'the entry in Installed apps is still there' }
  if (Test-Path $desktopLink) { Problem 'the shortcut on the desktop is still there' }
  if (Test-Path $menuLink) { Problem 'the shortcut in the Start menu is still there' }
  if (InPath) { Problem 'the folder of the command is still in PATH' }
  if (Autostart) { Problem 'it still starts with Windows' }
}

# The window of ghostdev itself.
function AppWindow {
  foreach ($h in [Win]::Top()) {
    $id = [uint32]0; [void][Win]::GetWindowThreadProcessId($h, [ref]$id)
    $r = [Win+Rect]::new(); [void][Win]::GetWindowRect($h, [ref]$r)
    if (($r.R - $r.L) -gt 200 -and (Get-Process -Id $id -ErrorAction SilentlyContinue).Path -eq "$dir\ghostdev.exe") { return $h }
  }
}
function WaitApp {
  $deadline = (Get-Date).AddSeconds(60)
  do { Start-Sleep -Milliseconds 50; $app = AppWindow } while (-not $app -and (Get-Date) -lt $deadline)
  $app
}
function StopApp {
  for ($i = 0; $i -lt 20; $i++) {
    $mine = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase) })
    if (-not $mine.Count) { return }
    $mine | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
  }
}

# ---- the walk ----------------------------------------------------------------------------------
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
if ($screen.Width -lt 1600) {
  # A runner starts at 1024x768, too small for the pages at 200 %.
  try { Set-DisplayResolution -Width 1920 -Height 1080 -Force } catch { Write-Host "the resolution stays: $_" }
  Start-Sleep -Seconds 2
}
Write-Host "display: $([System.Windows.Forms.Screen]::PrimaryScreen.Bounds), $([Win]::GetDpiForSystem()) dpi"
$version = [regex]::Match((Get-Item $Setup).VersionInfo.ProductVersion, '^\S+').Value
$before = UserPath

try {
  foreach ($lang in @(
      @{ tag = 'en'; id = 1033; file = 'English'; data = $false },
      @{ tag = 'es'; id = 3082; file = 'SpanishInternational'; data = $true })) {
    $t = Texts $lang.file; $n = $lang.tag; $arg = "/LANG=$($lang.id)"
    Write-Host "==== $($lang.file)"

    # A first installation
    Start-Process $Setup -ArgumentList $arg
    $w = Page $t.gd_welcomeTitle $t.gd_welcomeLine "$n-welcome"
    Picture $w "$n-welcome"
    Press $w 1
    $w = Page $t.gd_optTitle $t.gd_optSub "$n-options"
    Picture $w "$n-options"
    Tick $w $t.gd_path
    Tick $w $t.gd_run
    Picture $w "$n-options-ticked"
    Press $w 1
    $w = Page $t.gd_progTitle $t.gd_progSub "$n-progress"
    Picture $w "$n-progress"
    $log = $lang.tag -eq 'es'
    if ($log) {
      $details = [Win]::Children($w) | Where-Object { [Win]::Class($_) -eq 'Button' -and [Win]::Text($_) -eq $t.gd_details -and [Win]::IsWindowVisible($_) } | Select-Object -First 1
      # On a fast machine it may be over by now, and then there is nothing to open
      if ($details) {
        [void][Win]::PostMessageW($details, 0xF5, 0, 0)
        $deadline = (Get-Date).AddMinutes(5)
        do { Start-Sleep -Milliseconds 200; $sub = [Win]::Text([Win]::GetDlgItem($w, 1038)) } while ($sub -eq $t.gd_progSub -and (Get-Date) -lt $deadline)
        Start-Sleep -Milliseconds 500
        if ($sub -eq $t.gd_progDone) { Picture $w "$n-progress-details"; Press $w 1 }
      } else { Write-Host 'note: the copying was over before the details could be opened' }
    }
    $w = Page $t.gd_doneTitle $t.gd_doneSub "$n-finish" 300
    Picture $w "$n-finish"
    Press $w 3 # Close, without opening it
    Gone 'the installer'
    CheckInstalled $true $true
    if (Get-Process ghostdev -ErrorAction SilentlyContinue) { Problem 'Close opened ghostdev' }

    # The command, from a terminal that knows nothing of ghostdev or Node
    $out1 = & "$env:SystemRoot\System32\cmd.exe" /d /c "set PATH=$command;$env:SystemRoot\System32&& ghostdev --help" 2>&1 | Out-String
    if ($out1 -notmatch 'ghostdev') { Problem "the ghostdev command says: $out1" }

    # An older version is there: one button, and ghostdev is open again with everything as it was
    Set-ItemProperty $uninstKey DisplayVersion '0.0.1'
    Start-Process $Setup -ArgumentList $arg
    $w = Page $t.gd_updateTitle $t.gd_updateSub.Replace('$GdVersionBefore', '0.0.1').Replace('${VERSION}', $version) "$n-update"
    Picture $w "$n-update"
    Press $w 1
    if (WaitApp) { Picture (AppWindow) "$n-update-app" } else { Desktop "$n-update-app-MISSING"; Problem 'the update did not open ghostdev' }
    Gone 'the update'
    CheckInstalled $true $true
    $now = (Get-ItemProperty $uninstKey).DisplayVersion
    if ($now -ne $version) { Problem "after the update Windows lists version $now, not $version" }
    StopApp

    # A preview from before the versions came from the tags: 0.1.0, which has to count as older
    Set-ItemProperty $uninstKey DisplayVersion '0.1.0'
    Remove-ItemProperty $uninstKey VersionFromTag
    Start-Process $Setup -ArgumentList $arg
    $w = Page $t.gd_updateTitle $null "$n-update-legacy"
    Press $w 2
    Gone 'the installer after Cancel'
    Set-ItemProperty $uninstKey VersionFromTag '1'

    # "More options" of an older version, a newer one, and this one
    foreach ($case in @(
        @{ v = '0.0.1'; title = $t.gd_updateTitle; name = 'update-more' },
        @{ v = '99.0.0'; title = $t.gd_newerTitle; name = 'newer' },
        @{ v = $version; title = $t.gd_sameTitle; name = 'same' })) {
      Set-ItemProperty $uninstKey DisplayVersion $case.v
      Start-Process $Setup -ArgumentList $arg
      if ($case.name -eq 'update-more') {
        $w = Page $t.gd_updateTitle $null "$n-update-more"
        Press $w 3
        Control $w $t.gd_clean
        Start-Sleep -Milliseconds 350
      } else {
        $w = Page $t.gd_welcomeTitle $null "$n-$($case.name)"
        Press $w 1
        $w = Page $case.title $null "$n-$($case.name)"
      }
      Picture $w "$n-$($case.name)"
      if ($case.name -eq 'update-more') {
        # All the way: the choices of before are ticked, and the files are written again
        Press $w 1
        $w = Page $t.gd_optTitle $null "$n-update-options"
        Picture $w "$n-update-options"
        Press $w 1
        $w = Page $t.gd_doneTitle $t.gd_doneSub "$n-update-finish" 300
        Press $w 3
        Gone 'the update'
        CheckInstalled $true $true
      } else {
        Press $w 2
        Gone 'the installer after Cancel'
      }
    }
    Set-ItemProperty $uninstKey DisplayVersion $version

    # What a user would have: data, code in a worktree, and a link to a folder that is not ours
    $outside = Join-Path $env:RUNNER_TEMP "outside-$n"
    New-Item -ItemType Directory -Force "$state\logs", "$state\worktrees\task", $outside | Out-Null
    Set-Content "$state\logs\server.log" 'x'; Set-Content "$state\worktrees\task\code.txt" 'x'; Set-Content "$outside\mine.txt" 'x'
    Set-ItemProperty "$state\logs\server.log" IsReadOnly $true
    New-Item -ItemType Junction -Path "$state\logs\link" -Target $outside | Out-Null

    Start-Process (Join-Path $dir 'uninstall.exe') # in the language it was installed in
    $w = Page $t.gd_unTitle $t.gd_unSub "$n-uninstall"
    Picture $w "$n-uninstall"
    if ($lang.data) { Tick $w $t.gd_unData; Picture $w "$n-uninstall-data" }
    Press $w 1
    $end = if ($lang.data) { $t.gd_unDoneWorktrees } else { $t.gd_unDoneKept }
    $w = Page $t.gd_unDoneTitle $end.Replace('\\', '\') "$n-uninstall-finish" 120
    Picture $w "$n-uninstall-finish"
    Press $w 1
    Gone 'the uninstaller'
    CheckGone
    if (-not (Test-Path "$outside\mine.txt")) { Problem 'the uninstaller followed a link and removed what was behind it' }
    if (-not (Test-Path "$state\worktrees\task\code.txt")) { Problem 'the uninstaller removed code from a worktree' }
    if ((Test-Path "$state\logs") -eq $lang.data) { Problem "data asked to be removed: $($lang.data); logs still there: $(Test-Path "$state\logs")" }
    if (Test-Path "$state\logs\link") { [IO.Directory]::Delete("$state\logs\link") }
    Remove-Item -Recurse -Force $state, $outside -ErrorAction SilentlyContinue
  }
  if ((UserPath).TrimEnd(';') -ne $before.TrimEnd(';')) { Problem "PATH is not what it was before: '$(UserPath)', before '$before'" }

  # The other two languages, and the two on displays of 150 % and 200 %: the pages before
  # anything is installed. /DPI draws them as on such a display; the runner has none.
  $large = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width -ge 1600
  foreach ($look in @(
      @{ tag = 'pt'; id = 1046; file = 'PortugueseBR'; dpi = 96 }, @{ tag = 'fr'; id = 1036; file = 'French'; dpi = 96 },
      @{ tag = 'en-150'; id = 1033; file = 'English'; dpi = 144 }, @{ tag = 'es-200'; id = 3082; file = 'SpanishInternational'; dpi = 192 })) {
    if ($look.dpi -gt 96 -and -not $large) { Write-Host "note: no picture at $($look.dpi) dpi, the display is too small"; continue }
    $t = Texts $look.file
    Start-Process $Setup -ArgumentList "/LANG=$($look.id)", "/DPI=$($look.dpi)"
    $w = Page $t.gd_welcomeTitle $null "$($look.tag)-welcome"
    Picture $w "$($look.tag)-welcome"
    Press $w 1
    $w = Page $t.gd_optTitle $null "$($look.tag)-options"
    Picture $w "$($look.tag)-options"
    Press $w 2
    Gone 'the installer after Cancel'
  }

  # Last: the button that opens ghostdev, and what a new user sees then.
  $t = Texts 'English'
  Start-Process $Setup -ArgumentList '/LANG=1033'
  $w = Page $t.gd_welcomeTitle $null 'open'; Press $w 1
  $w = Page $t.gd_optTitle $null 'open'; Press $w 1
  $w = Page $t.gd_doneTitle $t.gd_doneSub 'open' 300; Press $w 1
  $app = WaitApp
  if (-not $app) { Desktop 'app-MISSING'; Problem 'ghostdev opened no window' }
  else {
    Picture $app 'app-starting'
    $deadline = (Get-Date).AddSeconds(90)
    while (-not (Test-Path "$state\logs\server.log") -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    Start-Sleep -Seconds 12
    $app = AppWindow
    if ($app) {
      Picture $app 'app-first-run'
      # The end of the page: Git, and the shells with their versions (PowerShell 7 among them).
      $r = [Win+Rect]::new(); [void][Win]::GetWindowRect($app, [ref]$r)
      [void][Win]::SetCursorPos([int](($r.L + $r.R) / 2), [int](($r.T + $r.B) / 2))
      1..30 | ForEach-Object { [Win]::mouse_event(0x0800, 0, 0, -120, [IntPtr]::Zero); Start-Sleep -Milliseconds 40 }
      Start-Sleep -Seconds 1
      Picture $app 'app-first-run-shell'
    } else { Problem 'the window of ghostdev went away' }
    foreach ($f in 'host.log', 'server.log') {
      if (Test-Path "$state\logs\$f") { Write-Host "---- $f"; Get-Content "$state\logs\$f" -Tail 30 | Write-Host } else { Problem "there is no $f" }
    }
  }
  # Removing it while it runs: the installer stops it
  Start-Process (Join-Path $dir 'uninstall.exe')
  $w = Page $t.gd_unTitle $null 'running-uninstall'
  Tick $w $t.gd_unData
  Press $w 1
  $w = Page $t.gd_unDoneTitle $null 'running-uninstall' 120
  Press $w 1
  Gone 'the uninstaller'
  CheckGone
} catch {
  Problem "$_"
  Write-Host $_.ScriptStackTrace
}

Write-Host "$script:number pictures in $Out"
if ($problems.Count) { Write-Host '---- problems'; $problems | ForEach-Object { Write-Host "- $_" }; exit 1 }
Write-Host 'ok: every page came, and what was chosen is what was installed'
