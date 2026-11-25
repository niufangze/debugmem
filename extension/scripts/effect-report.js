#!/usr/bin/env node
/**
 * 效果报告命令行版：只读地算一份报告出来。
 *
 * 什么时候用它而不是命令面板：
 *   1. 想对比**不同时间点**的数字（把每次输出存成文件，diff 一下就看出变化）；
 *   2. 想审**别人的**库（只读打开，不建表、不改 WAL，也不会触发迁移）；
 *   3. 想接 CI / 脚本（--json 出机器可读的指标）。
 *
 * 用法：
 *   node scripts/effect-report.js                    # 真实库，人读的 Markdown
 *   node scripts/effect-report.js --json             # 同上，机器读
 *   node scripts/effect-report.js --db path/to.db    # 指定库
 *   node scripts/effect-report.js --out report.md    # 写文件
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DebugMemStore } = require('../out/core/store.js');
const { buildEffectReport } = require('../out/core/report.js');
const { renderEffectReport } = require('../out/core/reportFormat.js');

function parseArgs(argv) {
  const out = { json: false, db: null, out: null, project: '(全部)' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--project') out.project = argv[++i];
    else if (a === '-h' || a === '--help') out.help = true;
  }
  return out;
}

function defaultDbPath() {
  const base = process.env.APPDATA || process.env.HOME || '.';
  return path.join(base, 'Code', 'User', 'globalStorage', 'local.debugmem', 'debugmem.db');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('node scripts/effect-report.js [--db <path>] [--json] [--out <file>] [--project <id>]');
    return 0;
  }
  const dbPath = args.db || defaultDbPath();
  if (!fs.existsSync(dbPath)) {
    console.error(`找不到数据库：${dbPath}`);
    console.error('先在 VS Code 里跑几次（或指定 --db）再来看。');
    return 2;
  }

  // 只读：报表工具永远不该改变被审对象
  const store = new DebugMemStore(dbPath, { readOnly: true });
  let report;
  try {
    report = buildEffectReport(store.reportInput(args.project));
  } finally {
    store.close();
  }

  const text = args.json ? JSON.stringify(report, null, 2) : renderEffectReport(report);
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, text, 'utf8');
    console.log(`已写入 ${path.resolve(args.out)}`);
  } else {
    process.stdout.write(text + '\n');
  }

  // 退出码：0=四道门全过；1=证据不足。方便脚本里直接 if 判断
  return report.gates.every((g) => g.verdict === 'pass') ? 0 : 1;
}

process.exitCode = main();
