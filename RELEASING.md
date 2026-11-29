# 发布流程（RELEASING）

本文件是**发一个版本**的完整清单。照着做，每一步都有验收标准——不要跳。

---

## 0. 一次性准备（只做一次）

### 0.1 换掉发布身份（publisher + 仓库地址）

**一条命令改完 5 处**（package.json 的 publisher/repository/homepage/bugs、CHANGELOG 版本链接、
集成测试默认扩展 id、文档示例路径）：

```powershell
node tools/set-identity.js --owner <你的 GitHub 用户名>              # 只改仓库地址
node tools/set-identity.js --publisher <市场 id> --owner <用户>       # 两个都改
node tools/set-identity.js --check                                   # 复查：占位符清零才算完
```

`--check` 有残留会返回 1，可以直接当发布门禁。表里是它改了什么：

| 位置 | 现在 | 改成 |
|---|---|---|
| `extension/package.json` → `publisher` | `debugmem` | 你在 Marketplace 的 publisher id（小写字母/数字/短横线）。**扩展内置旧目录自动迁移**，换 id 不丢历史数据 |
| `extension/package.json` → `repository.url` / `homepage` / `bugs.url` | `https://github.com/niufangze/debugmem`（已填） | 换仓库时用 `--owner` / `--repo` 重跑 |
| `extension/CHANGELOG.md` → 底部链接 | `…/niufangze/debugmem/releases/tag/v*` | 同上 |
| `extension/test/integration/run.js` → 默认扩展 id | `<publisher>.debugmem` | 同上（或用 `DEBUGMEM_EXT_ID` 临时覆盖） |
| `docs/`、`README*.md`、`PRIVACY.md` 里的示例目录名 | `debugmem.debugmem` | `<新 publisher>.debugmem` |

验收：`node tools/set-identity.js --check` 返回 0；`cd extension; npx vsce ls` 能列出文件；`npm run package` 无 warning。

> **改 `publisher` 会改数据目录**（`globalStorage/<publisher>.<name>`）。本扩展**已内置自动迁移**：
> 启动时如果当前目录没有库，而旁边存在 `*.debugmem` 旧目录，就复制一次（含 `-wal` / `-shm`），
> **绝不覆盖已有数据**，并弹一条提示说明从哪个目录迁来。
>
> 想手工迁移（或用旧版扩展时）：
>
> ```powershell
> $gs = "$env:APPDATA\Code\User\globalStorage"
> Copy-Item "$gs\local.debugmem" "$gs\<新publisher>.debugmem" -Recurse
> ```
>
> 若确实想从零开始，先跑一次 `DebugMem: 效果报告` 留个存档再删目录。

### 0.2 注册账号与 token

```powershell
npx vsce login <你的 publisher id>   # 粘贴 Marketplace PAT
```

PAT 需要 **Marketplace → Manage** 权限。token 不要写进仓库。

### 0.3 建仓库

```powershell
git init
git add -A
git commit -m "chore: initial public release"
git remote add origin https://github.com/<你>/debugmem.git
git push -u origin main
```

验收：GitHub 页面上 README 渲染正常、徽章不 404、`LICENSE` 被识别为 MIT。

---

## 1. 每个版本的流程

### 1.1 改版本号

```powershell
cd extension
npm version patch|minor|major --no-git-tag-version
```

- **patch**：只改 bug；**minor**：加功能、不改语义；**major**：数据结构或默认行为变化。
- 同时更新 `extension/CHANGELOG.md`（写"用户能感知到什么"，不是 commit log）。

验收：`package.json` 的 `version` 与 CHANGELOG 顶部一致。

### 1.2 全绿闸门

```powershell
cd extension
npm run typecheck                      # 0 error
npm test                               # 全部单测
node scripts/replay.js --self-test     # 13 项
node scripts/export.js --self-test     # 14 项
npm run docs:check                     # 文档链接（目录一改就断）
cd ..
python corpus/l1/make_corpus.py --check  # 语料自洽
node probes/corpus_families.js         # 语料落点
```

验收：**任何一项红就不发。** 尤其不要用"上次是绿的"代替现在跑一遍。

### 1.3 打包并自检

```powershell
cd extension
npm run package        # → debugmem-<version>.vsix
node scripts/verify-vsix.js <解压后的 extension 目录>
```

验收：

- 包内只有 `package.json` / `README.md` / `CHANGELOG.md` / `LICENSE` / `icon.png` / `out/**/*.js`；
- 没有 `src/`、`test/`、`scripts/`、`*.map`、`*.db`、`node_modules/`；
- `verify-vsix.js` 五项全过（manifest / 洁癖 / 引用 / 依赖 / 语法）。

### 1.4 本地安装验证（**必做**）

```powershell
code --install-extension debugmem-<version>.vsix --force
```

然后**手工**走一遍（这一步自动化不了，而且历史 bug 全在这里）：

1. 重载窗口 → 状态栏出现 `DebugMem N`；
2. 打开一个 Python 文件夹 → 集成终端（PowerShell）跑一个会崩的脚本 → 改 → 重跑成功；
3. 状态栏 +1；`DebugMem: 查看已沉淀的经验` 能看到那条；
4. 造一个同类报错 → 出现「你 X 分钟前修过类似」；
5. `DebugMem: 环境诊断` 全绿；
6. `DebugMem: 菜单` 能列出全部命令且都能点开。

### 1.5 发布

```powershell
cd extension
npx vsce publish --packagePath debugmem-<version>.vsix
```

或者先 `npx vsce package` 再在 Marketplace 网页上传。

> **建议补两张真实截图**（本仓库没有截图，因为不想放合成图）：一张"报错行灯泡里的历史修复"，
> 一张"效果报告"。市场页面上有截图与只有文字的转化率差很多。截图请来自**你自己真实使用**的窗口，
> 不要摆拍。

### 1.6 GitHub Release

```powershell
git tag v<version>
git push origin v<version>
```

在 GitHub 上建 Release：标题 `v<version>`，正文＝CHANGELOG 对应段落，附件上传 `.vsix`。
（`.github/workflows/release.yml` 会在打 tag 时自动构建并附上 vsix，见文件内注释。）

验收：Release 页面能直接下载 vsix；README 的安装说明指得通。

---

## 2. 发布后

| 动作 | 为什么 |
|---|---|
| 看 Marketplace 的 Q&A / issue | 头 48 小时的用户反馈最有信息量 |
| 记录首次安装量、激活失败率 | 激活失败通常意味着 `engines` 或依赖问题 |
| 一周后跑一次 `DebugMem: 效果报告` | 建立基线，不要等两周才发现数据不对 |
| 把"这次发布踩到的坑"补进本文件 | 流程文档不更新就会腐烂 |

## 3. 版本纪律

- **不做破坏性数据迁移**：`node:sqlite` 的表结构用 `CREATE TABLE IF NOT EXISTS` + `ensureColumn` 演进，
  旧库必须能直接打开；
- **不删命令**：删了会让用户的快捷键/习惯失效，改为标记 deprecated；
- **不悄悄改指标口径**：`report.ts` 里任何口径变化都要在 CHANGELOG 里单独说明——
  否则历史数据与新旧报告不可比。

## 4. 出问题怎么回滚

Marketplace 上**可以 unpublish 但不能收回已安装的版本**。所以：

1. 立即发一个 `patch` 修掉，而不是等；
2. 如果问题是数据损坏，Release 说明里给出"删库重来"的具体路径（`PRIVACY.md` 第 1 节）；
3. 在 CHANGELOG 里如实记录事故，不写"小问题已修复"。
