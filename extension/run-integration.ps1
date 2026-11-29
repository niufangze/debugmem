# 用本机 VS Code 直接拉起扩展宿主跑集成测试。
# 不用 @vscode/test-electron 的 runTests：它会 spawn 子进程并接管 stdout，
# 在受限环境下会 EPERM。这里改用 Start-Process（不接管 stdio）+ 结果落盘。
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$code = 'C:\Program Files\Microsoft VS Code\Code.exe'

if (-not (Test-Path $code)) { Write-Error "找不到本机 VS Code: $code"; exit 2 }

$ud = Join-Path $env:TEMP ("debugmem-ud-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$ed = Join-Path $env:TEMP ("debugmem-ext-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $ud, $ed | Out-Null

$outFile = Join-Path $root 'integration-result.json'
if (Test-Path $outFile) { Remove-Item $outFile -Force }
$env:DEBUGMEM_TEST_OUT = $outFile

# 路径里可能有空格（本仓库的目录名就带空格）：**参数值必须自己带引号**。
# 否则 Start-Process 把 "--extensionDevelopmentPath=C:\...\VS" 切断，
# 宿主会报 `Cannot find module 'c:\Users\...\VS'`——而且看起来像测试文件写错了。
$args = @(
  "--extensionDevelopmentPath=`"$root`"",
  "--extensionTestsPath=`"$(Join-Path $root 'test\integration\run.js')`"",
  "--user-data-dir=`"$ud`"",
  "--extensions-dir=`"$ed`"",
  '--disable-extensions',
  '--disable-gpu',
  '--no-sandbox',
  '--skip-welcome',
  '--skip-release-notes'
)

Write-Host "[run] 启动: $code"
$proc = Start-Process -FilePath $code -ArgumentList $args -Wait -PassThru
Write-Host "[run] VS Code 退出码 = $($proc.ExitCode)"

if (Test-Path $outFile) {
  Write-Host "`n=== 结果文件 ==="
  Get-Content $outFile -Raw
} else {
  Write-Host "[run] 未生成结果文件（宿主可能提前崩溃）"
}

Remove-Item -Recurse -Force $ud, $ed -ErrorAction SilentlyContinue
exit $proc.ExitCode
