@echo off
rem super-search launcher
rem usage: run-hub.cmd [port] [node.exe]
rem redirects node stdout/stderr to %USERPROFILE%\.websearch\logs\, rotating at 5MB
setlocal
set "ROOT=%~dp0.."
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8787"
set "NODE=%~2"
if "%NODE%"=="" set "NODE=node"
set "LOGDIR=%USERPROFILE%\.websearch\logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
set "OUT=%LOGDIR%\hub-%PORT%.out.log"
set "ERR=%LOGDIR%\hub-%PORT%.err.log"
call :rotate "%OUT%"
call :rotate "%ERR%"
"%NODE%" "%ROOT%\dist\main.js" --port %PORT% 1>>"%OUT%" 2>>"%ERR%"
exit /b %ERRORLEVEL%

:rotate
if not exist "%~1" exit /b 0
for %%F in ("%~1") do if %%~zF GTR 5242880 move /y "%~1" "%~1.old" >nul 2>&1
exit /b 0
