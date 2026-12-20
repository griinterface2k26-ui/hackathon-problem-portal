@echo off
cd /d "%~dp0"
echo Starting Hackathon Problem Statement Portal...
start /b cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:3000 & start "" http://localhost:3000/admin"
node server.js
pause
