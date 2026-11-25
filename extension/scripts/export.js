#!/usr/bin/env node
/**
 * DebugMem 数据导出（docs/03 §M1 任务 1.7）—— 把库里的 L1 轨迹导成 Markdown/JSON。
 *
 * 为什么需要它：
 *  1. **人工审阅**：采集是自动的，用户/评审需要能一眼看清"到底沉淀了什么"，否则没法判断质量；
 *  2. **备份**：数据只在 globalStorage 的单个 SQLite 文件里，换机/重装容易丢（D5 的代价）；
 *  3. **隐私合规**：导出文件是要拿去给人看或备份的，所以**导出前必须再脱敏一次**
 *     （docs/03 §7.3「入库前、diff 前、导出前三处脱敏」——这里是第三处）。
 *
 * 设计取舍：
 *  - **只读打开**（DatabaseSync readOnly）。导出绝不该迁移 schema 或写入任何行；
 *    只读失败时（例如 VS Code 正持有需要恢复的 WAL）退回普通打开并 `PRAGMA query_only=ON`，
 *    同时在输出里如实说明，而不是假装自己是只读的。
 *  - 不依赖 DebugMemStore：那个类构造时就会 migrate()（有写操作）。导出的对象可能是
 *    未来版本的库，误迁移 = 数据损坏，所以这里直接用 DatabaseSync + SELECT。
 *  - 零运行时依赖；脱敏复用 `out/core/text.js` 的 redact()（不重写一套规则，否则三处脱敏会漂移）。
 *  - 回放数据（source='replay-fixture'）**必须显式标注**：`docs/03 §6.5` 的铁律是回放数据
 *    不得混入 M3 的干预次数对比，导出文件里一眼能看出来才守得住。
 *
 * 用法：
 *   node scripts/export.js                       # 自动找 VS Code globalStorage 里的库，Markdown 打到 stdout
 *   node scripts/export.js --db <path>           # 指定库
 *   node scripts/export.js --db <path> --out exp.md
 *   node scripts/export.js --db <path> --format json
 *   node scripts/export.js --self-test           # 自检（断言全过才 exit 0）
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');

const {
  REPLAY_SOURCE,
  cliFail,
  loadCoreModule,
  createChecker,
  reportChecker,
  assertNoVscode,
  warnIfCoreStale,
} = require('./lib/common.js');

/** Markdown 表格默认列宽上限（防止一条超长 diff 把整张表撑爆） */
const CELL_LIMITS = { identity: 34, path: 64, symbol: 28, summary: 100 };
/** 默认最多导出多少条（库可能越攒越大；截断时会在文件头注明） */
const DEFAULT_LIMIT = 1000;
/** 全局存储目录的**后缀**（目录名 = `${publisher}${STORAGE_SUFFIX}`；publisher 会随上架变化，别写死） */
const STORAGE_SUFFIX = '.debugmem';
const DB_FILE = 'debugmem.db';

// ───────────────────────────── CLI ─────────────────────────────

function parseArgs(argv) {
  const opts = { selfTest: false, db: null, out: null, format: 'md', limit: DEFAULT_LIMIT, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') opts.selfTest = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--db') opts.db = path.resolve(argv[++i] || '');
    else if (a === '--out') opts.out = path.resolve(argv[++i] || '');
    else if (a === '--format') opts.format = String(argv[++i] || '').toLowerCase();
    else if (a === '--limit') opts.limit = Number(argv[++i]);
    else cliFail(`不认识的参数：${a}（--help 看用法）`);
  }
  if (opts.format !== 'md' && opts.format !== 'json') cliFail(`--format 只支持 md 或 json（收到 ${opts.format}）`);
  if (!Number.isInteger(opts.limit) || opts.limit <= 0) cliFail('--limit 必须是正整数');
  return opts;
}

function helpText() {
  return [
    '用法：node scripts/export.js [选项]',
    '  --db <path>        指定 DebugMem 数据库（默认自动找 VS Code globalStorage）',
    '  --out <file>       写文件（默认把 Markdown 打到 stdout）',
    '  --format md|json   输出格式（默认 md）',
    '  --limit <n>        最多导出多少条（默认 1000；截断会在文件头注明）',
    '  --self-test        自检，断言全过才 exit 0',
    '',
    '环境变量：DEBUGMEM_DB 可指定数据库路径（等价于 --db）。',
    `扩展里的库路径：<globalStorage>/<publisher>${STORAGE_SUFFIX}/${DB_FILE}`,
  ].join('\n');
}

// ───────────────────────────── 找库 / 打开 ─────────────────────────────

/** 按 VS Code 各变体的默认位置列出候选（只列，不猜：找不到就让用户用 --db 指定） */
function candidateDbPaths() {
  const out = [];
  if (process.env.DEBUGMEM_DB) out.push(process.env.DEBUGMEM_DB);
  const editors = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor'];
  const home = os.homedir();
  const appData = process.env.APPDATA;
  /** 某编辑器变体的 globalStorage 根 */
  const rootOf = (editor) => {
    if (process.platform === 'win32' && appData) return path.join(appData, editor, 'User', 'globalStorage');
    if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', editor, 'User', 'globalStorage');
    return path.join(home, '.config', editor, 'User', 'globalStorage');
  };
  for (const editor of editors) {
    const root = rootOf(editor);
    // 目录名是 `<publisher>.debugmem`：publisher 会随上架变化，所以**扫**而不是写死 `local`。
    // 写死的后果是换 publisher 那天导出工具静默读空库，然后告诉用户"你没有数据"。
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue; // 该变体没装过
    }
    for (const name of names) {
      if (name.endsWith(STORAGE_SUFFIX)) out.push(path.join(root, name, DB_FILE));
    }
    // 兜底：目录存在但还没有任何 `*.debugmem` 时，仍给出默认位置（错误信息更有用）
    out.push(path.join(root, `local${STORAGE_SUFFIX}`, DB_FILE));
  }
  return out;
}

function resolveDbPath(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`数据库不存在：${explicit}\n  提示：扩展里"DebugMem: 打开数据库所在文件夹"可以定位到真实路径。`);
    }
    return explicit;
  }
  const found = candidateDbPaths().find((p) => fs.existsSync(p));
  if (found) return found;
  throw new Error(
    '没找到 DebugMem 数据库。\n' +
      '  用 --db 指定，或设环境变量 DEBUGMEM_DB。\n' +
      `  常见位置：<globalStorage>/<publisher>${STORAGE_SUFFIX}/${DB_FILE}` +
      (candidateDbPaths().length ? `\n  检查过：\n    ${candidateDbPaths().join('\n    ')}` : ''),
  );
}

/**
 * 只读打开。导出只做 SELECT —— 绝不能迁移 schema 或写入任何行（别人的库比我们的代码重要）。
 * 只读失败时退回普通打开 + query_only，并在输出里如实标注（不粉饰）。
 */
function openDatabase(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return { db, readonly: true };
  } catch (e) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA query_only = ON');
    } catch {
      /* 老版本可能不支持，退让 */
    }
    return { db, readonly: false, readonlyFallbackReason: e.message };
  }
}

// ───────────────────────────── 读取 / 整理 ─────────────────────────────

function readTraces(db, limit) {
  try {
    const total = db.prepare('SELECT COUNT(*) AS c FROM traces').get().c;
    // 根因族（error_family）是 identity alias 层后加的列：老库可能还没有。
    // 这里是只读导出，**不能**为了加列去迁移别人的库，所以按现有列自适应。
    const columns = new Set(db.prepare('PRAGMA table_info(traces)').all().map((c) => c.name));
    const hasFamily = columns.has('error_family');
    const rows = db
      .prepare(
        `SELECT id, signature, error_class, error_code, ${hasFamily ? 'error_family,' : "'' AS error_family,"} language, source,
                message_norm, message_raw, path_rel, line, symbol_name,
                fix_diff, verified, outcome, created_at
           FROM traces
          ORDER BY error_class, path_rel, line, id
          LIMIT ?`,
      )
      .all(limit);
    return { total, rows, hasFamily };
  } catch (e) {
    if (/no such table/i.test(e.message)) {
      throw new Error(`这个库里没有 traces 表（不是 DebugMem 的数据库？）：${e.message}`);
    }
    throw e;
  }
}

/** 验证/结果 的人话表述 */
function verifiedLabel(verified, outcome) {
  const base = verified === 1 ? '已验证' : verified === -1 ? '未修好' : '未验证';
  return outcome && outcome !== 'resolved' ? `${base}·${outcome}` : base;
}

/**
 * 从 fix_diff 里提炼一句"修复摘要"。
 * 优先读显式标记 `# fix: …`（回放 fixtures 用这个），否则退化为取新增行——
 * 真实采集的 diff 只有 `- / +` 行（见 src/capture.ts 的 diffSnapshots）。
 */
function deriveSummary(fixDiff, symbolName) {
  const diff = String(fixDiff || '').trim();
  if (!diff) return symbolName ? `（未记录修改；符号 ${symbolName}）` : '（未记录修改）';
  const marker = /^#\s*fix\s*[:：]\s*(.+)$/m.exec(diff);
  if (marker) return marker[1].trim();
  const lines = diff.split(/\r?\n/);
  const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1).trim()).filter(Boolean);
  if (added.length > 0) return added.slice(0, 3).join(' / ');
  const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1).trim()).filter(Boolean);
  if (removed.length > 0) return `删除：${removed.slice(0, 2).join(' / ')}`;
  return lines[0].trim();
}

/**
 * Markdown 表格单元格：先脱敏（调用方已做）→ 压成单行 → 截断 → **最后**转义竖线。
 * 顺序很重要：截断放在转义前，否则可能把 `\|` 从中间切开，留下一个孤立的 `\`。
 */
function mdCell(text, maxLen) {
  let s = String(text == null ? '' : text).replace(/\r?\n/g, ' / ').trim();
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen - 1) + '…';
  return s.replace(/\|/g, '\\|');
}

/**
 * 把库里的行整理成"可展示记录"。脱敏在这里统一做（导出前的第三处脱敏），
 * 之后 md / json 两种输出都基于同一份数据，避免 JSON 那条路径忘记脱敏。
 */
function mapRows(rows, redact) {
  return rows.map((r) => {
    const isReplay = String(r.source || '').startsWith(REPLAY_SOURCE);
    return {
      id: r.id,
      identity: redact(String(r.error_class || '')),
      errorCode: redact(String(r.error_code || '')),
      family: redact(String(r.error_family || '')),
      language: redact(String(r.language || '')),
      source: redact(String(r.source || '')),
      isReplay,
      path: redact(String(r.path_rel || '')),
      line: Number(r.line) || 0,
      symbol: redact(String(r.symbol_name || '')),
      summary: redact(deriveSummary(r.fix_diff, r.symbol_name)),
      message: redact(String(r.message_raw || '')),
      verified: verifiedLabel(r.verified, r.outcome),
      outcome: redact(String(r.outcome || '')),
      createdAt: redact(String(r.created_at || '')),
    };
  });
}

function summarize(records, total, limit) {
  const identityCount = new Map();
  const familyCount = new Set();
  for (const r of records) {
    identityCount.set(r.identity, (identityCount.get(r.identity) || 0) + 1);
    if (r.family) familyCount.add(r.family);
  }
  const replayRows = records.filter((r) => r.isReplay).length;
  const timestamps = records.map((r) => r.createdAt).filter(Boolean).sort();
  return {
    total,
    exported: records.length,
    limited: total > records.length,
    limit,
    identityCount,
    familyCount,
    // 只有真的有根因族数据时才展示这一列（老库/未归并时保持表格精简）
    showFamily: familyCount.size > 0,
    replayRows,
    earliest: timestamps[0] || '',
    latest: timestamps[timestamps.length - 1] || '',
  };
}

// ───────────────────────────── 渲染 ─────────────────────────────

function renderMarkdown(records, stats, ctx) {
  const lines = [];
  const push = (...xs) => lines.push(...xs);

  push('# DebugMem 经验导出', '');
  push(`- 数据库：\`${ctx.dbPath}\``);
  push(`- 导出时间：${ctx.exportedAt}`);
  push(
    `- 轨迹总数：${stats.total}（本次导出 ${stats.exported} 条` +
      `${stats.limited ? `，已达上限 ${stats.limit}，**未导出全部**，可用 --limit 调大` : ''}）`,
  );
  push(`- 错误身份：${stats.identityCount.size} 个`);
  if (stats.showFamily) push(`- 根因族（identity alias 归并结果）：${stats.familyCount.size} 个`);
  if (stats.earliest) push(`- 时间范围：${stats.earliest} → ${stats.latest}`);
  push('- 排序：错误身份 → 路径 → 行号 → id（同一定位的历史记录相邻，便于对照）');
  push(`- 打开方式：${ctx.readonly ? '只读（readOnly）' : '普通打开 + `PRAGMA query_only=ON`（只读打开失败时的降级）'}`, '');
  if (stats.replayRows > 0) {
    push(
      `> ⚠ 本文件含 **${stats.replayRows}** 条**回放(fixture)**数据（来源列标注为「回放」）。`,
      '> 按 docs/03 §6.5 铁律：回放数据只能用于检索质量测试与冒烟，**不得混入 M3 的干预次数对比**；',
      `> 统计指标前请按 \`source != '${REPLAY_SOURCE}'\` 过滤。`,
      '',
    );
  }
  push('## 轨迹清单', '');
  if (records.length === 0) {
    push('（暂无轨迹：库里还没有沉淀任何经验。正常写代码、修 bug 后会自动累积。）', '');
  } else {
    const header = stats.showFamily
      ? '| id | 错误身份 | 根因族 | 路径 | 行号 | 符号 | 修复摘要 | 验证 | 来源 |'
      : '| id | 错误身份 | 路径 | 行号 | 符号 | 修复摘要 | 验证 | 来源 |';
    push(header);
    push(`| ${Array(header.split('|').length - 2).fill('---').join(' | ')} |`);
    for (const r of records) {
      const cells = [r.id, mdCell(r.identity, CELL_LIMITS.identity)];
      if (stats.showFamily) cells.push(mdCell(r.family || '—', CELL_LIMITS.identity));
      cells.push(
        mdCell(r.path, CELL_LIMITS.path),
        r.line,
        mdCell(r.symbol, CELL_LIMITS.symbol),
        mdCell(r.summary, CELL_LIMITS.summary),
        mdCell(r.verified, 16),
        r.isReplay ? '回放(fixture)' : '采集',
      );
      push(`| ${cells.join(' | ')} |`);
    }
    push('');
  }

  if (stats.identityCount.size > 0) {
    push('## 按错误身份统计', '');
    push('| 错误身份 | 条数 |');
    push('| --- | --- |');
    for (const [identity, count] of [...stats.identityCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      push(`| ${mdCell(identity, CELL_LIMITS.identity)} | ${count} |`);
    }
    push('');
  }

  push('## 说明', '');
  push('- **导出前已脱敏**：密钥 / token / 邮箱 / 内网地址会在本文件里被替换成 `<SECRET>`、`<REDACTED>` 等占位符（第三处脱敏）。');
  push('- **只读**：导出脚本不写库、不迁移 schema（只做 SELECT）。WAL 模式下打开库时 SQLite 可能生成 `-wal`/`-shm` 伴生文件，属正常现象，库内容不变。');
  push('- 路径列只存工作区相对路径，不含用户名与绝对路径。');
  push('- **修复摘要**来自 `fix_diff`：有 `# fix: …` 标记就用标记，否则取新增代码行（真实采集的 diff 就是 `- / +` 行）。');
  push('- **根因族**（`error_family`）由 identity alias 层写入，用来把"静态诊断 / 运行时异常"两套名字归到同一根因；库里没有该数据时这一列会自动隐藏。');
  push('- 版本 / 迁移：本导出不含 schema 版本；换机恢复时请整库拷贝（WAL 请一并拷或先关 VS Code）。');
  push('');
  return lines.join('\n');
}

function renderJson(records, stats, ctx) {
  return JSON.stringify(
    {
      exportedAt: ctx.exportedAt,
      db: ctx.dbPath,
      readonly: ctx.readonly,
      total: stats.total,
      exported: stats.exported,
      limited: stats.limited,
      identityCount: stats.identityCount.size,
      replayRows: stats.replayRows,
      traces: records.map((r) => ({
        id: r.id,
        identity: r.identity,
        errorCode: r.errorCode,
        errorFamily: r.family,
        language: r.language,
        source: r.source,
        replay: r.isReplay,
        path: r.path,
        line: r.line,
        symbol: r.symbol,
        fixSummary: r.summary,
        verified: r.verified,
        outcome: r.outcome,
        createdAt: r.createdAt,
      })),
    },
    null,
    2,
  );
}

// ───────────────────────────── 主流程 ─────────────────────────────

function runExport(opts) {
  const text = loadCoreModule('text.js');
  const dbPath = resolveDbPath(opts.db);
  const { db, readonly, readonlyFallbackReason } = openDatabase(dbPath);
  try {
    const { total, rows } = readTraces(db, opts.limit);
    const records = mapRows(rows, text.redact);
    const stats = summarize(records, total, opts.limit);
    const ctx = { dbPath, readonly, readonlyFallbackReason, exportedAt: new Date().toISOString() };
    const content = opts.format === 'json' ? renderJson(records, stats, ctx) : renderMarkdown(records, stats, ctx);
    return { content, records, stats, ctx };
  } finally {
    try {
      db.close();
    } catch {
      /* 关闭失败不影响导出结果 */
    }
  }
}

// ───────────────────────────── 自检 ─────────────────────────────

/** 造一条测试轨迹（只用于自检，字段对齐 traces 表） */
function sampleTrace(overrides) {
  return {
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    errorClass: 'KeyError',
    errorCode: '',
    language: 'python',
    source: 'capture',
    messageNorm: 'key user',
    messageRaw: "KeyError: 'user'",
    pathRel: 'src/service/user_service.py',
    line: 18,
    symbolName: 'get_user',
    codeBefore: '',
    codeAfter: '',
    fixDiff: '',
    fixFiles: '[]',
    verified: 0,
    outcome: 'resolved',
    intervention: '{}',
    skillId: null,
    sessionId: 's-test',
    createdAt: '2024-02-02T00:00:00.000Z',
    ...overrides,
  };
}

function runSelfTest(opts) {
  const assert = require('node:assert/strict');
  const { DebugMemStore } = (() => ({ DebugMemStore: loadCoreModule('store.js').DebugMemStore }))();
  const checker = createChecker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-export-'));
  const dbPath = path.join(dir, 'export.db');
  let store;

  try {
    store = new DebugMemStore(dbPath);
    // 覆盖四种形态：显式 # fix 标记 / 纯 + 行 diff / 含竖线与换行 / 回放数据 / 疑似密钥
    store.insertTrace(
      sampleTrace({
        signature: 's1',
        errorClass: 'KeyError',
        errorFamily: 'missing-key',
        pathRel: 'src/service/user_service.py',
        line: 18,
        symbolName: 'get_user',
        fixDiff: '# fix: 用 get 带默认值，避免外部数据缺键\n--- a/src/service/user_service.py\n+++ b/src/service/user_service.py\n@@ -18,1 +18,1 @@\n-return rows[0]["user"]\n+return rows[0].get("user")',
        verified: 1,
      }),
    );
    store.insertTrace(
      sampleTrace({
        signature: 's2',
        errorClass: 'AttributeError',
        errorFamily: 'none-deref',
        messageRaw: "'NoneType' object has no attribute 'title'",
        pathRel: 'src/view/report.py',
        line: 31,
        symbolName: 'render_title',
        fixDiff: '--- a/src/view/report.py\n+++ b/src/view/report.py\n@@ line 31 @@\n-    return item.title.upper()\n+    if item is None:\n+        return ""\n+    return item.title.upper()',
        verified: 0,
        outcome: 'abandoned',
      }),
    );
    store.insertTrace(
      sampleTrace({
        signature: 's3',
        errorClass: 'IndexError',
        messageRaw: 'list index out of range',
        pathRel: 'app_demo/IndexError-list.py',
        line: 2,
        symbolName: '<module>',
        fixDiff: '--- a/app_demo/IndexError-list.py\n+++ b/app_demo/IndexError-list.py\n@@ line 2 @@\n-    print(xs[3] if a | b else 0)\n+    print(xs[3] or (a | b))',
        verified: -1,
      }),
    );
    store.insertTrace(
      sampleTrace({
        signature: 's4',
        errorClass: 'reportOptionalMemberAccess',
        errorCode: 'reportOptionalMemberAccess',
        errorFamily: 'none-deref',
        source: REPLAY_SOURCE,
        messageRaw: '"item" is possibly "None"',
        pathRel: 'src/service/user_service.py',
        line: 42,
        symbolName: 'render',
        fixDiff: '# fix: 先判空再取属性\n--- a/src/service/user_service.py\n+++ b/src/service/user_service.py\n@@ line 42 @@\n-return item.name\n+return item.name if item else ""',
        sessionId: 'replay',
        createdAt: '2024-01-01T00:00:00.000Z',
      }),
    );
    store.insertTrace(
      sampleTrace({
        signature: 's5',
        errorClass: 'ValueError',
        messageRaw: 'invalid literal for int() with base 10 (password=hunter2hunter2, mail dev@example.com)',
        pathRel: 'app_demo/leak.py',
        line: 1,
        symbolName: '<module>',
        fixDiff: '--- a/app_demo/leak.py\n+++ b/app_demo/leak.py\n@@ line 1 @@\n-api_key = "sk-ABCDEFGHIJKLMNOPQRSTUV"\n+api_key = os.environ["API_KEY"]',
        verified: 0,
      }),
    );
    store.close();
    store = null;

    let run;
    let md;
    let json;
    let hashBefore;
    let hashAfter;

    checker.check('export.readonly', () => {
      hashBefore = createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
      run = runExport({ db: dbPath, format: 'md', limit: DEFAULT_LIMIT });
      hashAfter = createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
      assert.equal(hashAfter, hashBefore, '导出后数据库文件的字节发生了变化 —— 导出必须是只读的');
      assert.equal(run.ctx.readonly, true, '应当以只读方式打开库');
      // WAL 模式下 SQLite 打开库时可能生成 -wal/-shm 伴生文件（不是我们写入的数据）。
      // 所以这里只允许这两种伴生文件出现，并且要求库本体字节不变（上面已断言）。
      const leftovers = fs.readdirSync(dir).filter((f) => f !== 'export.db');
      const unexpected = leftovers.filter((f) => !/^export\.db-(wal|shm)$/.test(f));
      assert.equal(unexpected.length, 0, `导出产生了意料之外的文件：${unexpected.join(',')}`);
      // 再导一次必须完全一致：如果导出偷偷改了库，这里就会原形毕露
      const again = runExport({ db: dbPath, format: 'md', limit: DEFAULT_LIMIT });
      const stripTime = (s) => s.replace(/^- 导出时间：.*$/m, '');
      assert.equal(stripTime(again.content), stripTime(run.content), '两次导出结果不一致 —— 导出过程改动了库');
      return `只读打开；库文件 sha256 前后一致（${hashBefore.slice(0, 12)}…），两次导出结果相同（伴生文件最多 ${leftovers.join('/') || '无'}）`;
    });

    checker.check('export.markdown', () => {
      md = run.content;
      const header = '| id | 错误身份 | 根因族 | 路径 | 行号 | 符号 | 修复摘要 | 验证 | 来源 |';
      assert.ok(md.includes(header), '缺少 Markdown 表头（含根因族列）');
      for (const identity of ['KeyError', 'AttributeError', 'IndexError', 'reportOptionalMemberAccess', 'ValueError']) {
        assert.ok(md.includes(identity), `表里缺少身份 ${identity}`);
      }
      assert.ok(md.includes('src/service/user_service.py') && md.includes('app_demo/IndexError-list.py'), '缺少路径列内容');
      assert.ok(/\| 18 \|/.test(md), '缺少行号列内容');
      assert.ok(md.includes('用 get 带默认值，避免外部数据缺键'), '没有使用 # fix: 标记作为修复摘要');
      assert.ok(md.includes('if item is None: / return ""'), '没有从 + 行提炼修复摘要');
      // 根因族：两个不同身份（AttributeError / reportOptionalMemberAccess）应落在同一族里
      assert.ok(md.includes('none-deref'), '缺少根因族列内容');
      assert.ok(run.stats.familyCount.size === 2, `根因族应识别出 2 个，实际 ${[...run.stats.familyCount].join(',')}`);
      return `表头 + ${run.records.length} 行；# fix 标记与 + 行两条摘要路径都生效；根因族 2 个（none-deref 跨两套身份）`;
    });

    checker.check('export.summary-derive', () => {
      const withMarker = deriveSummary('# fix: 先判空再取属性\n--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b');
      assert.equal(withMarker, '先判空再取属性');
      const fromAdded = deriveSummary('--- a/x.py\n+++ b/x.py\n@@ line 3 @@\n-    return item.title\n+    if item is None:\n+        return ""');
      assert.equal(fromAdded, 'if item is None: / return ""');
      const empty = deriveSummary('', 'render');
      assert.ok(empty.includes('未记录修改') && empty.includes('render'), `无 diff 时应退回符号提示，实际：${empty}`);
      const removedOnly = deriveSummary('--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-print(x)');
      assert.ok(removedOnly.startsWith('删除：'), `只有删除行时应给出删除摘要，实际：${removedOnly}`);
      return '三种退化路径（标记 / 新增行 / 只有删除行 / 空 diff）都给出可读摘要';
    });

    checker.check('export.escaping', () => {
      // 含竖线的代码行必须转义，否则 Markdown 表格会错列
      const row = md.split('\n').find((l) => l.startsWith('| 3 |'));
      assert.ok(row, '找不到 IndexError 那一行');
      assert.ok(row.includes('\\|'), '竖线没有被转义');
      // 去掉转义后的竖线再数分隔符：9 列 = 10 个竖线
      const unescaped = row.replace(/\\\|/g, '');
      assert.equal(unescaped.split('|').length - 1, 10, `该行列数不对（竖线转义不完整）：${row}`);
      assert.ok(!row.includes('\n'), '单元格里出现了换行');
      return `含 "a | b" 的行被转义为 \\|；去掉转义后该行仍是 9 列`;
    });

    checker.check('export.family-absent', () => {
      // 老库没有根因族数据时不该硬塞一列空值（表格保持精简）
      const oldPath = path.join(dir, 'no-family.db');
      const oldStore = new DebugMemStore(oldPath);
      oldStore.insertTrace(sampleTrace({ signature: 'old-1', errorFamily: '', pathRel: 'src/x.py', line: 1 }));
      oldStore.close();
      const plain = runExport({ db: oldPath, format: 'md', limit: DEFAULT_LIMIT });
      const headerLine = plain.content.split('\n').find((l) => l.startsWith('| id |')) || '';
      assert.ok(!headerLine.includes('根因族'), `没有根因族数据时表头不应出现该列：${headerLine}`);
      assert.ok(headerLine.startsWith('| id | 错误身份 | 路径 |'), '缺省表头不对');
      return '根因族全为空时自动隐藏该列（适配旧库/未归并）';
    });

    checker.check('export.redact', () => {
      assert.ok(!md.includes('sk-ABCDEFGHIJKLMNOPQRSTUV'), '导出文件里泄露了疑似密钥');
      assert.ok(!md.includes('hunter2hunter2'), '导出文件里泄露了疑似密码');
      assert.ok(!md.includes('dev@example.com'), '导出文件里泄露了邮箱');
      assert.ok(/<SECRET>|<REDACTED>|<EMAIL>/.test(md), '没有看到脱敏占位符（说明脱敏没有真正跑）');
      return 'sk-*、password=、邮箱都被替换成 <SECRET>/<REDACTED>/<EMAIL>';
    });

    checker.check('export.replay-flag', () => {
      assert.ok(md.includes('回放(fixture)'), '回放数据没有在来源列标注');
      assert.ok(md.includes('不得混入 M3 的干预次数对比'), '缺少回放数据的铁律警告');
      assert.ok(md.includes('回放(fixture)**数据') || md.includes('条**回放(fixture)**'), '缺少回放数据条数统计');
      const stats = run.stats;
      assert.equal(stats.replayRows, 1, `回放行数应为 1，实际 ${stats.replayRows}`);
      return `来源列标注「回放(fixture)」，文件头警告含条数（${stats.replayRows} 条）与铁律说明`;
    });

    checker.check('export.json', () => {
      json = runExport({ db: dbPath, format: 'json', limit: DEFAULT_LIMIT }).content;
      const parsed = JSON.parse(json);
      assert.equal(parsed.traces.length, 5, `JSON 轨迹数应为 5，实际 ${parsed.traces.length}`);
      assert.equal(parsed.total, 5);
      assert.equal(parsed.replayRows, 1);
      assert.ok(parsed.readonly === true, 'JSON 里应说明只读打开');
      const first = parsed.traces.find((t) => t.id === 1);
      assert.ok(first && first.identity === 'KeyError' && first.line === 18, 'JSON 缺少身份/行号字段');
      assert.ok(first.fixSummary.includes('get 带默认值'), 'JSON 缺少修复摘要');
      assert.ok(!json.includes('sk-ABCDEFGHIJKLMNOPQRSTUV'), 'JSON 里泄露了疑似密钥');
      return 'JSON 可解析、字段齐全（身份/路径/行号/修复摘要/验证/来源）、同样脱敏';
    });

    checker.check('export.limit', () => {
      const lim = runExport({ db: dbPath, format: 'md', limit: 2 });
      assert.equal(lim.stats.exported, 2, '--limit 没有生效');
      assert.equal(lim.stats.total, 5, '总数应仍然是 5');
      assert.equal(lim.stats.limited, true, '应标记为被截断');
      assert.ok(lim.content.includes('未导出全部'), '截断时文件头必须注明');
      return `--limit 2 → 导出 2/5 条，并在文件头注明"未导出全部"`;
    });

    checker.check('export.empty', () => {
      const emptyPath = path.join(dir, 'empty.db');
      const emptyStore = new DebugMemStore(emptyPath);
      emptyStore.close();
      const empty = runExport({ db: emptyPath, format: 'md', limit: DEFAULT_LIMIT });
      assert.equal(empty.records.length, 0);
      assert.ok(empty.content.includes('暂无轨迹'), '空库应给出"暂无轨迹"而不是空表');
      assert.ok(!empty.content.includes('不得混入 M3'), '空库不该出现回放警告');
      return '空库 → 输出"暂无轨迹"，且不误报回放数据';
    });

    checker.check('export.sorting', () => {
      const order = run.records.map((r) => `${r.identity}|${r.path}|${r.line}`);
      const sorted = [...order].sort();
      assert.deepEqual(order, sorted, '导出顺序应为 错误身份 → 路径 → 行号');
      return `顺序稳定：${order.length} 条按身份/路径/行号排序`;
    });

    checker.check('export.errors', () => {
      assert.throws(() => runExport({ db: path.join(dir, 'nope.db'), format: 'md', limit: 10 }), /数据库不存在/);
      const bogus = path.join(dir, 'bogus.db');
      const raw = new DatabaseSync(bogus);
      raw.exec('CREATE TABLE unrelated (x TEXT)');
      raw.close();
      assert.throws(() => runExport({ db: bogus, format: 'md', limit: 10 }), /没有 traces 表/);
      return '不存在的库与"不是 DebugMem 的库"都给出明确报错（而不是建空库/静默成功）';
    });

    checker.check('no-vscode', () => {
      assertNoVscode(assert);
      return "require.resolve('vscode') 抛错 → 脚本运行在纯 node 下";
    });

    checker.check('cli.parse', () => {
      const parsed = parseArgs(['--db', dbPath, '--format', 'json', '--limit', '7', '--out', path.join(dir, 'o.json')]);
      assert.equal(parsed.format, 'json');
      assert.equal(parsed.limit, 7);
      assert.ok(parsed.out.endsWith('o.json'));
      assert.equal(parseArgs([]).limit, DEFAULT_LIMIT);
      return '参数解析：--db/--format/--limit/--out 生效，默认 limit=1000';
    });

    return reportChecker('[export --self-test] 数据导出自检', checker);
  } finally {
    if (store) {
      try {
        store.close();
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ───────────────────────────── main ─────────────────────────────

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(helpText());
    return 0;
  }
  if (opts.selfTest) {
    warnIfCoreStale();
    process.exitCode = runSelfTest(opts);
    return process.exitCode;
  }
  warnIfCoreStale();
  const { content, stats, ctx } = runExport(opts);
  if (opts.out) {
    fs.writeFileSync(opts.out, content + '\n', 'utf8');
    // 诊断信息走 stderr，stdout 保持纯净（方便 `| less` 或重定向）
    console.error(
      `[export] 已写入 ${opts.out}（${stats.exported}/${stats.total} 条，` +
        `${stats.identityCount.size} 个身份${stats.replayRows ? `，含 ${stats.replayRows} 条回放数据` : ''}）` +
        `${ctx.readonly ? '' : ' · 注意：只读打开失败，已降级为普通打开'}`,
    );
  } else {
    process.stdout.write(content + '\n');
  }
  return 0;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    // 默认只打人话；需要栈时设 DEBUGMEM_DEBUG=1
    cliFail(process.env.DEBUGMEM_DEBUG && e && e.stack ? e.stack : (e && e.message) || String(e));
  }
}

module.exports = {
  DEFAULT_LIMIT,
  REPLAY_SOURCE,
  deriveSummary,
  mdCell,
  mapRows,
  candidateDbPaths,
  resolveDbPath,
  openDatabase,
  readTraces,
  runExport,
  parseArgs,
};
