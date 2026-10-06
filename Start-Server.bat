@echo off
title ResumeForge Server
E:
cd %~dp0backend
echo =========================================
echo Starting ResumeForge Server...
echo Do not close this window while using the site!
echo =========================================
node server.js
pause
