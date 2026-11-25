/**
 * 检索排序诊断工具：给定一条报错消息，把 bm25 打分明细打出来。
 *
 * 为什么留这个脚本：排序问题很难靠"看起来对不对"判断。
 * 曾经有过一次排序极性写反（返回最差的几条），所有测试都绿——因为没有断言排序精度。
 * 以后再遇到"推荐的好像不太对"，直接用这个看分数，不要靠猜。
 *
 * 用法：
 *   node scripts/debug-ranking.js "'NoneType' object is not subscriptable" TypeError [db路径]
 */
const path = require('node:path');
const { DebugMemStore } = require('../out/core/store.js');
const { tokenize } = require('../out/core/text.js');

const query = process.argv[2];
const errorClass = process.argv[3];
const db = process.argv[4] || path.join(__dirname, '..', '..', 'corpus', 'synthetic-data', 'debugmem-synthetic.db');

if (!query) {
  console.error('用法: node scripts/debug-ranking.js "<报错消息>" [错误身份] [db路径]');
  process.exit(2);
}

const store = new DebugMemStore(db);
console.log('查询:', query);
console.log('切词:', JSON.stringify(tokenize(query)));
if (errorClass) console.log('限定身份:', errorClass);
console.log('');
console.log('=== 类内检索（score 越大越相关，应为降序）===');
const hits = store.searchTraces(query, { errorClass, limit: 8 });
if (hits.length === 0) console.log('  (无命中)');
for (const h of hits) {
  const t = store.getTrace(h.id);
  const norm = t ? JSON.stringify(t.messageNorm).slice(0, 70) : '(missing)';
  console.log(`  #${String(h.id).padStart(3)} score=${h.score.toFixed(3)}  ${(t?.pathRel ?? '').padEnd(34)} ${norm}`);
}
// 自检：必须降序，否则就是极性又写反了
const sorted = hits.map((h) => h.score);
const isDesc = sorted.every((s, i) => i === 0 || sorted[i - 1] >= s);
console.log('');
console.log(isDesc ? '✔ 分数降序（极性正确）' : '✘ 分数非降序 —— 排序极性可能又写反了');
store.close();
process.exit(isDesc ? 0 : 1);
