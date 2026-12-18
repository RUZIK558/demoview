@echo off
cd /d "%~dp0"
if exist "%~dp0node_modules\electron\dist\DemoView.exe" (
  start "" "%~dp0node_modules\electron\dist\DemoView.exe" "%~dp0" %*
) else (
  start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0" %*
)
