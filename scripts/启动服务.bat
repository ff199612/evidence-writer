@echo off
chcp 65001 >nul
title Evidence Writer - 启动服务
cd /d "%~dp0\.."

echo ================================================================
echo   Evidence Writer 启动中
echo ================================================================
echo.

if not exist "node_modules" (
    echo [X] 没有找到 node_modules，依赖未安装。
    echo     请先执行：npm ci
    echo     完全离线环境请用离线依赖包，见 docs\内网部署说明.md
    echo.
    pause
    exit /b 1
)

echo 正在检查 better-sqlite3 ...
node -e "require('better-sqlite3')" 2>nul
if errorlevel 1 (
    echo [!] better-sqlite3 无法加载（多半是 Node 版本与原生模块不匹配）
    echo     正在尝试重建 ...
    call npm rebuild better-sqlite3
    if errorlevel 1 (
        echo.
        echo [X] 重建失败。请双击运行 scripts\适配原生模块.bat 查看指引。
        pause
        exit /b 1
    )
)
echo [OK] 依赖检查通过
echo.

echo 服务地址：http://127.0.0.1:5173
echo 健康检查：http://127.0.0.1:5173/api/health
echo 关闭此窗口即停止服务。
echo.

REM Compile once if the built output is missing; then run the compiled server,
REM which needs no dev toolchain (tsx/typescript) at all.
if not exist "dist\index.js" (
    echo [i] 未找到编译产物，正在构建 ...
    call npm run build
    if errorlevel 1 (
        echo [X] 构建失败，请把上面的报错发给维护者。
        pause
        exit /b 1
    )
)

node dist\index.js web
pause
