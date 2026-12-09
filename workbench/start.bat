@echo off
REM Start the workbench with the Python 3.13 install on this machine.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3.13 app.py --open
) else (
  python app.py --open
)
if errorlevel 1 pause
