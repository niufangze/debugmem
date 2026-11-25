/**
 * 跨体系召回测试：根因族归并的**实际收益**。
 *
 * 场景（docs/02 §13.7）：同一个 bug「对 None 取属性」——
 *   编辑器里静态诊断为 `reportOptionalMemberAccess`，
 *   运行时抛出 `AttributeError`。
 * 如果只按身份精确匹配，这两者互不可见，于是"静态报错时想不起运行时那次修复"，
 * 复用率被永久稀释。按根因族召回才能打通。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { DebugMemStore } = require('../out/core/store.js');
const { normalizeIdentity, sameFamily, classifyOpen } = require('../out/core/identity.js');

const tmpStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-fam-'));
  return { store: new DebugMemStore(path.join(dir, 'm.db')), dir };
};

const mkTrace = (over) => ({
  signature: over.signature,
  errorClass: over.errorClass,
  errorCode: over.errorCode ?? '',
  errorFamily: over.errorFamily,
  language: 'python',
  source: over.source ?? 'terminal',
  messageNorm: over.messageNorm,
  messageRaw: over.messageRaw ?? over.messageNorm,
  pathRel: over.pathRel ?? 'src/app.py',
  line: over.line ?? 5,
  symbolName: over.symbolName ?? 'render',
  codeBefore: '',
  codeAfter: '',
  fixDiff: over.fixDiff ?? '+ if u is None:',
  fixFiles: [],
  verified: 1,
  outcome: 'resolved',
  intervention: { editBursts: 1, timeToGreenMs: 1000, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
  skillId: null,
  sessionId: 's',
  createdAt: over.createdAt ?? new Date().toISOString(),
});

test('身份归并：静态 rule id 与运行时异常落到同一根因族', () => {
  const a = normalizeIdentity({ identity: 'reportOptionalMemberAccess', source: 'static' });
  const b = normalizeIdentity({ identity: 'AttributeError', source: 'runtime', message: "'NoneType' object has no attribute 'name'" });
  console.log(`  reportOptionalMemberAccess → ${a.family} ／ AttributeError → ${b.family}`);
  assert.equal(a.family, 'null-deref');
  assert.equal(b.family, 'null-deref');
  assert.equal(sameFamily({ identity: 'reportOptionalMemberAccess', source: 'static' }, { identity: 'AttributeError', source: 'runtime' }), true);
});

test('跨体系召回：静态身份能召回运行时的历史修复', () => {
  const { store, dir } = tmpStore();

  // 线上真实发生过的：运行时 AttributeError，用户当时的修法是加判空
  store.insertTrace(
    mkTrace({
      signature: 'rt-attr',
      errorClass: 'AttributeError',
      errorFamily: 'null-deref',
      messageNorm: "'NoneType' object has no attribute 'name'",
      pathRel: 'src/app.py',
      line: 5,
      symbolName: 'render',
    }),
  );

  // 现在编辑器里出现一条**静态**诊断（身份完全不同）
  const open = classifyOpen('"name" is not a known attribute of "None"', 'reportOptionalMemberAccess', 'Pylance');
  assert.equal(open.identity, 'reportOptionalMemberAccess');
  assert.equal(open.family, 'null-deref');

  const hits = store.searchSimilarByFamily('is not a known attribute of None', open.family, open.identity, 3);
  assert.equal(hits.length, 1, '同族历史必须能被召回，否则两套体系永远互不可见');
  assert.equal(hits[0].errorClass, 'AttributeError');
  assert.equal(hits[0].errorFamily, 'null-deref');
  assert.ok(hits[0].fixDiff.includes('if u is None'), '召回要带着"当时怎么改的"');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('跨体系召回：不同族不会被误召回（宁缺勿噪）', () => {
  const { store, dir } = tmpStore();
  store.insertTrace(
    mkTrace({ signature: 'rt-key', errorClass: 'KeyError', errorFamily: 'missing-key', messageNorm: "<VALUE>", fixDiff: "+ d.get('user')" }),
  );

  // 查一个空值解引用：族不同，不应命中那条 KeyError 历史
  const hits = store.searchSimilarByFamily('object has no attribute', 'null-deref', 'AttributeError', 3);
  assert.equal(hits.length, 0, '跨族召回是纯噪音，必须为 0');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('同身份优先于同族：精确命中排在前面', () => {
  const { store, dir } = tmpStore();
  // 两条同族历史，一条身份精确一致
  store.insertTrace(mkTrace({ signature: 's1', errorClass: 'AttributeError', errorFamily: 'null-deref', messageNorm: 'none type attribute', pathRel: 'src/a.py' }));
  store.insertTrace(mkTrace({ signature: 's2', errorClass: 'reportOptionalCall', errorFamily: 'null-deref', messageNorm: 'none type call', pathRel: 'src/b.py' }));

  const hits = store.searchSimilarByFamily('none type attribute', 'null-deref', 'AttributeError', 3);
  assert.ok(hits.length >= 2, `同族两条都应被召回，实际 ${hits.length}`);
  assert.equal(hits[0].errorClass, 'AttributeError', '同身份必须排第一');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('检索精度：同身份多条时，最相似的那条必须排第一（排序极性）', () => {
  // 这条测试是为了钉住一个**真实发生过的 bug**：bm25 在 SQLite 里返回负数且越负越相关，
  // 曾经被转成"越小越相关"，而下游按降序排 → 返回的恰好是最差的几条。
  // 当时所有测试都绿，因为没有一条断言过排序精度；直到合成数据做自检索才暴露。
  const { store, dir } = tmpStore();
  const mk = (sig, norm) =>
    store.insertTrace(
      mkTrace({ signature: sig, errorClass: 'TypeError', errorFamily: 'type-mismatch', messageNorm: norm, pathRel: `src/${sig}.py` }),
    );

  mk('t-subscript', "'NoneType' object is not subscriptable");
  mk('t-callable', "'int' object is not callable");
  mk('t-iterable', "'int' object is not iterable");
  mk('t-operand', "unsupported operand type(<ARGS>) for +: 'NoneType' and 'int'");

  const hits = store.searchSimilarByFamily("'NoneType' object is not subscriptable", 'type-mismatch', 'TypeError', 3);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].errorClass, 'TypeError');
  assert.equal(hits[0].pathRel, 'src/t-subscript.py', `最相似的那条应排第一，实际第一是 ${hits[0].pathRel}`);
  console.log('  排序验证：top-1 =', hits[0].pathRel);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('未知族不做跨体系归并（unknown ≠ unknown）', () => {  // sameFamily 的语义：两个都未知**不算**同族，否则等于"不知道也算相同"
  assert.equal(sameFamily({ identity: 'WeirdCustomError', source: 'runtime' }, { identity: 'AnotherWeirdError', source: 'runtime' }), false);

  const { store, dir } = tmpStore();
  store.insertTrace(mkTrace({ signature: 'u1', errorClass: 'WeirdCustomError', errorFamily: 'unknown', messageNorm: 'weird custom' }));
  const hits = store.searchSimilarByFamily('weird custom', 'unknown', 'AnotherWeirdError', 3);
  assert.equal(hits.length, 0, '未知族不能互相召回');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('检索加权：同路径桶的历史优先（同族不同修法要分清）', () => {
  // 同一个族里，"service 层返回值没判空"与"view 层参数没判空"的修法不同。
  // 路径桶是最便宜、最可解释的上下文信号，必须参与排序。
  const { store, dir } = tmpStore();
  store.insertTrace(
    mkTrace({ signature: 'svc', errorClass: 'AttributeError', errorFamily: 'null-deref', messageNorm: 'none attribute', pathRel: 'src/view/page.py', line: 9 }),
  );
  store.insertTrace(
    mkTrace({ signature: 'view', errorClass: 'AttributeError', errorFamily: 'null-deref', messageNorm: 'none attribute', pathRel: 'src/service/user.py', line: 5 }),
  );

  const hits = store.searchSimilarByFamily('none attribute', 'null-deref', 'AttributeError', 3, { pathRel: 'src/service/order.py' });
  assert.ok(hits.length >= 2, `同族两条都应召回，实际 ${hits.length}`);
  assert.equal(hits[0].pathRel, 'src/service/user.py', `同路径桶应排第一，实际第一是 ${hits[0].pathRel}`);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('检索加权：同符号名优先级更高', () => {
  const { store, dir } = tmpStore();
  store.insertTrace(
    mkTrace({ signature: 'a', errorClass: 'AttributeError', errorFamily: 'null-deref', messageNorm: 'none attribute', pathRel: 'src/x.py', symbolName: 'render' }),
  );
  store.insertTrace(
    mkTrace({ signature: 'b', errorClass: 'AttributeError', errorFamily: 'null-deref', messageNorm: 'none attribute', pathRel: 'src/y.py', symbolName: 'load' }),
  );
  const hits = store.searchSimilarByFamily('none attribute', 'null-deref', 'AttributeError', 3, { symbolName: 'load' });
  assert.equal(hits[0].symbolName, 'load', '同符号名应排第一');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('族门控：身份相同但族不同，不得互相召回（真实数据暴露过的问题）', () => {
  // 真实数据里出现过：问 missing-attr 却答 null-deref——两者身份都是 AttributeError，
  // 而 `searchSimilar` 只按身份过滤，比族更宽。族存在的意义就是防这件事。
  const { store, dir } = tmpStore();
  store.insertTrace(
    mkTrace({
      signature: 'nd',
      errorClass: 'AttributeError',
      errorFamily: 'null-deref',
      messageNorm: "'NoneType' object has no attribute '<ATTR>'",
      pathRel: 'cases/nd.py',
    }),
  );
  const hits = store.searchSimilarByFamily("'int' object has no attribute '<ATTR>'", 'missing-attr', 'AttributeError', 3);
  assert.equal(hits.length, 0, `身份相同但族不同，不应召回；实际召回 ${hits.length} 条`);
  // 同族查询仍然正常
  const ok = store.searchSimilarByFamily("'NoneType' object has no attribute '<ATTR>'", 'null-deref', 'AttributeError', 3);
  assert.equal(ok.length, 1, '同族查询应能召回');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});