@echo off
REM Builds dist\LR-iOS-Cleaner.exe (single file, no console window).
REM Needs Python 3.9+ from python.org ("py" launcher). Run from this folder.
REM Then copy dist\LR-iOS-Cleaner.exe to the repo's public\downloads\ folder and push,
REM so LR Apps -> iOS Cleaner can offer it at /downloads/LR-iOS-Cleaner.exe.
cd /d "%~dp0"
py -m pip install --upgrade "pymobiledevice3>=11,<12" pyinstaller || goto :err
py -m PyInstaller --noconfirm --clean --onefile --windowed ^
  --name LR-iOS-Cleaner ^
  --collect-all pymobiledevice3 ^
  ios_cleaner.py || goto :err
echo.
echo Built: %~dp0dist\LR-iOS-Cleaner.exe
echo Copy it to public\downloads\ in the repo. Run it once on each PC to register lrios:// links.
pause
exit /b 0
:err
echo.
echo BUILD FAILED - copy the error above and send it over.
pause
exit /b 1
