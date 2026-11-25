/**
 * identity 层的不变量验证（captain 独立复核用，不信实现者的自述）。
 *
 * 复核三条声明：
 *   1. R1 修法的双保险成立：**所有**语料 case 在"原始消息"与"消息模板"两种输入下族一致。
 *      （这条最关键——它保证调用方以后传哪种都不会让结论悄悄变）
 *   2. R2 的拆分生效：IndexError 的"取下标越界"与"format 占位符越界"**不再同族**。
 *   3. R3 生效：None 参与运算的四类都归 null-deref。
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseTraceback } = require('../debugmem/out/core/python.js');
const { normalizeIdentity, ROOT_CAUSE_FAMILIES } = require('../debugmem/out/core/identity.js');

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'py_errors.json'), 'utf8'));
const raised = corpus.filter((c) => c.stderr && c.stderr.trim());
let failed = 0;
const fail = (msg) => {
  failed++;
  console.log(`  ✘ ${msg}`);
};

// ————————— 1. 双形态一致性（全语料） —————————
console.log('=== 1. 原始消息 vs 消息模板：族必须一致（全语料）===');
let checked = 0;
const diffs = [];
for (const c of raised) {
  const p = parseTraceback(c.stderr);
  if (!p) continue;
  checked++;
  const byRaw = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
  const byTpl = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.messageTemplate });
  if (byRaw.family !== byTpl.family) diffs.push(`${c.name}: raw=${byRaw.family} tpl=${byTpl.family}`);
}
console.log(`  检查 ${checked} 条，族不一致 ${diffs.length} 条`);
if (diffs.length) {
  for (const d of diffs.slice(0, 10)) fail(d);
} else {
  console.log('  ✔ 全部一致 —— 调用方以后传原始或模板都不会让结论悄悄变');
}

// ————————— 2. IndexError 的两类根因必须分开 —————————
console.log('\n=== 2. R2：IndexError 两类根因不得同族 ===');
const oobRaw = 'list index out of range';
const fmtRaw = 'Replacement index 2 out of range for positional args tuple';
const oob = normalizeIdentity({ identity: 'IndexError', source: 'runtime', message: oobRaw });
const fmt = normalizeIdentity({ identity: 'IndexError', source: 'runtime', message: fmtRaw });
console.log(`  "${oobRaw}"`.padEnd(58) + `→ ${oob.family} (${oob.aliasId})`);
console.log(`  "${fmtRaw}"`.padEnd(58) + `→ ${fmt.family} (${fmt.aliasId})`);
if (oob.family === fmt.family) {
  fail(`两个不同根因仍同族: 都是 ${oob.family} —— 会把"循环边界"技能推到 format 报错上`);
} else {
  console.log(`  ✔ 已分开：${oob.family} ≠ ${fmt.family}`);
}
// 模板形态也必须分开（否则又是"换输入结论就变"）
const pFmt = parseTraceback(
  [
    'Traceback (most recent call last):',
    '  File "C:\\ws\\a.py", line 1, in <module>',
    "    '{0} {2}'.format(1, 2)",
    'IndexError: Replacement index 2 out of range for positional args tuple',
  ].join('\n'),
);
const fmtTpl = normalizeIdentity({ identity: 'IndexError', source: 'runtime', message: pFmt.messageTemplate });
if (fmtTpl.family !== fmt.family) fail(`format 报错在模板形态下族变了: raw=${fmt.family} tpl=${fmtTpl.family}`);
else console.log(`  ✔ 模板形态一致（${fmtTpl.family}）`);

// ————————— 3. None 参与运算必须归 null-deref —————————
console.log('\n=== 3. R3：None 参与运算 → null-deref ===');
// 注意 `'NoneType' object is not subscriptable`（None[0]）**不在此列**：
// identity.ts 的 index-oob 边界明确写了"按下标取元素失败：越界，或对象不可下标（含对 None 取下标）"，
// 且它的静态孪生 reportOptionalSubscript 也归 index-oob（见第 4 节）。
// 也就是说这条按设计落在 index-oob，归并是对的——不能用"含 NoneType 就必须 null-deref"去套。
const noneOperand = ['NoneType-add', 'NoneType-len', 'NoneType-compare', 'NoneType-concat'];
let r3bad = 0;
for (const name of noneOperand) {
  const c = raised.find((x) => x.name === name);
  if (!c) {
    fail(`语料缺少 ${name}（先跑 gen_py_errors.py）`);
    continue;
  }
  const p = parseTraceback(c.stderr);
  const byRaw = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
  const byTpl = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.messageTemplate });
  const ok = byRaw.family === 'null-deref' && byTpl.family === 'null-deref';
  if (!ok) r3bad++;
  console.log(`  ${(ok ? '✔' : '✘')} ${name.padEnd(22)} raw=${byRaw.family.padEnd(15)} tpl=${byTpl.family.padEnd(15)} ${p.exceptionMessage.slice(0, 44)}`);
}
if (r3bad) fail(`${r3bad} 条 None 运算错未归 null-deref`);

// None[0]：按 index-oob 边界设计归 index-oob，且必须与静态孪生同族
const sub = raised.find((x) => x.name === 'NoneType-not-subscriptable');
if (sub) {
  const ps = parseTraceback(sub.stderr);
  const bySub = normalizeIdentity({ identity: ps.exceptionType, source: 'runtime', message: ps.exceptionMessage });
  const twin = normalizeIdentity({ identity: 'reportOptionalSubscript', source: 'static' });
  const ok = bySub.family === 'index-oob' && twin.family === bySub.family;
  if (!ok) fail(`None[0] 应归 index-oob 且与静态孪生同族，实际 runtime=${bySub.family} static=${twin.family}`);
  console.log(`  ${ok ? '✔' : '✘'} NoneType-not-subscriptable  → ${bySub.family}（设计上归取下标失败，与 reportOptionalSubscript 同族）`);
}

// ————————— 4. 跨体系归并仍然成立 —————————
console.log('\n=== 4. 跨体系归并抽查（静态孪生 vs 运行时）===');
const pairs = [
  ['reportOptionalMemberAccess', 'AttributeError', "'NoneType' object has no attribute 'name'"],
  ['reportOptionalOperand', 'TypeError', "unsupported operand type(s) for +: 'NoneType' and 'int'"],
  ['reportOptionalSubscript', 'TypeError', "'NoneType' object is not subscriptable"],
];
for (const [staticId, runtimeId, msg] of pairs) {
  const a = normalizeIdentity({ identity: staticId, source: 'static' });
  const b = normalizeIdentity({ identity: runtimeId, source: 'runtime', message: msg });
  const ok = a.family === b.family && a.family !== 'unknown';
  if (!ok) fail(`${staticId}(${a.family}) ≠ ${runtimeId}(${b.family})`);
  console.log(`  ${ok ? '✔' : '✘'} ${staticId.padEnd(28)} → ${a.family.padEnd(15)} | ${runtimeId} → ${b.family}`);
}

// ————————— 5. 族集合未变（侧边栏 label 映射依赖它） —————————
console.log('\n=== 5. 族集合（id 变更会打断已完成的接线）===');
const ids = ROOT_CAUSE_FAMILIES.map((f) => f.id);
console.log(`  共 ${ids.length} 个: ${ids.join(', ')}`);
for (const must of ['null-deref', 'missing-key', 'index-oob', 'type-mismatch', 'unknown']) {
  if (!ids.includes(must)) fail(`必需的族 id 缺失: ${must}`);
}
console.log(failed === 0 ? '\n结论：全部不变量成立 ✔' : `\n结论：${failed} 项不成立 ✘`);
process.exit(failed === 0 ? 0 : 1);
