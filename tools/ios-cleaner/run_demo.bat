@echo off
REM Starts LR iOS Cleaner with a fake iPhone (8 apps). Keep this next to ios_cleaner.py.
REM Then open LR Apps -> iOS Cleaner in the tracker and click Connect iPhone.
cd /d "%~dp0"
py ios_cleaner.py --demo --no-tab
if errorlevel 1 pause
