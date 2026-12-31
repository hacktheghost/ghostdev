; How the ghostdev installer and uninstaller look. Included by installer.nsi.
;
; Every button, check box and radio button is a real Windows control: it has the focus, the
; keyboard, the name and the state that a screen reader or a script sees. On top of each lies a
; picture we draw. The picture is a STATIC control without SS_NOTIFY, which lets the mouse
; through to the control under it, so nothing about how a wizard works is made again here.
; When GDI+ does not start, no picture is laid and the plain Windows controls are what is seen.
;
; Only what comes with NSIS is used: nsDialogs for the pages, and its System plugin to call
; Windows (GDI+, user32, dwmapi). No other binary is shipped.
;
; Sizes are in pixels of a 100 % display; ${GdPx} turns them into those of the user's.
; The calls pass floating point numbers as 32-bit integers, which is right for the 32-bit
; installer Tauri makes (x86-unicode) and would be wrong for a 64-bit one.

!if "${NSIS_PTR_SIZE}" != 4
  !error "ui.nsh passes REAL arguments on the stack: x86 only"
!endif

; ---- colours: RRGGBB for NSIS, 0xAARRGGBB for GDI+, 0xBBGGRR for GDI --------------------------
!define GD_BG "1B1D23"
!define GD_FG "EDEEF1"
!define GD_DIM "9AA0AD"
!define GD_LOG_BG "16181D"
!define GP_BG 0xFF1B1D23
!define GP_CARD 0xFF23262E
!define GP_HOT 0xFF2D313B
!define GP_LINE 0xFF3F4452
!define GP_BOX 0xFF16181D
!define GP_BOXLINE 0xFF6B7180
!define GP_BUTTER 0xFFF6DC86
!define GP_BUTTERHOT 0xFFFCEDB1
!define GDI_FG 0xF1EEED
!define GDI_DIM 0xADA09A
!define GDI_INK 0x231D1B

; ---- the window -------------------------------------------------------------------------------
!define GD_W 720
!define GD_H 460
!define GD_PANEL 248
!define GD_X 288   ; left edge of the text
!define GD_CW 392  ; its width
!define GD_Y 142   ; where a page starts, under title and subtitle
!define GD_CH 240
!define GD_PAD 10 ; a page starts this much before the text: a row under the mouse is a card around it
!define GD_BTN_Y 394
!define GD_BTN_H 42
!define GD_RING 3  ; room around a button or a row for its focus ring

!define /ifndef WS_CLIPSIBLINGS 0x04000000
!define GD_STATIC ${WS_CHILD}|${WS_VISIBLE}|${WS_CLIPSIBLINGS}
!define GD_PIC ${GD_STATIC}|0x0E ; SS_BITMAP
!define GD_CONTROL ${WS_CHILD}|${WS_VISIBLE}|${WS_CLIPSIBLINGS}|${WS_TABSTOP}

Var GdDpi
Var GdForcedDpi  ; /DPI=
Var GdPlus       ; 1 when GDI+ is there to draw with
Var GdFontTitle
Var GdFontText
Var GdFontSmall
Var GdFontButton
Var GdPage       ; the nsDialogs page
Var GdPanel
Var GdY         ; where the next paragraph goes
Var GdLabel
; What GdPaint draws
Var GdPic
Var GdKind
Var GdText
Var GdSub
Var GdW
Var GdH
Var GdState      ; 1 under the mouse, 2 has the focus, 4 checked

; A slot is a control with its picture. 1 to 3: Next, Cancel and Back. 4 to 8: of the page.
!macro GD_SLOT_VARS N
  Var GdCtl${N}
  Var GdPic${N}
  Var GdKind${N}
  Var GdText${N}
  Var GdSub${N}
  Var GdW${N}
  Var GdH${N}
  Var GdSig${N}
!macroend
!insertmacro GD_SLOT_VARS 1
!insertmacro GD_SLOT_VARS 2
!insertmacro GD_SLOT_VARS 3
!insertmacro GD_SLOT_VARS 4
!insertmacro GD_SLOT_VARS 5
!insertmacro GD_SLOT_VARS 6
!insertmacro GD_SLOT_VARS 7
!insertmacro GD_SLOT_VARS 8

!macro GdPx OUT VALUE
  IntOp ${OUT} ${VALUE} * $GdDpi
  IntOp ${OUT} ${OUT} / 96
!macroend
!define GdPx "!insertmacro GdPx"

; Moves a control; clobbers $R6 to $R9.
!macro GdMove HWND X Y W H
  ${GdPx} $R6 ${X}
  ${GdPx} $R7 ${Y}
  ${GdPx} $R8 ${W}
  ${GdPx} $R9 ${H}
  System::Call 'user32::SetWindowPos(p ${HWND}, p 0, i R6, i R7, i R8, i R9, i 0x14)' ; no z-order, no activate
!macroend
!define GdMove "!insertmacro GdMove"

!macro GdFont HWND FONT
  SendMessage ${HWND} ${WM_SETFONT} ${FONT} 1
!macroend
!define GdFont "!insertmacro GdFont"

; Above its siblings, so that it covers the control of its slot.
!macro GdRaise HWND
  System::Call 'user32::SetWindowPos(p ${HWND}, p 0, i 0, i 0, i 0, i 0, i 0x13)'
!macroend
!define GdRaise "!insertmacro GdRaise"

; ---- pages ------------------------------------------------------------------------------------

; Title and subtitle, which MUI's outer window has for every page.
!macro GdTitle TITLE SUB
  !insertmacro MUI_HEADER_TEXT "${TITLE}" "${SUB}"
!macroend
!define GdTitle "!insertmacro GdTitle"

; A line of text on the page.
!macro GdLabel OUT X Y W H TEXT FONT COLOR
  IntOp $R6 ${X} + ${GD_PAD}
  ${GdPx} $R6 $R6
  ${GdPx} $R7 ${Y}
  ${GdPx} $R8 ${W}
  ${GdPx} $R9 ${H}
  nsDialogs::CreateControl STATIC ${GD_STATIC}|0x80 0 $R6 $R7 $R8 $R9 `${TEXT}` ; SS_NOPREFIX
  Pop ${OUT}
  ${GdFont} ${OUT} ${FONT}
  SetCtlColors ${OUT} "${COLOR}" "${GD_BG}"
!macroend
!define GdLabel "!insertmacro GdLabel"

; Paragraphs under each other from $GdY on, each as high as its text is in this language, with
; GAP under it.
!macro GdPara UN X TEXT FONT COLOR GAP
  Push `${TEXT}`
  Push ${FONT}
  IntOp $R5 ${GD_CW} - ${X}
  Push $R5
  Call ${UN}GdTextHeight
  Pop $R4
  ${GdLabel} $GdLabel ${X} $GdY $R5 $R4 `${TEXT}` ${FONT} ${COLOR}
  IntOp $GdY $GdY + $R4
  IntOp $GdY $GdY + ${GAP}
!macroend
!define GdPara "!insertmacro GdPara"

; A check box or radio button over the whole width: N slot, KIND check or radio.
!macro GdRow UN N KIND STYLE Y H TEXT SUB CHECKED
  StrCpy $GdText${N} `${TEXT}`
  StrCpy $GdSub${N} `${SUB}`
  StrCpy $GdKind${N} ${KIND}
  IntOp $GdW${N} ${GD_CW} + ${GD_PAD}
  StrCpy $GdH${N} ${H}
  StrCpy $GdSig${N} ""
  ${GdPx} $R7 ${Y}
  ${GdPx} $R8 $GdW${N}
  ${GdPx} $R9 ${H}
  nsDialogs::CreateControl BUTTON ${GD_CONTROL}|${STYLE} 0 0 $R7 $R8 $R9 $GdText${N}
  Pop $GdCtl${N}
  ${GdFont} $GdCtl${N} $GdFontText
  SetCtlColors $GdCtl${N} "${GD_FG}" "${GD_BG}"
  ${If} ${CHECKED} = 1
    SendMessage $GdCtl${N} ${BM_SETCHECK} ${BST_CHECKED} 0
  ${EndIf}
  ${If} $GdPlus = 1
    nsDialogs::CreateControl STATIC ${GD_PIC} 0 0 $R7 $R8 $R9 ""
    Pop $GdPic${N}
    ${GdRaise} $GdPic${N}
  ${EndIf}
!macroend
!define GdRow "!insertmacro GdRow"

; A second-rank button on the page, its right edge at the right edge of the text.
!macro GdPageButton UN N Y TEXT
  StrCpy $GdText${N} `${TEXT}`
  StrCpy $GdSub${N} ""
  StrCpy $GdKind${N} second
  StrCpy $GdH${N} 38
  StrCpy $GdSig${N} ""
  Push $GdText${N}
  Call ${UN}GdMeasure
  Pop $GdW${N}
  IntOp $R5 ${GD_CW} - $GdW${N}
  IntOp $R5 $R5 + ${GD_PAD}
  ${GdPx} $R6 $R5
  ${GdPx} $R7 ${Y}
  ${GdPx} $R8 $GdW${N}
  ${GdPx} $R9 $GdH${N}
  nsDialogs::CreateControl BUTTON ${GD_CONTROL} 0 $R6 $R7 $R8 $R9 $GdText${N}
  Pop $GdCtl${N}
  ${GdFont} $GdCtl${N} $GdFontText
  ${If} $GdPlus = 1
    nsDialogs::CreateControl STATIC ${GD_PIC} 0 $R6 $R7 $R8 $R9 ""
    Pop $GdPic${N}
    ${GdRaise} $GdPic${N}
  ${EndIf}
!macroend
!define GdPageButton "!insertmacro GdPageButton"

; The buttons at the bottom. An empty text hides the button; CANCEL is on the left, NEXT is butter.
!macro GdButtons UN NEXT CANCEL BACK
  StrCpy $GdText1 `${NEXT}`
  StrCpy $GdText2 `${CANCEL}`
  StrCpy $GdText3 `${BACK}`
  Call ${UN}GdLayButtons
!macroend
!define GdButtons "!insertmacro GdButtons"

; Starts a page and leaves its window in $GdPage.
!macro GdBegin UN
  Call ${UN}GdForget
  nsDialogs::Create 1018
  Pop $GdPage
  SetCtlColors $GdPage "${GD_FG}" "${GD_BG}"
!macroend
!define GdBegin "!insertmacro GdBegin"

!macro GdShow UN
  Call ${UN}GdTick
  ${If} $GdPlus = 1
    ${NSD_CreateTimer} ${UN}GdTick 40 ; ends with the page's window
  ${EndIf}
  nsDialogs::Show
!macroend
!define GdShow "!insertmacro GdShow"

; ---- functions, once for the installer and once for the uninstaller ("un.") -------------------

!macro GD_TICK_SLOT UN N
  ${If} $GdCtl${N} <> 0
    StrCpy $6 0
    ${IfThen} $GdCtl${N} = $5 ${|} IntOp $6 $6 | 1 ${|}
    ${IfThen} $GdCtl${N} = $0 ${|} IntOp $6 $6 | 2 ${|}
    ${If} $GdKind${N} == check
    ${OrIf} $GdKind${N} == radio
      SendMessage $GdCtl${N} ${BM_GETCHECK} 0 0 $7
      ${IfThen} $7 = 1 ${|} IntOp $6 $6 | 4 ${|}
    ${EndIf}
    ${If} $6 != $GdSig${N}
      StrCpy $GdSig${N} $6
      StrCpy $GdPic $GdPic${N}
      StrCpy $GdKind $GdKind${N}
      StrCpy $GdText $GdText${N}
      StrCpy $GdSub $GdSub${N}
      StrCpy $GdW $GdW${N}
      StrCpy $GdH $GdH${N}
      StrCpy $GdState $6
      Call ${UN}GdPaint
    ${EndIf}
  ${EndIf}
!macroend

!macro GD_LAY_BUTTON UN N HWND KIND
  ${If} $GdText${N} == ""
    StrCpy $GdCtl${N} 0
    ${GdMove} ${HWND} -500 0 10 10 ; NSIS shows it again on its own on some pages
    ShowWindow ${HWND} ${SW_HIDE}
    ShowWindow $GdPic${N} ${SW_HIDE}
  ${Else}
    StrCpy $GdCtl${N} ${HWND}
    StrCpy $GdKind${N} ${KIND}
    StrCpy $GdSub${N} ""
    StrCpy $GdH${N} ${GD_BTN_H}
    StrCpy $GdSig${N} ""
    Push $GdText${N}
    Call ${UN}GdMeasure
    Pop $GdW${N}
    SendMessage ${HWND} ${WM_SETTEXT} 0 "STR:$GdText${N}"
  ${EndIf}
!macroend

!macro GD_PLACE_BUTTON N HWND X
  ${If} $GdText${N} != ""
    ${GdMove} ${HWND} ${X} ${GD_BTN_Y} $GdW${N} ${GD_BTN_H}
    EnableWindow ${HWND} 1
    ShowWindow ${HWND} ${SW_SHOWNA}
    ${If} $GdPlus = 1
      ${GdMove} $GdPic${N} ${X} ${GD_BTN_Y} $GdW${N} ${GD_BTN_H}
      ShowWindow $GdPic${N} ${SW_SHOWNA}
      ${GdRaise} $GdPic${N}
    ${EndIf}
  ${EndIf}
!macroend

!macro GdRound UN G X Y W H R COLOR
  Push ${G}
  Push ${X}
  Push ${Y}
  Push ${W}
  Push ${H}
  Push ${R}
  Push ${COLOR}
  Call ${UN}GdRound
!macroend

!macro GdWrite UN DC FONT COLOR X Y W H FLAGS TEXT
  Push ${DC}
  Push ${FONT}
  Push ${COLOR}
  Push ${X}
  Push ${Y}
  Push ${W}
  Push ${H}
  Push ${FLAGS}
  Push `${TEXT}`
  Call ${UN}GdWrite
!macroend

!macro GD_FUNCTIONS UN

; number of a control of the outer window that is not used
Function ${UN}GdHide
  Exch $0
  GetDlgItem $0 $HWNDPARENT $0
  ShowWindow $0 ${SW_HIDE}
  Pop $0
FunctionEnd

; face, fallback, height in pixels at 100 %, weight -> font. Windows gives another font without
; a word when it does not have the one asked for, so the name of what came is read back.
Function ${UN}GdMakeFont
  System::Store S
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  ${GdPx} $2 $2
  IntOp $2 0 - $2
  System::Call 'gdi32::CreateFontW(i r2, i 0, i 0, i 0, i r3, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w r0)p.r4'
  System::Call 'gdi32::CreateCompatibleDC(p 0)p.r5'
  System::Call 'gdi32::SelectObject(p r5, p r4)p.r6'
  System::Call 'gdi32::GetTextFaceW(p r5, i 64, w .r7)'
  System::Call 'gdi32::SelectObject(p r5, p r6)'
  System::Call 'gdi32::DeleteDC(p r5)'
  ${If} $7 != $0
    System::Call 'gdi32::DeleteObject(p r4)'
    System::Call 'gdi32::CreateFontW(i r2, i 0, i 0, i 0, i r3, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w r1)p.r4'
  ${EndIf}
  Push $4
  System::Store L
FunctionEnd

; text -> width of a button for it, in pixels at 100 %
Function ${UN}GdMeasure
  System::Store S
  Pop $0
  StrLen $4 $0
  System::Call 'gdi32::CreateCompatibleDC(p 0)p.r1'
  System::Call 'gdi32::SelectObject(p r1, p $GdFontButton)p.r2'
  System::Call '*(i 0, i 0)p.r3'
  Push $0
  System::Call 'gdi32::GetTextExtentPoint32W(p r1, w s, i r4, p r3)'
  System::Call '*$3(i .r0)'
  System::Free $3
  System::Call 'gdi32::SelectObject(p r1, p r2)'
  System::Call 'gdi32::DeleteDC(p r1)'
  IntOp $0 $0 * 96
  IntOp $0 $0 / $GdDpi
  IntOp $0 $0 + 50
  ${IfThen} $0 < 110 ${|} StrCpy $0 110 ${|}
  Push $0
  System::Store L
FunctionEnd

; text, font, width -> how high the text is when it is that wide, both in pixels at 100 %
Function ${UN}GdTextHeight
  System::Store S
  Pop $2
  Pop $1
  Pop $0
  ${GdPx} $2 $2
  System::Call '*(i 0, i 0, i r2, i 0)p.r3'
  System::Call 'gdi32::CreateCompatibleDC(p 0)p.r4'
  System::Call 'gdi32::SelectObject(p r4, p r1)p.r5'
  Push $0
  System::Call 'user32::DrawTextW(p r4, w s, i -1, p r3, i 0xC10)' ; measure, wrap, no prefix
  System::Call 'gdi32::SelectObject(p r4, p r5)'
  System::Call 'gdi32::DeleteDC(p r4)'
  System::Call '*$3(i, i, i, i .r0)'
  System::Free $3
  IntOp $0 $0 * 96
  IntOp $0 $0 / $GdDpi
  IntOp $0 $0 + 2
  Push $0
  System::Store L
FunctionEnd

; graphics, x, y, width, height, radius (eighths of a pixel at 100 %), colour: a filled shape
Function ${UN}GdRound
  System::Store S
  Pop $7 ; colour
  Pop $6 ; radius
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1 ; graphics
  IntOp $6 $6 * 2
  IntOp $R0 $2 + $4
  IntOp $R0 $R0 - $6
  IntOp $R1 $3 + $5
  IntOp $R1 $R1 - $6
  System::Call 'gdiplus::GdipCreatePath(i 0, *p .r8)'
  ; 180, 270, 0 and 90 degrees, each a quarter of a circle
  System::Call 'gdiplus::GdipAddPathArcI(p r8, i r2, i r3, i r6, i r6, i 0x43340000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p r8, i R0, i r3, i r6, i r6, i 0x43870000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p r8, i R0, i R1, i r6, i r6, i 0, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p r8, i r2, i R1, i r6, i r6, i 0x42B40000, i 0x42B40000)'
  System::Call 'gdiplus::GdipClosePathFigure(p r8)'
  System::Call 'gdiplus::GdipCreateSolidFill(i r7, *p .r9)'
  System::Call 'gdiplus::GdipFillPath(p r1, p r9, p r8)'
  System::Call 'gdiplus::GdipDeleteBrush(p r9)'
  System::Call 'gdiplus::GdipDeletePath(p r8)'
  System::Store L
FunctionEnd

; width, height (pixels of the display) -> device context with a 24-bit bitmap in it, the bitmap,
; and what was in the context before. 24 bits: with 32 a STATIC takes the fourth byte for
; transparency, which GDI's text sets to zero.
Function ${UN}GdCanvas
  System::Store S
  Pop $2
  Pop $1
  IntOp $2 0 - $2 ; top row first
  System::Call '*(i 40, i r1, i r2, &i2 1, &i2 24, i 0, i 0, i 0, i 0, i 0, i 0)p.r3'
  System::Call 'gdi32::CreateCompatibleDC(p 0)p.r4'
  System::Call 'gdi32::CreateDIBSection(p r4, p r3, i 0, *p .r5, p 0, i 0)p.r6'
  System::Free $3
  System::Call 'gdi32::SelectObject(p r4, p r6)p.r7'
  Push $7
  Push $6
  Push $4
  System::Store L
FunctionEnd

; Takes the bitmap out of the context and shows it in $GdPic.
Function ${UN}GdHang
  System::Store S
  Pop $1 ; context
  Pop $2 ; bitmap
  Pop $3 ; before
  System::Call 'gdi32::SelectObject(p r1, p r3)'
  System::Call 'gdi32::DeleteDC(p r1)'
  SendMessage $GdPic 0x172 0 $2 $4 ; STM_SETIMAGE
  ${If} $4 <> 0
    System::Call 'gdi32::DeleteObject(p r4)'
  ${EndIf}
  System::Store L
FunctionEnd

; Text on the canvas: context, font, colour, x, y, width, height, flags of DrawText, text
Function ${UN}GdWrite
  System::Store S
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  ${GdPx} $4 $4
  ${GdPx} $5 $5
  ${GdPx} $6 $6
  ${GdPx} $7 $7
  IntOp $6 $6 + $4
  IntOp $7 $7 + $5
  System::Call '*(i r4, i r5, i r6, i r7)p.R0'
  System::Call 'gdi32::SelectObject(p r1, p r2)p.R1'
  System::Call 'gdi32::SetBkMode(p r1, i 1)'
  System::Call 'gdi32::SetTextColor(p r1, i r3)'
  Push $9
  System::Call 'user32::DrawTextW(p r1, w s, i -1, p R0, i r8)'
  System::Call 'gdi32::SelectObject(p r1, p R1)'
  System::Free $R0
  System::Store L
FunctionEnd

; Draws a slot as $GdKind and $GdState say.
Function ${UN}GdPaint
  ${IfThen} $GdPlus <> 1 ${|} Return ${|}
  System::Store S
  ${GdPx} $1 $GdW
  ${GdPx} $2 $GdH
  Push $1
  Push $2
  Call ${UN}GdCanvas
  Pop $R0 ; context
  Pop $R1 ; bitmap
  Pop $R2 ; before
  System::Call 'gdiplus::GdipCreateFromHDC(p R0, *p .r0)'
  System::Call 'gdiplus::GdipSetSmoothingMode(p r0, i 4)'
  System::Call 'gdiplus::GdipSetPixelOffsetMode(p r0, i 4)'
  System::Call 'gdiplus::GdipGraphicsClear(p r0, i ${GP_BG})'
  ; From here on, eighths of a pixel at 100 %: a scale of dpi, then one of 1/768
  System::Call 'oleaut32::VarR4FromI4(i $GdDpi, *i .r3)'
  System::Call 'gdiplus::GdipScaleWorldTransform(p r0, i r3, i r3, i 0)'
  System::Call 'gdiplus::GdipScaleWorldTransform(p r0, i 0x3AAAAAAB, i 0x3AAAAAAB, i 0)'
  IntOp $4 $GdW * 8
  IntOp $5 $GdH * 8
  IntOp $6 $GdState & 1
  IntOp $7 $GdState & 2
  IntOp $8 $GdState & 4

  ${If} $GdKind == primary
  ${OrIf} $GdKind == second
    ${If} $7 <> 0
      !insertmacro GdRound "${UN}" $0 0 0 $4 $5 80 ${GP_BUTTER}
      IntOp $R3 $4 - 24
      IntOp $R4 $5 - 24
      !insertmacro GdRound "${UN}" $0 12 12 $R3 $R4 68 ${GP_BG}
    ${EndIf}
    IntOp $R3 $4 - 48
    IntOp $R4 $5 - 48
    ${If} $GdKind == primary
      StrCpy $9 ${GP_BUTTER}
      ${IfThen} $6 <> 0 ${|} StrCpy $9 ${GP_BUTTERHOT} ${|}
      !insertmacro GdRound "${UN}" $0 24 24 $R3 $R4 56 $9
      StrCpy $R5 ${GDI_INK}
    ${Else}
      !insertmacro GdRound "${UN}" $0 24 24 $R3 $R4 56 ${GP_LINE}
      StrCpy $9 ${GP_CARD}
      ${IfThen} $6 <> 0 ${|} StrCpy $9 ${GP_HOT} ${|}
      IntOp $R3 $R3 - 16
      IntOp $R4 $R4 - 16
      !insertmacro GdRound "${UN}" $0 32 32 $R3 $R4 48 $9
      StrCpy $R5 ${GDI_FG}
    ${EndIf}
    System::Call 'gdiplus::GdipDeleteGraphics(p r0)'
    !insertmacro GdWrite "${UN}" $R0 $GdFontButton $R5 0 0 $GdW $GdH 0x825 $GdText ; centred, one line, no "&"
  ${Else}
    ; The card of a row: only there under the mouse or with the focus
    ${If} $7 <> 0
      !insertmacro GdRound "${UN}" $0 0 0 $4 $5 72 ${GP_BUTTER}
      IntOp $R3 $4 - 24
      IntOp $R4 $5 - 24
      !insertmacro GdRound "${UN}" $0 12 12 $R3 $R4 60 ${GP_CARD}
    ${ElseIf} $6 <> 0
      !insertmacro GdRound "${UN}" $0 0 0 $4 $5 72 ${GP_CARD}
    ${EndIf}
    ; An 18 pixel box in the middle of the height
    IntOp $R3 $5 / 2
    IntOp $R3 $R3 - 72
    StrCpy $R4 40 ; radius
    ${IfThen} $GdKind == radio ${|} StrCpy $R4 72 ${|}
    ${If} $8 <> 0
      !insertmacro GdRound "${UN}" $0 80 $R3 144 144 $R4 ${GP_BUTTER}
      ${If} $GdKind == radio
        IntOp $R5 $R3 + 44
        !insertmacro GdRound "${UN}" $0 124 $R5 56 56 28 ${GP_BG}
      ${Else}
        ; the tick
        IntOp $R5 $R3 + 74
        IntOp $R6 $R3 + 104
        IntOp $R7 $R3 + 44
        System::Call '*(i 114, i R5, i 140, i R6, i 190, i R7)p.R8'
        System::Call 'gdiplus::GdipCreatePen1(i ${GP_BG}, i 0x41900000, i 0, *p .R9)' ; 18 eighths wide
        System::Call 'gdiplus::GdipSetPenLineCap197819(p R9, i 2, i 2, i 0)' ; round ends
        System::Call 'gdiplus::GdipSetPenLineJoin(p R9, i 2)'
        System::Call 'gdiplus::GdipDrawLinesI(p r0, p R9, p R8, i 3)'
        System::Call 'gdiplus::GdipDeletePen(p R9)'
        System::Free $R8
      ${EndIf}
    ${Else}
      StrCpy $9 ${GP_BOXLINE}
      ${IfThen} $6 <> 0 ${|} StrCpy $9 ${GP_BUTTER} ${|}
      !insertmacro GdRound "${UN}" $0 80 $R3 144 144 $R4 $9
      IntOp $R5 $R3 + 12
      IntOp $R4 $R4 - 12
      !insertmacro GdRound "${UN}" $0 92 $R5 120 120 $R4 ${GP_BOX}
    ${EndIf}
    System::Call 'gdiplus::GdipDeleteGraphics(p r0)'
    IntOp $R3 $GdW - 50
    ${If} $GdSub == ""
      !insertmacro GdWrite "${UN}" $R0 $GdFontText ${GDI_FG} 40 0 $R3 $GdH 0x8824 $GdText ; middle, one line, "..." when cut
    ${Else}
      IntOp $R4 $GdH / 2
      IntOp $R5 $R4 - 19
      !insertmacro GdWrite "${UN}" $R0 $GdFontText ${GDI_FG} 40 $R5 $R3 20 0x8824 $GdText
      IntOp $R5 $R4 + 1
      !insertmacro GdWrite "${UN}" $R0 $GdFontSmall ${GDI_DIM} 40 $R5 $R3 17 0x8824 $GdSub
    ${EndIf}
  ${EndIf}
  Push $R2
  Push $R1
  Push $R0
  Call ${UN}GdHang
  System::Store L
FunctionEnd

; Looks where the mouse and the focus are and draws again what changed. Runs every 40 ms while a
; page is shown, never while files are copied (that is another thread, and NSIS has one stack).
Function ${UN}GdTick
  ${IfThen} $GdPlus <> 1 ${|} Return ${|}
  System::Store S
  System::Call 'user32::GetFocus()p.r0'
  ; The ring is for the keyboard: Windows says when it wants such signs hidden
  SendMessage $HWNDPARENT 0x129 0 0 $1 ; WM_QUERYUISTATE
  IntOp $1 $1 & 1
  ${IfThen} $1 <> 0 ${|} StrCpy $0 -1 ${|}
  System::Call '*(i 0, i 0)p.r2'
  System::Call 'user32::GetCursorPos(p r2)'
  System::Call '*$2(i .r3, i .r4)'
  System::Free $2
  System::Call 'user32::WindowFromPoint(i r3, i r4)p.r5'
  !insertmacro GD_TICK_SLOT "${UN}" 1
  !insertmacro GD_TICK_SLOT "${UN}" 2
  !insertmacro GD_TICK_SLOT "${UN}" 3
  !insertmacro GD_TICK_SLOT "${UN}" 4
  !insertmacro GD_TICK_SLOT "${UN}" 5
  !insertmacro GD_TICK_SLOT "${UN}" 6
  !insertmacro GD_TICK_SLOT "${UN}" 7
  !insertmacro GD_TICK_SLOT "${UN}" 8
  System::Store L
FunctionEnd

; The controls of the page before are gone with it.
Function ${UN}GdForget
  StrCpy $GdCtl4 0
  StrCpy $GdCtl5 0
  StrCpy $GdCtl6 0
  StrCpy $GdCtl7 0
  StrCpy $GdCtl8 0
FunctionEnd

; Next at the right, Back beside it, Cancel at the left edge of the text.
Function ${UN}GdLayButtons
  System::Store S
  !insertmacro GD_LAY_BUTTON "${UN}" 1 $mui.Button.Next primary
  !insertmacro GD_LAY_BUTTON "${UN}" 2 $mui.Button.Cancel second
  !insertmacro GD_LAY_BUTTON "${UN}" 3 $mui.Button.Back second
  IntOp $1 ${GD_X} + ${GD_CW}
  IntOp $1 $1 + ${GD_RING}
  ${If} $GdText1 != ""
    IntOp $1 $1 - $GdW1
    !insertmacro GD_PLACE_BUTTON 1 $mui.Button.Next $1
    IntOp $1 $1 - 4
  ${EndIf}
  ${If} $GdText3 != ""
    IntOp $1 $1 - $GdW3
    !insertmacro GD_PLACE_BUTTON 3 $mui.Button.Back $1
  ${EndIf}
  IntOp $1 ${GD_X} - ${GD_RING}
  !insertmacro GD_PLACE_BUTTON 2 $mui.Button.Cancel $1
  ; A button that got smaller or moved leaves a hole in the pictures beside it
  System::Call 'user32::RedrawWindow(p $HWNDPARENT, p 0, p 0, i 0x85)'
  System::Store L
FunctionEnd

; Once, before the window is seen.
Function ${UN}GdInit
  StrCpy $GdDpi $GdForcedDpi
  ${If} $GdDpi < 96
    System::Call 'user32::GetDpiForWindow(p $HWNDPARENT)i.r0'
    ${If} $0 == error ; before Windows 10 1607
      System::Call 'user32::GetDC(p 0)p.r1'
      System::Call 'gdi32::GetDeviceCaps(p r1, i 88)i.r0'
      System::Call 'user32::ReleaseDC(p 0, p r1)'
    ${EndIf}
    StrCpy $GdDpi $0
    ${IfThen} $GdDpi < 96 ${|} StrCpy $GdDpi 96 ${|}
  ${EndIf}
  ; Moved to a display with another scale the window keeps its pixels: half of it scaled by
  ; Windows and half drawn by us would not fit together.
  System::Call 'user32::SetDialogDpiChangeBehavior(p $HWNDPARENT, i 7, i 7)'

  ; Our corner in the caption bar too: dark, and on Windows 11 in the colour of the window
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)i.r0'
  ${If} $0 <> 0 ; Windows 10 before 20H1 knew it by another number
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, *i 1, i 4)'
  ${EndIf}
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i 0x231D1B, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i 0x383230, i 4)'
  SetCtlColors $HWNDPARENT "${GD_FG}" "${GD_BG}"

  ; GDI+ stays loaded as long as the installer runs
  StrCpy $GdPlus 0
  System::Call 'kernel32::LoadLibraryW(w "gdiplus.dll")p.r0'
  ${If} $0 P<> 0
    System::Call '*(i 1, p 0, i 0, i 0)p.r1'
    System::Call 'gdiplus::GdiplusStartup(*p .r2, p r1, p 0)i.r0'
    System::Free $1
    ${IfThen} $0 == 0 ${|} StrCpy $GdPlus 1 ${|}
  ${EndIf}

  Push "Segoe UI Variable Display Semib"
  Push "Segoe UI Semibold"
  Push 26
  Push 400
  Call ${UN}GdMakeFont
  Pop $GdFontTitle
  Push "Segoe UI Variable Text"
  Push "Segoe UI"
  Push 15
  Push 400
  Call ${UN}GdMakeFont
  Pop $GdFontText
  Push "Segoe UI Variable Text"
  Push "Segoe UI"
  Push 13
  Push 400
  Call ${UN}GdMakeFont
  Pop $GdFontSmall
  Push "Segoe UI Variable Text Semibold"
  Push "Segoe UI Semibold"
  Push 15
  Push 400
  Call ${UN}GdMakeFont
  Pop $GdFontButton

  ; The window: what is around the client area stays, the client area gets our size, and the
  ; middle stays where it was
  System::Call '*(i 0, i 0, i 0, i 0)p.r0'
  System::Call 'user32::GetClientRect(p $HWNDPARENT, p r0)'
  System::Call '*$0(i, i, i .r1, i .r2)'
  System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r0)'
  System::Call '*$0(i .r3, i .r4, i .r5, i .r6)'
  System::Free $0
  ${GdPx} $7 ${GD_W}
  ${GdPx} $8 ${GD_H}
  IntOp $7 $7 - $1 ; how much it grows
  IntOp $8 $8 - $2
  IntOp $5 $5 - $3
  IntOp $5 $5 + $7
  IntOp $6 $6 - $4
  IntOp $6 $6 + $8
  IntOp $7 $7 / 2
  IntOp $8 $8 / 2
  IntOp $3 $3 - $7
  IntOp $4 $4 - $8
  ${IfThen} $4 < 0 ${|} StrCpy $4 0 ${|}
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r3, i r4, i r5, i r6, i 0x14)'

  ; What MUI's window has and we do not use: lines, header background and icon, branding text
  Push 1034
  Call ${UN}GdHide
  Push 1035
  Call ${UN}GdHide
  Push 1036
  Call ${UN}GdHide
  Push 1039
  Call ${UN}GdHide
  Push 1045
  Call ${UN}GdHide
  Push 1028
  Call ${UN}GdHide
  Push 1256
  Call ${UN}GdHide

  ${GdMove} $mui.Header.Text ${GD_X} 42 ${GD_CW} 36
  ${GdFont} $mui.Header.Text $GdFontTitle
  SetCtlColors $mui.Header.Text "${GD_FG}" "${GD_BG}"
  ${GdMove} $mui.Header.SubText ${GD_X} 84 ${GD_CW} 44
  ${GdFont} $mui.Header.SubText $GdFontText
  SetCtlColors $mui.Header.SubText "${GD_DIM}" "${GD_BG}"
  GetDlgItem $0 $HWNDPARENT 1018 ; where pages go
  IntOp $1 ${GD_X} - ${GD_PAD}
  IntOp $2 ${GD_CW} + ${GD_PAD}
  ${GdMove} $0 $1 ${GD_Y} $2 ${GD_CH}

  ${NSD_AddStyle} $mui.Button.Next ${WS_CLIPSIBLINGS}
  ${NSD_AddStyle} $mui.Button.Cancel ${WS_CLIPSIBLINGS}
  ${NSD_AddStyle} $mui.Button.Back ${WS_CLIPSIBLINGS}
  ${GdFont} $mui.Button.Next $GdFontButton
  ${GdFont} $mui.Button.Cancel $GdFontButton
  ${GdFont} $mui.Button.Back $GdFontButton

  StrCpy $GdPanel 0
  ${If} $GdPlus = 1
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i ${GD_PIC}, i 0, i 0, i 10, i 10, p $HWNDPARENT, p 0, p 0, p 0)p.r0'
    StrCpy $GdPic1 $0
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i ${GD_PIC}, i 0, i 0, i 10, i 10, p $HWNDPARENT, p 0, p 0, p 0)p.r0'
    StrCpy $GdPic2 $0
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i ${GD_PIC}, i 0, i 0, i 10, i 10, p $HWNDPARENT, p 0, p 0, p 0)p.r0'
    StrCpy $GdPic3 $0

    ; The panel, from three times its size to the pixels it has here
    InitPluginsDir
    File "/oname=$PLUGINSDIR\panel.png" "${TAURIDIR}\installer\panel.png"
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i ${GD_PIC}, i 0, i 0, i 10, i 10, p $HWNDPARENT, p 0, p 0, p 0)p.r0'
    StrCpy $GdPanel $0
    ${GdPx} $1 ${GD_PANEL}
    ${GdPx} $2 ${GD_H}
    Push $1
    Push $2
    Call ${UN}GdCanvas
    Pop $3
    Pop $4
    Pop $5
    System::Call 'gdiplus::GdipCreateFromHDC(p r3, *p .r6)'
    System::Call 'gdiplus::GdipSetInterpolationMode(p r6, i 7)' ; high quality bicubic
    System::Call 'gdiplus::GdipSetPixelOffsetMode(p r6, i 4)'
    System::Call 'gdiplus::GdipGraphicsClear(p r6, i ${GP_BOX})'
    System::Call 'gdiplus::GdipLoadImageFromFile(w "$PLUGINSDIR\panel.png", *p .r7)i.r8'
    ${If} $8 == 0
      System::Call 'gdiplus::GdipDrawImageRectI(p r6, p r7, i 0, i 0, i r1, i r2)'
      System::Call 'gdiplus::GdipDisposeImage(p r7)'
    ${EndIf}
    System::Call 'gdiplus::GdipDeleteGraphics(p r6)'
    StrCpy $GdPic $GdPanel
    Push $5
    Push $4
    Push $3
    Call ${UN}GdHang
  ${EndIf}
  Call ${UN}GdForget
FunctionEnd

; The copying stopped: the reason in full where the bar was, and the details under it.
Function ${UN}GdStopped
  SetDetailsView show
  ShowWindow $mui.InstFilesPage.ShowLogButton ${SW_HIDE}
  ShowWindow $mui.InstFilesPage.ProgressBar ${SW_HIDE}
  ${NSD_RemoveStyle} $mui.InstFilesPage.Text 0x1F ; it was one line
  ${GdMove} $mui.InstFilesPage.Text 0 0 ${GD_CW} 82
  ${GdMove} $mui.InstFilesPage.Log 0 90 ${GD_CW} 146
  System::Call 'user32::InvalidateRect(p $mui.InstFilesPage, p 0, i 1)'
FunctionEnd

; The page on which files are copied is NSIS's own; it gets our bar and one line of text. No
; timer here: see GdTick.
Function ${UN}GdProgress
  ${GdButtons} "${UN}" "" "" ""
  SetCtlColors $mui.InstFilesPage "${GD_FG}" "${GD_BG}"
  ${GdMove} $mui.InstFilesPage ${GD_X} ${GD_Y} ${GD_CW} ${GD_CH}
  ${GdMove} $mui.InstFilesPage.Text 0 0 ${GD_CW} 22
  ${GdFont} $mui.InstFilesPage.Text $GdFontText
  SetCtlColors $mui.InstFilesPage.Text "${GD_FG}" "${GD_BG}"
  ; Without its theme the bar takes our colours and is flat; the sunken edge goes too
  System::Call 'uxtheme::SetWindowTheme(p $mui.InstFilesPage.ProgressBar, w " ", w " ")'
  ${NSD_RemoveExStyle} $mui.InstFilesPage.ProgressBar 0x20200
  ${NSD_RemoveStyle} $mui.InstFilesPage.ProgressBar 0x800000
  SendMessage $mui.InstFilesPage.ProgressBar 0x409 0 0x86DCF6 ; PBM_SETBARCOLOR
  SendMessage $mui.InstFilesPage.ProgressBar 0x2001 0 0x3B312D ; PBM_SETBKCOLOR
  ${GdMove} $mui.InstFilesPage.ProgressBar 0 32 ${GD_CW} 6
  System::Call 'user32::SetWindowPos(p $mui.InstFilesPage.ProgressBar, p 0, i 0, i 0, i 0, i 0, i 0x37)' ; the frame changed
  ; "Show details" stays Windows' own button, in its dark look where Windows has one
  System::Call 'uxtheme::SetWindowTheme(p $mui.InstFilesPage.ShowLogButton, w "DarkMode_Explorer", p 0)'
  ${GdFont} $mui.InstFilesPage.ShowLogButton $GdFontSmall
  SendMessage $mui.InstFilesPage.ShowLogButton ${WM_SETTEXT} 0 "STR:$(gd_details)"
  Push "$(gd_details)"
  Call ${UN}GdMeasure
  Pop $0
  ${GdMove} $mui.InstFilesPage.ShowLogButton 0 58 $0 30
  System::Call 'uxtheme::SetWindowTheme(p $mui.InstFilesPage.Log, w "DarkMode_Explorer", p 0)'
  ${NSD_RemoveExStyle} $mui.InstFilesPage.Log 0x20200
  ${NSD_RemoveStyle} $mui.InstFilesPage.Log 0x800000
  System::Call 'user32::SetWindowPos(p $mui.InstFilesPage.Log, p 0, i 0, i 0, i 0, i 0, i 0x37)'
  ${GdFont} $mui.InstFilesPage.Log $GdFontSmall
  ${GdMove} $mui.InstFilesPage.Log 0 58 ${GD_CW} 178
  ${GdPx} $1 ${GD_CW}
  IntOp $1 $1 - 24
  SendMessage $mui.InstFilesPage.Log 0x101E 0 $1 ; LVM_SETCOLUMNWIDTH
FunctionEnd

!macroend
; installer.nsi inserts them after its pages: they use variables that MUI declares there.
