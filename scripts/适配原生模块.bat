@echo off
chcp 65001 >nul
title Evidence Writer - 原生模块适配
cd /d "%~dp0\.."

echo ================================================================
echo   better-sqlite3 原生模块适配
echo ================================================================
echo.
echo 背景：better-sqlite3 是原生模块，与 Node 主版本绑定。
echo       离线包里的 .node 文件是在开发机（Node 22 / ABI 127）编译的，
echo       若本机是 Node 24（ABI 137）会报 ERR_DLOPEN_FAILED。
echo       本脚本会针对本机 Node 重新编译。
echo.

node -v
node -p "'本机 ABI: '+process.versions.modules"
echo.

echo 正在测试当前原生模块 ...
node -e "require('better-sqlite3')" 2>nul
if not errorlevel 1 (
    echo [OK] 当前模块与本机匹配，无需处理。
    echo.
    pause
    exit /b 0
)

echo [!] 不匹配，开始重建（首次可能需要几分钟） ...
echo.
call npm rebuild better-sqlite3
if errorlevel 1 (
    echo.
    echo [X] 重建失败。可能是本机缺少编译工具。
    echo.
    echo     解决办法（任选其一）：
    echo     1. 安装 Python 3 + Visual Studio Build Tools（C++ 工作负载），再跑本脚本
    echo     2. 找一台 Node 主版本相同的机器，编译后拷回：
    echo        node_modules\better-sqlite3\build\Release\better_sqlite3.node
    echo.
    pause
    exit /b 1
)

echo.
node -e "require('better-sqlite3')" 2>nul
if errorlevel 1 (
    echo [X] 重建后仍无法加载，请把上面的报错发给维护者。
) else (
    echo [OK] 重建成功，现在可以启动服务了。
)
echo.
pause
