/**
 * 验证 L1 语料的"落点"：用扩展**自己的**解析器与身份层判族。
 *
 * 为什么必须自己判一遍而不是信 make_corpus.py 里写的族：
 *   那是我手写的期望值。语料真正的用途是喂给归纳器，而归纳是按**系统判出来的族**分组的。
 *   如果系统把它判成别的族（比如把 None 参与运算判成 type-mismatch），
 *   那么"null-deref 凑到 3 条"这个前提就是假的——归纳门槛会静默不达标。
 *
 * 用法：node probes/corpus_families.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { parseTraceback } = require(path.join(ROOT, 'extension', 'out', 'core', 'python.js'));
const { normalizeIdentity } = require(path.join(ROOT, 'extension', 'out', 'core', 'identity.js'));

const tbs = JSON.parse(fs.readFileSync(path.join(ROOT, 'corpus', 'l1', 'tracebacks.json'), 'utf8'));

const rows = [];
for (const [file, text] of Object.entries(tbs)) {
  const tb = parseTraceback(text);
  if (!tb) {
    rows.push({ file, error: 'PARSE-FAILED' });
    continue;
  }
  const id = normalizeIdentity({ identity: tb.exceptionType, source: 'runtime', message: tb.exceptionMessage });
  rows.push({
    file,
    exception: tb.exceptionType,
    family: id.family,
    frame: tb.userFrame ? `${path.basename(tb.userFrame.file)}:${tb.userFrame.line} in ${tb.userFrame.func}` : '(无用户帧)',
  });
}

console.log('文件'.padEnd(24) + '异常'.padEnd(22) + '根因族'.padEnd(16) + '用户帧');
console.log('-'.repeat(96));
for (const r of rows) {
  if (r.error) {
    console.log(`${r.file.padEnd(24)}${r.error}`);
    continue;
  }
  console.log(`${r.file.padEnd(24)}${r.exception.padEnd(22)}${r.family.padEnd(16)}${r.frame}`);
}

const counts = new Map();
for (const r of rows) if (r.family) counts.set(r.family, (counts.get(r.family) ?? 0) + 1);

console.log('\n族分布（决定能不能做归纳）:');
for (const [fam, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${fam.padEnd(16)} ${n}  ${n >= 3 ? '✅ 达归纳门槛' : '（不足 3）'}`);
}

const unparsed = rows.filter((r) => r.error).length;
if (unparsed) console.log(`\n⚠ ${unparsed} 条解析失败`);
process.exitCode = unparsed ? 1 : 0;
