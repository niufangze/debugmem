/**
 * 记忆库定位（`scripts/lib/storage.js`）的测试。
 *
 * 为什么这个不起眼的路径解析值得测：
 *   目录名是 `<publisher>.debugmem`，而 publisher 上架前是 `local`、上架后变成别的。
 *   任何写死 `local` 的工具（效果报告、导出、诊断）都会在换 publisher 那天**读到空库**，
 *   然后一本正经地告诉你"你没有任何数据"——比报错更糟，因为它看起来像真的。
 *
 * 所以这里钉住三件事：显式参数优先、环境变量次之、否则按修改时间取最新的那个库。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveDbPath, listStores, DB_FILE, STORAGE_SUFFIX } = require('../scripts/lib/storage.js');

const withEnv = (patch, fn) => {
  const backup = {};
  for (const k of Object.keys(patch)) {
    backup[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(backup)) {
      if (backup[k] === undefined) delete process.env[k];
      else process.env[k] = backup[k];
    }
  }
};

test('常量与约定：目录后缀与库文件名', () => {
  assert.equal(DB_FILE, 'debugmem.db');
  assert.equal(STORAGE_SUFFIX, '.debugmem');
});

test('显式参数优先于一切（即便文件不存在也照用，交给调用方报错）', () => {
  withEnv({ DEBUGMEM_DB: 'C:\\should\\not\\win.db' }, () => {
    const p = resolveDbPath(path.join(os.tmpdir(), 'explicit-xyz.db'));
    assert.equal(p, path.resolve(os.tmpdir(), 'explicit-xyz.db'));
  });
});

test('没有显式参数时用 DEBUGMEM_DB（CI / 自定义安装位置）', () => {
  withEnv({ DEBUGMEM_DB: path.join(os.tmpdir(), 'env-db.db') }, () => {
    assert.equal(resolveDbPath(undefined), path.resolve(os.tmpdir(), 'env-db.db'));
  });
});

test('listStores 永远返回数组，且每项带 file/id/mtime', () => {
  const list = listStores();
  assert.ok(Array.isArray(list));
  for (const s of list) {
    assert.ok(s.file.endsWith(DB_FILE));
    assert.ok(s.id.endsWith(STORAGE_SUFFIX));
    assert.equal(typeof s.mtime, 'number');
  }
});

test('扫描：多个 publisher 目录并存时取最近修改的那个', { skip: process.platform !== 'win32' && '仅 Windows 用 APPDATA 定位' }, () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-storage-'));
  try {
    const gs = path.join(fake, 'Code', 'User', 'globalStorage');
    const older = path.join(gs, 'aaa.debugmem');
    const newer = path.join(gs, 'zzz.debugmem');
    fs.mkdirSync(older, { recursive: true });
    fs.mkdirSync(newer, { recursive: true });
    fs.writeFileSync(path.join(older, DB_FILE), '');
    fs.writeFileSync(path.join(newer, DB_FILE), '');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(older, DB_FILE), past, past);

    withEnv({ APPDATA: fake, DEBUGMEM_DB: undefined }, () => {
      const all = listStores();
      assert.equal(all.length, 2, '两个 publisher 目录都该被发现');
      assert.equal(all[0].id, 'zzz.debugmem', '按 mtime 从新到旧排序');
      assert.equal(all[1].id, 'aaa.debugmem');
      assert.equal(resolveDbPath(undefined), path.join(newer, DB_FILE), '默认取最新的库');
    });
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});

test('扫描：一个都没有时退回默认位置（让上层给出"先跑几次"的提示）', { skip: process.platform !== 'win32' && '仅 Windows 用 APPDATA 定位' }, () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-empty-'));
  try {
    withEnv({ APPDATA: fake, DEBUGMEM_DB: undefined }, () => {
      assert.deepEqual(listStores(), []);
      const p = resolveDbPath(undefined);
      assert.ok(p.startsWith(fake), `应落在 fake 的 globalStorage 下，实际 ${p}`);
      assert.ok(p.endsWith(path.join(`local${STORAGE_SUFFIX}`, DB_FILE)));
    });
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});
