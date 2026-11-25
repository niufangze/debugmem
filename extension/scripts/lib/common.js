/**
 * scripts/ 共用小工具（replay.js / export.js 共用）。
 *
 * 为什么单独抽一层：两个脚本都要"复用编译后的真实核心层（out/core/*.js）"、
 * 都要自检框架、都要打印对齐的中文表格。复制两遍的后果是**规则会漂移**——
 * 比如脱敏或自检只有一边升级了，评审看到的证据就不可比。
 *
 * 约束：本文件**不得 import 'vscode'**（脚本必须在纯 node 下跑），零第三方依赖。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** 仓库内 extension 根目录 */
const ROOT = path.join(__dirname, '..', '..');

/** 回放数据的来源标记：所有指标统计都要靠它把回放数据排除掉（§6.5 铁律） */
const REPLAY_SOURCE = 'replay-fixture';
const REPLAY_SESSION = 'replay';
/** 固定时间戳：回放不该受时钟影响，否则报告无法复现 */
const FIXED_CREATED_AT = '2024-01-01T00:00:00.000Z';
/** 回放轨迹的干预指标一律为 0 —— 它们不是真实观测值 */
const ZERO_INTERVENTION = {
  editBursts: 0,
  timeToGreenMs: 0,
  searches: 0,
  terminalRuns: 0,
  skillSurfaced: false,
  skillAccepted: false,
};

/** CLI 级错误：打印人话提示后退出（不要甩一坨栈） */
function cliFail(message) {
  console.error(`\n✘ ${message}\n`);
  process.exit(1);
}

/**
 * 载入编译产物。脚本刻意复用真实的解析/存储/脱敏实现，而不是在 JS 里重写一份：
 * 重写一份等于测一个假系统，回放与导出就失去回归价值。
 * 代价是必须先编译，所以缺文件时给一条**可执行**的提示。
 */
function loadCoreModule(relativePath) {
  const abs = path.join(ROOT, 'out', 'core', relativePath);
  if (!fs.existsSync(abs)) {
    throw new Error(
      `缺少编译产物 out/core/${relativePath}。\n` +
        '  脚本刻意复用真实的 src/core 实现（不重写一份），所以先编译：\n' +
        '    cd extension && npx tsc -p ./   （或 npm run compile）',
    );
  }
  return require(abs);
}

/** 终端显示宽度：CJK 占 2 列，否则中文表格对不齐（可读性直接影响这份报告能不能被人用） */
function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const c = ch.codePointAt(0);
    const wide =
      c >= 0x1100 &&
      (c <= 0x115f ||
        (c >= 0x2e80 && c <= 0xa4cf) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe6f) ||
        (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6) ||
        (c >= 0x20000 && c <= 0x3fffd));
    w += wide ? 2 : 1;
  }
  return w;
}

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - displayWidth(s)));

/** 工作区相对路径：不存盘符、不以 / 开头、不用反斜杠（否则跨机会失效且泄露用户名） */
function isWorkspaceRelative(p) {
  return typeof p === 'string' && p.length > 0 && !/^[A-Za-z]:/.test(p) && !p.startsWith('/') && !p.includes('\\');
}

/**
 * 自检框架：一个断言失败**不中断**后面的断言（否则一次只能修一个问题，回归成本高）。
 * 每个 check 返回一句人话证据，打印出来就是验收记录。
 */
function createChecker() {
  const results = [];
  return {
    check(name, fn) {
      try {
        const detail = fn();
        results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : '' });
      } catch (e) {
        results.push({ name, ok: false, detail: (e && e.message) || String(e) });
      }
    },
    get failed() {
      return results.filter((r) => !r.ok);
    },
    get passed() {
      return results.filter((r) => r.ok);
    },
    results,
  };
}

/** 打印自检结果，返回进程退出码（0 = 全过） */
function reportChecker(header, checker) {
  console.log(header);
  for (const r of checker.results) {
    console.log(`  ${r.ok ? '✔' : '✘'} ${pad(r.name, 26)} ${r.detail}`);
  }
  console.log('');
  if (checker.failed.length === 0) {
    console.log(`✔ 全部 ${checker.results.length} 项自检通过`);
    return 0;
  }
  console.log(`✘ ${checker.failed.length}/${checker.results.length} 项自检失败`);
  for (const f of checker.failed) console.log(`  - ${f.name}: ${f.detail}`);
  return 1;
}

/**
 * 证明"脚本跑在纯 node 下"：vscode 不是真实 node 模块（由扩展宿主注入），
 * 所以 require.resolve('vscode') 必然抛错；同时检查模块缓存里没有 vscode。
 */
function assertNoVscode(assert) {
  assert.throws(() => require.resolve('vscode'), /Cannot find module|MODULE_NOT_FOUND/i);
  const leaked = Object.keys(require.cache).filter((k) => /[\\/]vscode[\\/]/.test(k));
  assert.equal(leaked.length, 0, `模块缓存里出现了 vscode：${leaked.join(',')}`);
}

/**
 * out/core/*.js 比 src/core/*.ts 旧时给出**警告**（不中断）：
 * 脚本复用编译产物是刻意的，但如果忘了编译，回放测的就是旧代码——
 * 那种"全绿但测的是上一版"的假证据比失败更危险。
 */
function warnIfCoreStale(log = console.error) {
  const coreDir = path.join(ROOT, 'src', 'core');
  const outDir = path.join(ROOT, 'out', 'core');
  if (!fs.existsSync(coreDir) || !fs.existsSync(outDir)) return [];
  let stale = [];
  try {
    for (const f of fs.readdirSync(coreDir)) {
      if (!f.endsWith('.ts')) continue;
      const src = path.join(coreDir, f);
      const out = path.join(outDir, f.replace(/\.ts$/, '.js'));
      if (!fs.existsSync(out)) continue; // 缺文件由 loadCoreModule 负责报错
      if (fs.statSync(src).mtimeMs > fs.statSync(out).mtimeMs) stale.push(out);
    }
  } catch {
    return []; // 时间戳读取失败不该挡住主流程
  }
  if (stale.length > 0) {
    log(
      `⚠ out/core 里有 ${stale.length} 个编译产物比源码旧（脚本复用编译产物，可能测的是旧代码）：\n` +
        `    ${stale.map((p) => path.basename(p)).join('、')}\n` +
        '  先编译：npx tsc -p ./ （或 npm run compile）',
    );
  }
  return stale;
}

module.exports = {
  ROOT,
  REPLAY_SOURCE,
  REPLAY_SESSION,
  FIXED_CREATED_AT,
  ZERO_INTERVENTION,
  cliFail,
  loadCoreModule,
  displayWidth,
  pad,
  isWorkspaceRelative,
  createChecker,
  reportChecker,
  assertNoVscode,
  warnIfCoreStale,
};
