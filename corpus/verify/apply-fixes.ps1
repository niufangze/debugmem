# 把 cases/ 下 20 个文件批量替换成 fixed/ 里的修正版。
# 用途：快速验证「报错 → 修复 → 入库」整条链路（约 10 分钟拿到 20 条轨迹）。
#
# 注意两件事：
#   1. 脚本改文件**不会产生编辑器编辑事件**，所以 editBursts 会是 0；
#      想要真实的"改了几轮"指标，请手动改那几条你最关心的（见 说明.md 的 B 法）。
#   2. 本文件必须以 UTF-8 **带 BOM** 保存：Windows PowerShell 5.1 会按 ANSI(GBK) 读无 BOM 的脚本，
#      中文注释会打断语法（这个坑我踩过，脚本直接报 TerminatorExpectedAtEndOfString）。

$here = $PSScriptRoot
$cases = Join-Path $here "cases"
$fixed = Join-Path $here "fixed"

if (-not (Test-Path $cases) -or -not (Test-Path $fixed)) {
  Write-Host "找不到 cases/ 或 fixed/ 目录，请确认脚本与它们在同一文件夹下"
  exit 1
}

$n = 0
Get-ChildItem $fixed -Filter *.py | ForEach-Object {
  $dst = Join-Path $cases $_.Name
  if (Test-Path $dst) {
    Copy-Item $_.FullName $dst -Force
    $n++
  }
}

Write-Host "已套用 $n 个修正版到 cases/ — 现在逐个重跑，轨迹就会入库"