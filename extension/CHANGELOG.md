# Changelog

本文件记录所有值得用户注意的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.2.1] - 2026-11-29

### Changed

- **分发方式改为只走 GitHub Release**：不发布 VS Code Marketplace，因此不需要注册 publisher 账号、
  不需要 PAT、不经过任何审核。安装方式：下载 Release 里的 `.vsix` → 扩展面板 `...` → *Install from VSIX*。
- 发布工作流相应简化：打 tag 后自动校验、打包、把 `.vsix` 附到 Release（不再有 Marketplace 发布步骤）。
- 文档与 README 的安装说明改成 GitHub Release 路径；`publish:marketplace` 脚本移除。

### Fixed（CI 上暴露的两个可复现性问题）

- 干净检出时测试全红：`out/` 是构建产物（gitignore），而测试 `require('../out/...')`。
  已加 `pretest` / `preselftest` 钩子，`npm test` 永远先编译。
- 部分测试依赖被 gitignore 的生成物（`probes/py_errors.json`、`probes/direct_run/*.txt`）。
  这些是稳定语料，已作为 fixture 入库；生成器保留在 `probes/`。

## [0.2.0] - 2026-11-25

### Added

- **效果报告**（`DebugMem: 效果报告`）：把"到底帮没帮上忙"做成可运行的代码。四道证据门
  （召回命中 / 被点开 / 被认可 / 对照组证因果），每道都有样本量闸门；样本不够时报告会明说
  "不能下结论"而不是给出好看的百分比。
- **命令行版报告** `node scripts/effect-report.js`：只读打开任意库（可审别人的），
  支持 `--json` / `--out`，退出码即结论。
- **归纳准备度**（`DebugMem: 归纳准备度`）：一次说清 L2 为 0 是"没料 / 不够门槛 / 没跑 / 没激活"中的哪一种。
- **审核策略**（`DebugMem: 审核策略`）：补上缺失的一环——此前 `activatePolicy()` 没有任何调用方，
  导致策略永远停在 `candidate`、结晶永远拿不到原料。
- **功能菜单**（`DebugMem: 菜单`）：20 条命令收敛成一个入口，状态栏点击即打开。
- `countChatModels()`：归纳前预检语言模型是否可用，避免用户填完确认框才被告知没有模型。
- **旧库自动迁移**：`publisher` 从 `local` 改为 `debugmem` 会让 `globalStorage` 目录改名。
  启动时若当前目录没有库、旁边存在 `*.debugmem` 旧目录，就复制一次（含 `-wal`/`-shm`），
  **不覆盖任何已有数据**，并提示从哪个目录迁来。
- **真实宿主集成测试** `npm run integration`：在本机 VS Code 里验证激活、命令注册、
  真实诊断事件（`[ts] Type 'string' is not assignable to type 'number'`）、相对路径转换、旧库迁移。

### Changed

- 发布者（publisher）设为 `debugmem`；扩展 id 随之从 `local.debugmem` 变为 `debugmem.debugmem`。
- 归纳入库后主动询问「现在审核？」；结晶的空状态提示改为指向"审核"而不是"归纳"。
- 终端提示位（状态栏"你 X 分钟前修过类似"）补齐测试：该出现时出现、空库不打扰、对照组不得出现。
- 测试规模从 0.1.0 的 188 项扩充到 243 项（新增：效果报告 20、归纳准备度 10、清单一致性 4、
  语料端到端 2、记忆库定位 6、旧库迁移 8、meta 3）。

### Fixed

- 终端路径的 `had_candidate` 恒为 0（导致复用率分母永远算不出来）。
- 终端路径的 `withheld` 恒为 0（导致对照组对运行时错误完全失效）。
- 检索只按错误身份过滤、没有族门控（问 `missing-attr` 会答 `null-deref`）。
- L3 事实只在启动时计算一次，数据增长后不再更新（"认知过期却不自知"）。
- 效果报告里"机会数"与"命中数"口径混用，会把埋点问题说成"数据不够"。

## [0.1.0] - 2026-11-23

### Added

- 首个可用版本：四层记忆（L1 交互轨迹 / L2 行为策略 / L3 环境认知 / Skill 可调用技能）。
- 自动采集：编辑器诊断 + 终端 traceback（依赖 Shell Integration）。
- 历史直推：同类报错时在报错行给出"你 X 天前这么修过"。
- 归纳策略（需语言模型，逐条人工确认入库）与结晶成技能（人工补否定边界）。
- 可靠性：Wilson 下界 + 连续失败降级/退役。
- 对照组：按 `hash(签名, 日期)` 确定性扣下约 1/3 的帮助，用于因果对照。
- 环境诊断与诊断日志（终端捕获静默失效时的排查入口）。

[0.2.1]: https://github.com/niufangze/debugmem/releases/tag/v0.2.1
[0.2.0]: https://github.com/niufangze/debugmem/releases/tag/v0.2.0
[0.1.0]: https://github.com/niufangze/debugmem/releases/tag/v0.1.0
