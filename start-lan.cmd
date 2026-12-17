@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 goto node_version
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major === 24 && minor >= 15 ? 0 : 1)"
if errorlevel 1 goto node_version
where npm.cmd >nul 2>&1
if errorlevel 1 goto npm_version
for /f "tokens=1,2 delims=." %%A in ('npm.cmd --version') do (
  if not "%%A"=="12" goto npm_version
  if %%B LSS 1 goto npm_version
)
if /i "%~1"=="--check" (
  if not exist "node_modules\.bin\vite.cmd" exit /b 1
  echo Environment and dependencies are ready.
  exit /b 0
)
if not exist "node_modules\.bin\vite.cmd" (
  echo Installing dependencies. Internet access is required for the first run.
  call npm.cmd run inst
  if errorlevel 1 goto failed
)
echo Friends can open the LAN address printed below in their browsers.
echo Keep this window and the host computer running while playing.
call npm.cmd run lan
if errorlevel 1 goto failed
exit /b 0

:node_version
echo Node.js 24.15 or a newer 24.x version is required.
goto failed

:npm_version
echo npm 12.1 or a newer 12.x version is required.
echo Install it with: npm install --global --ignore-scripts npm@12.1.0

:failed
echo Startup failed. Check the message above and try again.
if /i not "%~1"=="--check" pause
exit /b 1
