'use strict';

/**
 * 定位"用户的真实记忆库"。
 *
 * 为什么需要单独一层：目录名是 `<publisher>.debugmem`，而 publisher 是一个会变的量——
 * 本地开发用 `local`，上架 Marketplace 后变成你的 publisher id。任何把
 * `globalStorage/local.debugmem/debugmem.db` 写死的工具（报表、导出、诊断），
 * 都会在换 publisher 的那一天**静默指向一个空库**，然后得出"一条数据都没有"的结论。
 *
 * 策略：显式参数 > 环境变量 > 扫描 globalStorage 下所有 `*.debugmem` 取最近修改的 > 默认 local。
 * 扫描而不是配置，是因为这个工具链的使用者（包括我自己）不会记得去改配置。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DB_FILE = 'debugmem.db';
const STORAGE_SUFFIX = '.debugmem';

/** 当前平台的 VS Code 配置根（含 Insiders）——Windows / macOS / Linux 三套 */
function globalStorageRoots() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [
      path.join(appData, 'Code', 'User', 'globalStorage'),
      path.join(appData, 'Code - Insiders', 'User', 'globalStorage'),
    ];
  }
  if (process.platform === 'darwin') {
    const sup = path.join(home, 'Library', 'Application Support');
    return [path.join(sup, 'Code', 'User', 'globalStorage'), path.join(sup, 'Code - Insiders', 'User', 'globalStorage')];
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(cfg, 'Code', 'User', 'globalStorage'), path.join(cfg, 'Code - Insiders', 'User', 'globalStorage')];
}

/**
 * 列出所有找到的库，按修改时间从新到旧。
 * 返回 [{ file, id, mtime }]，id 形如 `local.debugmem`。
 */
function listStores() {
  const out = [];
  for (const root of globalStorageRoots()) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue; // 目录不存在＝这个版本没装过扩展，正常
    }
    for (const name of names) {
      if (!name.endsWith(STORAGE_SUFFIX)) continue;
      const file = path.join(root, name, DB_FILE);
      try {
        const st = fs.statSync(file);
        out.push({ file, id: name, mtime: st.mtimeMs });
      } catch {
        /* 目录在但没库：忽略 */
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * 解析要用的库路径。
 * @param {string|undefined} explicit 命令行显式指定的路径（优先级最高）
 */
function resolveDbPath(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.DEBUGMEM_DB) return path.resolve(process.env.DEBUGMEM_DB);
  const found = listStores();
  if (found.length > 0) return found[0].file;
  // 一条都没有：返回默认位置（调用方会给出"文件不存在，先跑几次"的提示）
  return path.join(globalStorageRoots()[0], `local${STORAGE_SUFFIX}`, DB_FILE);
}

module.exports = { resolveDbPath, listStores, globalStorageRoots, DB_FILE, STORAGE_SUFFIX };
