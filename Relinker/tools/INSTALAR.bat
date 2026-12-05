@echo off
chcp 65001 >nul
title Instalador Relinker - Noe VFX
echo ============================================
echo   Relinker - instalacao automatica
echo ============================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
echo Pode fechar esta janela.
pause
