/**
 * 归纳器管道测试（M3）。
 *
 * 这里测的是**管道**，不是"归纳质量"：
 *   prompt 构造 / JSON 容错解析 / 溯源校验 / 废话拦截 / 重复检测 / 人工审核闸门。
 * 归纳质量只能用真实数据 + 真实模型 + 人工判断来评（脚本和文档里都写明了）。
 *
 * 最有价值的两组用例：
 *   - 「正确的废话」必须被拦住（这是项目最大的失败模式）
 *   - 「编造的溯源 id」必须被拦住（否则"来自实证"变成空话，而人很难逐条核对）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const {
  MIN_TRACES,
  MAX_TRACES_PER_BATCH,
  buildInductionPrompt,
  extractPolicies,
  checkRubric,
  validateDrafts,
  jaccard,
  batchSamples,
  compareWithBaseline,
  DUP_THRESHOLD,
} = require('../out/core/induce.js');

const FIXTURES = path.join(__dirname, 'fixtures');
const baselines = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'baseline-policies.json'), 'utf8')).baselines;

const sample = (id, over = {}) => ({
  id,
  identity: 'AttributeError',
  family: 'null-deref',
  errorText: "'NoneType' object has no attribute 'name'",
  symbolName: 'render',
  pathRel: `src/m${id}.py`,
  fixDiff: '+ if u is None:',
  ...over,
});

// ————————————————— Prompt —————————————————
test('prompt：包含样本 id、报错原文、修复内容，并写明反空话约束', () => {
  const { system, user } = buildInductionPrompt({
    family: 'null-deref',
    identity: 'AttributeError',
    samples: [sample(11), sample(12), sample(13)],
  });
  for (const id of [11, 12, 13]) assert.ok(user.includes(`#${id}`), `prompt 里应出现 trace #${id}`);
  assert.ok(user.includes("'NoneType' object has no attribute"), '应带上报错原文');
  assert.ok(user.includes('if u is None'), '应带上当时的修复 diff');
  assert.ok(system.includes('仔细检查代码'), 'system 里必须显式举例禁止空话');
  assert.ok(system.includes('sourceTraceIds'), '必须要求溯源字段');
  assert.ok(system.includes('终止条件'), '必须要求终止条件');
  assert.ok(system.includes('{"policies": []}'), '必须给"宁可空手而归"的出口');
});

test('prompt：少于门槛时函数本身不阻止（判门槛是调用方的责任）', () => {
  // 刻意让 buildInductionPrompt 保持纯粹的"组装"职责；
  // "够不够 3 条"由调用方判断，这样规则只有一处。
  const { user } = buildInductionPrompt({ family: 'x', identity: 'y', samples: [sample(1)] });
  assert.ok(user.includes('#1'));
  assert.equal(MIN_TRACES, 3);
});

// ————————————————— 解析容错 —————————————————
test('解析：纯 JSON / 围栏 / 前后有解释文字 / 单个对象 / snake_case，都要能吃下', () => {
  const cases = [
    ['纯 JSON', '{"policies":[{"policyText":"先查上游，再加判空。终止：常量则停。","sourceTraceIds":[1,2]}]}'],
    ['围栏', '```json\n{"policies":[{"policyText":"先查上游，再加判空。终止：常量则停。","sourceTraceIds":[1,2]}]}\n```'],
    ['带解释文字', '好的，结果如下：\n{"policies":[{"policyText":"先查上游，再加判空。终止：常量则停。","sourceTraceIds":[1,2]}]}\n以上。'],
    ['单个对象', '{"policyText":"先查上游，再加判空。终止：常量则停。","sourceTraceIds":[1,2]}'],
    ['snake_case', '{"policies":[{"policy_text":"先查上游，再加判空。终止：常量则停。","source_trace_ids":[1,2]}]}'],
    ['裸数组', '[{"policyText":"先查上游，再加判空。终止：常量则停。","sourceTraceIds":[1,2]}]'],
  ];
  for (const [name, raw] of cases) {
    const r = extractPolicies(raw);
    assert.equal(r.drafts.length, 1, `${name} 应解析出 1 条，实际 ${r.drafts.length}（errors=${r.errors.join(';')}）`);
    assert.deepEqual(r.drafts[0].sourceTraceIds, [1, 2], `${name} 的 id 应被正确取出`);
  }
});

test('解析：拿不出 JSON 时不抛异常，只返回 errors', () => {
  for (const raw of ['', '   ', '抱歉我无法完成', '{"policies": "not-an-array"}']) {
    const r = extractPolicies(raw);
    assert.deepEqual(r.drafts, []);
    assert.ok(r.errors.length > 0, '必须给出原因');
  }
});

test('解析：缺字段的策略被丢弃并记录原因', () => {
  const r = extractPolicies('{"policies":[{"policyText":""},{"sourceTraceIds":[1]}]}');
  assert.deepEqual(r.drafts, []);
  assert.ok(r.errors.some((e) => e.includes('缺少')), `errors: ${r.errors.join(';')}`);
});

// ————————————————— 四道 rubric —————————————————
test('rubric：手写基准必须全部通过（否则是 rubric 错了，不是基准错了）', () => {
  for (const b of baselines) {
    const r = checkRubric(b.policyText);
    if (!r.passed) console.log(`  ✘ ${b.family}: ${r.reasons.join(' / ')}`);
    assert.ok(r.passed, `手写基准 ${b.family} 未通过自身 rubric —— 说明判据过严或写错`);
  }
  console.log(`  ${baselines.length} 条手写基准全部通过`);
});

test('rubric：各种「正确的废话」必须被拦住', () => {
  const platitudes = [
    '仔细检查代码里的空值判断，注意边界条件，确保逻辑正确。',
    '要认真检查相关代码，避免错误。',
    '多加注意边界情况，小心谨慎。',
    '关注代码质量，遵循最佳实践。',
  ];
  for (const p of platitudes) {
    const r = checkRubric(p);
    assert.equal(r.checks.executable, false, `应判为不可执行: ${p}`);
    assert.ok(r.reasons.some((x) => x.includes('空话') || x.includes('可执行')), `要给出理由: ${p}`);
  }
});

test('rubric：空话里夹着真实动作词也要拦住（剥套话后再判断）', () => {
  // 这条是真实踩过的坑：早期版本因为字符串里含"检查"就判为可执行，
  // 只是碰巧被"没有终止条件"拦下，换个写法就漏了。
  const mixed = '请仔细检查代码并注意边界条件，确保逻辑正确。';
  const r = checkRubric(mixed);
  assert.equal(r.checks.executable, false, '剥掉「仔细检查/注意/确保」后没有真动作，应判不可执行');
});

test('rubric：没有终止条件必须拒绝（可证伪性）', () => {
  const r = checkRubric('先向上游追溯第一个外部返回值，然后在使用前加判空。');
  assert.equal(r.checks.executable, true, '这条本身是可执行的');
  assert.equal(r.checks.falsifiable, false, '但没有终止条件');
  assert.ok(r.reasons.some((x) => x.includes('终止条件')));
});

test('rubric：含具体行号属于一次性事实，不可迁移', () => {
  for (const text of ['检查第 42 行的返回值，然后加判空。终止：常量则停。', 'look at line 42 then guard it. 终止：常量则停。']) {
    const r = checkRubric(text);
    assert.equal(r.checks.transferable, false, `应判不可迁移: ${text}`);
  }
});

test('rubric：过短/过长都不算可执行策略', () => {
  assert.equal(checkRubric('加判空。终止：否则停。').checks.executable, false);
  const tooLong = '先检查上游' + '然后加判空'.repeat(60) + '。终止：常量则停。';
  assert.equal(checkRubric(tooLong).checks.executable, false);
});

test('rubric：笼统但合格的策略给提示而不是拒绝', () => {
  const r = checkRubric('先确认报错对象为 None，再加判空。终止条件：若对象不可能为 None 则停止。');
  assert.equal(r.passed, true, '它写得笼统但结构完整，不该被自动拒绝');
  assert.ok(r.notes.some((n) => n.includes('笼统')), '应给出"可能过于笼统"的提示');
});

// ————————————————— 校验与去重 —————————————————
test('校验：编造的溯源 id 必须被拦（这是最危险的失败模式）', () => {
  const { accepted, rejected } = validateDrafts(
    [{ policyText: '先向上游追溯返回值，然后加判空。终止：常量则停。', sourceTraceIds: [1, 9999] }],
    [1, 2, 3],
  );
  assert.equal(accepted.length, 0);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reasons.some((r) => r.includes('9999')), `理由要指名具体 id: ${rejected[0].reasons.join(';')}`);
});

test('校验：没有溯源的策略不许入库', () => {
  const { rejected } = validateDrafts([{ policyText: '先向上游追溯返回值，然后加判空。终止：常量则停。', sourceTraceIds: [] }], [1, 2]);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reasons.some((r) => r.includes('sourceTraceIds')));
});

test('校验：合格的候选被接受', () => {
  const { accepted } = validateDrafts(
    [{ policyText: '先向上游追溯第一个可能返回空值的外部调用，然后在该调用处加判空。终止条件：常量赋值则停止。', sourceTraceIds: [1, 2] }],
    [1, 2, 3],
  );
  assert.equal(accepted.length, 1);
});

test('去重：与已有策略重复时应合并而不是新增', () => {
  const existing = baselines.find((b) => b.family === 'null-deref').policyText;
  const { rejected } = validateDrafts([{ policyText: existing, sourceTraceIds: [1, 2] }], [1, 2], [existing]);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reasons.some((r) => r.includes('重复')), rejected[0].reasons.join(';'));
});

test('去重：同一批里两条互相重复时，只留一条', () => {
  const text = '先向上游追溯第一个可能返回空值的外部调用，然后在该调用处加判空。终止条件：常量赋值则停止。';
  const { accepted, rejected } = validateDrafts(
    [
      { policyText: text, sourceTraceIds: [1] },
      { policyText: text, sourceTraceIds: [2] },
    ],
    [1, 2],
  );
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reasons.some((r) => r.includes('重复')));
});

test('相似度：相同为 1，不同接近 0，且对称', () => {
  const a = '先向上游追溯返回值，然后加判空';
  const b = "先追溯上游的外部返回值，再加空值判断";
  assert.equal(jaccard(a, a), 1);
  assert.ok(jaccard(a, b) < DUP_THRESHOLD, '这两条不同，不该被判重复');
  assert.equal(jaccard(a, b), jaccard(b, a), '必须对称');
});

// ————————————————— 批量与对比 —————————————————
test('分批：超过单批上限时切分，且不丢样本', () => {
  const many = Array.from({ length: MAX_TRACES_PER_BATCH * 2 + 3 }, (_, i) => sample(i + 1));
  const batches = batchSamples(many);
  assert.equal(batches.length, 3);
  assert.equal(batches.flat().length, many.length);
  assert.ok(batches.every((b) => b.length <= MAX_TRACES_PER_BATCH));
});

test('对比：与手写基准并排给出结构判定', () => {
  const base = baselines.find((b) => b.family === 'null-deref').policyText;
  const same = compareWithBaseline(base, base);
  assert.equal(same.llmVerdict, '两者通过项相同（需人工判断语义质量）');
  const weak = compareWithBaseline('仔细检查代码，注意边界条件。', base);
  assert.equal(weak.llmVerdict, 'LLM 不如手写基准', `实际: ${weak.llmVerdict}`);
});

// ————————————————— 存储闸门 —————————————————
test('存储：insertPolicy 拒绝空溯源，接受有效策略', () => {
  const { DebugMemStore } = require('../out/core/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-induce-'));
  const store = new DebugMemStore(path.join(dir, 'm.db'));

  assert.throws(
    () => store.insertPolicy({ errorClass: 'AttributeError', errorFamily: 'null-deref', policyText: 'x', sourceTraceIds: [] }),
    /sourceTraceIds/,
    '空溯源必须抛错，不能静默入库',
  );

  const id = store.insertPolicy({
    errorClass: 'AttributeError',
    errorFamily: 'null-deref',
    policyText: '先向上游追溯第一个外部返回值，然后加判空。终止条件：常量赋值则停止。',
    sourceTraceIds: [1, 2],
    reviewNote: '测试',
  });
  assert.ok(id > 0);

  const list = store.listPolicies('null-deref');
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'candidate', '入库后必须是 candidate，等人工审核');
  assert.deepEqual(list[0].sourceTraceIds, [1, 2]);

  assert.equal(store.activatePolicy(id, '看着没问题'), true);
  assert.equal(store.listPolicies('null-deref')[0].status, 'active', '人工审核后才允许 active');

  // 重复检测读的是"已有策略文本"
  const texts = store.getPolicyTexts('null-deref');
  assert.equal(texts.length, 1);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
