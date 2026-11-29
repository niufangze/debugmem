/**
 * 旧库迁移的挑选逻辑。
 *
 * 这一段单独抽出来是因为它属于"错了会悄悄丢用户数据"的那类代码：
 *   - 自己迁自己 → 把空库当成旧库，覆盖（或什么都不发生）；
 *   - 选了错的候选 → 把别的 publisher 的库搬过来；
 *   - 覆盖已有库 → 用户的新数据没了。
 * 所以把它做成纯函数，用构造数据把这几条边界钉死。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { chooseLegacyDb, shouldMigrate } = require('../out/core/migrate.js');

const c = (dir, mtimeMs, isCurrent = false) => ({
  dir,
  dbPath: `/gs/${dir}/debugmem.db`,
  mtimeMs,
  isCurrent,
});

test('没有任何候选：返回 null（新用户，正常路径）', () => {
  assert.equal(chooseLegacyDb([]), null);
});

test('只有一个非当前目录的候选：选中它', () => {
  const picked = chooseLegacyDb([c('local.debugmem', 100), c('debugmem.debugmem', 50, true)]);
  assert.equal(picked.dir, 'local.debugmem');
});

test('绝不选自己：只有当前目录有库时返回 null', () => {
  assert.equal(chooseLegacyDb([c('debugmem.debugmem', 999, true)]), null);
});

test('多个旧 publisher 目录：取最近修改的那个', () => {
  const picked = chooseLegacyDb([c('old-a.debugmem', 100), c('old-b.debugmem', 900), c('now.debugmem', 1000, true)]);
  assert.equal(picked.dir, 'old-b.debugmem');
});

test('忽略时间非法（NaN）的候选——坏数据不能把好数据挤掉', () => {
  const picked = chooseLegacyDb([c('broken.debugmem', Number.NaN), c('good.debugmem', 10)]);
  assert.equal(picked.dir, 'good.debugmem');
});

test('迁移判定：当前库已存在时永不迁移（不覆盖用户现有数据）', () => {
  const legacy = c('local.debugmem', 100);
  assert.equal(shouldMigrate(true, legacy), false);
});

test('迁移判定：没有旧库时不迁移', () => {
  assert.equal(shouldMigrate(false, null), false);
});

test('迁移判定：当前库不存在且找到旧库 → 迁移', () => {
  assert.equal(shouldMigrate(false, c('local.debugmem', 100)), true);
});
