/**
 * NPE 家族覆盖度探针
 * 目的：计划锁定"NPE 家族"，但规则表是按语言特性零散写的。
 * 这里用**各语言编辑器里真实会出现的 NPE 族诊断原文**去打 classify()，看实际覆盖。
 *
 * 注意区分两类来源：
 *   A. 静态诊断型：语言服务/分析器直接报成 VS Code Diagnostic（扩展现在能捕获）
 *   B. 运行时异常型：只在终端/测试输出里出现（扩展现在**捕获不到**）
 * 这个区分决定了"现在到底支持什么"。
 */
const { classify } = require('../debugmem/out/core/errors.js');

const cases = [
  // —— A. 静态诊断型（VS Code 里以 Error/Warning 诊断出现）——
  { l: 'TypeScript', src: 'ts', code: 'TS2531', want: 'NPE', msg: "Object is possibly 'null'." },
  { l: 'TypeScript', src: 'ts', code: 'TS18047', want: 'NPE', msg: "'user' is possibly 'null'." },
  { l: 'TypeScript', src: 'ts', code: 'TS18048', want: 'NPE', msg: "'list' is possibly 'undefined'." },
  { l: 'TypeScript', src: 'ts', code: 'TS18049', want: 'NPE', msg: "'x' is possibly 'null' or 'undefined'." },
  { l: 'C#',         src: 'csharp', code: 'CS8602', want: 'NPE', msg: 'Dereference of a possibly null reference.' },
  { l: 'C#',         src: 'csharp', code: 'CS8604', want: 'NPE', msg: "Possible null reference argument for parameter 'user' in 'void Save(User user)'." },
  { l: 'Java',       src: 'java', code: '',       want: 'NPE', msg: 'Potential null pointer access: The variable user may be null at this location' },
  { l: 'Python',     src: 'pylance', code: 'reportOptionalMemberAccess', want: 'NPE', msg: '"name" is not a known attribute of "None"' },
  { l: 'Python',     src: 'pylance', code: 'reportOptionalSubscript', want: 'NPE', msg: 'Object of type "None" is not subscriptable' },
  { l: 'Kotlin',     src: 'kotlin', code: '',     want: 'NPE', msg: 'Only safe (?.) or non-null asserted (!!.) calls are allowed on a nullable receiver of type User?' },
  { l: 'Swift',      src: 'swift', code: '',      want: 'NPE', msg: 'Value of optional type "User?" must be unwrapped to refer to member "name" of wrapped base type "User"' },

  // —— B. 运行时异常型（终端/测试输出，扩展现在捕获不到）——
  { l: 'Java',   src: 'runtime', code: '', want: 'NPE', msg: 'java.lang.NullPointerException: Cannot invoke "com.shop.User.getName()" because the return value of "com.shop.UserRepo.findById(Long)" is null' },
  { l: 'Python', src: 'runtime', code: '', want: 'NPE', msg: "AttributeError: 'NoneType' object has no attribute 'name'" },
  { l: 'JS',     src: 'runtime', code: '', want: 'NPE', msg: 'TypeError: Cannot read properties of null (reading "name")' },
  { l: 'Go',     src: 'runtime', code: '', want: 'NPE', msg: 'panic: runtime error: invalid memory address or nil pointer dereference' },
  { l: 'PHP',    src: 'runtime', code: '', want: 'NPE', msg: 'Fatal error: Uncaught Error: Call to a member function getName() on null' },
  { l: 'Ruby',   src: 'runtime', code: '', want: 'NPE', msg: "NoMethodError: undefined method 'name' for nil:NilClass" },
  { l: 'Rust',   src: 'runtime', code: '', want: 'NPE', msg: "thread 'main' panicked at src/main.rs:4:22: called `Option::unwrap()` on a `None` value" },
];

let ok = 0;
const misses = [];
console.log('来源  语言        期望  实际    判定  消息');
console.log('─'.repeat(110));
for (const c of cases) {
  const r = classify(c.msg, c.code, c.src);
  const hit = r.errorClass === c.want;
  if (hit) ok++;
  else misses.push({ ...c, got: r.errorClass, rule: r.ruleId });
  const origin = c.src === 'runtime' ? 'B 运行' : 'A 静态';
  console.log(
    `${origin.padEnd(6)}${c.l.padEnd(12)}${c.want.padEnd(6)}${r.errorClass.padEnd(8)}${(hit ? '✔' : '✘ ' + r.ruleId).padEnd(8)}${c.msg.slice(0, 44)}`,
  );
}
console.log('─'.repeat(110));
console.log(`NPE 族覆盖：${ok}/${cases.length} = ${(ok / cases.length * 100).toFixed(0)}%`);

const staticCases = cases.filter((c) => c.src !== 'runtime');
const runtimeCases = cases.filter((c) => c.src === 'runtime');
const rate = (arr) => {
  const n = arr.filter((c) => classify(c.msg, c.code, c.src).errorClass === 'NPE').length;
  return `${n}/${arr.length}`;
};
console.log(`  其中静态诊断型：${rate(staticCases)}    运行时异常型：${rate(runtimeCases)}`);
if (misses.length) {
  console.log('\n未命中明细：');
  for (const m of misses) console.log(`  ✘ [${m.l}] 判成 ${m.got}（规则 ${m.rule}）← ${m.msg.slice(0, 60)}`);
}
