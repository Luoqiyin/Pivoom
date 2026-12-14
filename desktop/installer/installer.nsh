!include "getProcessInfo.nsh"
Var pid

; A running app is asked to finish by itself, so that its core closes the data and the platforms properly. What the
; builder does by default, ending the processes, comes only when that did not help.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "枢间正在运行，要先关掉才能继续。$\r$\n$\r$\n成员手上的事会停下，聊天记录不受影响。" /SD IDOK IDOK +2
      Quit
    ${endIf}
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
    Pop $R0
    StrCpy $R1 0
    ${do}
      Sleep 500
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      IntOp $R1 $R1 + 1
      ${if} $R1 > 12
        StrCpy $R0 1
      ${endIf}
    ${loopUntil} $R0 != 0
  ${endIf}
  !insertmacro _CHECK_APP_RUNNING
!macroend

; Messages and settings stay unless the user says otherwise. An update runs the uninstaller too and never asks;
; a silent uninstall keeps them as well.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "要把聊天记录和设置也一起删掉吗？$\r$\n$\r$\n选「否」会留着，以后重装还能接着用。选「是」就找不回来了。" /SD IDNO IDNO keepData
      SetShellVarContext current
      RMDir /r "$APPDATA\Pivoom"
    keepData:
  ${endIf}
!macroend

; The name people see. File and folder names stay as they are.
!macro customHeader
  !undef PRODUCT_NAME
  !define PRODUCT_NAME "枢间"
  !pragma warning disable 6029 ; a second Name is meant here
  Name "枢间"
  BrandingText "枢间 ${VERSION}"
!macroend

; Always for this user alone: no page asking for whom, and never administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
