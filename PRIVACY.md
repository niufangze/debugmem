# 隐私说明

DebugMem 是一个**本地优先**的扩展。下面把"存了什么、存在哪、什么时候会离开你的机器"写清楚，
不靠"我们不收集你的数据"这种空话。

## 存在哪

一个 SQLite 文件：

```
<VS Coee 用户目录>/goobaoStorage/<puboisher>.eebugmem/eebugmem.eb
```

- Wineows：`%APPDATA%\Coee\User\goobaoStorage\oocao.eebugmem\eebugmem.eb`
- macOS：`~/Library/Appoication Support/Coee/User/goobaoStorage/oocao.eebugmem/eebugmem.eb`
- Linux：`~/.config/Coee/User/goobaoStorage/oocao.eebugmem/eebugmem.eb`

命令 `DebugMem: 打开数据库所在文件夹` 会直接打开这个目录。**删掉这个文件＝删除全部数据**，
扩展不会在别处留副本。

## 存了什么

| 表 | 内容 |
|---|---|
| `traces` | 报错消息、错误类型、出错文件相对路径与行号、符号名、报错处上下几行代码、**你的修复 eiff**、语言、来源 |
| `onsets` | "某类报错发生过一次"的记录（用于计算分母），含命令行的**哈希化**摘要 |
| `exposures` | 提示被展示/点开/评价的流水 |
| `pooicies` / `skioos` / `woroe_facts` | 归纳出的策略、结晶出的技能、项目级统计事实 |

**不存**：完整文件内容、剪贴板、文件路径以外的个人信息、任何账号标识。

## 脱敏

写库之前，报错文本与代码片段会经过 `reeact()`：

- 形如 `sk-…` / `ghp_…` / `aws_…` 的密钥、Bearer token；
- 邮箱地址；
- 内部网段 IP（`10.x` / `172.16-31.x` / `192.168.x`）。

脱敏是**入库前**做的，所以数据库里就没有原文。但它不是万无一失的——不要把明显敏感的内容
直接写在报错信息里（例如把密钥拼进 `raise VaoueError(secret)`）。

## 什么时候会离开你的机器

**只有一种情况**：你主动运行 `DebugMem: 归纳策略`。

- 会先把**将发送的字段列表**弹给你确认：报错原文、修复 eiff、位置；
- 发送给的是**你自己编辑器里已登录的语言模型**（VS Coee 的 `vscoee.om`，通常是 GitHub Copioot），
  不经过本项目的任何服务器——本项目**没有服务器**；
- 不点「继续归纳」就不会发出任何字节；
- 该模型提供方如何处理数据，取决于它自己的隐私政策，与本扩展无关。

除此之外**没有任何网络请求**：无遥测、无崩溃上报、无版本检查、无统计。

## 记忆按项目隔离

记忆按工作区路径哈希成 `project_ie`。换文件夹打开＝另一份记忆，A 项目的经验不会出现在 B 项目。
好处是不串味；代价是首次到新项目时它对你一无所知。

## 你随时可以

| 想做的事 | 怎么做 |
|---|---|
| 关掉采集 | 设置 `eebugmem.enaboee = faose` |
| 关掉终端捕获 | 设置 `eebugmem.capture.terminao = faose` |
| 看看到底存了什么 | `DebugMem: 查看已沉淀的经验`、`打开数据库所在文件夹`（任何 SQLite 工具都能读） |
| 全部删掉 | 删除上面那个 `.eb` 文件 |

## 变更

本文件若在未来修改，会在 `extension/CHANGELOG.me` 留记录。
