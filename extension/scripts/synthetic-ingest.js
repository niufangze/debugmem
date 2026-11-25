/**
 * 合成故障数据落库（M3 数据准备）。
 *
 * ⚠️⚠️ 诚信红线 ⚠️⚠️
 * 这批数据是**我们自己造的 bug + 我们自己写的修复**。它可以用来验证流水线、
 * 开发归纳器的管道，但**绝不能**用来衡量"系统有没有帮到人"：
 *   ❌ 干预次数下降（编辑突发、耗时）——不是人修的，指标无意义
 *   ❌ 复用率 / 激活精确率 —— 我们控制答案，天然自洽
 *   ✅ 解析 / 去重 / 聚类 / 检索排序 / 归纳器 JSON 与溯源校验
 *
 * 因此本脚本强制：
 *   1. `--db` 必填，没有默认值（不给"顺手写进真实库"的机会）；
 *   2. 拒绝任何位于 VS Code globalStorage 的路径（那是用户的真实记忆库）；
 *   3. 所有行打 source='synthetic-fault-injection'、session_id='synthetic-v1'；
 *   4. 干预指标**全部置 0**（不是估一个像样的数）；
 *   5. 在库旁边写一个 `.SYNTHETIC` 标记文件，让下游工具能机械识别。
 *
 * 用法：
 *   npx tsc -p ./ && node scripts/synthetic-ingest.js --db ../corpus/synthetic-data/debugmem-synthetic.db
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { DebugMemStore } = require('../out/core/store.js');
const { parseTraceback, pySignature } = require('../out/core/python.js');
const { normalizeIdentity } = require('../out/core/identity.js');
const { redact, truncate, pathBucket } = require('../out/core/text.js');

const TAG = 'synthetic-fault-injection';
const SESSION = 'synthetic-v1';
const SRC = path.join(__dirname, '..', '..', 'probes', 'synthetic_faults.json');

function fail(msg) {
  console.error('✘ ' + msg);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { db: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--db') out.db = argv[++i];
    else if (argv[i].startsWith('--db=')) out.db = argv[i].slice(5);
  }
  return out;
}

/** 与 capture.ts 保持同一口径的行级 diff */
function diffTexts(label, oldText, newText) {
  if (oldText === newText) return '';
  const o = oldText.split(/\r?\n/);
  const n = newText.split(/\r?\n/);
  let head = 0;
  while (head < o.length && head < n.length && o[head] === n[head]) head++;
  let tail = 0;
  while (tail < o.length - head && tail < n.length - head && o[o.length - 1 - tail] === n[n.length - 1 - tail]) tail++;
  const removed = o.slice(head, o.length - tail);
  const added = n.slice(head, n.length - tail);
  if (!removed.length && !added.length) return '';
  const lines = [`--- a/${label}`, `+++ b/${label}`, `@@ line ${head + 1} @@`];
  for (const l of removed.slice(0, 40)) lines.push('- ' + redact(l));
  for (const l of added.slice(0, 40)) lines.push('+ ' + redact(l));
  return lines.join('\n');
}

/** 取某段源码指定行前后 N 行（带行号、脱敏），与 capture.ts 的 snippetFromText 同口径 */
function snippetFromText(text, line, n) {
  if (!text) return { before: '', after: '' };
  const lines = text.split(/\r?\n/);
  const idx = Math.max(1, Math.min(line, lines.length)) - 1;
  const before = [];
  for (let i = Math.max(0, idx - n); i <= idx; i++) before.push(`${i + 1}: ${redact(lines[i] ?? '')}`);
  const after = [];
  for (let i = idx + 1; i <= Math.min(lines.length - 1, idx + n); i++) after.push(`${i + 1}: ${redact(lines[i] ?? '')}`);
  return { before: truncate(before.join('\n'), 1200), after: truncate(after.join('\n'), 1200) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  // —— 防护 1：必须显式指定库 ——
  if (!args.db) {
    fail(
      '必须显式指定 --db。本脚本刻意没有默认路径：\n' +
        '  合成数据绝不能写进用户的真实记忆库（globalStorage），否则会污染推荐与评估。\n' +
        '  例：--db ../corpus/synthetic-data/debugmem-synthetic.db',
    );
  }
  const dbPath = path.resolve(args.db);
  const lower = dbPath.toLowerCase();

  // —— 防护 2：拒绝写进 VS Code 的用户目录 ——
  const forbidden = ['globalstorage', '.vscode', 'appdata\\roaming\\code', 'application support/code'];
  if (forbidden.some((f) => lower.includes(f))) {
    fail(`拒绝写入疑似真实记忆库的路径：${dbPath}\n  合成数据只能进独立库。`);
  }

  if (!fs.existsSync(SRC)) fail(`找不到语料：${SRC}\n  先运行 python probes/gen_synthetic_faults.py`);

  const corpus = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const cases = Array.isArray(corpus.cases) ? corpus.cases : [];
  if (cases.length === 0) fail('语料为空');

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const store = new DebugMemStore(dbPath);

  let parsed = 0;
  let inserted = 0;
  let deduped = 0;
  /** 签名 → 轨迹 id：用于后面精确验证"自己的报错能不能找回自己那条" */
  const sigToId = new Map();
  const caseSig = new Map();
  const byIdentity = new Map();
  const byFamily = new Map();
  const misses = [];

  for (const c of cases) {
    const p = parseTraceback(c.stderr);
    if (!p) {
      misses.push(`${c.id}: 解析失败`);
      continue;
    }
    parsed++;

    const ident = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
    const frame = p.userFrame;
    const pathRel = c.file.replace(/\\/g, '/');
    const sig = pySignature(p, pathBucket(pathRel));
    const { before, after } = snippetFromText(c.buggySource, frame?.line ?? 1, 5);
    const diff = diffTexts(pathRel, c.buggySource, c.fixedSource);

    const trace = {
      signature: sig,
      errorClass: ident.identity || p.exceptionType,
      errorCode: '',
      errorFamily: ident.family,
      // 合成数据也要标项目：L3（世界模型）是按项目算的，不标就没法演示"项目认知"
      projectId: 'synthetic-demo#000001',
      language: 'python',
      source: TAG,
      messageNorm: p.messageTemplate,
      messageRaw: truncate(redact(c.stderr), 2000),
      pathRel,
      line: frame?.line ?? 0,
      symbolName: frame?.func ?? '',
      codeBefore: before,
      codeAfter: after,
      fixDiff: diff,
      fixFiles: [pathRel],
      verified: 1,
      outcome: 'resolved',
      // ⚠️ 干预指标全部置 0：这不是人修出来的，任何非零值都是编造
      intervention: {
        editBursts: 0,
        timeToGreenMs: 0,
        searches: 0,
        terminalRuns: 0,
        skillSurfaced: false,
        skillAccepted: false,
      },
      skillId: null,
      sessionId: SESSION,
      createdAt: new Date().toISOString(),
    };

    const beforeCount = store.countTraces();
    const id = store.insertTrace(trace);
    const afterCount = store.countTraces();
    if (afterCount > beforeCount) inserted++;
    else deduped++;
    sigToId.set(sig, id);
    caseSig.set(c.id, sig);

    byIdentity.set(trace.errorClass, (byIdentity.get(trace.errorClass) ?? 0) + 1);
    byFamily.set(trace.errorFamily, (byFamily.get(trace.errorFamily) ?? 0) + 1);
  }

  // 标记文件：让下游工具（export / 分析脚本）能机械识别"这是合成库"
  fs.writeFileSync(
    dbPath + '.SYNTHETIC',
    JSON.stringify({ tag: TAG, session: SESSION, cases: cases.length, generatedAt: new Date().toISOString() }, null, 2),
    'utf8',
  );

  // —— 自检索检查：验证"存进去的东西能被自己的报错找回来" ——
  // 比对口径说明（这条我改了三次，值得记下来）：
  //   1. 不能用 traces.message_norm 比——它存的是**预切词后的检索文本**（中文必须预切）；
  //   2. 不能用"文件名前缀"比——模板化刻意把 `<ATTR>` 抹平，所以 null-attr 与 none-append
  //      会**按设计合并成同一条轨迹**，要求找回"自己那个变体"是错的口径；
  //   3. 正确口径：比对**轨迹 id**。插入时记下 签名→id，查询时看 top-1 是不是自己那组的那条。
  const templateOf = (pathRel) => (pathRel.split('/').pop() || '').replace(/-v\d+\.py$/, '');
  let r1 = 0;
  let r3 = 0;
  const searchMisses = [];
  let evaluable = 0;
  for (const c of cases) {
    const p = parseTraceback(c.stderr);
    if (!p) continue;
    const wantId = sigToId.get(caseSig.get(c.id));
    if (wantId === undefined) continue;
    evaluable++;
    const ident = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
    const pathRel = c.file.replace(/\\/g, '/');
    const hits = store.searchSimilarByFamily(p.messageTemplate, ident.family, ident.identity, 3, { pathRel });
    if (hits[0] && hits[0].id === wantId) {
      r1++;
      r3++; // recall@3 是**累计**口径：第 1 名命中当然也算进 top-3
    } else if (hits.some((h) => h.id === wantId)) r3++;
    else
      searchMisses.push(
        `${c.id}(期望 #${wantId} ${templateOf(pathRel)}/${ident.identity}) → ` +
          (hits.map((h) => `#${h.id} ${templateOf(h.pathRel)}/${h.errorClass}`).join(', ') || '(无命中)'),
      );
  }

  const total = store.countTraces();
  console.log('='.repeat(72));
  console.log('  合成故障数据落库完成');
  console.log('='.repeat(72));
  console.log(`库路径      : ${dbPath}`);
  console.log(`标记文件    : ${path.basename(dbPath)}.SYNTHETIC`);
  console.log(`语料        : ${cases.length} 条 → 解析成功 ${parsed} 条`);
  console.log(`入库        : 新增 ${inserted} 条，签名去重 ${deduped} 条，库内共 ${total} 条`);
  console.log('');
  console.log('按错误身份：');
  for (const [k, v] of [...byIdentity.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
  console.log('');
  console.log('按根因族：');
  for (const [k, v] of [...byFamily.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k || '(未归族)'}`);
  console.log('');
  console.log(`自检索（同一故障模板 + 同身份）：recall@1 ${r1}/${evaluable}，recall@3 ${r3}/${evaluable}`);
  console.log('  说明：这是**自检索**；3 个变体去重后合成一条，故 recall 天然偏高。');
  console.log('  它证明"管道没丢数据、检索链路可用"，不代表检索质量上限。');
  if (searchMisses.length) {
    console.log('  未命中 Top-3：');
    for (const m of searchMisses.slice(0, 10)) console.log('    ' + m);
  }
  if (misses.length) {
    console.log('');
    console.log('未入库：');
    for (const m of misses) console.log('  ✘ ' + m);
  }
  console.log('');
  console.log('─'.repeat(72));
  console.log('⚠️  此库含**合成数据**（source=' + TAG + '），仅可用于：');
  console.log('     解析 / 去重 / 聚类 / 检索排序 / 归纳器管道验证');
  console.log('   禁止用于：干预次数下降、复用率、激活精确率等**效果类**指标。');
  console.log('─'.repeat(72));

  store.close();
  process.exit(misses.length === 0 ? 0 : 1);
}

main();
