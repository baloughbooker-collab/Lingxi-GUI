!macro customInstall
  CreateShortCut "$SMPROGRAMS\灵犀 - 声纹录入.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--enroll-owner"
  CreateShortCut "$SMPROGRAMS\灵犀 - 使用说明.lnk" "$INSTDIR\resources\guide\START.html"
!macroend
!macro customUnInstall
  Delete "$SMPROGRAMS\灵犀 - 声纹录入.lnk"
  Delete "$SMPROGRAMS\灵犀 - 使用说明.lnk"
!macroend
