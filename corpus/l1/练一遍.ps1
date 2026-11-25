# L1 语料：跑一轮，把 14 个缺陷变成 14 条轨迹。
#
# 每个文件跑两次：
#   第 1 次用有 bug 的版本 → 终端里崩掉 → 扩展记一条"报错发生"（分母）
#   第 2 次用修好的版本   → 同一条命令跑通 → 扩展 diff 出改动 → 落一条轨迹并回填
#
# 为什么必须"同一条命令跑两次"：扩展用 `命令行|签名` 匹配同一次回归。
# 写成 `python xxx.py` 两次一字不差，才认得出是同一次修复。
# 所以脚本里两次调用用的是同一个 $dst 路径，不要手动改命令。
#
# 注意事项（都踩过）：
#   1. 必须是 VS Code 的**集成终端**（PowerShell 或 bash）；cmd.exe 不支持 Shell Integration，捕获会静默失效；
#   2. 这些文件**不要在编辑器里打开**——脚本从外部覆盖文件，编辑器会提示"文件已更改"来打断你；
#   3. 本文件必须以 UTF-8 **带 BOM** 保存：PowerShell 5.1 会把无 BOM 的脚本按 GBK 读，中文注释直接导致语法错误；
#   4. 跑完大约 1 分钟，期间终端会不断刷 traceback，那是**预期**的。

$ErrorActionPreference = 'Continue'

$here  = $PSScriptRoot
$buggy = Join-Path $here 'buggy'
$fixed = Join-Path $here 'fixed'
$work  = Join-Path $here 'work'

if (-not (Test-Path $buggy) -or -not (Test-Path $fixed)) {
    Write-Host '找不到 buggy/ 或 fixed/ 目录。先跑一次：python make_corpus.py' -ForegroundColor Red
    exit 1
}
if (-not (Test-Path $work)) {
    New-Item -ItemType Directory -Path $work | Out-Null
}

if ($env:TERM_PROGRAM -ne 'vscode') {
    Write-Host '⚠ 这看起来不是 VS Code 集成终端。扩展只能捕获集成终端里的输出，' -ForegroundColor Yellow
    Write-Host '  在别处跑不会产生任何轨迹。请用：终端 → 新建终端。' -ForegroundColor Yellow
}

$files = Get-ChildItem $buggy -Filter *.py | Sort-Object Name
if ($files.Count -eq 0) {
    Write-Host 'buggy/ 里没有 .py 文件。先跑：python make_corpus.py' -ForegroundColor Red
    exit 1
}

Write-Host ''
Write-Host ('=' * 74)
Write-Host ('  L1 语料：{0} 个文件 × 2 次运行（崩 → 改好 → 重跑成功）' -f $files.Count)
Write-Host '  预计 1 分钟。中途刷 traceback 是正常的，不要中断。'
Write-Host ('=' * 74)

$i = 0
foreach ($f in $files) {
    $i++
    $dst = Join-Path $work $f.Name

    Copy-Item $f.FullName $dst -Force
    Write-Host ''
    Write-Host ('[{0}/{1}] {2} —— 第 1 次：预期崩溃' -f $i, $files.Count, $f.Name) -ForegroundColor Cyan
    python $dst
    # 等扩展把终端输出读干净（它是异步流失读取），再改文件
    Start-Sleep -Milliseconds 2000

    Copy-Item (Join-Path $fixed $f.Name) $dst -Force
    Write-Host ('[{0}/{1}] {2} —— 第 2 次：已修复，预期成功' -f $i, $files.Count, $f.Name) -ForegroundColor Green
    python $dst
    # 等扩展完成 diff 与落库
    Start-Sleep -Milliseconds 2000
}

Write-Host ''
Write-Host ('=' * 74)
Write-Host '跑完了。预期结果：14 次报错 → 12~14 条轨迹（同签名会被去重）。'
Write-Host ''
Write-Host '接着看这两条命令（Ctrl+Shift+P 里输入 DebugMem）：'
Write-Host '  · DebugMem: 归纳准备度（L2 为什么是 0 条）—— 应看到 null-deref / missing-key / type-mismatch 各 3 条'
Write-Host '  · DebugMem: 效果报告（到底帮没帮上忙）—— 看漏斗走到哪一步'
Write-Host ('=' * 74)
