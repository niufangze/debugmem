# 验证探针集合

> 对应 `docs/02` 的验证报告。**注意范围已两次变更**：最初"NPE 族跨语言"→ 最终"**Python 单语言全量报错**"。
> 因此这里的探针分两类：`npe_coverage.js` 记录的是**历史结论**（为什么放弃 NPE 跨语言），
> Python 相关探针是**当前方案**的依据。

## 当前方案（Python 全量报错）

| 文件 | 作用 |
|---|---|
| `gen_py_errors.py` | 真实执行 33 个故障片段，生成 `py_errors.json`（含多帧、链式异常、语法错误等毛边） |
| `py_coverage.js` | 检验 traceback 解析率、模板聚类质量；对比通用归一化为何不够用 |
| `direct_run/` | `python x.py 2> err.txt` 的真实直接运行输出（无 Traceback 头的语法错误等） |
| `npe_coverage.js` | 历史用：NPE 族跨语言覆盖度审计（结论：静态诊断型 0/11） |
| `embed_probe.mjs` | 历史用：MiniLM 相似度实验（结论：0.75 阈值 0/66 命中） |
| `fts_probe.js` / `tri_probe.js` | SQLite FTS5 与中文分词能力探测 |
| `retrieval_probe.js` | 规则分类 + 词法检索原型验证 |
| `docx-dump.py` | 从 docx 提取原文（生成 `docs/00-原始方案全文.md`） |

## 运行

```powershell
# Python 语料 + 覆盖度
cd probes
python gen_py_errors.py
cd ..\debugmem ; npx tsc -p . ; cd ..\probes
node py_coverage.js

# NPE 覆盖度（历史）
cd extension ; npx tsc -p . ; cd ..\probes
node npe_coverage.js
```

## 历史：NPE 族覆盖度探针

> 目标曾收敛到"NPE 家族"。审计发现该方案下**静态诊断型覆盖仅 0/11**，故改判为 Python 全量。此探针保留作回归与史料。

## 为什么需要它

`docs/02` §5.1 那个"分类准确率 100%"是在一批**运行时异常文本**上测的；而扩展实际只消费 **VS Code 诊断**。两个集合并不相同：

- 运行时文本长这样：`NullPointerException: Cannot invoke "X.get()" because ... is null`
- 编辑器诊断长这样：`Object is possibly 'null'.` / `Dereference of a possibly null reference.`

所以必须分开测。首次运行的结果是 **4/18 = 22%，静态诊断型 0/11**（详见 `docs/02` §12）。

## 矩阵

| 组 | 语言 | 期望 | 现状（未修复） |
|---|---|---|---|
| 静态诊断 | TS / C# / Java / Python / Kotlin / Swift | NPE | **0 / 11** ✘ |
| 运行时异常 | Java / Python / JS / Go | NPE | 4 / 4 ✅（但这些目前根本进不了库） |
| 运行时异常 | PHP / Ruby / Rust | NPE | 0 / 3 ✘ |

## 运行

```powershell
cd extension
npx tsc -p .                      # 探针依赖 out/core/errors.js
cd ..\probes
node npe_coverage.js
```

## 修复目标

三条 P0 修完后，静态组应从 0/11 变为 **11/11**：

1. 诊断级别放宽到 Warning（C# `CS8602`、Java JDT 的潜在空指针都是 Warning 级）
2. 补静态 NPE 规则；`ts-code` 从 `TS2531/18047/18048/18049` 上让开
3. `language` 按 `document.languageId` 写实

修完后应把本探针纳入 `test/` 作为回归门禁。
