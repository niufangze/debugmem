/**
 * 归纳准备度诊断测试。
 *
 * 这份诊断的全部价值是**分清四种"L2 是 0 条"**——它们在界面上长得一模一样，
 * 但下一步动作完全不同（继续写代码 / 再攒几条 / 去点归纳 / 去点审核）。
 * 说错一句，用户就会去白攒数据。所以测试主要钉"结论不能串味"。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { diagnoseInduction, renderReadiness } = require('../out/core/readiness.js');
const { MIN_TRACES } = require('../out/core/induce.js');

const base = (over = {}) => ({
  families: [],
  policies: [],
  skills: [],
  modelCount: 1,
  ...over,
});

test('没轨迹：结论是"L1 是空的"，不是"数量不够"', () => {
  const r = diagnoseInduction(base());
  assert.equal(r.verdict, 'no-traces');
  assert.match(r.title, /L1 是空的/);
});

test('有轨迹但没一族到门槛：给出具体差额', () => {
  const r = diagnoseInduction(
    base({
      families: [
        { family: 'missing-key', samples: 1 },
        { family: 'null-deref', samples: 2 },
      ],
    }),
  );
  assert.equal(r.verdict, 'below-threshold');
  assert.equal(r.readyFamilies.length, 0);
  assert.match(r.advice.join('\n'), /null-deref（2\/3）/);
});

test('刚好到门槛就算达标（边界必须是 ≥ 而不是 >）', () => {
  const r = diagnoseInduction(base({ families: [{ family: 'null-deref', samples: MIN_TRACES }] }));
  assert.deepEqual(r.readyFamilies, ['null-deref']);
});

test('L1 够了但没跑过归纳：结论必须说"没跑，不是没料"', () => {
  const r = diagnoseInduction(
    base({
      families: [
        { family: 'null-deref', samples: 3 },
        { family: 'type-mismatch', samples: 3 },
        { family: 'missing-key', samples: 1 },
      ],
    }),
  );
  assert.equal(r.verdict, 'ready-never-ran');
  assert.match(r.title, /L1 已经够了/);
  assert.match(r.title, /不是没料/);
  assert.match(r.advice.join('\n'), /归纳策略/);
  // 不能出现"继续攒数据"这类误导
  assert.doesNotMatch(r.advice.join('\n'), /再攒几条/);
});

test('L1 够了但没有语言模型：必须提前说，别等用户点完才报错', () => {
  const r = diagnoseInduction(
    base({ families: [{ family: 'null-deref', samples: 3 }], modelCount: 0 }),
  );
  assert.equal(r.verdict, 'ready-never-ran');
  assert.match(r.advice.join('\n'), /Copilot/);
});

test('有候选但一条都没生效：结论指向"审核策略"，不是"再攒数据"', () => {
  const r = diagnoseInduction(
    base({
      families: [{ family: 'null-deref', samples: 3 }],
      policies: [{ status: 'candidate' }, { status: 'candidate' }],
    }),
  );
  assert.equal(r.verdict, 'candidates-only');
  assert.match(r.title, /2 条候选/);
  assert.match(r.advice.join('\n'), /审核策略/);
  assert.doesNotMatch(r.advice.join('\n'), /归纳策略/);
});

test('有生效策略：L2 不再是 0，下一步是结晶', () => {
  const r = diagnoseInduction(
    base({
      families: [{ family: 'null-deref', samples: 4 }],
      policies: [{ status: 'active' }, { status: 'candidate' }],
    }),
  );
  assert.equal(r.verdict, 'active');
  assert.match(r.advice.join('\n'), /结晶/);
});

test('族按样本数降序，gap 只对未达标的族有意义', () => {
  const r = diagnoseInduction(
    base({
      families: [
        { family: 'a', samples: 1 },
        { family: 'b', samples: 5 },
        { family: 'c', samples: 3 },
      ],
    }),
  );
  assert.deepEqual(r.families.map((f) => f.family), ['b', 'c', 'a']);
  assert.equal(r.families.find((f) => f.family === 'a').gap, 2);
  assert.equal(r.families.find((f) => f.family === 'b').gap, 0);
});

test('渲染：状态标记与门槛文案都要在（用户只看这一段）', () => {
  const txt = renderReadiness(
    diagnoseInduction(
      base({
        families: [
          { family: 'null-deref', samples: 3 },
          { family: 'missing-key', samples: 1 },
        ],
      }),
    ),
    1,
  );
  assert.match(txt, /✅ null-deref/);
  assert.match(txt, /⬜ missing-key/);
  assert.match(txt, /还差 2 条/);
  assert.match(txt, /下一步/);
});

// ———————————————— 断链修复：候选 → 生效 → 可结晶 ————————————————
test('断链回归：候选策略激活后才能被结晶流程看见（此前无任何入口能激活）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-policy-'));
  const { DebugMemStore } = require('../out/core/store.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  try {
    const id = store.insertPolicy({
      errorClass: 'AttributeError',
      errorFamily: 'null-deref',
      policyText: '先查返回值是否为 None，再决定是否取属性；若上游可能为空，在调用处兜底。',
      sourceTraceIds: [1, 2, 3],
    });
    const before = store.listPolicies();
    assert.equal(before.length, 1);
    assert.equal(before[0].status, 'candidate', '归纳入库必须是候选，不能自动生效');
    assert.equal(store.listPolicies().filter((p) => p.status === 'active').length, 0, '结晶只认 active');

    assert.equal(store.activatePolicy(id, '人工审核'), true);
    const active = store.listPolicies().filter((p) => p.status === 'active');
    assert.equal(active.length, 1, '激活后必须能被结晶流程取到');
    assert.deepEqual(active[0].sourceTraceIds, [1, 2, 3], '溯源 id 不能被激活动作弄丢');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
