@echo off
REM Start the workbench with the Python install on this machine.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py app.py --open
) else (
  python app.py --open
)
if errorlevel 1 pause
