; Fixed destination for the public installation. Existing trial and daily builds
; have their own locations, registry keys and executable names.
; Override the builder's close / force-kill routine in both setup and uninstall. Ask Windows whether this
; exact installed image can be opened for writing. OPEN_EXISTING changes no bytes and never creates a file.
!macro customCheckAppRunning
  Push $0
  Push $1
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "Lattice Aspect is running or locked. Save your work, quit from the app menu and try again."
      ${EndIf}
      SetErrorLevel 32
      Quit
    ${EndIf}
  ${Else}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!ifdef BUILD_UNINSTALLER
; The desktop claims join links only if Windows has no owner. Preserve a later owner's command,
; and leave the existing handler working while Setup replaces this installation.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    Push $0
    ReadRegStr $0 HKCU "Software\Classes\lattice-aspect\shell\open\command" ""
    ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    ${AndIf} $INSTDIR == "$LOCALAPPDATA\Programs\Lattice Aspect"
      DeleteRegKey HKCU "Software\Classes\lattice-aspect"
    ${EndIf}
    ; Start at login (desktop/main.ts, setLoginItemSettings). Electron names the value after the app's id and writes
    ; this program in quotes, then the argument; older copies wrote no argument. Remove it, and Windows' own on or off
    ; record for it, only while it starts this installation. "Update" keeps it, like the join links above.
    ${If} $INSTDIR == "$LOCALAPPDATA\Programs\Lattice Aspect"
      ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
      ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --at-login'
      ${OrIf} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
      ${EndIf}
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend
!endif

!ifndef BUILD_UNINSTALLER
!include "StrContains.nsh"
!include "WordFunc.nsh"

; Only the private 1.0.0 beta series carries this welcome page. No licence acceptance or network access.
!searchparse /noerrors "v${VERSION}" "v1.0.0-beta." LATTICE_PRIVATE_BETA
!ifdef LATTICE_PRIVATE_BETA
!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "Lattice Aspect 1.0.0-beta: pre-release"
  !define MUI_WELCOMEPAGE_TEXT "Copyright (C) 2026 The Lattice Aspect Authors$\r$\n$\r$\nThis is an early build for testing. It is provided as it is, with no warranty of any kind. It is unsigned, so Windows will warn before it runs.$\r$\n$\r$\nLattice Aspect is free software under the GNU Affero General Public License, version 3, with the additional permission stated in the LICENSE file. That licence covers every copy, this beta included."
  !insertmacro MUI_PAGE_WELCOME
!macroend
!endif

!macro customInit
  ; Reject any /D= command-line override so manual invocations cannot redirect the installer.
  !insertmacro GetDParameter $R0
  ${If} $R0 != ""
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "Lattice Aspect uses a fixed installation directory and does not accept /D=."
    ${EndIf}
    SetErrorLevel 2
    Abort
  ${EndIf}

  ; Use equality. An old InstallLocation, a parent directory and the " v2" suffix are all unsafe.
  ${If} $INSTDIR != "$LOCALAPPDATA\Programs\Lattice Aspect"
  ${OrIf} ${FileExists} "$INSTDIR\Agentic OS.exe"
  ${OrIf} ${FileExists} "$INSTDIR\Lattice Aspect v2.exe"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "Lattice Aspect needs its own installation folder. Check $INSTDIR for an earlier installation."
    ${EndIf}
    SetErrorLevel 2
    Abort
  ${EndIf}

  ; Compare the numeric core first. For the same core, stable follows all allowed beta numbers.
  ; The builder records the full version (including -beta.N) in the per-user uninstall entry.
  ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${If} $R0 != ""
    StrCpy $R1 "${VERSION}"
    StrCpy $R2 "65536"
    StrCpy $R3 "65536"
    ${StrContains} $R4 "-beta." "$R0"
    ${If} $R4 != ""
      ${WordFind} "$R0" "-beta." "+2" $R2
      ${WordFind} "$R0" "-beta." "+1" $R0
    ${EndIf}
    ${StrContains} $R4 "-beta." "$R1"
    ${If} $R4 != ""
      ${WordFind} "$R1" "-beta." "+2" $R3
      ${WordFind} "$R1" "-beta." "+1" $R1
    ${EndIf}
    ${VersionCompare} "$R0" "$R1" $R4
    ${If} $R4 == 0
      ${VersionCompare} "$R2" "$R3" $R4
    ${EndIf}
    ${If} $R4 == 1
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "A newer version of Lattice Aspect is already installed. Keep it or use a newer Setup."
      ${EndIf}
      SetErrorLevel 3
      Abort
    ${EndIf}
  ${EndIf}
!macroend
!endif
