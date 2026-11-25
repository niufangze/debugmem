/**
 * M4 Skill 结晶与生命周期测试。
 *
 * 两条最有价值的用例：
 *   1. **机器不许替人补否定边界**——它决定技能会不会被过度套用，必须由人判断；
 *   2. **人工批准的 active 不会被状态机悄悄降回 draft**——
 *      `deriveStatus` 要求"激活≥3次且可靠≥0.35"，如果照直采信，刚批准的技能会被立刻撤销。
 *      这类"规则各自都对、组合起来互相打架"的 bug 只能靠测试发现。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { splitPolicy, splitSteps, draftFromPolicy, validateSkillDraft, summarizeSkill } = require('../out/core/skill.js');
const { DEFAULT_POLICY } = require('../out/core/reliability.js');

const POLICY = {
  id: 1,
  family: 'null-deref',
  identity: 'AttributeError',
  text:
    '先定位报错末尾指向的那个属性访问，向上游追溯到第一个可能返回 None 的外部来源；然后在该来源处加判空并返回默认值，而不是在报错那一行补 try/except。终止条件：若该变量的值来自本函数内的常量赋值，则停止此策略，改为检查赋值逻辑本身。',
  sourceTraceIds: [1, 2],
};

// ———————————————— 1. 拆解 ————————————————
test('拆解：把「终止条件」从正文里分离出来', () => {
  const r = splitPolicy(POLICY.text);
  assert.ok(!r.body.includes('终止条件'), '正文不该还包含终止条件段落');
  assert.ok(r.body.includes('向上游追溯'));
  assert.ok(r.termination.includes('常量赋值'), r.termination);
});

test('拆解：没有终止条件时如实返回空（不要硬编一个）', () => {
  const r = splitPolicy('先看上游返回值，然后加判空。');
  assert.equal(r.termination, '');
  assert.ok(r.body.length > 0);
});

test('拆解：正文按分句拆成步骤，过短碎片并入相邻步', () => {
  const steps = splitSteps('先看报错位置；再向上游追溯；然后加判空。');
  assert.equal(steps.length, 3, JSON.stringify(steps));
  const merged = splitSteps('先看报错位置；再。然后加判空。');
  assert.ok(merged.length <= 2, `碎片应并入相邻步: ${JSON.stringify(merged)}`);
});

test('拆解：步骤数有上限，超出会合并而不是丢内容', () => {
  const many = Array.from({ length: 9 }, (_, i) => `第${i + 1}步检查某个位置`).join('；') + '。';
  const steps = splitSteps(many);
  assert.ok(steps.length <= 5, `应压到 5 步以内: ${steps.length}`);
  const joined = steps.join('');
  for (let i = 1; i <= 9; i++) assert.ok(joined.includes(`第${i}步`), `第${i}步被丢掉了`);
});

// ———————————————— 2. 草稿生成 ————————————————
test('草稿：激活条件取自根因族，范围从证据推导', () => {
  const draft = draftFromPolicy(POLICY, [
    { id: 1, pathRel: 'src/service/user.py' },
    { id: 2, pathRel: 'src/service/order.py' },
  ]);
  assert.equal(draft.activation.errorClass, 'null-deref');
  assert.deepEqual(draft.activation.pathGlobs, ['src/service/**'], '证据都在同一桶 → 限定在该桶');
  assert.equal(draft.steps.length >= 2, true);
  assert.ok(draft.termination.includes('常量赋值'));
  assert.ok(draft.name.length <= 40, draft.name);
  console.log('  草稿名称:', draft.name, '｜', summarizeSkill(draft));
});

test('草稿：证据跨多个桶时不限定范围（说明是通用规律）', () => {
  const draft = draftFromPolicy(POLICY, [
    { id: 1, pathRel: 'src/service/user.py' },
    { id: 2, pathRel: 'src/view/page.py' },
  ]);
  assert.deepEqual(draft.activation.pathGlobs, [], '跨桶 → 不限定，否则会误伤另一个模块');
});

test('草稿：机器**不许**替人填否定边界', () => {
  const draft = draftFromPolicy(POLICY, [{ id: 1, pathRel: 'src/service/user.py' }]);
  assert.equal(draft.notApplicable, '', '否定边界必须由人填写，机器留空是刻意的');
});

test('草稿：unknown 族不结晶成技能', () => {
  const draft = draftFromPolicy({ ...POLICY, family: 'unknown' }, [{ id: 1, pathRel: 'a.py' }]);
  const v = validateSkillDraft(draft);
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => r.includes('unknown')));
});

// ———————————————— 3. 校验 ————————————————
test('校验：缺终止条件不许收', () => {
  const draft = draftFromPolicy({ ...POLICY, text: '先看上游返回值，然后加判空。' }, [{ id: 1, pathRel: 'a.py' }]);
  const v = validateSkillDraft(draft);
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => r.includes('终止条件')));
});

test('校验：绝对路径与 .. 都不许出现在范围里', () => {
  const base = draftFromPolicy(POLICY, [{ id: 1, pathRel: 'src/service/a.py' }]);
  const abs = { ...base, activation: { ...base.activation, pathGlobs: ['C:\\work\\src\\**'] } };
  assert.equal(validateSkillDraft(abs).ok, false);
  const dotdot = { ...base, activation: { ...base.activation, pathGlobs: ['../other/**'] } };
  assert.equal(validateSkillDraft(dotdot).ok, false);
});

test('校验：转 active 必须有否定边界（草稿可以没有）', () => {
  const draft = draftFromPolicy(POLICY, [{ id: 1, pathRel: 'src/service/a.py' }]);
  assert.equal(validateSkillDraft(draft).ok, true, '存草稿阶段应放行');
  const needNa = validateSkillDraft(draft, { requireNotApplicable: true });
  assert.equal(needNa.ok, false);
  assert.ok(needNa.reasons.some((r) => r.includes('否定边界')));

  const filled = { ...draft, notApplicable: '若该值来自常量或字面量赋值，本技能不适用' };
  assert.equal(validateSkillDraft(filled, { requireNotApplicable: true }).ok, true);
});

// ———————————————— 4. 生命周期（退役实证） ————————————————
const mkStore = () => {
  const { DebugMemStore } = require('../out/core/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-skill-'));
  return { store: new DebugMemStore(path.join(dir, 'm.db')), dir };
};

const insertSampleSkill = (store) => {
  const draft = draftFromPolicy(POLICY, [{ id: 1, pathRel: 'src/service/a.py' }]);
  draft.notApplicable = '若该值来自常量或字面量赋值，本技能不适用';
  const v = validateSkillDraft(draft, { requireNotApplicable: true });
  assert.equal(v.ok, true, v.reasons.join(';'));
  return store.insertSkill({
    policyId: POLICY.id,
    name: draft.name,
    activation: draft.activation,
    steps: draft.steps,
    termination: draft.termination,
    notApplicable: draft.notApplicable,
  });
};

test('生命周期：草稿不动，批准后才 active', () => {
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  let s = store.getSkill(id);
  assert.equal(s.status, 'draft');
  assert.equal(s.activations, 0);

  assert.equal(store.setSkillStatus(id, 'active'), true);
  s = store.getSkill(id);
  assert.equal(s.status, 'active');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('生命周期：人工批准的 active 不会因为"样本少"被降回 draft', () => {
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  store.setSkillStatus(id, 'active');

  // 只成功 1 次：deriveStatus 会认为 activations<3 → draft。
  // 但批准是人做的事，不该被统计规则悄悄撤销。
  const r = store.recordSkillOutcome(id, true);
  assert.equal(r.status, 'active', '刚批准的技能被状态机降回草稿了——批准被无声撤销');
  assert.equal(r.successes, 1);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('生命周期（DoD）：连续失败 → degraded → retired，且不超过 5 次', () => {
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  store.setSkillStatus(id, 'active');

  // 先攒点成功，让可靠性不至于一开始就很低
  for (let i = 0; i < 3; i++) store.recordSkillOutcome(id, true);

  const transitions = [];
  let degradedAt = -1;
  let retiredAt = -1;
  for (let i = 1; i <= 6; i++) {
    const r = store.recordSkillOutcome(id, false);
    transitions.push(`第${i}次失败 → ${r.status}（可靠 ${(r.reliability * 100).toFixed(0)}%）`);
    if (r.status === 'degraded' && degradedAt < 0) degradedAt = i;
    if (r.status === 'retired' && retiredAt < 0) retiredAt = i;
  }
  for (const t of transitions) console.log('   ' + t);

  assert.ok(degradedAt > 0, '连续失败应当触发降级');
  assert.ok(degradedAt <= DEFAULT_POLICY.consecutiveFailuresToDegrade, `降级太晚: 第 ${degradedAt} 次`);
  assert.ok(retiredAt > 0, '降级后继续失败应当归档');
  assert.ok(retiredAt <= 5, `归档超过 5 次（第 ${retiredAt} 次），计划书 DoD 要求 ≤5`);

  const s = store.getSkill(id);
  assert.equal(s.status, 'retired');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('生命周期：一次成功会重置连续失败计数（不会因历史失败误退役）', () => {
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  store.setSkillStatus(id, 'active');
  store.recordSkillOutcome(id, false);
  store.recordSkillOutcome(id, false);
  const r1 = store.recordSkillOutcome(id, true);
  assert.notEqual(r1.status, 'retired', '刚成功过一次就退役，说明连续失败计数没被重置');
  // 2 败 1 成时可靠性仍然低（带先验的下界），此时降到 degraded 是可接受的；
  // 关键是不能"退役"，也不能因为再失败一次就退役。
  const r2 = store.recordSkillOutcome(id, false);
  assert.notEqual(r2.status, 'retired', '一次失败就退役，说明连续失败计数没被重置');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('生命周期：回填驱动的激活裁决会过滤掉已降级/已归档的技能', () => {
  const { decide } = require('../out/core/match.js');
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  store.setSkillStatus(id, 'active');
  for (let i = 0; i < 3; i++) store.recordSkillOutcome(id, true);

  const q = { errorClass: 'null-deref', errorCode: '', pathRel: 'src/service/x.py', messageNorm: '' };
  const before = decide(store.getAllSkills(), q);
  assert.ok(before.skill, '正常技能应当能激活');
  console.log('  激活等级:', before.level, '｜置信', before.confidence.toFixed(2));

  for (let i = 0; i < 5; i++) store.recordSkillOutcome(id, false);
  const afterSkill = store.getSkill(id);
  assert.equal(afterSkill.status, 'retired');
  const after = decide(store.getAllSkills(), q);
  assert.equal(after.skill, null, '已归档的技能不该再被激活');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：insertSkill 拒绝没有步骤的技能', () => {
  const { store, dir } = mkStore();
  assert.throws(() => store.insertSkill({ policyId: null, name: 'x', activation: {}, steps: [], termination: 't', notApplicable: 'n' }), /步骤/);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('存储：getSkillsByFamily 能按激活条件里的族筛出技能', () => {
  const { store, dir } = mkStore();
  const id = insertSampleSkill(store);
  const hit = store.getSkillsByFamily('null-deref');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].id, id);
  assert.equal(store.getSkillsByFamily('missing-key').length, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
