# Makes room for a newer ghostdev without ending the sessions of the one that is installed. Run
# by hooks.nsh before any file is copied; the folder is in GHOSTDEV_INSTDIR and ends in "\".
#
# Windows does not let a program that runs be written over, but it lets its file be renamed. So
# the session host and the Node that sessions use are moved aside and go on as they are, and the
# new files take their names; the new ghostdev finds the host and goes on with its sessions. What
# was moved aside is deleted when nothing runs from it any more: here, by ghostdev when it starts
# (desktop/shell/supervisor/src/update.rs) and by the uninstaller.
#
# Exit code 0: the way is free. Anything else: hooks.nsh stops everything, after asking.
$dir = $env:GHOSTDEV_INSTDIR
if (-not $dir -or -not $dir.EndsWith('\')) { exit 2 }

function Ours($path) { $path -and $path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) }
# Asked for with @( ): Windows PowerShell gives a single object no Count.
function Mine($name) { Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { Ours $_.Path } }
# The Node that serves the window, and no other: agents may be running on the same program.
function Servers {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { (Ours $_.ExecutablePath) -and $_.CommandLine -match 'server[\\/]index\.js' }
}

Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^(ghostdev-host|node)\.replaced-\d+\.exe$' } |
  Remove-Item -Force -ErrorAction SilentlyContinue

# The window goes. Its server ends by itself when the window is gone, and saves what it has to.
Mine 'ghostdev' | Stop-Process -Force -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 24 -and (@(Servers).Count -or @(Mine 'ghostdev').Count); $i++) { Start-Sleep -Milliseconds 250 }
Servers | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 20 -and @(Servers).Count; $i++) { Start-Sleep -Milliseconds 100 }
if (@(Mine 'ghostdev').Count) { exit 3 }

$stamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
foreach ($name in 'ghostdev-host', 'node') {
  $file = "$dir$name.exe"
  if (-not @(Mine $name).Count -or -not [IO.File]::Exists($file)) { continue }
  try { [IO.File]::Move($file, "$dir$name.replaced-$stamp.exe") } catch { exit 4 }
}
exit 0
