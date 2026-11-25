/**
 * 效果报告测试。
 *
 * 这份报告的全部价值在"敢说没有用"，所以测试的重点不是"算得对"，
 * 而是**在样本不足时绝不下结论**：
 *   1. 空库/冷启动 → 四道门全不过，结论必须明确写"证据不足"；
 *   2. 召回率要按时间独立推算，不能照抄 had_candidate（真实库踩过这个坑）；
 *   3. 对照组没攒够 → lift 必须是 null，不能拿两三个样本算百分比；
 *   4. 复发窗口是硬的：7 天内算，8 天不算。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildEffectReport, MIN_PER_ARM, MIN_FEEDBACK, RECURRENCE_WINDOW_MS } = require('../out/core/report.js');
const { renderEffectReport } = require('../out/core/reportFormat.js');

const T0 = Date.parse('2026-01-01T00:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

let nextId = 1;
const onset = (over = {}) => ({
  id: nextId++,
  signature: 'sig',
  errorFamily: 'null-deref',
  errorClass: 'AttributeError',
  source: 'terminal',
  hadCandidate: 0,
  withheld: 0,
  traceId: null,
  createdAt: at(0),
  ...over,
});
const trace = (over = {}) => ({
  id: nextId++,
  signature: 'sig',
  errorFamily: 'null-deref',
  createdAt: at(0),
  ...over,
});
const exposure = (over = {}) => ({
  id: nextId++,
  signature: 'sig',
  kind: 'history',
  accepted: 1,
  helpful: null,
  withheld: 0,
  createdAt: at(0),
  ...over,
});
const input = (over = {}) => ({
  projectId: 'p-test',
  onsets: [],
  traces: [],
  exposures: [],
  policies: [],
  skills: [],
  facts: [],
  now: at(0),
  ...over,
});

// ———————————————— 1. 空库 ————————————————
test('空库：四道门全不过，结论必须写"证据不足"而不是"暂无数据"含糊过去', () => {
  const r = buildEffectReport(input());
  assert.equal(r.gates.length, 4);
  assert.ok(r.gates.every((g) => g.verdict === 'insufficient'));
  assert.match(r.verdict, /还没有报错记录/);
  assert.equal(r.lift, null);
});

test('空库渲染：不出现任何百分比结论，且四道门都标成未过', () => {
  const md = renderEffectReport(buildEffectReport(input()));
  assert.match(md, /证据阶梯/);
  assert.match(md, /⬜ E1/);
  assert.match(md, /还不能比/);
});

// ———————————————— 2. 召回要独立推算 ————————————————
test('召回：命中记录为 0 时 E1 不过——"有机会"不等于"找出来了"', () => {
  const r = buildEffectReport(
    input({
      traces: [trace({ id: 1, signature: 'A', createdAt: at(0) })],
      onsets: [onset({ signature: 'A', createdAt: at(60), hadCandidate: 0 })],
    }),
  );
  assert.equal(r.gates.find((g) => g.id === 'E1').verdict, 'insufficient');
  assert.equal(r.funnel.opportunities, 1, '客观机会应被单独算出来');
  assert.equal(r.funnel.recalled, 0);
  assert.match(r.verdict, /机会.*一次都没记下命中/);
});

test('召回：命中有记录时 E1 通过', () => {
  const r = buildEffectReport(
    input({
      traces: [trace({ id: 1, signature: 'A', createdAt: at(0) })],
      onsets: [onset({ signature: 'A', createdAt: at(60), hadCandidate: 1 })],
    }),
  );
  assert.equal(r.gates.find((g) => g.id === 'E1').verdict, 'pass');
  assert.equal(r.funnel.recalled, 1);
});

test('召回对账：记录值恒为 0 但推算有 2 次 → 报数据健康问题（真实库就是这样）', () => {
  const r = buildEffectReport(
    input({
      traces: [trace({ id: 1, signature: 'A', createdAt: at(0) })],
      onsets: [
        onset({ signature: 'A', createdAt: at(10), hadCandidate: 0 }),
        onset({ signature: 'A', createdAt: at(20), hadCandidate: 0 }),
      ],
    }),
  );
  const h = r.health.find((x) => x.code === 'recall-flag-mismatch');
  assert.ok(h, '应报出 had_candidate 与可推算值不一致');
  assert.match(h.message, /2 次/);
});

test('召回对账：记录值与推算一致时不报问题', () => {
  const r = buildEffectReport(
    input({
      traces: [trace({ id: 1, signature: 'A', createdAt: at(0) })],
      onsets: [onset({ signature: 'A', createdAt: at(10), hadCandidate: 1 })],
    }),
  );
  assert.equal(r.health.find((x) => x.code === 'recall-flag-mismatch'), undefined);
});

test('召回：先有报错后有经验，第一次不算可召回', () => {
  const r = buildEffectReport(
    input({
      traces: [trace({ id: 1, signature: 'A', createdAt: at(60) })],
      onsets: [onset({ signature: 'A', createdAt: at(0) })],
    }),
  );
  assert.equal(r.families[0].recallable, 0);
});

// ———————————————— 3. 三臂划分 ————————————————
test('分组：有候选未扣下=提示组；有候选被扣下=对照组；无候选=冷启动', () => {
  const r = buildEffectReport(
    input({
      onsets: [
        onset({ signature: 'A', createdAt: at(1), hadCandidate: 1, withheld: 0 }),
        onset({ signature: 'B', createdAt: at(2), hadCandidate: 1, withheld: 1 }),
        onset({ signature: 'C', createdAt: at(3), hadCandidate: 0 }),
      ],
    }),
  );
  assert.equal(r.arms.intervention.n, 1);
  assert.equal(r.arms.control.n, 1);
  assert.equal(r.arms.cold.n, 1);
});

test('闸门：两臂都不足 30 条 → lift 必须是 null（不拿小样本算结论）', () => {
  const onsets = [];
  for (let i = 0; i < MIN_PER_ARM - 1; i++) {
    onsets.push(onset({ signature: 'I' + i, createdAt: at(i * 10), hadCandidate: 1, withheld: 0 }));
    onsets.push(onset({ signature: 'C' + i, createdAt: at(i * 10 + 1), hadCandidate: 1, withheld: 1 }));
  }
  const r = buildEffectReport(input({ onsets }));
  assert.equal(r.lift, null);
  assert.equal(r.gates.find((g) => g.id === 'E4').verdict, 'insufficient');
});

test('闸门：两臂各 30 条且差异明显 → lift 可算，E4 通过，结论是正向因果', () => {
  const onsets = [];
  const traces = [];
  for (let i = 0; i < MIN_PER_ARM; i++) {
    // 提示组：30 次全部修好
    const t = trace({ id: 1000 + i, signature: 'I' + i, createdAt: at(i * 10 + 5) });
    traces.push(t);
    onsets.push(
      onset({ signature: 'I' + i, createdAt: at(i * 10), hadCandidate: 1, withheld: 0, traceId: t.id }),
    );
    // 对照组：30 次一次都没修好
    onsets.push(onset({ signature: 'C' + i, createdAt: at(i * 10 + 1), hadCandidate: 1, withheld: 1 }));
  }
  const r = buildEffectReport(input({ onsets, traces }));
  assert.equal(r.lift, 1);
  assert.equal(r.gates.find((g) => g.id === 'E4').verdict, 'pass');
  assert.match(r.verdict, /正向因果证据/);
});

test('闸门：对照组确实更差时结论不得说"有效"（反向信号要写反向）', () => {
  const onsets = [];
  for (let i = 0; i < MIN_PER_ARM; i++) {
    onsets.push(onset({ signature: 'I' + i, createdAt: at(i * 10), hadCandidate: 1, withheld: 0 }));
    onsets.push(onset({ signature: 'C' + i, createdAt: at(i * 10 + 1), hadCandidate: 1, withheld: 1 }));
  }
  const r = buildEffectReport(input({ onsets }));
  assert.equal(r.lift, 0);
  assert.match(r.verdict, /没有证据说明它帮上了忙|没有可辨差异/);
});

// ———————————————— 4. 修复耗时与复发 ————————————————
test('修复耗时：onset 到 trace 的中位数（分钟）', () => {
  const traces = [
    trace({ id: 11, signature: 'A', createdAt: at(30) }),
    trace({ id: 12, signature: 'B', createdAt: at(90) }),
    trace({ id: 13, signature: 'C', createdAt: at(120) }),
  ];
  const onsets = [
    onset({ signature: 'A', createdAt: at(0), hadCandidate: 1, traceId: 11 }),
    onset({ signature: 'B', createdAt: at(0), hadCandidate: 1, traceId: 12 }),
    onset({ signature: 'C', createdAt: at(0), hadCandidate: 1, traceId: 13 }),
  ];
  const r = buildEffectReport(input({ onsets, traces }));
  assert.equal(r.arms.intervention.medianFixMinutes, 90);
});

test('复发：修复后 7 天内同签名再来 → 记复发', () => {
  const t1 = trace({ id: 21, signature: 'A', createdAt: at(10) });
  const onsets = [
    onset({ signature: 'A', createdAt: at(0), hadCandidate: 1, traceId: 21 }),
    onset({ signature: 'A', createdAt: at(10 + 3 * 24 * 60), hadCandidate: 1 }),
  ];
  const r = buildEffectReport(input({ onsets, traces: [t1] }));
  assert.equal(r.arms.intervention.recurred, 1);
});

test('复发：第 8 天才再来不算复发（窗口是硬的）', () => {
  const t1 = trace({ id: 31, signature: 'A', createdAt: at(10) });
  const onsets = [
    onset({ signature: 'A', createdAt: at(0), hadCandidate: 1, traceId: 31 }),
    onset({ signature: 'A', createdAt: at(10 + 8 * 24 * 60), hadCandidate: 1 }),
  ];
  const r = buildEffectReport(input({ onsets, traces: [t1] }));
  assert.equal(r.arms.intervention.recurred, 0);
});

test('复发窗口常量与实现一致（防止有人改了一处忘了另一处）', () => {
  assert.equal(RECURRENCE_WINDOW_MS, 7 * 24 * 3600 * 1000);
});

// ———————————————— 5. 区间、精确率、渲染 ————————————————
test('区间：3/3 的转化率点估计是 1，但 Wilson 下界必须明显更低', () => {
  const traces = [0, 1, 2].map((i) => trace({ id: 400 + i, signature: 'S' + i, createdAt: at(i + 1) }));
  const onsets = [0, 1, 2].map((i) =>
    onset({ signature: 'S' + i, createdAt: at(i), hadCandidate: 1, traceId: 400 + i }),
  );
  const r = buildEffectReport(input({ onsets, traces }));
  assert.equal(r.arms.intervention.resolutionRate, 1);
  assert.ok(r.arms.intervention.resolutionLower < 0.7, `下界应明显低于 1，实际 ${r.arms.intervention.resolutionLower}`);
});

test('精确率：已评价条数不够时 E3 不过，够 ' + MIN_FEEDBACK + ' 条才过', () => {
  const few = buildEffectReport(
    input({
      onsets: [onset({ createdAt: at(0), hadCandidate: 1 })],
      exposures: Array.from({ length: MIN_FEEDBACK - 1 }, (_, i) => exposure({ helpful: 1, createdAt: at(i) })),
    }),
  );
  assert.equal(few.gates.find((g) => g.id === 'E3').verdict, 'insufficient');

  const enough = buildEffectReport(
    input({
      onsets: [onset({ createdAt: at(0), hadCandidate: 1 })],
      exposures: Array.from({ length: MIN_FEEDBACK }, (_, i) => exposure({ helpful: 1, createdAt: at(i) })),
    }),
  );
  assert.equal(enough.gates.find((g) => g.id === 'E3').verdict, 'pass');
});

test('漏斗：被扣下的曝光不算"采纳"（否则对照组会污染干预组的分母）', () => {
  const r = buildEffectReport(
    input({
      onsets: [onset({ createdAt: at(0), hadCandidate: 1 })],
      exposures: [exposure({ accepted: 1, withheld: 1 }), exposure({ accepted: 1, withheld: 0 })],
    }),
  );
  assert.equal(r.funnel.accepted, 1);
});

test('渲染：干预/对照两臂名称与闸门状态都出现在 Markdown 里', () => {
  const r = buildEffectReport(
    input({ onsets: [onset({ createdAt: at(0), hadCandidate: 1, withheld: 0 })] }),
  );
  const md = renderEffectReport(r);
  assert.match(md, /提示组/);
  assert.match(md, /对照组/);
  assert.match(md, /冷启动/);
  assert.match(md, /每臂 30 条/);
});

test('健康：时间戳在未来 → 明确报出来（时区写错会让排序全错）', () => {
  const future = new Date(Date.now() + 3 * 86400000).toISOString();
  const r = buildEffectReport(input({ onsets: [onset({ createdAt: future, hadCandidate: 1 })] }));
  assert.ok(r.health.find((h) => h.code === 'future-dates'));
});
