@echo off
chcp 65001 >nul
title Evidence Writer - 重新编译
cd /d "%~dp0\.."

echo ================================================================
echo   Evidence Writer 重新编译
echo ================================================================
echo.
echo 你正在修改代码，所以需要本脚本重建产物。
echo 改动前后的目录差异：
echo   dist\              ← 后端（TypeScript 编译）
echo   web-dist\          ← 网页前端（Vite 构建）
echo   word-addin-dist\   ← Word 插件（Vite 构建）
echo.

if not exist "node_modules\typescript" (
    echo [X] 没有找到开发依赖（typescript / vite）。
    echo     这个包应该包含完整开发依赖，请确认是否解压了正确的包：
    echo     evidence-writer-dev-deps.part*.zip
    echo.
    pause
    exit /b 1
)

echo [1/3] 检查原生模块 ...
node -e "require('better-sqlite3')" 2>nul
if errorlevel 1 (
    echo       不匹配，重建中 ...
    call npm rebuild better-sqlite3
    if errorlevel 1 (
        echo [X] better-sqlite3 重建失败，见 docs\内网部署说明.md
        pause
        exit /b 1
    )
)
echo       OK
echo.

echo [2/3] 编译后端 ...
call npm run build
if errorlevel 1 (
    echo [X] 后端编译失败，请检查上面的类型错误。
    pause
    exit /b 1
)
echo.

echo [3/3] 构建前端与插件 ...
call npm run build:web
if errorlevel 1 (
    echo [X] 网页前端构建失败。
    pause
    exit /b 1
)
call npm run build:addin
if errorlevel 1 (
    echo [X] Word 插件构建失败。
    pause
    exit /b 1
)

echo.
echo ================================================================
echo   全部完成。可以运行 scripts\启动服务.bat
echo ================================================================
echo.
echo 注意：若修改了 word-addin 代码，Word 会按清单版本缓存。
echo       需同步提升 word-addin-catalog\manifest.xml 的 ^<Version^>，
echo       否则 Word 仍会加载旧的任务窗格。
echo.
pause
