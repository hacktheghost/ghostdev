@echo off
rem Windows launcher of bin\ghostdev-statusline for cmd.exe and PowerShell. GHOSTDEV_NODE is the runtime the
rem server itself runs on (set in every session); without it, node from PATH.
setlocal
set "GD_NODE=%GHOSTDEV_NODE%"
if not defined GD_NODE set "GD_NODE=node"
"%GD_NODE%" "%~dp0..\ghostdev-statusline" %*
