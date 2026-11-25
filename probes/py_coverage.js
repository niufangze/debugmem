/**
 * Python 全量报错支持可行性探针。
 * 用真实 traceback 语料（gen_py_errors.py 生成）检验：
 *   1. 解析成功率（能不能拿到异常类型 / 出错位置）
 *   2. 模板化是否"聚类得对"（同根因合并、异根因分开）
 *   3. 与旧的通用归一化对比（说明为什么需要专用解析器）
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseTraceback, pySignature } = require('../debugmem/out/core/python.js');
const { normalizeMessage } = require('../debugmem/out/core/errors.js');

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'py_errors.json'), 'utf8'));
const raised = corpus.filter((c) => c.stderr && c.stderr.trim());

console.log(`语料：${corpus.length} 个 case，其中 ${raised.length} 个产生了真实报错\n`);

// —— 1. 解析成功率 ——
let parsed = 0;
let frameFound = 0;
let expectedTypeHit = 0;
const rows = [];
for (const c of raised) {
  const p = parseTraceback(c.stderr);
  if (!p) {
    rows.push({ name: c.name, parsed: false });
    continue;
  }
  parsed++;
  if (p.userFrame) frameFound++;
  // traceback 里的异常类型 vs 预期（预期是我们手动标注的根因族）
  if (p.exceptionType === c.expect || p.exceptionType.includes(c.expect)) expectedTypeHit++;
  rows.push({
    name: c.name,
    parsed: true,
    type: p.exceptionType,
    expect: c.expect,
    frame: p.userFrame ? `${path.basename(p.userFrame.file)}:${p.userFrame.line}:${p.userFrame.func}` : 'NONE',
    template: p.messageTemplate,
    sig: pySignature(p, 'demo'),
  });
}

console.log('=== 1. 解析成功率 ===');
console.log(`  成功解析 : ${parsed}/${raised.length} = ${(parsed / raised.length * 100).toFixed(0)}%`);
console.log(`  定位到用户帧: ${frameFound}/${raised.length}`);
console.log(`  异常类型正确: ${expectedTypeHit}/${raised.length} = ${(expectedTypeHit / raised.length * 100).toFixed(0)}%`);
const failed = rows.filter((r) => !r.parsed);
if (failed.length) console.log(`  解析失败: ${failed.map((f) => f.name).join(', ')}`);

// —— 2. 模板化质量：分组 ——
console.log('\n=== 2. 模板分组（观察"同根因合并 / 异根因分开"）===');
const groups = new Map();
for (const r of rows.filter((x) => x.parsed)) {
  if (!groups.has(r.sig)) groups.set(r.sig, []);
  groups.get(r.sig).push(r.name);
}
const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
for (const [sig, names] of sorted) {
  const [type, fn, , tpl] = sig.split('|');
  const mark = names.length > 1 ? `★合并${names.length}` : ' 独立';
  console.log(`  ${mark.padEnd(8)} ${type.padEnd(24)} fn=${fn.padEnd(14)} ${tpl.slice(0, 56)}`);
  if (names.length > 1) console.log(`            ← ${names.join(', ')}`);
}
console.log(`  共 ${groups.size} 组 / ${rows.filter((r) => r.parsed).length} 条`);

// —— 3. 与通用归一化对比 ——
console.log('\n=== 3. 通用 normalizeMessage 在 traceback 上的表现（为何需要专用解析器）===');
const sample = raised.find((c) => c.name === 'MultiFrame-NoneAttr') || raised[0];
const generic = normalizeMessage(sample.stderr);
console.log('  通用归一化结果：');
console.log('    ' + generic.slice(0, 200));
const p = parseTraceback(sample.stderr);
console.log('  专用解析结果：');
console.log(`    异常类型 = ${p.exceptionType}`);
console.log(`    出错位置 = ${p.userFrame ? p.userFrame.file + ':' + p.userFrame.line + ' in ' + p.userFrame.func : 'N/A'}`);
console.log(`    帧数     = ${p.frames.length}（用户帧 = ${p.userFrame ? 1 : 0}）`);
console.log(`    模板     = ${p.messageTemplate}`);
console.log(`    链式异常 = ${p.chained}`);

// —— 4. 分组数 vs 根因数 ——
console.log('\n=== 4. 聚类信息量 ===');
const distinctExpect = new Set(raised.map((c) => c.expect)).size;
console.log(`  真实根因族（手标）: ${distinctExpect}`);
console.log(`  解析出的异常类型  : ${new Set(rows.filter((r) => r.parsed).map((r) => r.type)).size}`);
console.log(`  模板分组数        : ${groups.size}`);
console.log(`  → 分组数 ≥ 根因族数 说明没有过度合并（好）；远大于则说明过拟合（差）`);
