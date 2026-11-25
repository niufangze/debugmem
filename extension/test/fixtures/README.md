# test/fixtures/ —— 回放装置用的报错样本（模式 A）

对应 `docs/03-项目计划书.md` §6.5「回放装置」与 §M1 任务 1.7。
存放 `scripts/replay.js` 灌进真实检索层的 Python 报错样本，用来在**真实重复报错还没攒够**时
就验证/回归"检索与聚类质量"。

```
node scripts/replay.js            # 跑回放，打印报告
node scripts/replay.js --self-test  # 自检（断言全过才 exit 0）
```

## 🔴 铁律（`docs/03` §6.5）

**回放数据不得混入 M3 的干预次数对比。** 否则就是自己造数据证明自己有用。
replay 灌库时会给每条轨迹打标 `source='replay-fixture'`、`session_id='replay'`、固定 `created_at`；
统计干预次数 / 复用率前必须按 `source` 过滤。`scripts/export.js` 也会把这类行标成「回放(fixture)」并加警告。

用途边界（同样来自 §6.5）：

| 模式 | 用途 | 数据是否进评估 |
|---|---|---|
| A. 语法回放（本目录） | 灌进检索层，测召回/排序/聚类质量 | ✅ 可以（检索质量测试，不是效果评估） |
| B. 故障注入 | 示例工程里重新引入已知 bug 走完整闭环 | ⚠ 单独汇报，标注"注入实验" |
| C. 端到端冒烟 | 每次改代码后跑一遍防回归（`--self-test`） | ❌ 仅测试用 |

## 文件

- `errors.json` —— 全部 fixture（37 条 / **25 个不同错误身份**：运行时 17 个 · 静态 8 个）

## 字段

| 字段 | 必填 | 含义 |
|---|---|---|
| `name` | ✅ | fixture 唯一名（`KNOWN_SEPARATION` 等守卫按名字钉死，改名会让自检失败） |
| `kind` | ✅ | `runtime`（终端 traceback / 运行时异常）或 `static`（编辑器静态诊断） |
| `stderr` | runtime ✅ | 真实 stderr 全文（**这是被解析的对象**，不是人写的说明） |
| `message` + `code` | static ✅ | 诊断消息原文 + 诊断 code（静态诊断的"错误身份"就是 rule id） |
| `expectIdentity` | ✅ | 期望错误身份：运行时 = 异常类型，静态 = rule id |
| `expectGroup` | ✅ | 期望"根因组"：**同组要能互相召回，异组必须不被合并**（检索/聚类的地面真值） |
| `expectParserKind` | runtime | `runtime` / `syntax`（SyntaxError 家族即使有 Traceback 头也算编译期） |
| `expectLine` / `expectSymbol` | 可选 | 期望定位到的行号/符号，用于校验解析质量 |
| `expectMergeWith` | 可选 | 期望与另一条 fixture 去重合并成**同一条轨迹** |
| `pathRel` / `line` / `symbol` | static ✅ | 静态诊断没有 traceback，位置信息直接给 |
| `fixSummary` / `fixDiff` | ✅ | 修复摘要与 diff；`fixDiff` 首行 `# fix:` 是摘要标记（导出时优先用它） |
| `provenance` | ✅ | 数据来源说明（真实语料 / 派生 twin / 手写静态消息），**不许含糊** |

## 数据来源与诚实边界

- **运行时异常（28 条）**：来自 `probes/py_errors.json`（由 `gen_py_errors.py` 真实执行生成）
  与 `probes/direct_run/*.err.txt`（`python xxx.py 2> err.txt` 的真实 stderr）。
  改动只有两处，且都不改格式：
  1. 机器绝对路径 → 工作区相对路径（`app_demo/...`）；标准库路径中性化为 `C:/Python312/Lib/...`。
  2. 去掉语料生成器 `gen_py_errors.py` 的 harness 帧（真实直接运行时不存在这一帧）；
     语法家族的错误同时去掉了 Traceback 头，与真实直接运行形态一致（见 `docs/02` §13.5）。
- **twin（同根因变体）**：由真实样本派生，只改路径/符号/变量名（例如 `AttributeError-none-attr-twin`）。
  用途是提供"同根因、不同位置"的成对样本，否则留一法检索无从比较。
- **静态诊断（9 条）**：Pylance / Ruff 的 **rule id 是实测枚举出来的**（`docs/02` §13.6，120 条 `report*`），
  但**消息文本是按官方格式手写的**——`docs/02` §13.8 已如实记录"未取到真实样本"。
  所以静态 fixture 只能证明"身份映射与聚类不会串味"，不能当 Pylance 真实消息的样本用。
- fixtures 是**刻意构造的评估集**，不是随机采样：它测的是"装置有没有把已知根因分开/合并对"，
  不能拿去声称"准确率 100%"。真实准确率要靠 M1 任务 1.6 在真实报错上复核。

## 守卫是否真的有效（已实测）

`--self-test` 里的混淆守卫不是"永远绿的装饰"。做过一次突变测试：把
`IndexError-format-placeholder` 的 `stderr` 换成 `IndexError-list-out-of-range` 那条（模拟"模板化把两者合并"的回归），
结果 `node scripts/replay.js --self-test` 立刻失败 5 项，其中三项直接点名：

```
✘ cluster.purity     存在 1 处身份/根因混淆
✘ known.separation   IndexError-list-out-of-range vs IndexError-format-placeholder：
                     两条 fixture 被去重合并成同一条轨迹；两条 fixture 的签名相同
✘ retrieval.known-case  list 越界查询误命中了 format 占位符
```

## 新增 fixture 的规矩

1. 尽量用真实输出（`python` 跑一遍拿 stderr），别手写 traceback——手写会漏掉真实格式的毛边
   （caret 行、链式异常、`[Previous line repeated N more times]`、无 Traceback 头的语法错误）。
2. 加一条"同根因、不同位置"的 twin，否则新身份无法进检索评估（报告里会显示"不可评估"）。
3. 若新样本与既有样本"异常类型相同但根因不同"，把它加进 `scripts/replay.js` 的 `KNOWN_SEPARATION`，
   并写清为什么不能合并（这是防止模板化越改越激进的护栏）。
4. 跑 `node scripts/replay.js --self-test`，全绿再提交。
