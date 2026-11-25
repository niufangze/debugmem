/**
 * 归纳器管道（M3）——命令行驱动。
 *
 * 两种模式，刻意分开：
 *   1. `--samples`   只打印将要发给模型的 prompt，不发请求。用来看"喂进去的东西对不对"。
 *   2. `--response`  回放一份模型响应，跑完解析→校验→rubric→去重全流程。
 *                    这样才能在没有真实模型的环境里验证**管道**，而不是靠猜。
 *
 * 真实的模型调用在扩展里（`vscode.lm`，必须由用户动作触发，见 src/llm/vscodeLm.ts）。
 *
 * 定位说明（别对外夸大）：本脚本证明的是**机制已通**——
 * prompt 构造、JSON 容错解析、溯源 id 校验、废话拦截、重复检测、人工审核闸门。
 * 它**不能**证明归纳质量；质量只能用真实数据 + 真实模型 + 人工判断来评。
 *
 * 用法：
 *   node scripts/induce-cli.js --db ../corpus/synthetic-data/debugmem-synthetic.db --family null-deref --samples
 *   node scripts/induce-cli.js --family null-deref --response test/fixtures/llm-response-sample.txt
 *   node scripts/induce-cli.js --family null-deref --response … --commit
 */
const fs = require('node:fs');
const path = require('node:path');

const { DebugMemStore } = require('../out/core/store.js');
const { MIN_TRACES, buildInductionPrompt, extractPolicies, validateDrafts, checkRubric, compareWithBaseline, jaccard } = require('../out/core/induce.js');

function parseArgs(argv) {
  const a = { db: path.join(__dirname, '..', '..', 'corpus', 'synthetic-data', 'debugmem-synthetic.db'), family: null, samples: false, response: null, commit: false, baseline: null, limit: 12 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--db') a.db = argv[++i];
    else if (k === '--family') a.family = argv[++i];
    else if (k === '--samples') a.samples = true;
    else if (k === '--response') a.response = argv[++i];
    else if (k === '--commit') a.commit = true;
    else if (k === '--baseline') a.baseline = argv[++i];
    else if (k === '--limit') a.limit = Number(argv[++i]);
  }
  return a;
}

function line(ch = '─') {
  return ch.repeat(72);
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(a.db)) {
    console.error(`✘ 找不到库：${a.db}`);
    process.exit(2);
  }
  const store = new DebugMemStore(a.db);

  // —— 选族：默认取样本数最多、且够归纳的那个族 ——
  let family = a.family;
  if (!family) {
    const candidates = store.distinctFamilies().filter((f) => f.family && store.countSamplesForFamily(f.family) >= MIN_TRACES);
    if (candidates.length === 0) {
      console.error(`✘ 没有家族达到归纳门槛（≥${MIN_TRACES} 条带修复的轨迹）`);
      process.exit(1);
    }
    candidates.sort((x, y) => store.countSamplesForFamily(y.family) - store.countSamplesForFamily(x.family));
    family = candidates[0].family;
  }

  const samples = store.getSamplesForFamily(family, a.limit);
  const identity = samples[0]?.identity ?? family;

  console.log(line('='));
  console.log(`  归纳器管道（M3）· 根因族 ${family}`);
  console.log(line('='));
  console.log(`库        : ${a.db}`);
  console.log(`样本数    : ${samples.length}（门槛 ${MIN_TRACES}）`);
  console.log(`错误身份  : ${identity}`);
  if (samples.length < MIN_TRACES) {
    console.error(`✘ 样本不足，拒绝归纳（不足时强行归纳必然产出空话）`);
    store.close();
    process.exit(1);
  }

  const req = { family, identity, samples };
  const prompt = buildInductionPrompt(req);

  if (a.samples || !a.response) {
    console.log('');
    console.log('=== system prompt ===');
    console.log(prompt.system);
    console.log('');
    console.log('=== user prompt（前 1200 字）===');
    console.log(prompt.user.slice(0, 1200) + (prompt.user.length > 1200 ? '\n…（截断）' : ''));
    console.log('');
    console.log(line('─'));
    console.log('未提供 --response，仅打印 prompt。真实调用在扩展里（vscode.lm，需用户动作触发）。');
    store.close();
    return;
  }

  // —— 回放模式：把 $ID1/$ID2… 换成真实样本 id，让 fixture 能对接任意库 ——
  let raw = fs.readFileSync(path.resolve(a.response), 'utf8');
  const ids = samples.map((s) => s.id);
  raw = raw.replace(/\$ID(\d+)/g, (_m, n) => {
    const idx = Number(n) - 1;
    return String(ids[idx] ?? -1);
  });

  console.log('');
  console.log('=== 模型响应回放 ===');
  console.log(`来源: ${a.response}（${raw.length} 字）`);
  console.log('');

  const parsed = extractPolicies(raw);
  console.log(`解析出候选: ${parsed.drafts.length} 条`);
  for (const e of parsed.errors) console.log(`  ⚠ ${e}`);
  console.log('');

  const existing = store.getPolicyTexts(family);
  const { accepted, rejected } = validateDrafts(parsed.drafts, ids, existing);

  console.log('=== 逐条裁定 ===');
  parsed.drafts.forEach((d, i) => {
    const rej = rejected.find((r) => r.draft === d);
    const tag = rej ? '✘ 拒绝' : '✔ 接受';
    console.log(`  [${i + 1}] ${tag}  ${d.policyText.slice(0, 56)}…`);
    console.log(`      溯源: [${d.sourceTraceIds.join(',')}]`);
    const rubric = checkRubric(d.policyText);
    console.log(
      `      rubric: 可执行=${yn(rubric.checks.executable)} 可证伪=${yn(rubric.checks.falsifiable)} 可迁移=${yn(rubric.checks.transferable)}`,
    );
    if (rej) for (const r of rej.reasons) console.log(`      → ${r}`);
    console.log('');
  });

  // —— 与手写基准对比 ——
  if (a.baseline) {
    const bf = JSON.parse(fs.readFileSync(path.resolve(a.baseline), 'utf8'));
    const base = (bf.baselines || []).find((b) => b.family === family);
    if (!base) console.log(`（基准文件里没有 ${family} 的手写策略）`);
    else if (accepted.length === 0) console.log('（没有接受的候选，跳过与手写基准的对比）');
    else {
      const cmp = compareWithBaseline(accepted[0].policyText, base.policyText);
      console.log('=== 与手写基准对比 ===');
      console.log('手写基准 :', base.policyText.slice(0, 80) + '…');
      console.log('LLM 候选 :', cmp.llm.text.slice(0, 80) + '…');
      console.log('结构判定 :', cmp.llmVerdict);
      console.log('相似度   :', jaccard(cmp.llm.text, cmp.baseline.text).toFixed(2), '（高相似说明模型只是复述了基准，需人工看语义）');
      console.log('');
    }
  }

  console.log(line('─'));
  console.log(`接受 ${accepted.length} 条 / 拒绝 ${rejected.length} 条`);

  if (a.commit) {
    if (accepted.length === 0) {
      console.log('没有可入库的候选。');
    } else {
      console.log('');
      console.log('=== 入库（status=candidate，需人工置 active 才生效）===');
      for (const d of accepted) {
        const id = store.insertPolicy({
          errorClass: identity,
          errorFamily: family,
          policyText: d.policyText,
          sourceTraceIds: d.sourceTraceIds,
          reviewNote: '由 induce-cli 回放模式写入，待人工审核',
        });
        console.log(`  #${id} ${d.policyText.slice(0, 50)}…`);
      }
    }
  } else {
    console.log('（未加 --commit，仅预览，不写库）');
  }

  console.log('');
  console.log('⚠️ 本脚本验证的是**管道**：解析 / 溯源校验 / 废话拦截 / 重复检测 / 审核闸门。');
  console.log('   归纳**质量**只能用真实数据 + 真实模型 + 人工判断评估，别拿回放结果当质量证据。');

  store.close();
  process.exit(rejected.length > 0 ? 0 : 0);
}

const yn = (b) => (b ? '✔' : '✘');

main();
