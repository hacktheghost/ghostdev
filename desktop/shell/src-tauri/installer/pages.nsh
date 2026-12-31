; The pages of the ghostdev installer and uninstaller, and what their choices do. Drawn with
; ui.nsh; the texts are in lang/. The logic for a version that is already installed is Tauri's
; own (pages\reinstall.nsh): only its page is replaced.

Var GdFinished       ; 1 on the last page: closing the window is not an abort any more
Var GdStart          ; 1 when the last page is left with "Open ghostdev"
Var GdShown          ; 1 when the options were shown, and so are the user's
Var GdHadDesktop     ; what the options start with
Var GdHadRun
Var GdHadPath
Var GdWantDesktop
Var GdWantRun
Var GdWantPath
Var GdWantStart
Var GdFolderLabel
Var GdSpaceLabel
Var GdNeeds          ; megabytes, both of them, for the texts
Var GdFree
Var GdVersionBefore  ; for the texts; empty when nothing is installed
Var GdOneClick       ; 1 when the first page was left with "Update": no other page is shown
Var GdDrive
Var GdDataKept      ; 1 when the worktrees stay, 2 when something could not be removed

!define GD_RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define GD_PATHDIR "$INSTDIR\bin\win"

; ---- the user's PATH --------------------------------------------------------------------------
; Done with the registry functions on a buffer of the right size: a string of NSIS ends after
; 1024 characters, and a PATH read into one and written back would lose its end.
;
; folder, "add" | "remove" | "has" -> 1 when the folder was there
!macro GD_PATH_FUNCTION UN
Function ${UN}GdPath
  System::Store S
  Pop $1 ; what to do
  Pop $0 ; folder
  StrCpy $R9 0
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "Environment", i 0, i 0x2001F, *p .r2)i.r3'
  ${If} $3 = 0
    System::Call 'advapi32::RegQueryValueExW(p r2, w "Path", p 0, *i .r4, p 0, *i 0 r5)i.r6'
    ${If} $6 = 2 ; no PATH of the user's own yet
      StrCpy $4 2 ; REG_EXPAND_SZ
      StrCpy $5 0
      StrCpy $6 0
    ${EndIf}
    ; Something other than text there is not ours to touch
    ${If} $6 = 0
    ${AndIf} $4 >= 1
    ${AndIf} $4 <= 2
      StrLen $7 $0
      IntOp $8 $7 * 2
      IntOp $8 $8 + $5
      IntOp $8 $8 + 16
      System::Alloc $8 ; zeroed
      Pop $R0
      ${If} $5 > 0
        System::Call 'advapi32::RegQueryValueExW(p r2, w "Path", p 0, p 0, p R0, *i r5 r5)i.r6'
      ${EndIf}
      ${If} $6 = 0
        ; The folder as a whole entry: ";" or an end on both sides
        StrCpy $R1 $R0
        StrCpy $R2 0
        ${Do}
          System::Call 'shlwapi::StrStrIW(p R1, w r0)p.R2'
          ${IfThen} $R2 P= 0 ${|} ${ExitDo} ${|}
          IntOp $R3 $7 * 2
          IntPtrOp $R3 $R2 + $R3 ; just behind it
          System::Call '*$R3(&i2 .R4)'
          StrCpy $R5 59 ; ";"
          ${If} $R2 P<> $R0
            IntPtrOp $R6 $R2 - 2
            System::Call '*$R6(&i2 .R5)'
          ${EndIf}
          ${If} $R5 = 59
            ${If} $R4 = 59
            ${OrIf} $R4 = 0
              StrCpy $R9 1
              ${ExitDo}
            ${EndIf}
          ${EndIf}
          StrCpy $R1 $R3
        ${Loop}
        StrCpy $R8 0 ; changed
        ${If} $1 == add
        ${AndIf} $R9 = 0
          System::Call 'kernel32::lstrlenW(p R0)i.R7'
          ${If} $R7 > 0
            IntOp $R6 $R7 - 1
            IntOp $R6 $R6 * 2
            IntPtrOp $R6 $R0 + $R6
            System::Call '*$R6(&i2 .R5)'
            ${If} $R5 <> 59
              System::Call 'kernel32::lstrcatW(p R0, w ";")'
            ${EndIf}
          ${EndIf}
          System::Call 'kernel32::lstrcatW(p R0, w r0)'
          StrCpy $R8 1
        ${ElseIf} $1 == remove
        ${AndIf} $R9 = 1
          ${If} $R4 = 59
            IntPtrOp $R3 $R3 + 2 ; its ";" goes with it
          ${ElseIf} $R2 P<> $R0
            IntPtrOp $R2 $R2 - 2 ; the last entry: the ";" before it
          ${EndIf}
          System::Call 'kernel32::lstrlenW(p R3)i.R7'
          IntOp $R7 $R7 + 1
          IntOp $R7 $R7 * 2
          System::Call 'kernel32::RtlMoveMemory(p R2, p R3, i R7)'
          StrCpy $R8 1
        ${EndIf}
        ${If} $R8 = 1
          System::Call 'kernel32::lstrlenW(p R0)i.R7'
          IntOp $R7 $R7 + 1
          IntOp $R7 $R7 * 2
          System::Call 'advapi32::RegSetValueExW(p r2, w "Path", i 0, i r4, p R0, i R7)'
          ; Programs started from now on see it
          SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=2000
        ${EndIf}
      ${EndIf}
      System::Free $R0
    ${EndIf}
    System::Call 'advapi32::RegCloseKey(p r2)'
  ${EndIf}
  Push $R9
  System::Store L
FunctionEnd
!macroend

; /LANG=3082 and /DPI=144, for whoever wants another language than Windows' and for the pictures
; CI takes. An unknown language is English, as NSIS does with Windows' own.
!macro GD_SWITCHES
  ${GetOptions} $InstallerArgs "/LANG=" $0
  ${IfNot} ${Errors}
    StrCpy $LANGUAGE $0
  ${EndIf}
  ${GetOptions} $InstallerArgs "/DPI=" $GdForcedDpi
  ${If} ${Errors}
    StrCpy $GdForcedDpi 0
  ${EndIf}
  ClearErrors
!macroend

!macro GD_INSTFILES_LEAVE UN
  IfAbort gd_failed
  System::Call 'user32::IsWindowVisible(p $mui.InstFilesPage.Log)i.r0'
  ${If} $0 <> 0 ; the details are open: whoever opened them wants to read them
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    SetAutoClose false
    ${GdButtons} "${UN}" "$(gd_next)" "" ""
    Call ${UN}GdTick
  ${EndIf}
  Return
  gd_failed:
  Call ${UN}GdStopped
  ${GdButtons} "${UN}" "" "$(gd_close)" ""
  Call ${UN}GdTick
!macroend

!macro GD_PAGES

!insertmacro GD_PATH_FUNCTION ""
!insertmacro GD_PATH_FUNCTION "un."

; ---- installer --------------------------------------------------------------------------------

; Before the previous version is removed: what it had is what is offered.
Function GdReadChoices
  StrCpy $GdWantStart 1
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $0 == ""
    StrCpy $GdHadDesktop 1
  ${ElseIf} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    StrCpy $GdHadDesktop 1
  ${Else}
    StrCpy $GdHadDesktop 0
  ${EndIf}
  ReadRegStr $0 HKCU "${GD_RUNKEY}" "${PRODUCTNAME}"
  StrCpy $GdHadRun 0
  ${IfThen} $0 != "" ${|} StrCpy $GdHadRun 1 ${|}
  Push "${GD_PATHDIR}"
  Push has
  Call GdPath
  Pop $GdHadPath
  StrCpy $GdWantDesktop $GdHadDesktop
  StrCpy $GdWantRun $GdHadRun
  StrCpy $GdWantPath $GdHadPath
  ClearErrors
FunctionEnd

; What is installed and how it compares: $VersionCompareResult is 1 when it is older than this,
; 0 when it is the same and -1 when it is newer.
Function GdCompare
  StrCpy $GdVersionBefore ""
  StrCpy $VersionCompareResult 1
  Call FindWixInstall
  StrCpy $WixUninstallKey "$WixSearchResult"
  ${If} $WixUninstallKey != ""
    ReadRegStr $ExistingVersion HKLM "$WixUninstallKey" "DisplayVersion"
  ${Else}
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
    ${IfThen} $0 == "" ${|} Return ${|}
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ; Every preview before the builds took their version from the tag called itself 0.1.0, which
    ; is newer than 0.1.0-preview.29. The later ones leave a value beside it.
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "VersionFromTag"
    ${If} $ExistingVersion == "0.1.0"
    ${AndIf} $0 == ""
      StrCpy $ExistingVersion "0.1.0-preview"
    ${EndIf}
  ${EndIf}
  StrCpy $GdVersionBefore $ExistingVersion
  ${IfThen} $GdVersionBefore == "" ${|} StrCpy $GdVersionBefore "?" ${|}
  nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
  Pop $VersionCompareResult
  ; What cannot be compared is treated as older: updating over it is what the user came for
  ${If} $VersionCompareResult <> 0
  ${AndIf} $VersionCompareResult <> -1
    StrCpy $VersionCompareResult 1
  ${EndIf}
  ClearErrors
FunctionEnd

; Without a window nobody can be asked, so an older version goes over a newer one only when the
; caller says /DOWNGRADE. Exit code 3.
Function GdRefuseDowngrade
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    Return
  ${EndIf}
  Call GdCompare
  ${If} $VersionCompareResult = -1
    ClearErrors
    ${GetOptions} $InstallerArgs "/DOWNGRADE" $0
    ${If} ${Errors}
      !insertmacro WriteErrorToConsole "$(silentDowngrades)"
      MessageBox MB_OK|MB_ICONSTOP "$(silentDowngrades)" /SD IDOK
      SetErrorLevel 3
      Quit
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

; Never shown. NSIS takes no Back on its first page, and the welcome may have one (GdWelcomeMore).
Function GdFirst
  Abort
FunctionEnd

; An older version is installed: one button brings it up to date, as it was set up.
Function GdWelcomeUpdate
  StrCpy $GdOneClick 1
  ${GdTitle} "$(gd_updateTitle)" "$(gd_updateSub)"
  ${GdButtons} "" "$(gd_update)" "$(gd_cancel)" "$(gd_more)"
  ${GdBegin} ""
  GetFunctionAddress $0 GdWelcomeMore
  nsDialogs::OnBack $0
  StrCpy $GdY 0
  ${GdPara} "" 0 "$(gd_updateBody)" $GdFontText ${GD_FG} 14
  ${GdPara} "" 0 "$(gd_updateSessions)" $GdFontText ${GD_FG} 20
  !if "${UNINSTALLERSIGNCOMMAND}" == ""
    ${GdPara} "" 0 "$(gd_unsigned)" $GdFontSmall ${GD_DIM} 0
  !endif
  ${GdShow} ""
FunctionEnd

; "More options" goes on to the pages the button skips.
Function GdWelcomeMore
  Pop $0
  StrCpy $GdOneClick 0
  System::Call 'user32::PostMessageW(p $HWNDPARENT, i 0x408, p 1, p 0)'
  Abort
FunctionEnd

Function GdWelcome
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  Call GdCompare
  ${If} $GdVersionBefore != ""
  ${AndIf} $VersionCompareResult = 1
  ${AndIf} $WixUninstallKey == ""
    Call GdWelcomeUpdate
    Return
  ${EndIf}
  ${GdTitle} "$(gd_welcomeTitle)" "$(gd_welcomeLine)"
  ${GdButtons} "" "$(gd_next)" "$(gd_cancel)" ""
  ${GdBegin} ""
  StrCpy $GdY 0
  ${GdPara} "" 0 "$(gd_welcomeBody)" $GdFontText ${GD_FG} 14
  ${GdPara} "" 0 "$(gd_welcomeWho)" $GdFontText ${GD_FG} 20
  !if "${UNINSTALLERSIGNCOMMAND}" == "" ; nothing is signed in this build
    ${GdPara} "" 0 "$(gd_unsigned)" $GdFontSmall ${GD_DIM} 0
  !endif
  ${GdLabel} $GdLabel 0 218 ${GD_CW} 20 "$(gd_version)" $GdFontSmall ${GD_DIM}
  ${GdShow} ""
FunctionEnd

!if "${LICENSE}" != ""
; The licence is NSIS's own page, whose text is black on white: paper on our dark window.
Function GdLicenseShow
  ${GdButtons} "" "$(gd_agree)" "$(gd_cancel)" "$(gd_back)"
  SetCtlColors $mui.LicensePage "${GD_FG}" "${GD_BG}"
  ${GdMove} $mui.LicensePage ${GD_X} ${GD_Y} ${GD_CW} ${GD_CH}
  ShowWindow $mui.LicensePage.TopText ${SW_HIDE}
  ShowWindow $mui.LicensePage.Text ${SW_HIDE}
  ${GdMove} $mui.LicensePage.LicenseText 0 0 ${GD_CW} ${GD_CH}
  Call GdTick
FunctionEnd
!endif

; Another version, or this one, is there already. Leaving the page is Tauri's PageLeaveReinstall,
; which reads $ReinstallFirstOption: "install again" for the same version, "remove first" for
; another one.
Function GdExisting
  ${If} $PassiveMode = 1
    Call PageReinstall
    Abort
  ${EndIf}
  ${IfThen} $GdOneClick = 1 ${|} Abort ${|}
  Call GdCompare
  ${IfThen} $GdVersionBefore == "" ${|} Abort ${|}

  ${If} $VersionCompareResult = 0
    ${GdTitle} "$(gd_sameTitle)" "$(gd_sameSub)"
  ${ElseIf} $VersionCompareResult = 1
    ${GdTitle} "$(gd_updateTitle)" "$(gd_updateSub)"
  ${Else}
    ${GdTitle} "$(gd_newerTitle)" "$(gd_newerSub)"
  ${EndIf}
  ${GdButtons} "" "$(gd_next)" "$(gd_cancel)" "$(gd_back)"
  ${GdBegin} ""
  StrCpy $1 1 ; the first row is the one chosen, unless the user came back
  StrCpy $2 0
  ${If} $ReinstallPageCheck = 2
    StrCpy $1 0
    StrCpy $2 1
  ${EndIf}
  ${If} $VersionCompareResult = 0
    ${GdRow} "" 4 radio ${WS_GROUP}|${BS_AUTORADIOBUTTON} 0 56 "$(gd_again)" "$(gd_againSub)" $1
    ${GdRow} "" 5 radio ${BS_AUTORADIOBUTTON} 62 56 "$(gd_remove)" "$(gd_removeSub)" $2
    StrCpy $ReinstallFirstOption $GdCtl4
  ${ElseIf} $VersionCompareResult = 1
    ${GdRow} "" 4 radio ${WS_GROUP}|${BS_AUTORADIOBUTTON} 0 56 "$(gd_update)" "$(gd_updateKeeps)" $1
    ${GdRow} "" 5 radio ${BS_AUTORADIOBUTTON} 62 56 "$(gd_clean)" "$(gd_cleanSub)" $2
    StrCpy $ReinstallFirstOption $GdCtl5
  ${Else}
    ${GdRow} "" 4 radio ${WS_GROUP}|${BS_AUTORADIOBUTTON} 0 56 "$(gd_clean)" "$(gd_cleanSub)" $1
    !if "${ALLOWDOWNGRADES}" == "true"
      ${GdRow} "" 5 radio ${BS_AUTORADIOBUTTON} 62 56 "$(gd_over)" "$(gd_overSub)" $2
    !endif
    StrCpy $ReinstallFirstOption $GdCtl4
  ${EndIf}
  ${GdShow} ""
FunctionEnd

Function GdExistingLeave
  SendMessage $GdCtl4 ${BM_GETCHECK} 0 0 $0
  StrCpy $ReinstallPageCheck 1
  ${IfThen} $0 <> 1 ${|} StrCpy $ReinstallPageCheck 2 ${|}
  ; It is over when the version that was there is to go and nothing is to come
  ${If} $VersionCompareResult = 0
  ${AndIf} $ReinstallPageCheck = 2
  ${AndIf} $WixUninstallKey == ""
    ReadRegStr $1 SHCTX "${UNINSTKEY}" "UninstallString"
    HideWindow
    Exec '$1 /LANG=$LANGUAGE'
    Quit
  ${EndIf}
  ; The uninstaller, when it is run first, speaks the language of this window
  WriteRegStr HKCU "${MANUPRODUCTKEY}" "Installer Language" $LANGUAGE
  Call PageLeaveReinstall
FunctionEnd

; Folder, and what it needs and has, under each other.
Function GdFolderTexts
  IntOp $GdNeeds ${ESTIMATEDSIZE} / 1024
  StrCpy $GdDrive $INSTDIR 3
  ClearErrors
  ${DriveSpace} "$GdDrive" "/D=F /S=M" $0
  ${If} ${Errors}
    StrCpy $0 0
    ${NSD_SetText} $GdSpaceLabel "$(gd_spaceUnknown)"
  ${Else}
    IntOp $GdFree $0 / 1024
    ${If} $GdFree > 0
      ${NSD_SetText} $GdSpaceLabel "$(gd_space)"
    ${Else}
      StrCpy $GdFree $0
      ${NSD_SetText} $GdSpaceLabel "$(gd_spaceLittle)"
    ${EndIf}
  ${EndIf}
  ${NSD_SetText} $GdFolderLabel "$INSTDIR"
FunctionEnd

Function GdChangeFolder
  Pop $0
  nsDialogs::SelectFolderDialog "$(gd_folderAsk)" "$INSTDIR"
  Pop $0
  ${If} $0 != error
  ${AndIf} $0 != ""
    ; A folder of its own, whatever was chosen: the uninstaller removes it
    ${GetFileName} "$0" $1
    ${If} $1 != "${PRODUCTNAME}"
      StrCpy $2 $0 1 -1
      ${If} $2 == "\"
        StrCpy $0 "$0${PRODUCTNAME}"
      ${Else}
        StrCpy $0 "$0\${PRODUCTNAME}"
      ${EndIf}
    ${EndIf}
    StrCpy $INSTDIR $0
    Call GdFolderTexts
  ${EndIf}
FunctionEnd

Function GdOptions
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  ${IfThen} $GdOneClick = 1 ${|} Abort ${|}
  ${GdTitle} "$(gd_optTitle)" "$(gd_optSub)"
  ${GdButtons} "" "$(gd_install)" "$(gd_cancel)" "$(gd_back)"
  ${GdBegin} ""
  ; An update stays where the program is: elsewhere there would be two
  StrCpy $R0 ${GD_CW}
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $0 == ""
    ${GdPageButton} "" 8 0 "$(gd_change)"
    ${NSD_OnClick} $GdCtl8 GdChangeFolder
    IntOp $R0 ${GD_CW} - $GdW8
    IntOp $R0 $R0 - 8
  ${EndIf}
  ; SS_PATHELLIPSIS: the middle of a long path goes, not its end
  ${GdLabel} $GdFolderLabel 0 1 $R0 20 "$INSTDIR" $GdFontText ${GD_FG}
  ${NSD_AddStyle} $GdFolderLabel 0x8000
  ${GdLabel} $GdSpaceLabel 0 21 $R0 18 "" $GdFontSmall ${GD_DIM}
  Call GdFolderTexts
  ${GdRow} "" 4 check ${WS_GROUP}|${BS_AUTOCHECKBOX} 50 38 "$(gd_desktop)" "" $GdWantDesktop
  ${GdRow} "" 5 check ${BS_AUTOCHECKBOX} 90 50 "$(gd_run)" "$(gd_runSub)" $GdWantRun
  ${GdRow} "" 6 check ${BS_AUTOCHECKBOX} 142 50 "$(gd_path)" "$(gd_pathSub)" $GdWantPath
  ${GdRow} "" 7 check ${BS_AUTOCHECKBOX} 194 38 "$(gd_start)" "" $GdWantStart
  GetFunctionAddress $0 GdOptionsBack
  nsDialogs::OnBack $0
  ${GdShow} ""
FunctionEnd

; Also run when the user goes back, so that nothing chosen is forgotten.
Function GdOptionsRead
  SendMessage $GdCtl4 ${BM_GETCHECK} 0 0 $GdWantDesktop
  SendMessage $GdCtl5 ${BM_GETCHECK} 0 0 $GdWantRun
  SendMessage $GdCtl6 ${BM_GETCHECK} 0 0 $GdWantPath
  SendMessage $GdCtl7 ${BM_GETCHECK} 0 0 $GdWantStart
FunctionEnd

Function GdOptionsBack
  Pop $0
  Call GdOptionsRead
FunctionEnd

Function GdOptionsLeave
  Call GdOptionsRead
  StrCpy $GdShown 1
  ; Room, and leave to write: found out here, where another folder can still be chosen
  ClearErrors
  ${DriveSpace} "$GdDrive" "/D=F /S=M" $0
  ${IfNot} ${Errors}
  ${AndIf} $0 < $GdNeeds
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(gd_noSpace)"
    Abort
  ${EndIf}
  StrCpy $1 0
  ${IfNot} ${FileExists} "$INSTDIR\*.*"
    StrCpy $1 1
  ${EndIf}
  ClearErrors
  CreateDirectory "$INSTDIR"
  FileOpen $0 "$INSTDIR\.ghostdev-write-test" w
  ${If} ${Errors}
    ${IfThen} $1 = 1 ${|} RMDir "$INSTDIR" ${|}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(gd_noWrite)"
    Abort
  ${EndIf}
  FileClose $0
  Delete "$INSTDIR\.ghostdev-write-test"
FunctionEnd

Function GdInstallShow
  Call GdProgress
FunctionEnd

; NSIS calls it when the files are copied or the installation stopped, before the next page.
Function GdInstallLeave
  !insertmacro GD_INSTFILES_LEAVE ""
FunctionEnd

; What was ticked, once the files are there. An installation without pages leaves what is not a
; shortcut as it was.
Function GdApplyChoices
  ${IfThen} $GdShown <> 1 ${|} Return ${|}
  ${If} $GdWantDesktop = 1
    Call CreateOrUpdateDesktopShortcut
  ${Else}
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
  ${If} $GdWantRun = 1
    WriteRegStr HKCU "${GD_RUNKEY}" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe" --background'
  ${Else}
    DeleteRegValue HKCU "${GD_RUNKEY}" "${PRODUCTNAME}"
  ${EndIf}
  Push "${GD_PATHDIR}"
  ${If} $GdWantPath = 1
    Push add
  ${Else}
    Push remove
  ${EndIf}
  Call GdPath
  Pop $0
  ClearErrors
FunctionEnd

Function GdDone
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  StrCpy $GdFinished 1
  ${If} $GdOneClick = 1
    Call RunMainBinary ; it says itself what is new
    Abort
  ${EndIf}
  ${GdTitle} "$(gd_doneTitle)" "$(gd_doneSub)"
  ; Back closes without opening: see GdDoneBack
  ${If} $GdWantStart = 1
    ${GdButtons} "" "$(gd_open)" "" "$(gd_close)"
  ${Else}
    ${GdButtons} "" "$(gd_close)" "" "$(gd_open)"
  ${EndIf}
  ${GdBegin} ""
  GetFunctionAddress $0 GdDoneBack
  nsDialogs::OnBack $0
  StrCpy $GdY 0
  ${GdLabel} $GdLabel 0 $GdY 20 22 "1" $GdFontButton F6DC86
  ${GdPara} "" 24 "$(gd_done1)" $GdFontText ${GD_FG} 14
  ${GdLabel} $GdLabel 0 $GdY 20 22 "2" $GdFontButton F6DC86
  ${GdPara} "" 24 "$(gd_done2)" $GdFontText ${GD_FG} 14
  ${GdLabel} $GdLabel 0 $GdY 20 22 "3" $GdFontButton F6DC86
  ${GdPara} "" 24 "$(gd_done3)" $GdFontText ${GD_FG} 22
  ${If} $GdWantPath = 1
    ${GdPara} "" 0 "$(gd_donePath)" $GdFontSmall ${GD_DIM} 0
  ${Else}
    ${GdPara} "" 0 "$(gd_doneMenu)" $GdFontSmall ${GD_DIM} 0
  ${EndIf}
  StrCpy $GdStart $GdWantStart
  ${GdShow} ""
FunctionEnd

; The second button of the last page does the other thing, then the page ends as with the first.
Function GdDoneBack
  Pop $0
  IntOp $GdStart 1 - $GdWantStart
  System::Call 'user32::PostMessageW(p $HWNDPARENT, i 0x408, p 1, p 0)' ; on to the end
  Abort
FunctionEnd

Function GdDoneLeave
  ${If} $GdStart = 1
    Call RunMainBinary
  ${EndIf}
FunctionEnd

; The X of the window. On the last page everything is done, so it ends well and opens nothing.
Function GdAbort
  ${If} $GdFinished = 1
    StrCpy $GdStart 0
    System::Call 'user32::PostMessageW(p $HWNDPARENT, i 0x408, p 1, p 0)'
    Abort
  ${EndIf}
FunctionEnd

; ---- uninstaller ------------------------------------------------------------------------------

Function un.GdConfirm
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  ${GdTitle} "$(gd_unTitle)" "$(gd_unSub)"
  ${GdButtons} "un." "$(gd_unButton)" "$(gd_cancel)" ""
  ${GdBegin} "un."
  StrCpy $1 $DeleteAppDataCheckboxState
  ${IfThen} $1 <> 1 ${|} StrCpy $1 0 ${|}
  ${GdRow} "un." 4 check ${WS_GROUP}|${BS_AUTOCHECKBOX} 0 56 "$(gd_unData)" "$(gd_unDataSub)" $1
  StrCpy $GdY 70
  ${GdPara} "un." 0 "$(gd_unDataWhat)" $GdFontText ${GD_FG} 12
  ${GdPara} "un." 0 "$(gd_unDataKept)" $GdFontSmall ${GD_DIM} 0
  ${GdShow} "un."
FunctionEnd

Function un.GdConfirmLeave
  SendMessage $GdCtl4 ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
FunctionEnd

Function un.GdUninstallShow
  Call un.GdProgress
FunctionEnd

Function un.GdUninstallLeave
  !insertmacro GD_INSTFILES_LEAVE "un."
FunctionEnd

; folder -> goes with all that is in it. NSIS's own RMDir /r walks into junctions and would empty
; the folder they lead to, which may be anything of the user's: here a link is only unlinked.
Function un.GdWipe
  Exch $0
  Push $1
  Push $2
  Push $3
  FindFirst $1 $2 "$0\*.*"
  ${DoWhile} $2 != ""
    ${If} $2 != "."
    ${AndIf} $2 != ".."
      System::Call 'kernel32::GetFileAttributesW(w "$0\$2")i.r3'
      IntOp $3 $3 & 0x410
      ${If} $3 = 0x10 ; a folder, not a link
        Push "$0\$2"
        Call un.GdWipe
      ${ElseIf} $3 = 0x410 ; a link to a folder
        RMDir "$0\$2"
      ${Else}
        Delete "$0\$2"
      ${EndIf}
    ${EndIf}
    FindNext $1 $2
  ${Loop}
  FindClose $1
  RMDir "$0"
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; What ghostdev keeps about the user. "worktrees" stays whatever is ticked: it holds the user's
; code, some of it perhaps nowhere else. When ".ghostdev" is itself a link, nothing is done.
Function un.GdRemoveData
  StrCpy $GdDataKept 0
  StrCpy $1 "$PROFILE\.ghostdev"
  ${IfNot} ${FileExists} "$1\*.*"
    Return
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w r1)i.r4'
  IntOp $4 $4 & 0x400
  ${If} $4 <> 0
    StrCpy $GdDataKept 2
    Return
  ${EndIf}
  StrCpy $5 0 ; what would not go
  FindFirst $2 $3 "$1\*.*"
  ${DoWhile} $3 != ""
    ${If} $3 == "."
    ${OrIf} $3 == ".."
    ${ElseIf} $3 == "worktrees"
    ${Else}
      System::Call 'kernel32::GetFileAttributesW(w "$1\$3")i.r4'
      IntOp $4 $4 & 0x410
      ${If} $4 = 0x10
        Push "$1\$3"
        Call un.GdWipe
      ${ElseIf} $4 = 0x410
        RMDir "$1\$3"
      ${Else}
        Delete "$1\$3"
      ${EndIf}
      ${IfThen} ${FileExists} "$1\$3" ${|} StrCpy $5 1 ${|}
    ${EndIf}
    FindNext $2 $3
  ${Loop}
  FindClose $2
  RMDir "$1\worktrees" ; when there is nothing in it
  RMDir "$1"
  ${If} ${FileExists} "$1\worktrees\*.*"
    StrCpy $GdDataKept 1
  ${EndIf}
  ${IfThen} $5 = 1 ${|} StrCpy $GdDataKept 2 ${|}
  ClearErrors
FunctionEnd

Function un.GdDone
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  StrCpy $GdFinished 1
  ${If} $DeleteAppDataCheckboxState = 1
    ${If} $GdDataKept = 1
      ${GdTitle} "$(gd_unDoneTitle)" "$(gd_unDoneWorktrees)"
    ${ElseIf} $GdDataKept = 2
      ${GdTitle} "$(gd_unDoneTitle)" "$(gd_unDoneSome)"
    ${Else}
      ${GdTitle} "$(gd_unDoneTitle)" "$(gd_unDoneAll)"
    ${EndIf}
  ${Else}
    ${GdTitle} "$(gd_unDoneTitle)" "$(gd_unDoneKept)"
  ${EndIf}
  ${GdButtons} "un." "$(gd_close)" "" ""
  ${GdBegin} "un."
  StrCpy $GdY 0
  ${GdPara} "un." 0 "$(gd_unDoneThanks)" $GdFontText ${GD_FG} 0
  ${GdShow} "un."
FunctionEnd

Function un.GdAbort
  ${If} $GdFinished = 1
    System::Call 'user32::PostMessageW(p $HWNDPARENT, i 0x408, p 1, p 0)'
    Abort
  ${EndIf}
FunctionEnd

!macroend
