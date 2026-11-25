/**
 * 对照组（随机扣下）判定测试。
 *
 * 这个模块的失败方式很特别：**随机性错了**会让灯泡忽隐忽现（体验 bug），
 * **确定性过了头**（比如永远扣下同一类）会让对照组与实验组不可比（评估失效）。
 * 所以两条都要测：同一 (key, day) 必须恒定；不同 key 的扣下比例要接近设定值。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldWithhold, dayKey, controlBucket } = require('../out/core/control.js');

test('关闭态：比例 0 时永不扣下', () => {
  for (let i = 0; i < 200; i++) {
    assert.equal(shouldWithhold('key-' + i, '2026-11-22', 0), false);
  }
  // 非法值也要当成关闭，不能抛、不能误开
  assert.equal(shouldWithhold('k', 'd', NaN), false);
  assert.equal(shouldWithhold('k', 'd', -5), false);
});

test('全扣态：比例 100 时全扣下（用于"完全无帮助"的极端基线）', () => {
  for (let i = 0; i < 50; i++) assert.equal(shouldWithhold('key-' + i, '2026-11-22', 100), true);
});

test('确定性：同一 (key, day) 反复调用结果恒定', () => {
  // 这是硬需求：provideCodeActions 会被 VS Code 反复调用，
  // 若每次随机，同一报错上的灯泡会随光标移动忽隐忽现。
  const first = shouldWithhold('sig-abc', '2026-11-22', 33);
  for (let i = 0; i < 100; i++) {
    assert.equal(shouldWithhold('sig-abc', '2026-11-22', 33), first, '同一桶内决定必须恒定');
  }
});

test('分天：跨日期桶可以翻转（长期看才不会永远扣同一类）', () => {
  // 找一个在同一天被扣下的 key，看它在其它日期里是否会被放行
  let flipped = false;
  const keys = Array.from({ length: 50 }, (_, i) => 'sig-' + i);
  for (const k of keys) {
    const days = ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];
    const decisions = days.map((d) => shouldWithhold(k, d, 50));
    if (decisions.some((x) => x) && decisions.some((x) => !x)) {
      flipped = true;
      break;
    }
  }
  assert.ok(flipped, '跨日期必须存在翻转，否则对照组会长期偏向同一批报错');
});

test('比例近似成立：1000 个 key 下 30% 的实际扣下率接近 30%', () => {
  let withheld = 0;
  const N = 1000;
  for (let i = 0; i < N; i++) if (shouldWithhold('sample-key-' + i, '2026-11-22', 30)) withheld++;
  const pct = (withheld / N) * 100;
  console.log(`  设定 30% → 实测 ${pct.toFixed(1)}%（${withheld}/${N}）`);
  assert.ok(pct > 22 && pct < 38, `实际扣下率偏离过大: ${pct.toFixed(1)}%`);
});

test('dayKey 生成稳定的本地日期桶', () => {
  const k = dayKey(new Date(2026, 10, 22, 13, 45, 0));
  assert.equal(k, '2026-11-22');
  // 同一天不同时刻必须同桶
  assert.equal(dayKey(new Date(2026, 10, 22, 0, 1, 0)), k);
  assert.equal(dayKey(new Date(2026, 10, 22, 23, 59, 0)), k);
  assert.notEqual(dayKey(new Date(2026, 10, 23, 0, 1, 0)), k);
});

test('桶键可复算：日志里存得下、事后能验证当时该不该给', () => {
  const b = controlBucket('sig-x', '2026-11-22');
  assert.equal(b, 'sig-x|2026-11-22');
  // 用桶键重放必须得到同一决定
  assert.equal(shouldWithhold('sig-x', '2026-11-22', 40), shouldWithhold('sig-x', '2026-11-22', 40));
});
