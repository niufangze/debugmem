/**
 * 采纳回填（曝光/反馈）测试。
 *
 * 这一层的设计要点是**在哪里写库**：
 *   - 渲染路径（provideCodeActions）绝不能写库：它被反复调用，且"渲染过"≠"用户看到了"。
 *   - 因此分母用 onsets.had_candidate（采集时就记好了），分子用 exposures（只在用户动作时写）。
 * 本测试覆盖：曝光写入、回填、无人评价时的正确处理、漏斗统计的一致性、对照组分离。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { DebugMemStore } = require('../out/core/store.js');

const tmpStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-exp-'));
  return { store: new DebugMemStore(path.join(dir, 'm.db')), dir };
};

test('曝光：点开历史会写一条 exposures，accepted=1', () => {
  const { store, dir } = tmpStore();
  const id = store.insertExposure({ signature: 'sig-1', kind: 'history', refId: 7, accepted: true, surface: 'codeaction' });
  assert.ok(id > 0);

  const e = store.getExposure(id);
  assert.equal(e.kind, 'history');
  assert.equal(e.refId, 7);
  assert.equal(e.accepted, 1);
  assert.equal(e.helpful, null, '刚点开时还没有评价，必须是 NULL 而不是 0——否则会被算成"没用"');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('回填：标记有用/没用，且 latestExposure 指向最近一条', () => {
  const { store, dir } = tmpStore();
  const a = store.insertExposure({ kind: 'history', refId: 1, accepted: true });
  const b = store.insertExposure({ kind: 'skill', refId: 2, accepted: true });
  assert.notEqual(a, b);

  const latest = store.latestExposure();
  assert.equal(latest.id, b, 'latest 应指向最后写入的那条');

  assert.equal(store.markExposureHelpful(b, true), true);
  assert.equal(store.getExposure(b).helpful, 1);
  assert.equal(store.getExposure(a).helpful, null, '没评价的那条必须保持 NULL');

  // 标记不存在的记录要返回 false，而不是静默成功
  assert.equal(store.markExposureHelpful(99999, true), false);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('漏斗统计：分母来自 onsets，分子来自 exposures，两者独立计数', () => {
  const { store, dir } = tmpStore();

  // 5 次报错发生：3 次有候选（其中 1 次被对照组扣下）、2 次没候选
  store.insertOnset({ errorClass: 'AttributeError', errorFamily: 'null-deref', source: 'diagnostic', hadCandidate: true });
  store.insertOnset({ errorClass: 'AttributeError', errorFamily: 'null-deref', source: 'diagnostic', hadCandidate: true });
  store.insertOnset({ errorClass: 'AttributeError', errorFamily: 'null-deref', source: 'diagnostic', hadCandidate: true, withheld: true });
  store.insertOnset({ errorClass: 'KeyError', errorFamily: 'missing-key', source: 'terminal' });
  store.insertOnset({ errorClass: 'KeyError', errorFamily: 'missing-key', source: 'terminal' });

  // 2 次被点开：1 次评价有用，1 次评价没用
  const e1 = store.insertExposure({ kind: 'history', refId: 1, accepted: true });
  const e2 = store.insertExposure({ kind: 'history', refId: 2, accepted: true });
  store.markExposureHelpful(e1, true);
  store.markExposureHelpful(e2, false);

  const s = store.funnelStats();
  console.log('  funnel:', JSON.stringify(s));
  assert.equal(s.onsets, 5);
  assert.equal(s.onsetsWithCandidate, 3, '有候选的分母应是 3');
  assert.equal(s.onsetsWithheld, 1, '被对照组扣下的应是 1');
  assert.equal(s.exposures, 2);
  assert.equal(s.accepted, 2);
  assert.equal(s.helpful, 1);
  assert.equal(s.notHelpful, 1);

  // 激活精确率 = 有用 ÷ 已评价；未评价的不进分母（这是"不强迫评价"的代价，也是它的诚实处）
  const precision = s.helpful / (s.helpful + s.notHelpful);
  assert.equal(precision, 0.5);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('空库：所有计数为 0，不出现 NaN 或异常', () => {
  const { store, dir } = tmpStore();
  const s = store.funnelStats();
  for (const [k, v] of Object.entries(s)) {
    assert.equal(v, 0, `${k} 应为 0，实际 ${v}`);
  }
  assert.equal(store.latestExposure(), null, '空库时 latestExposure 应为 null 而非抛异常');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('对照组分离：withheld 的报错不应计入实验组分母', () => {
  const { store, dir } = tmpStore();
  store.insertOnset({ errorClass: 'A', source: 'diagnostic', hadCandidate: true, withheld: false });
  store.insertOnset({ errorClass: 'A', source: 'diagnostic', hadCandidate: true, withheld: true });

  const s = store.funnelStats();
  const experimentDenominator = s.onsetsWithCandidate - s.onsetsWithheld;
  console.log(`  实验组分母 = ${s.onsetsWithCandidate} - ${s.onsetsWithheld} = ${experimentDenominator}`);
  assert.equal(experimentDenominator, 1, '实验组分母必须扣掉对照组的那些次');
  assert.equal(s.onsetsWithheld, 1);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
