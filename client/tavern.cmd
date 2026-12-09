@echo off
rem Opens Tavern in its own app window (no tabs, own taskbar icon). Edge ships with Windows.
rem Usage: tavern.cmd https://your-host/prefix/    (without an argument it asks for the address)
set "URL=%~1"
if "%URL%"=="" set /p "URL=Tavern address: "
start "" msedge --app="%URL%"
