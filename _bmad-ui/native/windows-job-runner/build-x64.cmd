@echo off
setlocal
cd /d "%~dp0"
if not exist bin mkdir bin
where cl >nul 2>nul
if errorlevel 1 (
  echo ERROR: cl.exe not found. Run from a Visual Studio x64 Developer Command Prompt, or after vcvars64.bat. 1>&2
  exit /b 1
)
cl /nologo /O2 /W3 /DUNICODE /D_UNICODE /std:c11 /Brepro /Fo:bin\ /Fe:bin\bmad-ui-job-runner-x64.exe main.c /link /MACHINE:X64 kernel32.lib user32.lib
if errorlevel 1 exit /b 1
echo Built bin\bmad-ui-job-runner-x64.exe
