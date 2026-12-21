@echo off
rem gm - Galgame_monster CLI client (runs on Bun; no Python needed).
rem Self-locating, prefers the bundled Bun runtime.
setlocal
set "ROOT=%~dp0"
set "BUN=%ROOT%runtime\bun\bun.exe"
if not exist "%BUN%" set "BUN=bun"
"%BUN%" "%ROOT%gm.js" %*
endlocal
