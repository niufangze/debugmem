/**
 * 身份层单测（src/core/identity.ts）：开放类分类 + 静态/运行时 identity alias 映射。
 *
 * 这组测试守的是 M1 改动 B/C 的底线（docs/03 §2.6）：
 *   B. 分类必须开放：异常类型 / rule id 原样当身份，长尾报错不许再塌进 UNKNOWN；
 *   C. 必须有 alias 映射：同一个 bug 在编辑器里叫 reportOptionalMemberAccess、
 *      在终端里叫 AttributeError，两侧必须归到同一根因族，否则会被沉淀成两条经验。
 *
 * 另外两类断言是"防倒退"的：未知身份必须优雅降级（这条链路一抛，全量采集就断了），
 * 以及旧 classify() 的类目一个都不能变（core.test.js 的 20 项回归）。
 *
 * 运行：node test/identity.test.js（不要用 node --test，本环境沙箱禁止子进程管道）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { ROOT_CAUSE_FAMILIES, ALIAS_GROUPS, normalizeIdentity, sameFamily, classifyOpen } = require('../out/core/identity.js');
const { classify } = require('../out/core/errors.js');
const { parseTraceback, templateMessage } = require('../out/core/python.js');

// 真实语料：由 gen_py_errors.py 跑出来的 33 条故障（含 MultiFrame / Chained / 无 Traceback 头的语法错误）
const corpusPath = path.join(__dirname, '..', '..', 'probes', 'py_errors.json');
const corpus = fs.existsSync(corpusPath) ? JSON.parse(fs.readFileSync(corpusPath, 'utf8')) : [];
const raised = corpus.filter((c) => c.stderr && c.stderr.trim());

const lower = (s) => s.toLowerCase();

// ————————————————— 族与表的结构约束 —————————————————
test('根因族：6–10 个族、每族有中文标签与判定边界，unknown 必须存在', () => {
  assert.ok(
    ROOT_CAUSE_FAMILIES.length >= 6 && ROOT_CAUSE_FAMILIES.length <= 10,
    `族数应控制在 6–10（太少会合并不同修法、太多就退化成封闭分类法），实际 ${ROOT_CAUSE_FAMILIES.length}`,
  );
  const ids = ROOT_CAUSE_FAMILIES.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, '族 id 不能重复');
  assert.ok(ids.includes('unknown'), '必须有 unknown 兜底族');
  for (const f of ROOT_CAUSE_FAMILIES) {
    assert.match(f.label, /[\u4e00-\u9fff]/, `${f.id} 缺中文标签`);
    assert.ok(f.boundary.length >= 10, `${f.id} 缺"什么算/什么不算"的判定边界`);
  }
  console.log(`  族: ${ROOT_CAUSE_FAMILIES.map((f) => `${f.id}(${f.label})`).join(' / ')}`);
});

test('alias 表：至少 8 组，只用已定义族，且验收要求的跨体系对都在表里', () => {
  assert.ok(ALIAS_GROUPS.length >= 8, `alias 组不足 8 组：${ALIAS_GROUPS.length}`);
  const familyIds = new Set(ROOT_CAUSE_FAMILIES.map((f) => f.id));
  const seen = new Set();
  for (const g of ALIAS_GROUPS) {
    assert.ok(familyIds.has(g.family), `${g.id} 用了未定义的族 ${g.family}`);
    assert.notEqual(g.family, 'unknown', `${g.id} 不能把 alias 归到 unknown`);
    assert.ok(g.runtime.length + g.staticIds.length > 0, `${g.id} 两侧都没有身份`);
    assert.ok(g.why && g.why.length >= 10, `${g.id} 缺 why（族判错时要能一眼看到映射理由）`);
    assert.ok(!seen.has(g.id), `alias 组 id 重复：${g.id}`);
    seen.add(g.id);
  }
  // 验收点名的跨体系对：必须落在**同一组**里（同一组 = 同一个根因族）
  const pairs = [
    ['AttributeError', 'reportOptionalMemberAccess'],
    ['NameError', 'reportUndefinedVariable'],
    ['NameError', 'F821'],
    ['TypeError', 'reportArgumentType'],
    ['IndexError', 'reportOptionalSubscript'],
  ];
  for (const [rt, st] of pairs) {
    const hit = ALIAS_GROUPS.find(
      (g) => g.runtime.some((x) => lower(x) === lower(rt)) && g.staticIds.some((x) => lower(x) === lower(st)),
    );
    assert.ok(hit, `缺少跨体系映射 ${rt} ⇄ ${st}`);
  }
  console.log(`  alias 组 ${ALIAS_GROUPS.length} 组: ${ALIAS_GROUPS.map((g) => g.id).join(', ')}`);
});

test('alias 表自洽：表里声明的每个身份都能查回"确实声明了它"的族（表与索引不脱节）', () => {
  for (const g of ALIAS_GROUPS) {
    for (const id of g.runtime) {
      const allowed = new Set(
        ALIAS_GROUPS.filter((x) => x.runtime.some((r) => lower(r) === lower(id))).map((x) => x.family),
      );
      const got = normalizeIdentity(id, 'runtime').family;
      assert.ok(allowed.has(got), `运行时身份 ${id} 查表得到 ${got}，不在声明它的族 ${[...allowed].join('/')} 里`);
    }
    for (const id of g.staticIds) {
      const allowed = new Set(
        ALIAS_GROUPS.filter((x) => x.staticIds.some((r) => lower(r) === lower(id))).map((x) => x.family),
      );
      const got = normalizeIdentity(id, 'static').family;
      assert.ok(allowed.has(got), `静态身份 ${id} 查表得到 ${got}，不在声明它的族 ${[...allowed].join('/')} 里`);
    }
  }
});

// ————————————————— 跨体系归并（本任务的核心） —————————————————
test('跨体系：AttributeError ⇄ reportOptionalMemberAccess 同族 null-deref', () => {
  const rt = normalizeIdentity('AttributeError', 'runtime');
  const st = normalizeIdentity('reportOptionalMemberAccess', 'static');
  assert.equal(rt.family, 'null-deref');
  assert.equal(st.family, rt.family, '同一 bug 的两套叫法必须归到同一族，否则会沉淀成两条经验');
  assert.equal(rt.identity, 'AttributeError', '身份必须原样保留');
  assert.equal(st.identity, 'reportOptionalMemberAccess');
  assert.equal(rt.source, 'runtime');
  assert.equal(st.source, 'static');
  assert.ok(sameFamily('AttributeError', 'reportOptionalMemberAccess'));
  // 没有消息上下文时的兜底判断必须自我承认不确定（confidence 明显低于确证）
  assert.ok(rt.confidence < 0.9, `无上下文的兜底归族不应给高置信度，实际 ${rt.confidence}`);
});

test('跨体系：NameError ⇄ reportUndefinedVariable / F821 同族（UnboundLocalError 也归此族）', () => {
  for (const id of ['NameError', 'reportUndefinedVariable', 'F821']) {
    assert.equal(normalizeIdentity(id).family, 'undefined-name', `${id} 应归 undefined-name`);
  }
  assert.ok(sameFamily('NameError', 'reportUndefinedVariable'));
  assert.ok(sameFamily('NameError', 'F821'));
  assert.ok(sameFamily('UnboundLocalError', 'reportUnboundVariable'), '未绑定局部变量与静态 reportUnboundVariable 同族');
  assert.ok(sameFamily('NameError', 'UnboundLocalError'), 'UnboundLocalError 是 NameError 的子类，同族');
});

test('跨体系：TypeError ⇄ reportArgumentType 同族 type-mismatch，且不与其他族混', () => {
  assert.equal(normalizeIdentity('TypeError').family, 'type-mismatch');
  assert.equal(normalizeIdentity('reportArgumentType', 'static').family, 'type-mismatch');
  assert.ok(sameFamily('TypeError', 'reportArgumentType'));
  // 混族会直接推错技能：类型不匹配 ≠ 空引用
  assert.notEqual(normalizeIdentity('TypeError').family, normalizeIdentity('AttributeError').family);
  assert.equal(normalizeIdentity('reportAssignmentType', 'static').family, 'type-mismatch');
});

test('跨体系：IndexError ⇄ reportOptionalSubscript 同族，None 取下标也归这一族', () => {
  assert.equal(normalizeIdentity('IndexError').family, 'index-oob');
  assert.equal(normalizeIdentity('reportOptionalSubscript', 'static').family, 'index-oob');
  assert.ok(sameFamily('IndexError', 'reportOptionalSubscript'));
  // 细节（刻意写进测试，免得后人以为这是笔误）：Pylance 的 reportOptionalSubscript 在运行时
  // 抛的是 TypeError 而不是 IndexError，所以它的运行时孪生要靠消息消歧才认得出。
  const twin = normalizeIdentity({ identity: 'TypeError', source: 'runtime', message: "'NoneType' object is not subscriptable" });
  assert.equal(twin.family, 'index-oob', 'None 取下标应与越界同族');
  assert.equal(twin.identity, 'TypeError', '跨族归并不得改写 identity');
  assert.ok(twin.confidence > 0.9, '消息精确命中消歧特征时应给高置信度');
  // 而"int 不可调用"是类型问题，不能被误当成空值
  const notNone = normalizeIdentity({ identity: 'TypeError', source: 'runtime', message: "'int' object is not callable" });
  assert.equal(notNone.family, 'type-mismatch');
});

// ————————————————— 同一身份分属两族（消息消歧） —————————————————
test('消歧：同一个 AttributeError 按消息落到不同族，身份原样保留', () => {
  const onNone = normalizeIdentity({ identity: 'AttributeError', source: 'runtime', message: "'NoneType' object has no attribute 'name'" });
  const bare = normalizeIdentity({ identity: 'AttributeError', source: 'runtime', message: "'User' object has no attribute 'nickname'" });
  const moduleAttr = normalizeIdentity({ identity: 'AttributeError', source: 'runtime', message: "module 'math' has no attribute 'nope'" });
  const noCtx = normalizeIdentity('AttributeError', 'runtime');

  assert.equal(onNone.family, 'null-deref');
  assert.equal(bare.family, 'missing-attr', '对象存在但缺成员不能判成空引用（否则会推"上游判空"这种不对的技能）');
  assert.equal(moduleAttr.family, 'missing-attr');
  assert.equal(onNone.identity, bare.identity, '归族不得改写身份证据');
  assert.ok(onNone.confidence > 0.9 && bare.confidence > 0.9, '有消息精确命中时置信度应高');
  assert.equal(noCtx.family, 'null-deref', '没有上下文时按最高频成因兜底');
  assert.ok(noCtx.confidence < onNone.confidence, '兜底判断的置信度必须低于确证');
  assert.notEqual(onNone.family, bare.family, '同一身份可分属两族 —— 这正是"消息消歧"存在的理由');
});

// ————————————————— 未知身份：优雅降级 —————————————————
test('未知身份：family=unknown、identity 原样保留、绝不抛异常', () => {
  const weird = normalizeIdentity('WeirdFutureError');
  assert.equal(weird.family, 'unknown');
  assert.equal(weird.identity, 'WeirdFutureError');
  assert.equal(weird.confidence, 0);
  assert.equal(weird.aliasId, '');
  assert.equal(weird.source, 'runtime', '形态像异常类型，来源仍应可推断');

  // 带命名空间的异常（json.JSONDecodeError）：不丢原文，也不硬塞族
  const ns = normalizeIdentity('json.JSONDecodeError', 'runtime');
  assert.equal(ns.identity, 'json.JSONDecodeError');
  assert.equal(ns.family, 'unknown');

  // 未知静态 rule id：来源明确是静态，族照样降级
  const code = normalizeIdentity('F9999', 'static');
  assert.equal(code.identity, 'F9999');
  assert.equal(code.family, 'unknown');
  assert.equal(code.source, 'static');

  // 脏输入是采集链路的常态，任何一个都不许把链路弄断
  assert.doesNotThrow(() => normalizeIdentity(null));
  assert.doesNotThrow(() => normalizeIdentity(undefined));
  assert.doesNotThrow(() => normalizeIdentity(''));
  assert.doesNotThrow(() => normalizeIdentity({ identity: 42 }));
  assert.doesNotThrow(() => normalizeIdentity({}));
  assert.equal(normalizeIdentity(null).family, 'unknown');
  assert.equal(normalizeIdentity(null).identity, '');
  assert.equal(normalizeIdentity(undefined).confidence, 0);
  assert.equal(normalizeIdentity('').confidence, 0);
  assert.equal(normalizeIdentity({ identity: 42 }).identity, '42', '非字符串身份也要能承载，不得丢');
});

test('鲁棒：大小写与首尾空白不影响归族，但 identity 保留原文', () => {
  const padded = normalizeIdentity('  AttributeError  ', 'runtime');
  assert.equal(padded.identity, 'AttributeError', '首尾空白只是格式噪音，应被 trim');
  assert.equal(padded.family, 'null-deref');

  const upper = normalizeIdentity('ATTRIBUTEERROR');
  assert.equal(upper.family, 'null-deref', '查表不区分大小写（真实输出里大小写偶有变体）');
  assert.equal(upper.identity, 'ATTRIBUTEERROR', '但输出必须保留原文 —— identity 是证据，不是我们编的标签');

  assert.equal(normalizeIdentity('f821').family, 'undefined-name', '小写 rule id 也应命中');
});

test('sameFamily：unknown 不等于 unknown（不能把"不知道"当成"相同"）', () => {
  assert.equal(sameFamily('WeirdAError', 'WeirdBError'), false, '两个都没归族的身份之间没有证据表明是同一 bug');
  assert.equal(sameFamily('AttributeError', 'WeirdBError'), false);
  assert.equal(sameFamily('AttributeError', 'reportOptionalMemberAccess'), true);
  assert.equal(sameFamily('NameError', 'F821'), true);
});

// ————————————————— 开放类分类入口 —————————————————
test('classifyOpen：诊断 code 优先当身份；识别不出身份时不猜', () => {
  const st = classifyOpen('"name" is not a known attribute of "None"', 'reportOptionalMemberAccess', 'Pylance');
  assert.equal(st.identity, 'reportOptionalMemberAccess');
  assert.equal(st.family, 'null-deref');
  assert.equal(st.source, 'static');
  assert.equal(st.provider, 'Pylance');
  assert.equal(typeof st.provider, 'string', 'provider 必须始终是字符串（落库/UI 拼接都假定它是 string）');
  assert.equal(st.ruleId, 'static-code');

  const ruff = classifyOpen("undefined name 'total_price'", 'F821', 'Ruff');
  assert.equal(ruff.family, 'undefined-name');
  assert.equal(typeof ruff.provider, 'string');

  const none = classifyOpen('loading config...\ndone', '', 'runtime');
  assert.equal(none.family, 'unknown');
  assert.equal(none.identity, '', '识别不出身份时留空串，不编造身份');
  assert.equal(none.ruleId, 'none');
  assert.equal(typeof none.provider, 'string');

  // 脏输入（JS 调用方把可空字段直接透传）不能让 provider 变成 null/undefined
  assert.equal(classifyOpen(null, null, null).provider, '');
  assert.doesNotThrow(() => classifyOpen(null, null, null));
});

test('classifyOpen ⇄ 真实 traceback：能从终端输出里取出异常类型并归族', () => {
  const nameErr = raised.find((c) => c.name === 'NameError-typo');
  assert.ok(nameErr, '语料缺少 NameError-typo');
  const n = classifyOpen(nameErr.stderr, '', 'runtime');
  assert.equal(n.identity, 'NameError');
  assert.equal(n.family, 'undefined-name');
  assert.equal(n.source, 'runtime');
  assert.equal(n.ruleId, 'runtime-type');

  const tab = raised.find((c) => c.name === 'TabError');
  assert.ok(tab, '语料缺少 TabError');
  const t = classifyOpen(tab.stderr, '', 'runtime');
  assert.equal(t.identity, 'TabError', 'TabError 以前会被塞进 UNKNOWN，现在必须能按身份召回');
  assert.equal(t.family, 'syntax');

  // 链式异常：取最后抛出的那个（= 用户真正看到的失败原因）
  const chained = raised.find((c) => c.name === 'Chained-exception');
  assert.ok(chained);
  assert.equal(classifyOpen(chained.stderr, '', 'runtime').identity, 'RuntimeError');
});

test('真实语料：全部故障的身份被承载，且原始消息与模板两种形态归族结论一致', () => {
  assert.ok(raised.length >= 25, `语料不足（${raised.length} 条）`);
  const rows = [];
  for (const c of raised) {
    const p = parseTraceback(c.stderr);
    assert.ok(p, `${c.name} 解析失败，身份层拿不到身份`);
    // 用 parseTraceback 的**真实字段**，不手写消息：避免"测的是 A、跑的是 B"。
    //   raw = exceptionMessage（capture / recordTerminalTraceback 现在传这个）
    //   tpl = messageTemplate（去重与检索用的形态；历史调用点可能传它）
    // 两种形态都必须给出同一个族，否则"换个调用方结论就变"，这是比分类错更难查的 bug。
    const raw = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
    const tpl = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.messageTemplate });
    assert.equal(raw.identity, p.exceptionType, `${c.name}: 身份被改写了`);
    assert.equal(tpl.identity, p.exceptionType, `${c.name}: 身份被改写了`);
    assert.equal(tpl.family, raw.family, `${c.name}: 原始消息与模板消息归族不一致（raw=${raw.family}, tpl=${tpl.family}）`);
    rows.push({ name: c.name, type: p.exceptionType, family: raw.family });
  }
  assert.equal(rows.length, raised.length, '有 case 未走完身份层');
  const known = rows.filter((r) => r.family !== 'unknown');
  const tail = [...new Set(rows.filter((r) => r.family === 'unknown').map((r) => r.type))];
  console.log(`  可归族 ${known.length}/${rows.length}；刻意留 unknown 的长尾身份: ${tail.join(', ') || '无'}`);
  assert.ok(known.length >= 20, `可归族比例过低（${known.length}/${rows.length}）—— 分类又退化成封闭类了`);
});

// ————————————————— 过度合并 / 欠合并修复（R1/R2/R3） —————————————————
test('R1 模板形态：unsupported operand 规则不依赖 "type(s)" 字面，raw 与模板都归 null-deref', () => {
  const c = raised.find((x) => x.name === 'NoneType-add');
  assert.ok(c, '语料缺少 NoneType-add（None + 1 的真实 traceback）');
  const p = parseTraceback(c.stderr);
  assert.equal(p.exceptionType, 'TypeError');
  assert.match(p.messageTemplate, /type\(<ARGS>\)/, '前提：模板确实把 type(s) 改写成了 type(<ARGS>)');

  const raw = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.exceptionMessage });
  const tpl = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: p.messageTemplate });
  assert.equal(raw.family, 'null-deref', `原始消息应归空值解引用，实际 ${raw.family}`);
  assert.equal(tpl.family, 'null-deref', `模板消息同样应归空值解引用，实际 ${tpl.family}`);
  assert.equal(tpl.aliasId, 'py-none-operand');

  // 控制组：非 None 的操作数错误仍是 type-mismatch —— 这条规则不能把类型错吞进空值族
  const intStr = templateMessage('TypeError', "unsupported operand type(s) for +: 'int' and 'str'");
  assert.equal(normalizeIdentity({ identity: 'TypeError', source: 'runtime', message: intStr }).family, 'type-mismatch');
});

test('R2：str.format 占位符越界与序列下标越界分族（raw 与模板结论一致）', () => {
  const fmtCase = raised.find((x) => x.name === 'IndexError-format');
  const listCase = raised.find((x) => x.name === 'IndexError-list');
  assert.ok(fmtCase, '语料缺少 IndexError-format');
  assert.ok(listCase, '语料缺少 IndexError-list');

  const pf = parseTraceback(fmtCase.stderr);
  const pl = parseTraceback(listCase.stderr);
  assert.equal(pf.exceptionType, 'IndexError');
  assert.match(pf.messageTemplate, /<N>/, '前提：模板把数字抹成 <N>，所以规则不能依赖数字');

  const rawFmt = normalizeIdentity({ identity: pf.exceptionType, source: 'runtime', message: pf.exceptionMessage });
  const tplFmt = normalizeIdentity({ identity: pf.exceptionType, source: 'runtime', message: pf.messageTemplate });
  const rawList = normalizeIdentity({ identity: pl.exceptionType, source: 'runtime', message: pl.exceptionMessage });

  assert.equal(tplFmt.family, rawFmt.family, '同一句 format 报错在 raw 与模板下结论必须一致');
  assert.equal(rawFmt.aliasId, 'py-format-index');
  assert.notEqual(rawFmt.family, 'index-oob', '占位符不匹配不是序列越界（否则"改循环边界"的技能会被推到这里）');
  assert.equal(rawList.family, 'index-oob', '序列下标越界仍归 index-oob');
  assert.notEqual(rawFmt.family, rawList.family, '两类根因必须分开，否则就是过度合并');
  // 静态孪生仍走 index-oob：reportOptionalSubscript 与"取下标"是一对
  assert.equal(normalizeIdentity('reportOptionalSubscript', 'static').family, 'index-oob');
});

/**
 * 核一件事：同一句 None 运算错，在"原始消息"和"模板消息"两种形态下都必须归 null-deref。
 * 两种形态都测，是因为 capture 传原始消息、历史调用点可能传模板 —— 只测一种就会"测的是 A、跑的是 B"。
 */
function assertNoneOperandBothForms(caseName) {
  const c = raised.find((x) => x.name === caseName);
  assert.ok(c, `语料缺少 ${caseName}`);
  const p = parseTraceback(c.stderr);
  assert.equal(p.exceptionType, 'TypeError', `${caseName} 应为 TypeError，实际 ${p.exceptionType}`);
  for (const [label, msg] of [['原始消息', p.exceptionMessage], ['模板消息', p.messageTemplate]]) {
    const n = normalizeIdentity({ identity: p.exceptionType, source: 'runtime', message: msg });
    assert.equal(n.family, 'null-deref', `${caseName}（${label}）应归 null-deref，实际 ${n.family}: ${msg}`);
    assert.equal(n.aliasId, 'py-none-operand', `${caseName}（${label}）应命中 py-none-operand，实际 ${n.aliasId}`);
  }
}

test('R3-1：None 参与拼接（can only concatenate ... NoneType）→ null-deref（raw 与模板）', () => {
  assertNoneOperandBothForms('NoneType-concat');
});

test('R3-2：len(None)（object of type has no len()）→ null-deref（raw 与模板）', () => {
  assertNoneOperandBothForms('NoneType-len');
});

test('R3-3：None 参与比较（not supported between instances of ... NoneType）→ null-deref（raw 与模板）', () => {
  assertNoneOperandBothForms('NoneType-compare');
});

test('长尾身份不硬凑族：没有可靠静态孪生就先留 unknown，等信息足够再补映射', () => {
  // 这些身份都真实存在、且会高频出现，但两侧没有可靠对应。硬塞进某个族会让族失去意义，
  // 也会把"值非法/递归爆栈/断言失败"混进空引用或类型不匹配里，直接污染技能召回。
  for (const id of ['ValueError', 'ZeroDivisionError', 'RecursionError', 'AssertionError', 'RuntimeError', 'FileNotFoundError', 'OSError', 'KeyboardInterrupt']) {
    const n = normalizeIdentity(id);
    assert.equal(n.family, 'unknown', `${id} 不应被硬塞进某个族`);
    assert.equal(n.identity, id, `${id} 必须原样保留（长尾也要能进库）`);
  }
});

// ————————————————— 旧分类层的向后兼容 —————————————————
test('兼容：旧 classify() 类目一个都不能变，同时并行给出身份层信息', () => {
  const noneAttr = classify("AttributeError: 'NoneType' object has no attribute 'name'");
  assert.equal(noneAttr.errorClass, 'NPE', '旧类目不能变（core.test.js 20 项回归的硬约束）');
  assert.equal(noneAttr.family, 'null-deref');
  assert.equal(noneAttr.identity, 'AttributeError');

  const bare = classify("AttributeError: 'User' object has no attribute 'nickname'");
  assert.notEqual(bare.errorClass, 'NPE', '对象存在但缺属性，旧规则也不归 NPE');
  assert.equal(bare.family, 'missing-attr', '身份层能区分"对象存在但缺成员"');

  const idx = classify('IndexError: list index out of range');
  assert.equal(idx.errorClass, 'INDEX');
  assert.equal(idx.family, 'index-oob');

  const imp = classify("ModuleNotFoundError: No module named 'requests'");
  assert.equal(imp.errorClass, 'IMPORT');
  assert.equal(imp.family, 'import-missing');

  // 静态诊断是 M0 遗留的已知缺口（docs/02 §12：静态诊断型 0/11）：
  // 旧规则表按消息文本判类，认不出 Pylance 的 rule id；身份层靠 code 直接给出了正确答案。
  // 下一轮把采集切到 classifyOpen 后，这条 errorClass 才会跟着变 —— 那属于 capture 的集成范围。
  const staticDiag = classify('"name" is not a known attribute of "None"', 'reportOptionalMemberAccess', 'Pylance');
  assert.equal(staticDiag.family, 'null-deref');
  assert.equal(staticDiag.identity, 'reportOptionalMemberAccess');
});

// ————————————————— 依赖约束 —————————————————
test('零依赖：package.json 的 dependencies 保持为空，身份层不 require 任何外部模块', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), [], `新增了运行时依赖: ${Object.keys(pkg.dependencies || {}).join(', ')}`);

  const compiledPath = path.join(__dirname, '..', 'out', 'core', 'identity.js');
  const compiled = fs.readFileSync(compiledPath, 'utf8');
  const requires = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual(requires.filter((r) => !r.startsWith('.')), [], `identity.js 引入了外部依赖: ${requires.join(', ')}`);
});
