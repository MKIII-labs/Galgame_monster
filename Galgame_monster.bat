@echo off
rem Galgame_monster launcher - Electron main process starts TS backend + gateway.
rem Self-locating (%~dp0), so it keeps working if the project folder is moved.
setlocal
set "ROOT=%~dp0"
set "APP=%ROOT%desktop\node_modules\electron\dist\Galgame_monster.exe"
if not exist "%APP%" set "APP=%ROOT%desktop\node_modules\electron\dist\electron.exe"
if not exist "%APP%" (
  echo Electron window shell not found: desktop\node_modules\electron\dist
  echo Run "npm install" in the desktop directory first.
  pause
  exit /b 1
)
start "" /D "%ROOT%" "%APP%" "%ROOT%desktop\main.js" %*
endlocal
