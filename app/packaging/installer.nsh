; Uninstalling Lyusic (Settings > Apps > Lyusic > Uninstall) stops its background repair and puts
; Spotify back the way it was, then removes the app.
;
; customUnInit, not customUnInstall: in app-builder-lib 25.1.8 customUnInstall runs at the END of
; the uninstall, after Lyusic.exe is deleted, so it could not run. customUnInit runs first.
; ${isUpdated}: an app update runs the OLD uninstaller with --updated; that must not undo Lyusic.
; (Both lessons from Subline's installer.)
!macro customUnInit
  ${ifNot} ${isUpdated}
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall' $R9
    ; Whatever happened above, the repair must never outlive the app it runs.
    nsExec::Exec 'schtasks /Delete /TN "\Lyusic\Repair" /F'
    Pop $R7
    nsExec::Exec 'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v Lyusic /f'
    Pop $R7
  ${endIf}
!macroend
