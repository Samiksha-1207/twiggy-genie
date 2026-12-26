@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
call npx tsx --env-file=.env src/server.ts
pause
