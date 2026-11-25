/**
 * 核心逻辑单测（纯 node，不需要启动 VS Code）。
 * 这是本项目的"可验证性"基础：判定逻辑全部是纯函数，因此可以穷举状态迁移、
 * 可以回归、可以在 CI 里 1 秒跑完。凡是需要 vscode API 的部分才进集成测试。
 *
 * 运行：node --test test/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { normalizeMessage, classify, makeSignature } = require('../out/core/errors.js');
const { tokenize, pathBucket, globMatch, redact } = require('../out/core/text.js');
const { wilsonLowerBound, reliability, applyOutcome, initialState, deriveStatus } = require('../out/core/reliability.js');
const { decide, scoreSkill } = require('../out/core/match.js');
const { DebugMemStore } = require('../out/core/store.js');

// ————————————————— 归一化 —————————————————
test('归一化：抹掉行号/地址/数值，保留语义骨架', () => {
  const a = normalizeMessage('NullPointerException: Cannot invoke "User.getName()" because value is null (UserService.java:42:15) (0x7ffe)');
  const b = normalizeMessage('NullPointerException: Cannot invoke "User.getName()" because value is null (UserService.java:107:3) (0x1a2b)');
  assert.ok(!/42:15/.test(a), '行号应被抹掉');
  assert.ok(!/0x7ffe/i.test(a), '地址应被抹掉');
  assert.ok(a.includes('NullPointerException'), '异常类名必须保留');
  assert.ok(a.includes('<PATH>'), '路径应替换为占位符，实际: ' + a);
  // 同一异常在不同行号/内存地址下必须归一成完全一致（这是签名去重的前提）
  assert.equal(a, b, '仅行号与地址不同的两条消息，归一化后应完全相同');
});

test('归一化：多行 Java 堆栈的帧被剥离，但根因描述保留', () => {
  const msg = [
    'java.lang.NullPointerException: Cannot invoke "com.shop.User.getName()" because the return value of "com.shop.UserRepo.findById(Long)" is null',
    '\tat com.shop.UserService.toDto(UserService.java:42)',
    '\tat com.shop.UserController.get(UserController.java:88)',
  ].join('\n');
  const n = normalizeMessage(msg);
  assert.ok(n.includes('NullPointerException'), '根因必须保留');
  assert.ok(n.includes('findById'), '关键调用链线索必须保留（这是定位到上游的依据）');
  assert.ok(!/UserService\.java|UserController\.java/.test(n), '堆栈帧应被剥离');
  assert.ok(!/UserService:42/.test(n));
});

test('归一化：不同根因必须区分开（不能过度归一）', () => {
  const n1 = normalizeMessage('TypeError: Cannot read properties of undefined (reading "name")');
  const n2 = normalizeMessage('TypeError: Cannot read properties of undefined (reading "length")');
  assert.notEqual(n1, n2, '读 name 和读 length 是不同的根因线索，不应归一成同一条');
});

// ————————————————— 分类 —————————————————
test('分类：多语言样本准确率 >= 0.85 且给出可解释规则', () => {
  const cases = [
    ['java.lang.NullPointerException: Cannot invoke "X.get()" because "y" is null', 'NPE'],
    ['TypeError: Cannot read properties of undefined (reading "0")', 'NPE'],
    ['panic: runtime error: index out of range [5] with length 3', 'INDEX'],
    ['IndexError: list index out of range', 'INDEX'],
    ['TS2345: Argument of type string is not assignable to parameter of type number.', 'TYPE'],
    ["TypeError: unsupported operand type(s) for +: 'int' and 'str'", 'TYPE'],
    ["ModuleNotFoundError: No module named 'requests'", 'IMPORT'],
    ["Error: Cannot find module 'lodash'", 'IMPORT'],
    ['SyntaxError: unexpected token }', 'SYNTAX'],
  ];
  let ok = 0;
  for (const [msg, expect] of cases) {
    const r = classify(msg);
    if (r.errorClass === expect) ok++;
    else console.log(`  MISS: expect=${expect} got=${r.errorClass} rule=${r.ruleId} msg=${msg.slice(0, 50)}`);
    assert.notEqual(r.ruleId, undefined);
  }
  const acc = ok / cases.length;
  console.log(`  分类准确率 = ${(acc * 100).toFixed(1)}%`);
  assert.ok(acc >= 0.85, `准确率过低: ${acc}`);
});

test('签名：同类同位置稳定，跨类/跨位置不同', () => {
  const base = { errorClass: 'NPE', errorCode: '', pathBucket: 'src/service', messageNorm: 'npe because x is null' };
  assert.equal(makeSignature(base), makeSignature({ ...base }));
  assert.notEqual(makeSignature(base), makeSignature({ ...base, errorClass: 'INDEX' }));
  assert.notEqual(makeSignature(base), makeSignature({ ...base, pathBucket: 'src/view' }));
});

test('分类：Python NoneType 的 AttributeError 归 NPE，裸 AttributeError 不归', () => {
  // 回归用例：这条曾经因为规则末尾的 \b 在引号后不成立而被漏判成 UNKNOWN
  const npe = classify("AttributeError: 'NoneType' object has no attribute 'name'");
  assert.equal(npe.errorClass, 'NPE', `NoneType 的 AttributeError 应为 NPE，实际 ${npe.errorClass}`);
  // 对象存在但没有该属性 —— 与空值无关，不应归 NPE（否则会误触发"上游判空"类技能）
  const notNpe = classify("AttributeError: 'User' object has no attribute 'nickname'");
  assert.notEqual(notNpe.errorClass, 'NPE', `裸 AttributeError 不应判为 NPE，实际 ${notNpe.errorClass}`);
});

// ————————————————— 可靠性 —————————————————
test('Wilson 下界：1/1 不应高于 8/10（这是不用 success/total 的理由）', () => {
  const oneOfOne = wilsonLowerBound(1, 1);
  const eightOfTen = wilsonLowerBound(8, 10);
  console.log(`  1/1 = ${oneOfOne.toFixed(3)}, 8/10 = ${eightOfTen.toFixed(3)}`);
  assert.ok(eightOfTen > oneOfOne, '样本多的应更可信');
  assert.ok(oneOfOne < 0.85, '单次成功不应给出接近 1 的置信度');
});

test('可靠性：随样本增长单调收敛，且带先验', () => {
  assert.equal(reliability(0, 0) > 0, true);
  assert.ok(reliability(10, 0) > reliability(1, 0));
  assert.ok(reliability(1, 9) < reliability(5, 5));
});

test('退役状态机：连续失败 → degraded → retired', () => {
  let s = initialState();
  // 先攒一些成功让它 active
  for (let i = 0; i < 5; i++) s = applyOutcome(s, 'success');
  assert.equal(s.status, 'active', `5 次成功后应为 active，实际 ${s.status}`);

  // 连续 3 次失败 → 必然降级（即使总体可靠性被历史成功撑着）
  for (let i = 0; i < 3; i++) s = applyOutcome(s, 'fail');
  assert.equal(s.status, 'degraded', `连续 3 次失败后应为 degraded，实际 ${s.status}`);

  // 再 2 次 → retired
  for (let i = 0; i < 2; i++) s = applyOutcome(s, 'fail');
  assert.equal(s.status, 'retired', `degraded 后再 2 次失败应为 retired，实际 ${s.status}`);
});

test('退役状态机：一次成功会重置连续失败计数', () => {
  let s = initialState();
  for (let i = 0; i < 4; i++) s = applyOutcome(s, 'success');
  s = applyOutcome(s, 'fail');
  s = applyOutcome(s, 'fail');
  s = applyOutcome(s, 'success');
  assert.equal(s.consecutiveFailures, 0);
  assert.notEqual(s.status, 'retired');
});

// ————————————————— 文本 / 中文 —————————————————
test('分词：中文二元组可命中 2 字词（SQLite unicode61 做不到）', () => {
  const toks = tokenize('空指针异常：上游没判空');
  assert.ok(toks.includes('空指'), '应产出"空指"二元组');
  assert.ok(toks.includes('判空'), '2 字词"判空"必须在 token 里');
  assert.ok(toks.includes('npe') === false);
});

test('路径桶与 glob', () => {
  assert.equal(pathBucket('src/service/user_service.py'), 'src/service');
  assert.equal(pathBucket('main.py'), '.');
  assert.ok(globMatch('src/service/**', 'src/service/user_service.py'));
  assert.ok(globMatch('**/*.py', 'src/service/user_service.py'));
  assert.ok(!globMatch('src/view/**', 'src/service/user_service.py'));
});

test('脱敏：密钥/邮箱/内网主机不外泄', () => {
  const s = redact('api_key = "abcdef123456" user=a@b.com host=10.0.0.12:8080 token=ghp_abcdefghijklmnopqrst');
  assert.ok(!s.includes('abcdef123456'), 'api key 未脱敏');
  assert.ok(!s.includes('a@b.com'), '邮箱未脱敏');
  assert.ok(s.includes('<SECRET>') || s.includes('<REDACTED>'));
});

// ————————————————— 激活裁决 —————————————————
const makeSkill = (over) => ({
  id: 1, policyId: null, name: '上游判空检查',
  activation: { errorClass: 'NPE', errorCodes: [], pathGlobs: [], messageKeywords: [] },
  steps: ['定位堆栈 getter 调用链', '向上追溯第一个外部返回值', '在使用前加 null check'],
  termination: '上游返回值不可能为空时停止', notApplicable: '常量/字面量',
  activations: 6, successes: 5, failures: 1, status: 'active',
  createdAt: '', lastUsedAt: null, ...over,
});

test('激活：跨类必须硬出局（不召回是特性不是缺陷）', () => {
  const s = makeSkill();
  assert.equal(scoreSkill(s, { errorClass: 'INDEX', errorCode: '', pathRel: 'a.py', messageNorm: '' }), null);
});

test('激活：路径范围越界必须出局', () => {
  const s = makeSkill({ activation: { errorClass: 'NPE', errorCodes: [], pathGlobs: ['src/service/**'], messageKeywords: [] } });
  assert.equal(scoreSkill(s, { errorClass: 'NPE', errorCode: '', pathRel: 'src/view/a.vue', messageNorm: '' }), null);
  assert.notEqual(scoreSkill(s, { errorClass: 'NPE', errorCode: '', pathRel: 'src/service/a.py', messageNorm: '' }), null);
});

test('激活：证据不足时默认不激活（宁缺勿噪）', () => {
  const weak = makeSkill({ activation: { errorClass: 'NPE', errorCodes: [], pathGlobs: [], messageKeywords: [] } });
  const d = decide([weak], { errorClass: 'NPE', errorCode: '', pathRel: 'a.py', messageNorm: '' }, { allowWeak: false });
  assert.equal(d.level, 'none');
  assert.equal(d.skill, null);
  assert.match(d.reasons.join(''), /证据不足|可靠性过低/);
});

test('激活：强证据会激活，并给出可解释理由', () => {
  const strong = makeSkill({
    activation: { errorClass: 'NPE', errorCodes: ['TS2531'], pathGlobs: ['src/**'], messageKeywords: ['null'] },
  });
  const d = decide([strong], { errorClass: 'NPE', errorCode: 'TS2531', pathRel: 'src/a.ts', messageNorm: 'object is possibly null' });
  assert.equal(d.level, 'exact');
  assert.equal(d.skill.id, 1);
  assert.ok(d.reasons.length >= 2, '必须给出多条理由');
  console.log('  理由: ' + d.reasons.join(' / '));
});

test('激活：低可靠性技能即使匹配也不推', () => {
  const bad = makeSkill({ successes: 1, failures: 9, activations: 10, status: 'degraded' });
  const d = decide([bad], { errorClass: 'NPE', errorCode: '', pathRel: 'a.py', messageNorm: '' });
  assert.equal(d.skill, null);
});

// ————————————————— 存储 + 中文检索（真正的端到端验证） —————————————————
test('存储：入库 + FTS5 中文检索端到端可用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-'));
  const dbPath = path.join(dir, 'test.db');
  const store = new DebugMemStore(dbPath);

  const mk = (norm, bucket, cls = 'NPE') => ({
    signature: makeSignature({ errorClass: cls, errorCode: '', pathBucket: bucket, messageNorm: norm }),
    errorClass: cls, errorCode: '', language: 'python', source: 'pyright',
    messageNorm: norm, messageRaw: norm, pathRel: bucket + '/x.py', line: 10, symbolName: 'UserService.toDto',
    codeBefore: '', codeAfter: '', fixDiff: '', fixFiles: [],
    verified: 0, outcome: 'resolved',
    intervention: { editBursts: 2, timeToGreenMs: 90000, searches: 3, terminalRuns: 1, skillSurfaced: false, skillAccepted: true },
    skillId: null, sessionId: 's1', createdAt: new Date().toISOString(),
  });

  const id1 = store.insertTrace(mk('空指针异常 上游返回值没有判空 service 层直接使用', 'src/service'));
  const id2 = store.insertTrace(mk('空指针异常 controller 层参数未校验', 'src/controller'));
  const id3 = store.insertTrace(mk('数组越界 循环条件用了 <=', 'src/service', 'INDEX'));
  assert.ok(id1 > 0 && id2 > 0 && id3 > 0);

  // 去重：同 signature 不应重复插入
  const id1b = store.insertTrace(mk('空指针异常 上游返回值没有判空 service 层直接使用', 'src/service'));
  assert.equal(id1b, id1, '同签名应返回已有 id');
  assert.equal(store.countTraces(), 3);

  // 中文检索：查"判空"（2 字）应能命中，且 INDEX 不应混进来
  const hits = store.searchTraces('判空', { errorClass: 'NPE' });
  console.log('  「判空」命中: ' + JSON.stringify(hits));
  assert.ok(hits.length >= 1, '中文 2 字词检索必须命中（unicode61 会漏，这里必须过）');
  assert.ok(hits.every((h) => h.id !== id3), '不应跨类召回');

  // 类内检索：查"越界"应命中 INDEX 那条
  const hits2 = store.searchTraces('越界', { errorClass: 'INDEX' });
  assert.ok(hits2.some((h) => h.id === id3));

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：性能预算 —— 2000 条内检索 < 50ms', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-perf-'));
  const store = new DebugMemStore(path.join(dir, 'perf.db'));
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) {
    store.insertTrace({
      signature: 'sig' + i,
      errorClass: 'NPE', errorCode: '', language: 'ts', source: 'tsc',
      messageNorm: 'null pointer because value is null variant ' + i,
      messageRaw: 'x', pathRel: `src/mod${i % 50}/f.ts`, line: i, symbolName: 'fn' + (i % 100),
      codeBefore: '', codeAfter: '', fixDiff: 'diff', fixFiles: [],
      verified: 0, outcome: 'resolved',
      intervention: { editBursts: 1, timeToGreenMs: 1000, searches: 0, terminalRuns: 0, skillSurfaced: false, skillAccepted: false },
      skillId: null, sessionId: 's', createdAt: new Date().toISOString(),
    });
  }
  const insertMs = Date.now() - t0;
  const q0 = Date.now();
  for (let i = 0; i < 20; i++) store.searchTraces('null pointer variant', { errorClass: 'NPE', limit: 10 });
  const queryMs = (Date.now() - q0) / 20;
  console.log(`  插入 2000 条 = ${insertMs}ms, 平均检索 = ${queryMs.toFixed(2)}ms`);
  assert.ok(queryMs < 50, `检索太慢: ${queryMs}ms`);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
