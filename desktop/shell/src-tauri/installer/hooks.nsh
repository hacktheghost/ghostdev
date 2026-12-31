; What the ghostdev installer adds to Tauri's NSIS template.
;
; The session host (ghostdev-host.exe) and the bundled Node go on running after the window is
; closed: that is what keeps the sessions alive. Windows does not let a running program be
; written over, so an update over them failed with "Error opening file for writing". Before any
; file is copied, and before any is removed, everything that runs from the install folder is
; stopped, after asking when sessions would end with it.
;
; The folder goes to PowerShell in an environment variable, never inside the command: a path
; may hold a quote. Only programs whose file is in that folder are touched, so another node.exe
; of the user is left alone.

!macro GHOSTDEV_PS COMMAND
  ; The installer is a 32-bit program, and a 32-bit PowerShell cannot read where a 64-bit
  ; program runs from: Sysnative is the way to the 64-bit one.
  StrCpy $3 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$3" +2 0
    StrCpy $3 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  nsExec::ExecToStack `"$3" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${COMMAND}"`
!macroend

!macro GHOSTDEV_STOP_RUNNING
  System::Call 'kernel32::SetEnvironmentVariable(t "GHOSTDEV_INSTDIR", t "$INSTDIR\")'

  ; How many session hosts run from here.
  !insertmacro GHOSTDEV_PS "@(Get-Process ghostdev-host -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$env:GHOSTDEV_INSTDIR, [StringComparison]::OrdinalIgnoreCase) }).Count"
  Pop $0 ; exit code
  Pop $1 ; what it wrote
  ${If} $0 == 0
    IntOp $1 $1 + 0
    ${If} $1 > 0
      StrCpy $2 "ghostdev is still running your sessions in the background.$\n$\nThey are closed to go on. Afterwards ghostdev lists them, and you can start them again from there."
      ${If} $LANGUAGE == 1034
      ${OrIf} $LANGUAGE == 3082
        StrCpy $2 "ghostdev sigue ejecutando tus sesiones en segundo plano.$\n$\nPara continuar hay que cerrarlas. Después ghostdev las muestra en una lista y puedes volver a iniciarlas desde ahí."
      ${ElseIf} $LANGUAGE == 1046
      ${OrIf} $LANGUAGE == 2070
        StrCpy $2 "O ghostdev ainda está executando suas sessões em segundo plano.$\n$\nPara continuar é preciso fechá-las. Depois o ghostdev as mostra em uma lista e você pode iniciá-las de novo."
      ${ElseIf} $LANGUAGE == 1036
        StrCpy $2 "ghostdev exécute encore vos sessions en arrière-plan.$\n$\nPour continuer, il faut les fermer. Ensuite ghostdev les affiche dans une liste et vous pouvez les relancer."
      ${EndIf}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$2" /SD IDOK IDOK ghostdev_stop
      Abort
      ghostdev_stop:
    ${EndIf}
  ${EndIf}

  ; Stop them, and wait until Windows has let go of their files (10 seconds at most).
  !insertmacro GHOSTDEV_PS "$$d = $$env:GHOSTDEV_INSTDIR; $$mine = { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $$_.Id -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) }) }; & $$mine | Stop-Process -Force -ErrorAction SilentlyContinue; for ($$i = 0; $$i -lt 50 -and (& $$mine).Count; $$i++) { Start-Sleep -Milliseconds 200 }; exit (& $$mine).Count"
  Pop $0
  Pop $1
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro GHOSTDEV_STOP_RUNNING
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GHOSTDEV_STOP_RUNNING
!macroend
