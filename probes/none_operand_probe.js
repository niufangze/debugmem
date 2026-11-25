/**
 * R1/R3 现场复现：同一条报错，喂"原始消息"与喂"消息模板"，族判定是否一致？
 *
 * 为什么要单独写这个探针：
 * 评审说 py-none-operand 规则在真实路径永不命中，根因是 templateMessage 把
 * "type(s)" 改写成了 "type(<ARGS>)"。这是个**静默失效**——不报错、测试也绿，
 * 只是族判错，于是跨体系归并在这类错误上悄悄断掉。
 * 这类问题必须用真实语料把"两种输入下的输出"并排打出来看，读代码是看不出来的。
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseTraceback } = require('../debugmem/out/core/python.js');
const { normalizeIdentity } = require('../debugmem/out/core/identity.js');

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'py_errors.json'), 'utf8'));
const targets = corpus.filter((c) => c.stderr && /NoneType/.test(c.name));

console.log('case'.padEnd(24) + '原始消息→族'.padEnd(18) + '模板→族'.padEnd(18) + '一致?');
console.log('─'.repeat(78));

let mismatch = 0;
const rows = [];
for (const c of targets) {
  const p = parseTraceback(c.stderr);
  if (!p) continue;
  const byRaw = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
  const byTpl = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.messageTemplate });
  const same = byRaw.family === byTpl.family;
  if (!same) mismatch++;
  rows.push({ name: c.name, raw: byRaw.family, tpl: byTpl.family, expect: 'null-deref' });
  console.log(
    c.name.padEnd(24) +
      `${byRaw.family}/${byRaw.confidence.toFixed(2)}`.padEnd(18) +
      `${byTpl.family}/${byTpl.confidence.toFixed(2)}`.padEnd(18) +
      (same ? '是' : '✘ 否'),
  );
}
console.log('─'.repeat(78));
console.log(`两种输入判定不一致: ${mismatch}/${rows.length}`);
console.log('');
console.log('按根因族边界（docs/03 §2.6 与 identity.ts 的族定义），NoneType 参与运算的失败');
console.log('都属于"值确实为 None，失败发生在用它那一步"→ 应为 null-deref，而不是 type-mismatch。');
const wrongFamily = rows.filter((r) => r.raw !== r.expect).length;
console.log(`原始消息下族判错: ${wrongFamily}/${rows.length}`);
for (const r of rows) {
  console.log(`  ${r.name.padEnd(24)} 实际=${r.raw.padEnd(16)} 期望=${r.expect}${r.raw === r.expect ? '' : '  ✘'}`);
}
