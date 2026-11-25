/**
 * L3 世界模型测试。
 *
 * 这一层的价值全在三条性质上，缺一条它就是架构图上的一行装饰：
 *   1. **可计算**：事实从数据算出来，同样输入永远同样输出（可复现）
 *   2. **被使用**：先验真的影响排序，但有上限、有理由、只重排不丢弃
 *   3. **可评估**：支撑不足/比例跌破阈值时会被判过期（否则"记着一个已不成立的事实"）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const {
  MIN_SUPPORT,
  CONCENTRATION_RATIO,
  MAX_PRIOR_BOOST,
  computeFacts,
  worldPrior,
  checkStaleness,
  validateDistilledFact,
  projectIdOf,
} = require('../out/core/worldmodel.js');

const stat = (family, bucket, count, total, resolved = 0) => ({ family, bucket, count, total, resolved });

const asFact = (d, over = {}) => ({
  projectId: 'p1',
  kind: d.kind,
  scopeType: d.scopeType,
  scopeValue: d.scopeValue,
  claim: d.claim,
  data: d.data,
  confidence: d.confidence,
  source: d.source,
  status: 'active',
  falsifier: d.falsifier,
  lastVerifiedAt: '',
  createdAt: '',
  ...over,
});

// ———————————————— 1. 可计算 ————————————————
test('计算：支撑不足不产出分布事实（"通常"必须有样本量）', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', MIN_SUPPORT - 1, 9), stat('null-deref', 'src/view', 6, 9)]);
  const dist = facts.filter((f) => f.kind === 'distribution' && (f.data).bucket === 'src/service');
  assert.equal(dist.length, 0, `不足 ${MIN_SUPPORT} 条不应产出分布事实`);
});

test('计算：同族高发区形成 concentration 事实，且带推翻条件', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9), stat('null-deref', 'src/view', 1, 9)]);
  const conc = facts.find((f) => f.kind === 'concentration' && f.scopeValue === 'null-deref');
  assert.ok(conc, '应产出高发区事实');
  assert.ok(conc.claim.includes('src/service'), `claim 要指名位置: ${conc.claim}`);
  assert.ok(conc.claim.includes('5/6'), `claim 要带支撑数字: ${conc.claim}`);
  assert.ok(conc.falsifier.length >= 8, '必须写出推翻条件');
  console.log('  L3 事实样例:', conc.claim);
});

test('计算：比例未过半不判"高发区"', () => {
  // 3/8 = 37.5% < 50%：只是"出现过"，不构成"集中"
  const facts = computeFacts('p1', [stat('x', 'a', 3, 8), stat('x', 'b', 3, 8), stat('x', 'c', 2, 8)]);
  assert.equal(facts.filter((f) => f.kind === 'concentration').length, 0);
  assert.ok(CONCENTRATION_RATIO >= 0.5);
});

test('计算：只有一个位置时不判"高发区"（那是自我满足的废话）', () => {
  // 真实踩到：合成数据所有文件都在同一目录，于是每个族都"100% 集中在 synthetic"。
  // 这类事实必然为真、毫无信息量，还会抢占检索先验，必须掐掉。
  const facts = computeFacts('p1', [stat('null-deref', 'only/place', 9, 9)]);
  assert.equal(facts.filter((f) => f.kind === 'concentration').length, 0, '单桶不该产出高发区事实');
  // 但"出现过 9 次"这条分布信息仍然保留，信息不丢
  assert.ok(facts.some((f) => f.kind === 'distribution'), '分布事实仍应存在');
});

test('计算：所有事实都必须带推翻条件（没有就是散文）', () => {
  const facts = computeFacts(
    'p1',
    [stat('null-deref', 'src/service', 5, 9, 4)],
    { languages: ['python'], hasTests: true, dirs: [] },
  );
  assert.ok(facts.length >= 3, `应产出多条事实，实际 ${facts.length}`);
  for (const f of facts) {
    assert.ok(f.falsifier && f.falsifier.trim().length >= 8, `事实缺少推翻条件: ${f.claim}`);
  }
});

test('计算：确定性——同样输入两次结果完全相同', () => {
  const input = [stat('a', 'b', 5, 9), stat('a', 'c', 1, 9)];
  const a = JSON.stringify(computeFacts('p1', input));
  const b = JSON.stringify(computeFacts('p1', input));
  assert.equal(a, b, '可计算事实必须可复现，否则无法事后核对');
});

test('计算：结构事实来自工作区形态，不来自数据', () => {
  const facts = computeFacts('p1', [], { languages: ['python', 'typescript/javascript'], hasTests: true, dirs: [] });
  const st = facts.filter((f) => f.source === 'structure');
  assert.ok(st.length >= 2, '有测试目录 + 语言应当各产出一条结构事实');
  assert.ok(st.some((f) => f.claim.includes('测试')));
  assert.ok(st.some((f) => f.claim.includes('python')));
});

// ———————————————— 2. 被使用（先验） ————————————————
test('先验：命中高发区给加成，并给出可展示的理由', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9)]).map((d) => asFact(d));
  const r = worldPrior(facts, { family: 'null-deref', bucket: 'src/service' });
  assert.ok(r.boost > 0, '命中高发区应当有加成');
  assert.ok(r.reasons.length > 0, '加成必须有理由（否则无法解释也无法评估）');
  console.log('  先验理由:', r.reasons[0]);
});

test('先验：位置不匹配时不给加成（不乱推）', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9)]).map((d) => asFact(d));
  const r = worldPrior(facts, { family: 'null-deref', bucket: 'src/view' });
  assert.equal(r.boost, 0, '不在高发区就不该有加成');
  assert.equal(r.reasons.length, 0);
});

test('先验：族不匹配时不给加成', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9)]).map((d) => asFact(d));
  const r = worldPrior(facts, { family: 'missing-key', bucket: 'src/service' });
  assert.equal(r.boost, 0);
});

test('先验：有硬上限，L3 不许主导排序', () => {
  // 造很多条都命中同一位置的事实，加成必须被截断
  const many = Array.from({ length: 10 }, (_, i) =>
    asFact({
      kind: 'concentration',
      scopeType: 'family',
      scopeValue: 'null-deref',
      claim: `某种高发 ${i}`,
      data: { family: 'null-deref', bucket: 'src/service', count: 5, familyTotal: 6, ratio: 0.8 },
      confidence: 0.9,
      source: 'computed',
      falsifier: '若高发区转移则不再成立',
    }),
  );
  const r = worldPrior(many, { family: 'null-deref', bucket: 'src/service' });
  assert.equal(r.boost, MAX_PRIOR_BOOST, `加成必须被截到 ${MAX_PRIOR_BOOST}`);
  assert.equal(r.capped, true, '被截断要能被观测到，便于判断先验是否过强');
});

test('先验：过期的事实不参与', () => {
  const facts = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9)]).map((d) => asFact(d, { status: 'stale' }));
  const r = worldPrior(facts, { family: 'null-deref', bucket: 'src/service' });
  assert.equal(r.boost, 0, 'stale 事实不该再影响推荐');
});

// ———————————————— 3. 可评估（过期） ————————————————
test('过期：支撑跌破门槛判过期，并给出原因', () => {
  const fact = asFact(computeFacts('p1', [stat('null-deref', 'src/service', 5, 9)]).find((f) => f.kind === 'distribution'));
  const r = checkStaleness(fact, [stat('null-deref', 'src/service', 1, 2)]);
  assert.equal(r.stale, true);
  assert.ok(r.reason.includes('支撑不足'), r.reason);
});

test('过期：高发区比例跌破阈值判过期', () => {
  const conc = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9), stat('null-deref', 'src/view', 1, 9)]).find(
    (f) => f.kind === 'concentration',
  );
  const fact = asFact(conc);
  // 现在 service 只占 3/10 = 30%，已不到 50%
  const r = checkStaleness(fact, [stat('null-deref', 'src/service', 3, 12), stat('null-deref', 'src/view', 7, 12)]);
  assert.equal(r.stale, true);
  assert.ok(r.reason.includes('高发区已转移'), r.reason);
});

test('过期：仍然成立时不误判', () => {
  const conc = computeFacts('p1', [stat('null-deref', 'src/service', 5, 9), stat('null-deref', 'src/view', 1, 9)]).find(
    (f) => f.kind === 'concentration',
  );
  const r = checkStaleness(asFact(conc), [stat('null-deref', 'src/service', 8, 12), stat('null-deref', 'src/view', 1, 12)]);
  assert.equal(r.stale, false, `不该误判过期: ${r.reason}`);
});

test('过期：结构事实不在这里判（要读工作区）', () => {
  const fact = asFact({
    kind: 'structure',
    scopeType: 'project',
    scopeValue: 'p1',
    claim: '有测试目录',
    data: {},
    confidence: 0.9,
    source: 'structure',
    falsifier: '若测试目录被删除则不成立',
  });
  assert.equal(checkStaleness(fact, []).stale, false);
});

// ———————————————— 4. LLM 事实的准入门槛 ————————————————
test('LLM 事实：必须有推翻条件与真实支撑 id', () => {
  const ok = validateDistilledFact(
    {
      claim: 'controller 层通常已有框架级非空校验，判空逻辑多写在 service 层',
      falsifier: '若 controller 里出现未判空的直接属性访问，则此前提不成立',
      sourceTraceIds: [1, 2],
      scopeType: 'project',
      scopeValue: 'p1',
    },
    [1, 2, 3],
  );
  assert.equal(ok.ok, true, ok.reasons.join(';'));

  const noFalsifier = validateDistilledFact(
    { claim: 'controller 层通常已有非空校验', falsifier: '', sourceTraceIds: [1], scopeType: 'project', scopeValue: 'p1' },
    [1],
  );
  assert.equal(noFalsifier.ok, false);
  assert.ok(noFalsifier.reasons.some((r) => r.includes('推翻条件')));

  const bogus = validateDistilledFact(
    { claim: 'controller 层通常已有框架级非空校验', falsifier: '若出现未判空访问则不成立', sourceTraceIds: [999], scopeType: 'project', scopeValue: 'p1' },
    [1, 2],
  );
  assert.equal(bogus.ok, false);
  assert.ok(bogus.reasons.some((r) => r.includes('999')));

  const noScope = validateDistilledFact(
    { claim: 'controller 层通常已有框架级非空校验', falsifier: '若出现未判空访问则不成立', sourceTraceIds: [1], scopeType: 'project', scopeValue: '' },
    [1],
  );
  assert.equal(noScope.ok, false);
});

// ———————————————— 5. 项目标识 ————————————————
test('项目标识：稳定、可读、区分不同路径、清理非法字符', () => {
  const a1 = projectIdOf('C:\\work\\shop-service');
  const a2 = projectIdOf('C:/work/shop-service/');
  const b = projectIdOf('C:\\work\\other-service');
  assert.equal(a1, a2, '同一路径不同写法（分隔符/尾斜杠）必须得到同一标识');
  assert.ok(a1.startsWith('shop-service#'), a1);
  assert.notEqual(a1, b);
  const weird = projectIdOf('C:\\a b\\my proj (v2)!');
  assert.ok(/^[\w\u4e00-\u9fa5.#-]+$/.test(weird), `标识应只含安全字符: ${weird}`);
});

// ———————————————— 6. 与存储/检索集成 ————————————————
test('集成：事实落库、重建只替换可计算事实、LLM 事实受保护', () => {
  const { DebugMemStore } = require('../out/core/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-l3-'));
  const store = new DebugMemStore(path.join(dir, 'm.db'));
  const pid = 'proj#abc123';

  const n = store.replaceComputedFacts(
    pid,
    computeFacts(pid, [stat('null-deref', 'src/service', 5, 9)], { languages: ['python'], hasTests: true, dirs: [] }),
  );
  assert.ok(n >= 3);
  const before = store.getFacts(pid);
  assert.ok(before.length >= 3);

  // LLM 事实：以 candidate 入库
  const factId = store.insertDistilledFact(pid, {
    kind: 'concentration',
    scopeType: 'family',
    scopeValue: 'null-deref',
    claim: 'service 层直接使用 repository 返回值是本项目空指针的主要来源',
    data: { note: 'llm' },
    confidence: 0.7,
    source: 'llm',
    falsifier: '若 service 层出现新的判空习惯，或空指针转向 view 层，则此认知不成立',
  });
  assert.ok(factId > 0);

  // 重建不能冲掉 LLM 事实
  const recomputed = computeFacts(pid, [stat('null-deref', 'src/service', 6, 10)]);
  store.replaceComputedFacts(pid, recomputed);
  const after = store.listFacts(pid);
  assert.ok(after.some((f) => f.source === 'llm'), 'LLM 事实被自动重算冲掉了——它必须由人审核');
  const computedNow = store.getFacts(pid).filter((f) => f.source !== 'llm');
  assert.equal(computedNow.length, recomputed.length, '可计算事实应被整体替换为最新一批（旧的不能残留）');

  // 缺推翻条件不许入库
  assert.throws(
    () => store.insertDistilledFact(pid, { kind: 'concentration', scopeType: 'family', scopeValue: 'x', claim: 'c', data: {}, confidence: 0.5, source: 'llm', falsifier: '' }),
    /推翻条件/,
  );

  assert.equal(store.setFactStatus(factId, 'active', '人工确认'), true);
  assert.ok(store.getFacts(pid).some((f) => f.id === factId), 'active 后应进入生效集合');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('集成：记忆按项目隔离（跨项目不互相干扰）', () => {
  const { DebugMemStore } = require('../out/core/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-proj-'));
  const store = new DebugMemStore(path.join(dir, 'm.db'));

  const mk = (sig, pid, pathRel) =>
    store.insertTrace({
      signature: sig,
      errorClass: 'AttributeError',
      errorCode: '',
      errorFamily: 'null-deref',
      projectId: pid,
      language: 'python',
      source: 'terminal',
      messageNorm: "'NoneType' object has no attribute 'name'",
      messageRaw: "AttributeError: 'NoneType' object has no attribute 'name'",
      pathRel,
      line: 1,
      symbolName: 'render',
      codeBefore: '',
      codeAfter: '',
      fixDiff: '+ if u is None: return ""',
      fixFiles: [pathRel],
      verified: 1,
      outcome: 'resolved',
      intervention: { editBursts: 1, timeToGreenMs: 1000, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
      skillId: null,
      sessionId: 's',
      createdAt: new Date().toISOString(),
    });

  mk('sigA', 'project-A#111', 'src/service/user.py');
  mk('sigB', 'project-B#222', 'src/service/user.py');

  const inA = store.searchSimilarByFamily("'NoneType' object has no attribute 'name'", 'null-deref', 'AttributeError', 3, {
    projectId: 'project-A#111',
  });
  assert.equal(inA.length, 1, `A 项目应只看到自己那条，实际 ${inA.length} 条`);
  assert.equal(inA[0].pathRel, 'src/service/user.py');
  // 两条签名不同 → id 不同，确认拿到的确实是 A 那条
  const inB = store.searchSimilarByFamily("'NoneType' object has no attribute 'name'", 'null-deref', 'AttributeError', 3, {
    projectId: 'project-B#222',
  });
  assert.equal(inB.length, 1);
  assert.notEqual(inA[0].id, inB[0].id, '两个项目拿到的必须是各自那条');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('集成：L3 先验只重排、不增减候选（消融对比的基础）', () => {
  const { DebugMemStore } = require('../out/core/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-ablate-'));
  const store = new DebugMemStore(path.join(dir, 'm.db'));
  const pid = 'p#1';

  const mk = (sig, pathRel, fix) =>
    store.insertTrace({
      signature: sig,
      errorClass: 'AttributeError',
      errorCode: '',
      errorFamily: 'null-deref',
      projectId: pid,
      language: 'python',
      source: 'terminal',
      messageNorm: "'NoneType' object has no attribute 'name'",
      messageRaw: "AttributeError: 'NoneType' object has no attribute 'name'",
      pathRel,
      line: 1,
      symbolName: 'render',
      codeBefore: '',
      codeAfter: '',
      fixDiff: fix,
      fixFiles: [pathRel],
      verified: 1,
      outcome: 'resolved',
      intervention: { editBursts: 1, timeToGreenMs: 1, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
      skillId: null,
      sessionId: 's',
      createdAt: new Date().toISOString(),
    });

  mk('s1', 'src/view/page.py', '+ guard view');
  mk('s2', 'src/service/user.py', '+ guard service');

  const q = "'NoneType' object has no attribute 'name'";
  const without = store.searchSimilarByFamily(q, 'null-deref', 'AttributeError', 3, { pathRel: 'src/service/x.py', projectId: pid });
  const withPrior = store.searchSimilarByFamily(q, 'null-deref', 'AttributeError', 3, {
    pathRel: 'src/service/x.py',
    projectId: pid,
    priorBoost: 0.2,
  });

  assert.equal(without.length, withPrior.length, '先验只许重排，不许增减候选');
  assert.deepEqual(
    without.map((x) => x.id).sort(),
    withPrior.map((x) => x.id).sort(),
    '候选集合必须完全相同（消融对比才有意义）',
  );
  // 同路径桶已经排第一，先验加成不会把它弄丢
  assert.equal(withPrior[0].pathRel, 'src/service/user.py');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
