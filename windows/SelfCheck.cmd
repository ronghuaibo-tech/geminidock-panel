@echo off
setlocal DisableDelayedExpansion
set "NODE_EXE="
for %%N in (node.exe) do set "NODE_EXE=%%~$PATH:N"
if not defined NODE_EXE (
  echo Node.js 22+ was not found on PATH. See docs\Windows.md.
  pause
  exit /b 1
)
"%NODE_EXE%" "%~dp0self-check.mjs"
set "CHECK_STATUS=%ERRORLEVEL%"
pause
exit /b %CHECK_STATUS%
