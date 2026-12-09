# 发布流程（RELEASING）

**分发方式：只走 GitHub Release。** 不发布到 VS Code Marketplace，因此**不需要 publisher 账号、不需要 PAT、不需要审核**——
打一个 tag，工作流自动校验、打包、把 `.vsix` 附到 Release 上。

用户安装：下载 Release 里的 `.vsix` → VS Code 扩展面板右上角 `...` → *Install from VSIX*。

下面每一步都有验收标准，不要跳。

---

## 0. 一次性准备（仓库已就绪，通常不用做）

### 0.1 发布身份（只在换人/换仓库时用）

```powershell
node tools/set-identity.js --check                                  # 看现状与残留占位符
node tools/set-identity.js --owner <GitHub 用户名>                    # 只改仓库地址
node tools/set-identity.js --publisher <id> --owner <用户>             # 连扩展 id 一起改
```

它一次改 5 处（package.json 的 publisher/repository/homepage/bugs、CHANGELOG 版本链接、集成测试默认扩展 id、文档示例路径）。

| 项 | 现在 | 说明 |
|---|---|---|
| `publisher` | `debugmem` | **不涉及市场**，但它决定扩展 id（`debugmem.debugmem`）与数据目录（`globalStorage/<publisher>.debugmem`）。改它**不会丢数据**：启动时会自动迁移旧目录 |
| 仓库地址 | `https://github.com/niufangze/debugmem` | `--owner` 改 |
| 版本 | 见 `extension/package.json` | 发版时改，见 §1.1 |

验收：`node tools/set-identity.js --check` 返回 0。

### 0.2 账号与密钥

**不需要。** GitHub Release 用仓库自带的 `GITHUB_TOKEN`（工作流里由 `permissions: contents: write` 授予），不额外配 secret。

> 只有一种例外：如果你以后想改发 Marketplace，才需要 `vsce login` + PAT。当前流程完全不需要。

---

## 1. 每个版本的流程

### 1.1 改版本号

```powershell
cd extension
npm version patch|minor|major --no-git-tag-version
```

- **patch**：只改 bug / 文档；**minor**：加功能、不改语义；**major**：数据结构或默认行为变化。
- 同时更新 `extension/CHANGELOG.md`（写"用户能感知到什么"，不是 commit log）。
- 打包脚本里的文件名跟着改：`package.json → scripts.package` 的 `--out debugmem-<版本>.vsix`。

验收：`package.json` 的 `version` 与 CHANGELOG 顶部一致。

### 1.2 全绿闸门

```powershell
cd extension
npm run typecheck                      # 0 error
npm test                               # 全部单测（会自动先编译）
npm run selftest                       # 27 项脚本自检
npm run docs:check                     # 文档相对链接
cd ..
python corpus/l1/make_corpus.py --check  # 语料自洽
node probes/corpus_families.js         # 语料落点（三族各 3 条）
```

验收：**任何一项红就不发。** 不要用"本地/上次是绿的"代替现在跑一遍——
CI 曾经两次因为"本地有 out/、有生成物而干净检出没有"失败，就是这么来的。

### 1.3 打包并自检

```powershell
cd extension
npm run package        # → debugmem-<版本>.vsix
```

解包后跑产物自检（`verify-vsix.js` 需要传解压后的目录）：

```powershell
$tmp = Join-Path $env:TEMP "vsix-check"; Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item *.vsix (Join-Path $env:TEMP 'p.vsix.zip'); Expand-Archive (Join-Path $env:TEMP 'p.vsix.zip') $tmp
node scripts/verify-vsix.js (Join-Path $tmp 'extension')
```

验收：

- 包内只有 `package.json` / `README.md` / `CHANGELOG.md` / `LICENSE` / `icon.png` / `out/**/*.js`；
- 没有 `src/`、`test/`、`scripts/`、`*.map`、`*.db`、`node_modules/`；
- `verify-vsix.js` 五项全过（manifest / 洁癖 / 引用 / 依赖 / 语法）。

### 1.4 本地安装验证（**必做**）

```powershell
code --install-extension debugmem-<版本>.vsix --force
```

然后**手工**走一遍（自动化替不了，历史 bug 全在这里）：

1. 重载窗口 → 状态栏出现 `DebugMem N`；
2. 打开一个 Python 文件夹 → 集成终端（PowerShell）跑一个会崩的脚本 → 改 → 重跑成功；
3. 状态栏 +1；`DebugMem: 查看已沉淀的经验` 能看到那条；
4. 造一个同类报错 → 出现「你 X 分钟前修过类似」；
5. `DebugMem: 环境诊断` 全绿；
6. `DebugMem: 菜单` 能列出全部命令且都能点开。

> 为什么第 2 步必须手工：集成测试宿主拿不到 Shell Integration（`createTerminal().shellIntegration` 为 undefined），
> 所以"终端捕获"这段只能在你真实窗口里验。脚本会明确跳过，不会假装通过。

### 1.5 发版：tag → 自动 Release

```powershell
git tag v<版本>
git push origin v<版本>
```

`.github/workflows/release.yml` 会：`npm ci` → typecheck → 全部测试 → 自检 → 打包 → **建 Release 并附上 vsix**。

> 若 `git push` 报 `Failed to connect to github.com:443`（本机实测会间歇性出现，`api.github.com` 却正常）：
> 先重试一次；仍不行就网页建 tag（Releases → *Draft a new release* → 填新 tag 名 → Publish，
> 工作流同样会被触发），或用 API 建 ref：
>
> ```powershell
> $sha = git rev-parse HEAD
> # POST /repos/<owner>/<repo>/git/refs  { "ref": "refs/tags/v0.x.y", "sha": $sha }
> ```
不需要手动上传，不需要网页操作。

验收：

- Actions 里 `Release` 工作流绿；
- Release 页面能直接下到 `debugmem-<版本>.vsix`；
- 在**另一台机器/干净配置**上下载安装能跑（至少确认包大小与版本号对）。

> 手动兜底：工作流挂了也能网页上传——Releases → Draft a new release → 选 tag → 传 vsix。

### 1.6 建议（不强制）

- **补一张真实截图**：本仓库没有截图，因为不想放合成图。截图请来自你自己真实使用的窗口。
- README 顶部的 CI 与 License 徽章会自动反映状态；想加版本徽章就用
  `https://img.shields.io/github/v/release/niufangze/debugmem`（注意 Markdown 里徽章要写成
  图片再套链接，否则会被当成普通链接）。

---

## 2. 发布后

| 动作 | 为什么 |
|---|---|
| 看 GitHub issues / Releases 的下载数 | 头 48 小时的反馈最有信息量；下载数用 API 就能看 |
| 记录首次安装失败的报障 | 激活失败通常意味着 `engines` 或 `node:sqlite` 不可用 |
| 一周后跑一次 `DebugMem: 效果报告` | 建立基线，别等两周才发现数据不对 |
| 把这次踩到的坑补进本文件 | 流程文档不更新就会腐烂 |

## 3. 版本纪律

- **不做破坏性数据迁移**：表结构用 `CREATE TABLE IF NOT EXISTS` + `ensureColumn` 演进，旧库必须能直接打开；
- **不删命令**：删了会让用户的快捷键/习惯失效，改为标记 deprecated；
- **不悄悄改指标口径**：`report.ts` 里任何口径变化都要在 CHANGELOG 里单独说明，否则历史数据与旧报告不可比；
- **tag 一旦有下载就别挪**：GitHub 上你可以删 Release、改 tag，但**用户已经下载的 vsix 收不回来**。

## 4. 出问题怎么回滚

1. 立即发一个 `patch` 修掉，比等更好；
2. 严重问题时：把有问题的 Release 标成 *Pre-release* 或删除附件，并在 Release 说明里写清"请用 vX.Y.Z"；
3. 数据损坏：Release 说明里给出"删库重来"的具体路径（`PRIVACY.md` 第 1 节）；
4. 在 CHANGELOG 里如实记录事故，不写"小问题已修复"。
