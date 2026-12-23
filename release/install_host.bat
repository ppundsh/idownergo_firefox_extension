@echo off
rem Paths are only read as !VAR!, so special characters in them are never parsed as commands.
setlocal EnableExtensions EnableDelayedExpansion

rem Lines above and including this command must stay ASCII: the rest of the file is read as UTF-8.
"!SystemRoot!\System32\chcp.com" 65001 >nul || (
    echo [ERROR] Cannot switch the console to UTF-8. Nothing was changed.
    pause
    exit /b 1
)

echo [iDownerGo Firefox Native Host Setup]

set "REG_KEY=HKCU\Software\Mozilla\NativeMessagingHosts\com.idownergo.bridge"
set "EXE_PATH=!LOCALAPPDATA!\MediaBridge\idownergo\service\iDownerGoDownloadService.exe"
set "TARGET_DIR=!LOCALAPPDATA!\idownergo-firefox"
set "JSON_PATH=!TARGET_DIR!\native_host_manifest.json"
set "ESCAPED_EXE=!EXE_PATH:\=\\!"

if not exist "!EXE_PATH!" (
    echo [失敗] 找不到 iDownerGo 桌面版服務元件：
    echo !EXE_PATH!
    echo 請先安裝官方 iDownerGo 桌面版，再重新執行。
    pause
    exit /b 1
)

rem If the folder cannot be created, the write below fails and reports it.
if not exist "!TARGET_DIR!\" mkdir "!TARGET_DIR!"

> "!JSON_PATH!" (
    echo {
    echo   "name": "com.idownergo.bridge",
    echo   "description": "iDownerGo Browser Bridge - Native Messaging Host (Unofficial Firefox Build)",
    echo   "path": "!ESCAPED_EXE!",
    echo   "type": "stdio",
    echo   "allowed_extensions": [
    echo     "idownergo-unofficial@community-bridge"
    echo   ]
    echo }
) || (
    echo [失敗] 無法寫入設定檔，尚未註冊：
    echo !JSON_PATH!
    pause
    exit /b 1
)

"!SystemRoot!\System32\reg.exe" add "!REG_KEY!" /ve /t REG_SZ /d "!JSON_PATH!" /f >nul || (
    echo [失敗] 無法寫入登錄檔：
    echo !REG_KEY!
    pause
    exit /b 1
)

echo [完成] 已註冊原生通訊主機。
echo 機碼：!REG_KEY!
echo 設定檔：!JSON_PATH!
echo 桌面版：!EXE_PATH!
pause
exit /b 0
