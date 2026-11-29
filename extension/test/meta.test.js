/**
 * `meta` 键值表的读写。
 *
 * 它的存在理由只有一个：有些界面行为**只能做一次**（首次安装提示），
 * 有些跨版本状态必须记住（schema_version）。放进 traces/onsets 都不合适——
 * 那两张表的行都有业务含义，塞界面标记进去会让指标统计被污染。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DebugMemStore } = require('../out/core/store.js');

const fresh = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-meta-'));
  return { root, store: new DebugMemStore(path.join(root, 'm.db')) };
};

test('未设置的键返回 null（不是空串，便于区分"没设置"与"设成空"）', () => {
  const { root, store } = fresh();
  try {
    assert.equal(store.getMeta('welcomed'), null);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('写入后可读回；覆盖写入取最后一次', () => {
  const { root, store } = fresh();
  try {
    store.setMeta('welcomed', '1');
    assert.equal(store.getMeta('welcomed'), '1');
    store.setMeta('welcomed', '0');
    assert.equal(store.getMeta('welcomed'), '0', '覆盖后必须读到新值（首次提示不能被重复触发）');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('schema_version 仍在，且不会被业务键覆盖', () => {
  const { root, store } = fresh();
  try {
    const before = store.getMeta('schema_version');
    assert.ok(before !== null, 'schema_version 必须由迁移写入');
    store.setMeta('welcomed', '1');
    assert.equal(store.getMeta('schema_version'), before, '写业务键不能影响结构版本');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
