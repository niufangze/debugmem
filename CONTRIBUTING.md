# 贡献指南

先说两条**比代码风格更重要的规矩**——它们不是偏好，是这个项目能立住的前提：

## 两条硬规矩

### 1. 合成数据绝不进真实记忆库

bug 是你造的、修复是你写的，用这种数据算"复用率/干预次数/精确率"就是自欺。

- 合成数据只能落在**单独的库**里，并且必须带标记（`source='synthetic-fault-injection'`、`.SYNTHETIC` 文件）；
- 任何让合成数据进入 `globalStorage` 的改动都视为**阻塞级问题**，不接受讨论；
- 允许用合成数据的地方：解析、去重、聚类、检索排序、归纳管道。

### 2. 每加一层，必须同时接上"怎么变成下一层的原料"

这个项目真实踩过：`activatePolicy()` 写好了、测过了，却没有任何一处调用它 →
L2 永远停在候选、结晶永远拿不到原料，而每个部件单独看都是对的。

所以新增一层/一个能力时，**同时提交**：

- 把上一层的产物变成下一层原料的**命令**；
- 一条证明"这条链路真的走得通"的**测试**。

## 开发环境

```powershell
git clone https://github.com/niufangze/debugmem.git
cd debugmem/extension
npm install
npm run compile
npm test
```

要求：Node ≥ 22（用到内置 `node:sqlite`）、VS Code ≥ 1.113、Python 3.x（只有语料生成需要）。

## 测试

```powershell
cd extension
npm test                    # 全部单测（约 40 秒）
node test/core.test.js      # 单个文件
npm run selftest            # 脚本自检
npm run docs:check          # 文档相对链接（目录一改就断，CI 里也跑）
npm run watch               # 增量编译（开发时常驻）
```

> 不要用 `node --test test/`：本仓库的部分测试在受限环境里会因"子进程管道"被拒而 EPERM，
> 一律用 `node test/xxx.test.js` 逐个跑。

新增代码请附带测试，尤其是这三类（历史 bug 全部出在这里）：

1. **分类/身份判定**：必须有真实样本单测，不要用"我认为"的样本；
2. **流式/增量处理**：必须按最严苛的分块测（逐字符）；
3. **指标计算**：必须测"样本不足时不下结论"，而不只是测"算得对"。

## 语料

- `corpus/l1/`：14 个"有 bug / 修好"两版文件，用于喂大 L1 与端到端验管道；
- `corpus/verify/`：20 条单文件对照用例；
- 生成/自检：`python corpus/l1/make_corpus.py`、`python corpus/verify/make_cases.py`。

改语料后请重跑：`node probes/corpus_families.js`（落点判族）与
`node extension/test/l1-corpus.test.js`（端到端）。

## 提交与 PR

- 从 `main` 切分支：`feat/…`、`fix/…`、`docs/…`；
- 一个 PR 只做一件事；描述里写清**为什么**，不只是"改了什么"；
- PR 描述请勾选：`npm run typecheck` 通过、`npm test` 通过、未引入运行时依赖；
- 涉及用户可见行为变化时，同步更新 `extension/CHANGELOG.md` 与 `extension/README.md`。

## 代码风格

- TypeScript strict；**core 层不允许 import `vscode`**（保持可离线测试）；
- 注释写"为什么"，不写"是什么"——尤其是那些"看起来绕、其实有原因"的地方；
- 中文注释与中文 UI 文案可以接受（项目一路如此），标识符与提交信息用英文。

## 行为准则

技术讨论对事不对人。可以尖锐，不要人身攻击；不要因为对方是新手就降低要求，也不要因为
对方是维护者就放过问题。

## 许可证

提交即表示你同意以 MIT 许可发布你的贡献。
