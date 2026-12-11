$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$lockFile = Join-Path $projectRoot 'data\smartbite.sqlite.lock'
if (!(Test-Path -LiteralPath $lockFile)) {
    Write-Host 'SmartBite не запущено.'
    exit 0
}
$botProcessId = [int](Get-Content -LiteralPath $lockFile)
$botProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $botProcessId"
if (!$botProcess) {
    Write-Host 'Процес уже зупинено. Можна запускати start.bat.'
    exit 0
}
if ($botProcess.Name -ne 'node.exe' -or $botProcess.CommandLine -notmatch 'src[\\/]main\.js') {
    throw 'PID належить іншій програмі — зупинку скасовано.'
}
Stop-Process -Id $botProcessId
Write-Host 'SmartBite зупинено. Дані залишилися в SQLite.'
