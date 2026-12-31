@echo off
rem Windows launcher of bin\ghostdev for cmd.exe and PowerShell. GHOSTDEV_NODE is the runtime the
rem server itself runs on (set in every session); without it, the one
rem that the desktop app ships beside this folder, and then node from PATH.
setlocal
set "GD_NODE=%GHOSTDEV_NODE%"
if not defined GD_NODE if exist "%~dp0..\..\node.exe" set "GD_NODE=%~dp0..\..\node.exe"
if not defined GD_NODE set "GD_NODE=node"
"%GD_NODE%" "%~dp0..\ghostdev" %*
