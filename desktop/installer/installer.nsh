!include "getProcessInfo.nsh"
Var pid

; A running app is asked to finish by itself, so that its core closes the data and the platforms properly. What the
; builder does by default, ending the processes, comes only when that did not help.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(PivoomRunning)" /SD IDOK IDOK +2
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

; What Pivoom keeps in the folder of its data, the same names as OWNED in data-location.cts. Nothing else is touched.
!macro PIVOOM_OWN NAME
  RMDir /r "$R0\${NAME}"
  Delete "$R0\${NAME}"
!macroend
!macro PIVOOM_OWN_ENTRIES
  !insertmacro PIVOOM_OWN "core-v2"
  !insertmacro PIVOOM_OWN "browser"
  !insertmacro PIVOOM_OWN "avatar-packs"
  !insertmacro PIVOOM_OWN "theme-scripts.json"
  !insertmacro PIVOOM_OWN "language.json"
  !insertmacro PIVOOM_OWN "usage-keys.json"
  !insertmacro PIVOOM_OWN "platform-paths.json"
  !insertmacro PIVOOM_OWN "archive-place.json"
  !insertmacro PIVOOM_OWN "blob_storage"
  !insertmacro PIVOOM_OWN "Cache"
  !insertmacro PIVOOM_OWN "Code Cache"
  !insertmacro PIVOOM_OWN "DawnGraphiteCache"
  !insertmacro PIVOOM_OWN "DawnWebGPUCache"
  !insertmacro PIVOOM_OWN "DIPS"
  !insertmacro PIVOOM_OWN "DIPS-wal"
  !insertmacro PIVOOM_OWN "Extension State"
  !insertmacro PIVOOM_OWN "GPUCache"
  !insertmacro PIVOOM_OWN "GPUPersistentCache"
  !insertmacro PIVOOM_OWN "GrShaderCache"
  !insertmacro PIVOOM_OWN "Local State"
  !insertmacro PIVOOM_OWN "Local Storage"
  !insertmacro PIVOOM_OWN "Network"
  !insertmacro PIVOOM_OWN "Preferences"
  !insertmacro PIVOOM_OWN "Session Storage"
  !insertmacro PIVOOM_OWN "ShaderCache"
  !insertmacro PIVOOM_OWN "Shared Dictionary"
  !insertmacro PIVOOM_OWN "declarative_performance_observer.db"
  !insertmacro PIVOOM_OWN "declarative_performance_observer.db-journal"
  !insertmacro PIVOOM_OWN "Partitions"
  !insertmacro PIVOOM_OWN "Service Worker"
  !insertmacro PIVOOM_OWN "IndexedDB"
  !insertmacro PIVOOM_OWN "databases"
  !insertmacro PIVOOM_OWN "File System"
  !insertmacro PIVOOM_OWN "Shared Storage"
  !insertmacro PIVOOM_OWN "WebStorage"
  !insertmacro PIVOOM_OWN "Network Persistent State"
  !insertmacro PIVOOM_OWN "TransportSecurity"
  !insertmacro PIVOOM_OWN "Trust Tokens"
  !insertmacro PIVOOM_OWN "Reporting and NEL"
  !insertmacro PIVOOM_OWN "Private State Tokens"
  !insertmacro PIVOOM_OWN "Segmentation Platform"
  !insertmacro PIVOOM_OWN "Site Characteristics Database"
  !insertmacro PIVOOM_OWN "Crashpad"
  !insertmacro PIVOOM_OWN "Dictionaries"
  !insertmacro PIVOOM_OWN "Safe Browsing"
  !insertmacro PIVOOM_OWN "SSLErrorAssistant"
  !insertmacro PIVOOM_OWN "CertificateRevoker"
  !insertmacro PIVOOM_OWN "ZxcvbnData"
  !insertmacro PIVOOM_OWN "OriginTrials"
  !insertmacro PIVOOM_OWN "Subresource Filter"
  !insertmacro PIVOOM_OWN "PKIMetadata"
  !insertmacro PIVOOM_OWN "component_crx_cache"
  !insertmacro PIVOOM_OWN "extensions_crx_cache"
  !insertmacro PIVOOM_OWN "First Run"
  !insertmacro PIVOOM_OWN "Last Version"
!macroend

; Messages and settings stay unless the user says otherwise. An update runs the uninstaller too and never asks;
; a silent uninstall keeps them as well.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(PivoomDeleteData)" /SD IDNO IDNO keepData
      SetShellVarContext current
      StrCpy $R0 "$APPDATA\Pivoom"
      !insertmacro PIVOOM_OWN_ENTRIES
      ; The data may have been moved: a place on each line, the one in use and those where folders of sessions stayed.
      ClearErrors
      FileOpen $R1 "$APPDATA\Pivoom\data-location.path" r
      ${ifNot} ${Errors}
        ${do}
          FileReadUTF16LE $R1 $R0
          ${if} $R0 == ""
            ${break}
          ${endIf}
          ; The end of the line comes with it.
          ${do}
            StrCpy $R2 $R0 1 -1
            ${if} $R2 != "$\r"
            ${andIf} $R2 != "$\n"
              ${break}
            ${endIf}
            StrCpy $R0 $R0 -1
          ${loop}
          ${if} $R0 != ""
            !insertmacro PIVOOM_OWN_ENTRIES
          ${endIf}
        ${loop}
        FileClose $R1
      ${endIf}
      Delete "$APPDATA\Pivoom\data-location.json"
      Delete "$APPDATA\Pivoom\data-location.path"
      ; The folder itself stays when something else was put there.
      RMDir "$APPDATA\Pivoom"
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
  !define MUI_DIRECTORYPAGE_TEXT_TOP "$(PivoomFolder)"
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
    !insertmacro LINK_BOX $desktopBox 110u "$(PivoomDesktop)" "$newDesktopLink"
    !insertmacro LINK_BOX $startBox 130u "$(PivoomStart)" "$newStartMenuLink"
  FunctionEnd

  Function finishLeave
    !insertmacro KEEP_LINK $desktopBox "$newDesktopLink"
    !insertmacro KEEP_LINK $startBox "$newStartMenuLink"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
    StrCpy $launchLink "$appExe"
  FunctionEnd

  !define MUI_FINISHPAGE_TITLE "$(PivoomInstalled)"
  !define MUI_FINISHPAGE_TEXT "$(PivoomFinish)"
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "$(PivoomOpen)"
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
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(PivoomUninstallButton)"
  FunctionEnd
  !define MUI_WELCOMEPAGE_TITLE "$(PivoomUninstallTitle)"
  !define MUI_WELCOMEPAGE_TEXT "$(PivoomUninstallText)"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.welcomeShow
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

!macro customUninstallPage
  !define MUI_FINISHPAGE_TITLE "$(PivoomUninstalled)"
  !define MUI_FINISHPAGE_TEXT "$(PivoomFinish)"
!macroend

; The name people see. File and folder names stay as they are.
!macro customHeader
  LangString PivoomRunning ${LANG_ENGLISH} "Pivoom is running and needs to close to continue.$\r$\n$\r$\nMembers' current work will stop, but your chat history won't be affected."
  LangString PivoomRunning ${LANG_SIMPCHINESE} "枢间正在运行，要先关掉才能继续。$\r$\n$\r$\n成员手上的事会停下，聊天记录不受影响。"

  LangString PivoomDeleteData ${LANG_ENGLISH} "Delete your chat history and settings too?$\r$\n$\r$\nChoose No to keep them for a future reinstall. Choose Yes to remove them permanently."
  LangString PivoomDeleteData ${LANG_SIMPCHINESE} "要把聊天记录和设置也一起删掉吗？$\r$\n$\r$\n选「否」会留着，以后重装还能接着用。选「是」就找不回来了。"

  LangString PivoomFolder ${LANG_ENGLISH} "Pivoom will be installed in the folder below. Click Browse to choose another location. A ${APP_FILENAME} folder will be created there."
  LangString PivoomFolder ${LANG_SIMPCHINESE} "枢间会装到下面这个文件夹里。想换地方就点「浏览」，会在你选的位置新建一个 ${APP_FILENAME} 文件夹。"

  LangString PivoomDesktop ${LANG_ENGLISH} "Create a desktop shortcut"
  LangString PivoomDesktop ${LANG_SIMPCHINESE} "在桌面放一个快捷方式"

  LangString PivoomStart ${LANG_ENGLISH} "Add to Start menu"
  LangString PivoomStart ${LANG_SIMPCHINESE} "加到开始菜单"

  LangString PivoomInstalled ${LANG_ENGLISH} "Pivoom is installed"
  LangString PivoomInstalled ${LANG_SIMPCHINESE} "枢间装好了"

  LangString PivoomFinish ${LANG_ENGLISH} "Click Finish to close this window."
  LangString PivoomFinish ${LANG_SIMPCHINESE} "点「完成」关闭这个窗口。"

  LangString PivoomOpen ${LANG_ENGLISH} "Open Pivoom now"
  LangString PivoomOpen ${LANG_SIMPCHINESE} "现在打开枢间"

  LangString PivoomUninstallButton ${LANG_ENGLISH} "&Uninstall"
  LangString PivoomUninstallButton ${LANG_SIMPCHINESE} "卸载(&U)"

  LangString PivoomUninstallTitle ${LANG_ENGLISH} "Uninstall Pivoom"
  LangString PivoomUninstallTitle ${LANG_SIMPCHINESE} "卸载枢间"

  LangString PivoomUninstallText ${LANG_ENGLISH} "Click Uninstall to begin. If Pivoom is running, it will be closed first.$\r$\n$\r$\nYou'll be asked next whether to delete your chat history and settings."
  LangString PivoomUninstallText ${LANG_SIMPCHINESE} "点「卸载」就开始。枢间还开着的话，会先关掉它。$\r$\n$\r$\n聊天记录和设置要不要一起删，等下会问你。"

  LangString PivoomUninstalled ${LANG_ENGLISH} "Pivoom is uninstalled"
  LangString PivoomUninstalled ${LANG_SIMPCHINESE} "枢间卸载好了"

  LangString PivoomName ${LANG_ENGLISH} "Pivoom"
  LangString PivoomName ${LANG_SIMPCHINESE} "枢间"

  LangString PivoomBrand ${LANG_ENGLISH} "Pivoom ${VERSION}"
  LangString PivoomBrand ${LANG_SIMPCHINESE} "枢间 ${VERSION}"

  !undef PRODUCT_NAME
  !define PRODUCT_NAME "$(PivoomName)"
  !pragma warning disable 6029 ; a second Name is meant here
  Name "$(PivoomName)"
  BrandingText "$(PivoomBrand)"
  !ifndef BUILD_UNINSTALLER
    InstallDir "$TEMP\Pivoom-Setup\Pivoom"
    AllowRootDirInstall true
  !endif
!macroend

; Always for this user alone: no page asking for whom, and never administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
