@echo off
cd /d "%~dp0"

echo [1/2] Cleaning up previous instance ...
taskkill /f /im 010-record-api.exe >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'relay\.cjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
ping -n 2 127.0.0.1 >nul

echo [2/2] Starting relay on 127.0.0.1:4399 ...
echo.
echo   Set the spice2x server address to: http://127.0.0.1:4399
echo   Videos are saved to the Videos folder next to this script.
echo   Close this window to stop.
echo.

:loop
"%~dp0runtime\node.exe" relay.cjs
echo.
echo Relay exited, restarting in 2 seconds ... (close the window to stop)
ping -n 3 127.0.0.1 >nul
goto loop