@echo off
rem Open the editor in Chrome. If Chrome is not installed, open it in Edge instead.
set "APP=%~dp0app\index.html"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" goto edge
start "" "%CHROME%" "%APP%"
exit /b
:edge
start "" msedge "%APP%"
