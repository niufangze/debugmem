# DebugMem — 把你修 bug 的经验攒下来

> 一个 VS Code 扩展：自动把你每次修 bug 的过程沉淀成可复用的检查路径，下次遇到同类报错时把历史修复摆到你面前。

**安装（只从 GitHub Release 分发，没有市场条目）**：
下载 [`debugmem-*.vsix`](https://github.com/niufangze/debugmem/releases) → VS Code 扩展面板右上角 `...` → *Install from VSIX* → 重载窗口。

**范围（v1）**：Python 单语言 × 全量报错。不限定错误类型——错误身份由工具自带（运行时异常类型 / Pylance 规则 id / Ruff 规则码）。

**当前状态（0.2.1）**：机制已打通并在真实宿主里验证；**效果尚待验证**——它现在能保证"每次修复都被记下来、下次同类报错能被找出来"，不能保证"你一定觉得有用"。判断标准见 `docs/06-如何看出它真的有用.md`。

---

### In English

**DebugMem** is a local-first memory for debugging. It watches your Python errors and the diff you
apply to fix them, stores the pair locally (SQLite), and resurfaces the past fix when a similar error
appears again — attached to the error line, with the exact change you made.

- **Zero telemetry, no account, no server.** The only outbound call happens when *you* run policy
  induction; it uses the language model already authenticated in your editor, and shows you the exact
  payload first.
- **Zero runtime dependencies** (uses the built-in `node:sqlite`).
- **Honest status:** the mechanism is verified; whether it makes you measurably faster is **not yet
  proven** — the extension ships with a control group and an evidence report so you can settle it
  yourself. Nothing here claims otherwise.

> The UI strings are currently Chinese-only; the repository docs cover the design in depth.

---

## 它做什么

1. **自动采集**：报错出现、你改了哪些行、报错消失（或重跑通过），全程无需你为"记录"做任何操作。
2. **历史直推**：下次遇到同类报错，报错行的灯泡里会给出"你 X 天前这么修过"，附当时实际改动。
3. **归纳策略**：同类修复攒够后，可让编辑器内置模型压缩成一条可执行的检查路径（**必须你逐条确认才入库**）。
4. **失败即淘汰**：策略连续失败会被降权归档，不会一直乱推。

## 要求

| 项 | 要求 |
|---|---|
| VS Code | ≥ 1.113 |
| 语言 | Python 3.x（用 Pylance / Ruff 时静态诊断更完整） |
| 终端 | **必须支持 Shell Integration**：PowerShell / bash / zsh / fish 可以，**cmd.exe 不支持** |
| 归纳功能 | 需要可用的语言模型（GitHub Copilot 等提供 chat 模型的扩展）；不装也能用前两条 |

## 采集来源

| 来源 | 说明 |
|---|---|
| 编辑器诊断 | 静态类型/语法错误（Pylance、Ruff 等） |
| 终端 traceback | 运行时异常（`python x.py`、Run Python File、pytest） |

**采不到**：F5 调试器输出（走 Debug Console）、Jupyter、在 VS Code 之外的终端里跑的代码。

## 命令

先记住一个：**`DebugMem: 菜单（全部功能）`** —— 也可以直接点右下角的 `DebugMem N` 状态栏。下面是全部动作。

| 命令 | 作用 |
|---|---|
| `DebugMem: 查看已沉淀的经验` | 统计与数据库位置 |
| `DebugMem: 显示评估统计` | L1 漏斗（报错发生/有帮助/被点开/精确率）+ L2/L3 计数 |
| `DebugMem: 效果报告（到底帮没帮上忙）` | 生成 Markdown 报告：四道证据门、对照组对比、还差多少样本 |
| `DebugMem: 查看某条历史修复` | 某次修复的完整 diff |
| `DebugMem: 标记刚才的建议有用 / 没用` | 反馈（用于算激活精确率；不弹窗打扰） |
| `DebugMem: 归纳准备度（L2 为什么是 0 条）` | 分清是没料、不够门槛、没跑，还是没激活 |
| `DebugMem: 归纳策略` | 选根因族 → 调模型 → 逐条审核入库（L1→L2） |
| `DebugMem: 审核策略（候选 → 生效）` | 候选策略人工过目后置为生效——**不做这一步，结晶拿不到原料** |
| `DebugMem: 把策略结晶成技能` | L2→Skill：机器出草稿，**你补否定边界并确认启用** |
| `DebugMem: 查看技能列表` | 技能及其可靠性、状态（草稿/生效/降级/归档） |
| `DebugMem: 这条技能有效 / 无效` | 技能结果回填——**这是技能唯一的淘汰信号**，不回填永远不会被淘汰 |
| `DebugMem: 查看项目认知` / `重建项目认知` | L3 环境事实（可查看推翻条件与支撑数据） |
| `DebugMem: 环境诊断（排查为什么没记录）` | 一键导出：终端是否支持 Shell Integration、设置、数据计数、最近日志 |
| `DebugMem: 打开诊断日志` / `打开数据库所在文件夹` | 实时日志与库文件 |

## 设置项

| 设置 | 默认 | 说明 |
|---|---|---|
| `debugmem.enabled` | `true` | 总开关；关闭后不再新增任何轨迹 |
| `debugmem.capture.terminal` | `true` | 是否捕获终端运行时异常 |
| `debugmem.capture.autoCommit` | `false` | 修复完成后静默入库（不弹确认） |
| `debugmem.capture.minCaseMs` | `1500` | 诊断存活时间低于此值不记录（过滤输入中的瞬时错误） |
| `debugmem.capture.contextLines` | `5` | 记录报错处上下各多少行代码 |
| `debugmem.control.withholdRatio` | `0` | **对照组**：按确定性哈希扣下此比例的帮助，用于证明"干预下降"不是熟练度造成。观测期建议设 33，日常保持 0 |

## 隐私

- 数据**只存本地**：`globalStorage` 下的一个 SQLite 文件，无账号、无云端。
- 报错与代码片段**入库前脱敏**（密钥、token、邮箱、内网地址）。
- **无任何遥测**，不收集、不上传任何使用数据。
- 唯一的外部通信是「归纳策略」：调用**你自己**编辑器里的语言模型，且发送前会弹窗列出将发送的 3 个字段（报错原文、修复 diff、位置），你确认后才发。

细节见仓库 `PRIVACY.md`。

## 已知限制

- 静态诊断型的空值/类型问题能不能被捕获，取决于你是否装了对应的语言服务。
- **运行时异常依赖 Shell Integration**：默认终端若是 `cmd.exe`，这条路完全不通且**不会有任何报错**（状态栏一直是 0）。改 `terminal.integrated.defaultProfile.windows` 为 PowerShell 即可。出问题先跑 `DebugMem: 环境诊断（排查为什么没记录）`。
- 归纳质量高度依赖模型；本版**不承诺**归纳结果一定可用，它只是候选，最终由你判断。
- 记忆按**工作区路径**隔离：换一个文件夹打开就是另一份记忆（避免跨项目串味，代价是首次到新项目时是空的）。

## 开发

```powershell
cd extension
npm install
npm run compile          # 编译
npm test                 # 全部单测（不要用 node --test，本机对子进程管道有限制）
npm run package          # 打包 vsix
```

端到端语料与探针在仓库根的 `corpus/`、`probes/`；完整设计文档在 `docs/`。
