@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title Evidence Writer - 内网环境探测

echo ================================================================
echo   Evidence Writer 内网部署环境探测
echo   目的：判断这台机器能不能跑、缺什么
echo ================================================================
echo.

set MISSING=

REM ---------- 1. Node ----------
echo [1/5] Node.js
where node >nul 2>nul
if errorlevel 1 (
    echo     [X] 没有找到 node
    set MISSING=1
) else (
    for /f "delims=" %%v in ('node -v') do set NODEVER=%%v
    for /f "delims=" %%v in ('node -p "process.versions.modules"') do set ABI=%%v
    echo     [OK] node !NODEVER!  ABI=!ABI!
    if !ABI! LSS 115 (
        echo     [!] 版本偏低，本项目要求 Node 20 及以上
        set MISSING=1
    )
)
echo.

REM ---------- 2. npm ----------
echo [2/5] npm
where npm >nul 2>nul
if errorlevel 1 (
    echo     [X] 没有找到 npm，请修复 Node 安装
    set MISSING=1
) else (
    for /f "delims=" %%v in ('npm -v') do echo     [OK] npm %%v
)
echo.

REM ---------- 3. npm 源可达性 ----------
echo [3/5] npm 源可达性
set REG=
for /f "delims=" %%r in ('npm config get registry') do set REG=%%r
echo     当前源：!REG!
if defined REG (
    powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri '!REG!' -Method Head -TimeoutSec 8 -UseBasicParsing; Write-Host ('     [OK] 可达 HTTP ' + $r.StatusCode) } catch { Write-Host '     [X] 不可达 —— 无法 npm ci，需离线依赖包' }"
) else (
    echo      [!] 读不到源配置
)
echo.

REM ---------- 4. 原生模块备用工具 ----------
echo [4/5] 原生模块构建工具
where python >nul 2>nul
if errorlevel 1 (
    echo     [-] python 缺失（通常无碍：better-sqlite3 有预编译包）
) else (
    for /f "delims=" %%v in ('python --version 2^>^&1') do echo     [OK] %%v
)
where cl.exe >nul 2>nul
if errorlevel 1 (
    echo     [-] MSVC 编译器缺失（通常无碍；仅预编译包失败时才需要）
) else (
    echo     [OK] MSVC 编译器
)
echo.

REM ---------- 5. 依赖状态 ----------
echo [5/5] 依赖是否已安装
if exist "node_modules\better-sqlite3\build\Release\better_sqlite3.node" (
    echo     [OK] better-sqlite3 原生模块已存在
    echo          正在验证能否在本机加载...
    node -e "try{require('better-sqlite3');console.log('           [OK] 加载成功')}catch(e){console.log('           [X] 加载失败: '+e.message);console.log('           → 在本目录执行: npm rebuild better-sqlite3')}"
) else (
    if exist "node_modules" (
        echo     [!] node_modules 存在但 better-sqlite3 未构建
        echo         → 在本目录执行: npm ci
    ) else (
        echo     [-] 尚未安装依赖（正常，解压后先 npm ci）
    )
)
echo.

echo ================================================================
echo   结论
echo ================================================================
if defined MISSING (
    echo   [X] 环境不满足，先解决上面标 X 的项
    echo       没有 Node 请安装：node-v22.23.4-x64.msi（或更高 20.x/22.x LTS）
) else (
    echo   基础环境 OK。下一步看第 3 项：
    echo     npm 源可达   → 直接 npm ci
    echo     npm 源不可达 → 用离线依赖包，见 docs\内网部署说明.md
)
echo.
pause
