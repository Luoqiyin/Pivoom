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

; Always a folder of its own: uninstalling empties the folder. Choosing D:\ in the window gives D:\Pivoom at once, since
; the last part of InstallDir is put behind every choice. The path itself is only a stand-in, cleared again in preInit.
!macro preInit
  !ifndef BUILD_UNINSTALLER
    SetOutPath $TEMP
    RMDir "$TEMP\Pivoom-Setup\Pivoom"
    RMDir "$TEMP\Pivoom-Setup"
  !endif
!macroend

; The folder page is made here, not by the builder, which would hand its hooks to a page of its own. Nothing comes
; before it, so there is no way back, and its button starts the installation.
; What was typed by hand may name any folder. One that holds something else gets a new folder inside.
!macro customPageAfterChangeDir
  Function folderShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 ${SW_HIDE}
  FunctionEnd
  !define MUI_DIRECTORYPAGE_TEXT_TOP "枢间会装到下面这个文件夹里。想换地方就点「浏览」，会在你选的位置新建一个 ${APP_FILENAME} 文件夹。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW folderShow
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_DIRECTORY
  Page custom ownFolder
  Function ownFolder
    ${do}
      ${GetFileName} $INSTDIR $0
      ${if} $0 == "${APP_FILENAME}"
        ${DirState} $INSTDIR $1
        ${if} $1 != 1
        ${orIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          ${break}
        ${endIf}
      ${endIf}
      StrCpy $1 $INSTDIR 1 -1
      ${if} $1 == "\"
        StrCpy $INSTDIR $INSTDIR -1
      ${endIf}
      StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
    ${loop}
  FunctionEnd
!macroend

!macro LINK_BOX BOX TOP TEXT LINK
  ${NSD_CreateCheckbox} 120u ${TOP} 195u 10u "${TEXT}"
  Pop ${BOX}
  SetCtlColors ${BOX} "" "${MUI_BGCOLOR}"
  ${if} ${FileExists} "${LINK}"
    ${NSD_Check} ${BOX}
  ${endIf}
!macroend

!macro KEEP_LINK BOX LINK
  ${NSD_GetState} ${BOX} $0
  ${if} $0 != ${BST_CHECKED}
    WinShell::UninstShortcut "${LINK}"
    Delete "${LINK}"
  ${elseIfNot} ${FileExists} "${LINK}"
    CreateShortCut "${LINK}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
  ${endIf}
!macroend

; The last page: open it now, and where to find it later. Both links are there by then; a box cleared takes its one away.
!macro customFinishPage
  Var desktopBox
  Var startBox

  Function StartApp
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
  FunctionEnd

  Function finishShow
    !insertmacro LINK_BOX $desktopBox 110u "在桌面放一个快捷方式" "$newDesktopLink"
    !insertmacro LINK_BOX $startBox 130u "加到开始菜单" "$newStartMenuLink"
  FunctionEnd

  Function finishLeave
    !insertmacro KEEP_LINK $desktopBox "$newDesktopLink"
    !insertmacro KEEP_LINK $startBox "$newStartMenuLink"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
    StrCpy $launchLink "$appExe"
  FunctionEnd

  !define MUI_FINISHPAGE_TITLE "枢间装好了"
  !define MUI_FINISHPAGE_TEXT "点「完成」关闭这个窗口。"
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "现在打开枢间"
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW finishShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE finishLeave
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customInit
  ${if} ${Silent}
    Call ownFolder
  ${endIf}
!macroend

!macro customUnWelcomePage
  Function un.welcomeShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:卸载(&U)"
  FunctionEnd
  !define MUI_WELCOMEPAGE_TITLE "卸载枢间"
  !define MUI_WELCOMEPAGE_TEXT "点「卸载」就开始。枢间还开着的话，会先关掉它。$\r$\n$\r$\n聊天记录和设置要不要一起删，等下会问你。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.welcomeShow
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

!macro customUninstallPage
  !define MUI_FINISHPAGE_TITLE "枢间卸载好了"
  !define MUI_FINISHPAGE_TEXT "点「完成」关闭这个窗口。"
!macroend

; The name people see. File and folder names stay as they are.
!macro customHeader
  !undef PRODUCT_NAME
  !define PRODUCT_NAME "枢间"
  !pragma warning disable 6029 ; a second Name is meant here
  Name "枢间"
  BrandingText "枢间 ${VERSION}"
  !ifndef BUILD_UNINSTALLER
    InstallDir "$TEMP\Pivoom-Setup\Pivoom"
    AllowRootDirInstall true
  !endif
!macroend

; Always for this user alone: no page asking for whom, and never administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
