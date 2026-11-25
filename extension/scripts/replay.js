#!/usr/bin/env node
/**
 * DebugMem 回放装置 —— 模式 A「语法回放」（docs/03 §6.5）。
 *
 * 为什么需要它：等真实重复报错要等好几周，而工期只有 10 周。回放把 fixtures
 * 灌进**真实的解析层 + 存储/检索层**，让"检索与聚类质量"在没有真实数据时也能被验证和回归。
 *
 * 三个用途（只有 A 允许进评估，见 §6.5）：
 *   A. 语法回放（本脚本默认行为）：测召回/排序/聚类质量 ✅
 *   B. 故障注入：在示例工程里重新引入已知 bug，跑完整闭环 → **必须单独汇报并标注"注入实验"**
 *   C. 端到端冒烟：改代码后跑一遍防回归（`--self-test` 就是自动化的 C）
 *
 * 🔴 铁律：回放数据不得混入 M3 的干预次数对比（否则就是自己造数据证明自己有用）。
 *    因此每条回放轨迹都被打上 source='replay-fixture' + session_id='replay' + 固定 created_at，
 *    统计干预次数前必须按 source 过滤掉它们。
 *
 * 设计取舍：刻意 require('../out/core/*.js') 复用编译后的真实解析/存储层，而不是在脚本里重写一份。
 *   重写一份等于测一个假的系统；复用真东西，回放才能当真回归用。代价是必须先编译（out/ 不是源码）。
 *   临时库由 DebugMemStore 创建 —— 它内部就是 node:sqlite 的 `DatabaseSync`（+ FTS5 + 触发器），
 *   建在 os.tmpdir() 下、跑完删除，**绝不碰用户的真实库**。
 *   零运行时依赖：只用 node 内置模块（node:sqlite 由 VS Code 宿主内置，Node 22.5+ 也可直接用）。
 *
 * 用法：
 *   node scripts/replay.js                   # 跑回放并打印报告
 *   node scripts/replay.js --self-test       # 自检（断言全过才 exit 0）
 *   node scripts/replay.js --report r.md     # 报告另存为文件
 *   node scripts/replay.js --json r.json     # 机器可读摘要
 *   node scripts/replay.js --keep            # 保留临时库以便手工翻看
 *   node scripts/replay.js --fixtures other.json
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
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
} = require('./lib/common.js');

/** 契约下限：至少这么多个**不同错误身份**，否则回放没有覆盖度可言 */
const MIN_IDENTITIES = 12;

/**
 * 已知"必须分开"的根因对。第一个是实打实的真实案例：
 * IndexError 的 'list index out of range'（list 下标越界）与
 * 'Replacement index N out of range ...'（str.format 占位符越界）是**两个完全不同的根因**，
 * 只是恰好异常类型相同。若被合并，用户下次查 list 越界会拿到"去数占位符"的错误建议。
 *
 * 这些是按 fixture 名钉死的：fixture 被改名/删掉时自检会直接失败，避免守卫悄悄失效。
 */
const KNOWN_SEPARATION = [
  {
    identity: 'IndexError',
    a: 'IndexError-list-out-of-range',
    b: 'IndexError-format-placeholder',
    why: 'list 下标越界 vs str.format 占位符越界：同一异常类型、不同根因（已知真实案例）',
  },
  { identity: 'SyntaxError', a: 'SyntaxError-unclosed-paren', b: 'SyntaxError-missing-colon', why: '同一异常类型、不同消息，不能合并' },
  { identity: 'TypeError', a: 'TypeError-unsupported-operand', b: 'TypeError-not-subscriptable', why: '操作数类型不匹配 vs 不可下标' },
  {
    identity: 'AttributeError',
    a: 'AttributeError-none-attr',
    b: 'AttributeError-int-missing-attr',
    why: '空引用与"属性真的不存在"不同；类型名是根因核心，必须保留区分',
  },
];

/**
 * 跨体系同根因（提示项，**不由本装置判定**）：同一个 bug 在编辑器静态诊断与运行时
 * 有不同身份，要 identity alias 映射才能合成一条经验（M1 另一路工作）。
 */
const KNOWN_ALIASES = [
  { runtime: 'AttributeError-none-attr', static: 'reportOptionalMemberAccess', note: '对 None 取属性：运行时叫 AttributeError，静态叫 reportOptionalMemberAccess' },
  { runtime: 'NameError-undefined-name', static: 'reportUndefinedVariable', note: '未定义名字（Pylance 版）' },
  { runtime: 'NameError-undefined-name', static: 'F821-undefined-name', note: '未定义名字（Ruff 版）' },
];

// ───────────────────────────── 基础设施 ─────────────────────────────

/** 载入编译产物：复用真实的解析/存储层，而不是在脚本里重写一份（见文件头取舍说明） */
function loadCore() {
  return {
    python: loadCoreModule('python.js'),
    text: loadCoreModule('text.js'),
    store: loadCoreModule('store.js'),
    errors: loadCoreModule('errors.js'),
  };
}

function parseArgs(argv) {
  const opts = {
    selfTest: false,
    keep: false,
    fixtures: path.join(ROOT, 'test', 'fixtures', 'errors.json'),
    report: null,
    json: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') opts.selfTest = true;
    else if (a === '--keep') opts.keep = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--fixtures') opts.fixtures = path.resolve(argv[++i] || '');
    else if (a === '--report') opts.report = path.resolve(argv[++i] || '');
    else if (a === '--json') opts.json = path.resolve(argv[++i] || '');
    else cliFail(`不认识的参数：${a}（--help 看用法）`);
  }
  return opts;
}

// ───────────────────────────── fixtures ─────────────────────────────

function loadFixtures(file) {
  if (!fs.existsSync(file)) cliFail(`找不到 fixtures 文件：${file}`);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    cliFail(`fixtures 不是合法 JSON：${file}\n  ${e.message}`);
  }
  if (!doc || !Array.isArray(doc.fixtures)) cliFail(`fixtures 文件缺少 fixtures 数组：${file}`);
  return doc;
}

/** fixtures 结构校验：格式错在**装载阶段**就报出来，而不是等分析到一半 */
function validateFixtures(doc) {
  const problems = [];
  const seen = new Set();
  const identities = new Set();
  const kinds = { runtime: 0, static: 0 };
  doc.fixtures.forEach((f, i) => {
    const at = `fixtures[${i}]${f && f.name ? `(${f.name})` : ''}`;
    if (!f || typeof f !== 'object') return problems.push(`${at} 不是对象`);
    if (!f.name || typeof f.name !== 'string') problems.push(`${at} 缺少 name`);
    else if (seen.has(f.name)) problems.push(`${at} name 重复`);
    else seen.add(f.name);
    if (f.kind !== 'runtime' && f.kind !== 'static') problems.push(`${at} kind 必须是 runtime 或 static（实际 ${f.kind}）`);
    else kinds[f.kind]++;
    if (!f.expectIdentity || typeof f.expectIdentity !== 'string') problems.push(`${at} 缺少 expectIdentity`);
    else identities.add(f.expectIdentity);
    if (!f.expectGroup || typeof f.expectGroup !== 'string') problems.push(`${at} 缺少 expectGroup（根因组，检索/聚类的地面真值）`);
    if (!f.fixSummary || typeof f.fixSummary !== 'string') problems.push(`${at} 缺少 fixSummary（导出时的"修复摘要"列）`);
    if (!f.fixDiff || typeof f.fixDiff !== 'string') problems.push(`${at} 缺少 fixDiff`);
    if (f.kind === 'runtime') {
      if (!f.stderr || typeof f.stderr !== 'string') problems.push(`${at} runtime fixture 必须有 stderr`);
      if (f.expectParserKind && f.expectParserKind !== 'runtime' && f.expectParserKind !== 'syntax') {
        problems.push(`${at} expectParserKind 只能是 runtime 或 syntax`);
      }
    } else if (f.kind === 'static') {
      if (!f.message || typeof f.message !== 'string') problems.push(`${at} static fixture 必须有 message`);
      if (!f.code || typeof f.code !== 'string') problems.push(`${at} static fixture 必须有 code（rule id）`);
      if (!isWorkspaceRelative(f.pathRel)) problems.push(`${at} pathRel 必须是工作区相对路径（禁盘符/反斜杠）`);
      if (!Number.isInteger(f.line) || f.line <= 0) problems.push(`${at} static fixture 必须有正整数 line`);
    }
    if (f.expectMergeWith && !doc.fixtures.some((o) => o.name === f.expectMergeWith)) {
      problems.push(`${at} expectMergeWith 指向不存在的 fixture：${f.expectMergeWith}`);
    }
  });
  if (identities.size < MIN_IDENTITIES) problems.push(`不同错误身份只有 ${identities.size} 个，契约要求至少 ${MIN_IDENTITIES} 个`);
  if (kinds.runtime === 0) problems.push('必须包含运行时异常类 fixture（kind=runtime）');
  if (kinds.static === 0) problems.push('必须包含静态诊断类 fixture（kind=static）');
  return { problems, identities, kinds };
}

// ───────────────────────────── 灌库 ─────────────────────────────

/**
 * fixture → 轨迹。刻意走**真实**代码路径：
 *  - 运行时：parseTraceback → pySignature → pyErrorIdentity（终端 traceback 链路）
 *  - 静态：normalizeMessage → makeSignature（编辑器诊断链路，身份 = 诊断 code）
 */
function buildRecords(core, fixtures) {
  const { python, text, errors } = core;
  const records = [];
  for (const f of fixtures) {
    const rec = {
      name: f.name,
      kind: f.kind,
      identity: f.expectIdentity,
      group: f.expectGroup,
      fixture: f,
    };

    if (f.kind === 'runtime') {
      const parsed = python.parseTraceback(f.stderr);
      if (!parsed) throw new Error(`fixture ${f.name}：parseTraceback 返回 null（stderr 不是可识别的 traceback？）`);
      if (parsed.exceptionType !== f.expectIdentity) {
        throw new Error(`fixture ${f.name}：解析出的异常类型是 ${parsed.exceptionType}，与 expectIdentity=${f.expectIdentity} 不一致`);
      }
      if (!parsed.userFrame) throw new Error(`fixture ${f.name}：解析不到出错帧（userFrame），回放没法定位`);
      if (f.expectParserKind && parsed.kind !== f.expectParserKind) {
        throw new Error(`fixture ${f.name}：解析器判定 kind=${parsed.kind}，与 expectParserKind=${f.expectParserKind} 不一致`);
      }
      const pathRel = parsed.userFrame.file.replace(/\\/g, '/');
      const ident = python.pyErrorIdentity(parsed);
      rec.parsed = parsed;
      rec.pathRel = pathRel;
      rec.line = parsed.userFrame.line;
      rec.symbol = parsed.userFrame.func;
      rec.messageNorm = parsed.messageTemplate;
      rec.signature = python.pySignature(parsed, text.pathBucket(pathRel));
      rec.trace = {
        signature: rec.signature,
        errorClass: ident.errorClass,
        errorCode: ident.errorCode,
        language: 'python',
        source: REPLAY_SOURCE,
        messageNorm: parsed.messageTemplate,
        // 与真实采集一致：入库前脱敏（捕获层已经做过一次，这里再兜一次，防止 fixture 里混进密钥）
        messageRaw: text.truncate(text.redact(parsed.exceptionMessage || f.stderr.split(/\r?\n/).pop() || ''), 2000),
        pathRel,
        line: parsed.userFrame.line,
        symbolName: parsed.userFrame.func,
        codeBefore: '',
        codeAfter: '',
        fixDiff: f.fixDiff,
        fixFiles: [pathRel],
        verified: 0,
        outcome: 'resolved',
        intervention: { ...ZERO_INTERVENTION },
        skillId: null,
        sessionId: REPLAY_SESSION,
        createdAt: FIXED_CREATED_AT,
      };
    } else {
      const norm = errors.normalizeMessage(f.message);
      const pathRel = f.pathRel.replace(/\\/g, '/');
      // 静态诊断没有 traceback；构造最小 ParsedTraceback 只为走**同一个**身份映射函数，
      // 保证"静态身份 = rule id"这条约定由被测代码本身决定，而不是脚本里另写一遍。
      const asParsed = {
        kind: 'runtime',
        exceptionType: f.code,
        exceptionMessage: f.message,
        messageTemplate: norm,
        frames: [],
        userFrame: null,
        chained: false,
      };
      const ident = python.pyErrorIdentity(asParsed, f.code);
      rec.pathRel = pathRel;
      rec.line = f.line;
      rec.symbol = f.symbol || '';
      rec.messageNorm = norm;
      rec.signature = errors.makeSignature({
        errorClass: ident.errorClass,
        errorCode: ident.errorCode,
        pathBucket: text.pathBucket(pathRel),
        messageNorm: norm,
      });
      rec.trace = {
        signature: rec.signature,
        errorClass: ident.errorClass,
        errorCode: ident.errorCode,
        language: 'python',
        source: `${REPLAY_SOURCE}:${f.source || 'static'}`,
        messageNorm: norm,
        messageRaw: text.truncate(text.redact(f.message), 2000),
        pathRel,
        line: f.line,
        symbolName: rec.symbol,
        codeBefore: '',
        codeAfter: '',
        fixDiff: f.fixDiff,
        fixFiles: [pathRel],
        verified: 0,
        outcome: 'resolved',
        intervention: { ...ZERO_INTERVENTION },
        skillId: null,
        sessionId: REPLAY_SESSION,
        createdAt: FIXED_CREATED_AT,
      };
    }
    records.push(rec);
  }
  return records;
}

// ───────────────────────────── 分析 ─────────────────────────────

function cluster(records) {
  const bySignature = new Map();
  for (const r of records) {
    let g = bySignature.get(r.signature);
    if (!g) {
      g = { signature: r.signature, identities: new Set(), groups: new Set(), traceIds: new Set(), names: [] };
      bySignature.set(r.signature, g);
    }
    g.identities.add(r.identity);
    g.groups.add(r.group);
    g.traceIds.add(r.traceId);
    g.names.push(r.name);
  }
  // 混淆 = 同一个签名组里出现 >1 个身份（跨身份合并），或 >1 个根因组（同身份不同根因合并）
  const confusions = [...bySignature.values()].filter((g) => g.identities.size > 1 || g.groups.size > 1);

  const perIdentity = new Map();
  for (const r of records) {
    let e = perIdentity.get(r.identity);
    if (!e) {
      e = { identity: r.identity, kinds: new Set(), records: [], traceIds: new Set(), signatures: new Set(), groups: new Map() };
      perIdentity.set(r.identity, e);
    }
    e.kinds.add(r.kind);
    e.records.push(r);
    e.traceIds.add(r.traceId);
    e.signatures.add(r.signature);
    const list = e.groups.get(r.group) || [];
    list.push(r);
    e.groups.set(r.group, list);
  }
  return { bySignature, confusions, perIdentity };
}

/** 留一法检索：查询时剔除自身那条轨迹，看"同根因"能否被召回且排在前 */
function runRetrieval(core, store, records) {
  const byTraceId = new Map();
  for (const r of records) if (!byTraceId.has(r.traceId)) byTraceId.set(r.traceId, r);
  const unique = [...byTraceId.values()];

  const rowsByTraceId = new Map();
  for (const r of unique) {
    const hits = store.searchTraces(r.messageNorm, { errorClass: r.identity, limit: 20 });
    const candidates = hits
      .map((h) => byTraceId.get(h.id))
      .filter((c) => c && c.traceId !== r.traceId);
    const sameGroupPeers = unique.filter((o) => o.traceId !== r.traceId && o.group === r.group);
    const top1 = candidates[0] || null;
    rowsByTraceId.set(r.traceId, {
      traceId: r.traceId,
      name: r.name,
      identity: r.identity,
      kind: r.kind,
      group: r.group,
      evaluable: sameGroupPeers.length > 0,
      hitCount: hits.length,
      hitAt1: Boolean(top1) && top1.group === r.group,
      hitAt3: candidates.slice(0, 3).some((c) => c.group === r.group),
      top1: top1 ? { name: top1.name, group: top1.group, identity: top1.identity } : null,
      crossIdentityLeaks: candidates.filter((c) => c.identity !== r.identity).length,
    });
  }
  const rows = [...rowsByTraceId.values()];

  // 按 fixture 名索引（合并的 fixture 共用一条轨迹），供"已知不得合并对"做双向检索检查
  const byName = new Map();
  for (const r of records) if (!byName.has(r.name)) byName.set(r.name, rowsByTraceId.get(r.traceId));

  const evaluable = rows.filter((r) => r.evaluable);
  return {
    rows,
    byName,
    evaluableCount: evaluable.length,
    hit1: evaluable.filter((r) => r.hitAt1).length,
    hit3: evaluable.filter((r) => r.hitAt3).length,
    crossIdentityLeaks: rows.reduce((s, r) => s + r.crossIdentityLeaks, 0),
  };
}

/** 已知"必须分开"的根因对，逐对检查（任一不成立就是回归） */
function checkSeparation(records, retrieval) {
  return KNOWN_SEPARATION.map((pair) => {
    const a = records.find((r) => r.name === pair.a);
    const b = records.find((r) => r.name === pair.b);
    const problems = [];
    if (!a) problems.push(`缺少 fixture ${pair.a}`);
    if (!b) problems.push(`缺少 fixture ${pair.b}`);
    if (a && b) {
      if (a.trace.errorClass !== pair.identity || b.trace.errorClass !== pair.identity) {
        problems.push(`身份不是 ${pair.identity}（实际 ${a.trace.errorClass} / ${b.trace.errorClass}）`);
      }
      if (a.traceId === b.traceId) problems.push('两条 fixture 被去重合并成同一条轨迹');
      if (a.signature === b.signature) problems.push('两条 fixture 的签名相同');
      if (a.group === b.group) problems.push('两条 fixture 的 expectGroup 相同（fixture 标注错了）');
      // 检索方向：只有在对方"库内确实有同根因候选"时，top-1 指向另一组才算误命中
      const ra = retrieval.byName.get(a.name);
      const rb = retrieval.byName.get(b.name);
      if (ra && rb && ra.evaluable && ra.top1 && ra.top1.group === b.group) {
        problems.push(`检索 ${a.name} 的 top-1 误命中另一根因组（${rb.name}）`);
      }
      if (ra && rb && rb.evaluable && rb.top1 && rb.top1.group === a.group) {
        problems.push(`检索 ${b.name} 的 top-1 误命中另一根因组（${ra.name}）`);
      }
    }
    return { pair, a, b, problems, ok: problems.length === 0 };
  });
}

// ───────────────────────────── 执行 ─────────────────────────────

/**
 * 完整跑一遍回放：临时库 → 灌 fixtures → 聚类 → 留一检索 → 清理。
 * 库放 os.tmpdir()，跑完删掉（--keep 才保留），绝不动用户的真实库。
 */
function executeReplay(core, fixtures, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-replay-'));
  const dbPath = path.join(dir, 'replay.db');
  let store;
  try {
    store = new core.store.DebugMemStore(dbPath);
    const records = buildRecords(core, fixtures);
    for (const r of records) r.traceId = store.insertTrace(r.trace);
    const clustering = cluster(records);
    const retrieval = runRetrieval(core, store, records);
    const separation = checkSeparation(records, retrieval);
    return {
      dir,
      dbPath,
      kept: Boolean(opts.keep),
      fixturesCount: fixtures.length,
      traceCount: store.countTraces(),
      records,
      clustering,
      retrieval,
      separation,
    };
  } finally {
    if (store) {
      try {
        store.close();
      } catch {
        /* 关闭失败不影响清理 */
      }
    }
    if (!opts.keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ───────────────────────────── 报告 ─────────────────────────────

function buildReport(core, doc, run) {
  const { perIdentity, confusions, bySignature } = run.clustering;
  const identityKinds = { runtime: 0, static: 0 };
  for (const e of perIdentity.values()) for (const k of e.kinds) identityKinds[k]++;

  const mergedFixtures = run.records.filter((r) => run.records.some((o) => o !== r && o.name === r.fixture.expectMergeWith)).length;
  const evaluated = run.retrieval;
  const lines = [];
  const push = (...xs) => lines.push(...xs);

  push('# DebugMem 回放报告（模式 A · 语法回放）', '');
  push(`- fixtures：\`${path.relative(ROOT, doc.__file).replace(/\\/g, '/')}\`（${run.fixturesCount} 条 / ${perIdentity.size} 个错误身份）`);
  push(`- 覆盖：运行时异常 ${identityKinds.runtime} 个身份 · 静态诊断 ${identityKinds.static} 个身份`);
  push(`- 临时库：\`${run.dbPath}\`（${run.kept ? '--keep 已保留' : '跑完已删除'}）`);
  push('- 链路：fixtures → `src/core/python.ts` 解析/模板化 → `src/core/store.ts`（node:sqlite + FTS5）检索');
  push(`- 报告生成时间：${new Date().toISOString()}（回放数据自身 created_at 固定为 ${FIXED_CREATED_AT}，保证可复现）`);
  push('');

  // —— 概览 ——
  push('## 一、概览', '');
  push(`- 入库轨迹：**${run.traceCount}** 条（fixture ${run.fixturesCount} 条${mergedFixtures > 0 ? `，其中 ${mergedFixtures} 条因"同根因 + 同路径桶 + 同符号"被签名去重按预期合并` : ''}）`);
  push(`- 签名组：${bySignature.size} 个；身份混淆：**${confusions.length}** 处`);
  push(
    `- 留一法检索（同身份类内）：可评估 ${evaluated.evaluableCount} 条，recall@1 = ${evaluated.hit1}/${evaluated.evaluableCount}` +
      `，recall@3 = ${evaluated.hit3}/${evaluated.evaluableCount}，跨身份泄漏 ${evaluated.crossIdentityLeaks} 次`,
  );
  push('');

  // —— 逐身份聚类 ——
  push('## 二、按身份聚类（每个身份被分成几组）', '');
  const idw = Math.max(displayWidth('错误身份'), ...[...perIdentity.keys()].map((s) => displayWidth(s))) + 2;
  push(
    `${pad('错误身份', idw)}${pad('类别', 8)}${pad('fixtures', 10)}${pad('轨迹数', 8)}${pad('签名组', 8)}组内分布`,
  );
  push(`${'-'.repeat(idw + 8 + 10 + 8 + 8)}${'-'.repeat(30)}`);
  const sortedIdentities = [...perIdentity.values()].sort((a, b) => a.identity.localeCompare(b.identity));
  for (const e of sortedIdentities) {
    const kindLabel = [...e.kinds].map((k) => (k === 'runtime' ? '运行时' : '静态')).join('+');
    const detail = [...e.groups.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([group, recs]) => `${group.split('/').slice(1).join('/')}×${recs.length}`)
      .join(' | ');
    push(
      `${pad(e.identity, idw)}${pad(kindLabel, 8)}${pad(e.records.length, 10)}${pad(e.traceIds.size, 8)}${pad(e.signatures.size, 8)}${detail}`,
    );
  }
  push('');
  push('> 签名 = `异常类型|符号|路径桶|消息模板`：**故意含位置**（"同一个函数的同一个报错"才是合并粒度）。');
  push('> 所以「签名组 > 1」通常是正常的跨位置留档；真正的异常是"同一根因、同一位置却被拆成多组"（模板化不稳），');
  push('> 自检项 `cluster.group-coverage` 卡的就是这一条。第三节的「已知必须分开」则反过来卡"不同根因被合并"。');
  push('');

  // —— 混淆检查 ——
  push('## 三、身份混淆检查', '');
  if (confusions.length === 0) {
    push(`- ✔ 跨身份合并：**0 处**（签名里含错误身份，跨身份不会互相吞并）`);
    push(`- ✔ 同身份内不同根因合并：**0 处**`);
  } else {
    push(`- ✘ 发现 **${confusions.length}** 处混淆（同一个签名组里混进了不同身份或不同根因组）：`);
    for (const g of confusions) {
      push(`  - 身份 ${[...g.identities].join(' / ')}；根因组 ${[...g.groups].join(' / ')}；成员 ${g.names.join('、')}`);
    }
  }
  push('');
  push('已知"必须分开"的真实案例（按 fixture 名钉死，删改 fixture 会让自检失败）：');
  for (const item of run.separation) {
    const aMsg = item.a ? item.a.messageNorm : '(缺失)';
    const bMsg = item.b ? item.b.messageNorm : '(缺失)';
    const mark = item.ok ? '✔ 未合并' : `✘ 出问题：${item.problems.join('；')}`;
    push(`  - ${mark} · **${item.pair.identity}**`);
    push(`      A \`${item.pair.a}\`：${aMsg}`);
    push(`      B \`${item.pair.b}\`：${bMsg}`);
    push(`      理由：${item.pair.why}`);
  }
  push('');

  // —— 检索质量 ——
  push('## 四、检索质量（留一法：查询时剔除自身轨迹，同身份类内检索）', '');
  push(
    `- 可评估 ${evaluated.evaluableCount} / ${run.traceCount} 条轨迹；` +
      `recall@1 = **${evaluated.hit1}/${evaluated.evaluableCount}**，recall@3 = **${evaluated.hit3}/${evaluated.evaluableCount}**，` +
      `跨身份泄漏 **${evaluated.crossIdentityLeaks}** 次`,
  );
  const notEvaluable = evaluated.rows.filter((r) => !r.evaluable);
  push(`- 不可评估 ${notEvaluable.length} 条：库内没有第二条"同根因但不同位置"的独立轨迹（单例，或已被去重合并），排序无从比较`);
  push('');
  push('逐条结果：');
  const evalRows = evaluated.rows.filter((r) => r.evaluable).sort((a, b) => a.name.localeCompare(b.name));
  for (const r of evalRows) {
    const mark = r.hitAt1 ? '✔' : r.hitAt3 ? '△' : '✘';
    const top = r.top1 ? `${r.top1.name}（${r.top1.group}）` : '(无命中)';
    push(`  ${mark} ${r.name} → top-1: ${top}${r.hitCount === 0 ? '  [FTS 无命中]' : ''}`);
  }
  if (evalRows.length === 0) push('  （没有可评估项：fixtures 里缺少"同根因、不同位置"的成对样本）');
  push('');
  push('> 这里量的是"同根因能不能被召回、排序能不能把同根因排在前面"，**不是**效果评估，也不进 M3 指标。');
  push('');

  // —— 数据口径 ——
  push('## 五、数据口径（必读）', '');
  push('- 用途：模式 A 语法回放 —— 只用于检索/聚类质量测试与回归，**不是**效果评估。');
  push(
    '- 铁律：**回放数据不得混入 M3 的干预次数对比**。灌库时已打标 ' +
      `\`source='${REPLAY_SOURCE}'\`、\`session_id='${REPLAY_SESSION}'\`、固定 \`created_at\`；` +
      '统计干预次数/复用率前必须先按 `source` 过滤掉回放行。',
  );
  push('- 模式 B（故障注入）必须在报告里**单独汇报并标注"注入实验"**；模式 C（端到端冒烟）只作测试用，不进任何指标。');
  push('- 临时库建在 `os.tmpdir()` 下，跑完即删；本装置**不会**打开或修改用户的真实库。');
  push('');

  // —— 跨体系同根因 ——
  push('## 六、跨体系同根因（提示项，不在本装置判定范围）', '');
  push('同一个根因在编辑器静态诊断与运行时有不同身份，需要 identity alias 映射后才能合成一条经验：');
  for (const alias of KNOWN_ALIASES) {
    push(`  - \`${alias.runtime}\` ⟷ \`${alias.static}\`：${alias.note}`);
  }
  push('');
  push('> 未归并时，同一问题会被沉淀成两条互不相干的经验，复用率被永久稀释（docs/02 §13.7）。');
  push('');

  return lines.join('\n');
}

function buildJson(run) {
  const { perIdentity, confusions, bySignature } = run.clustering;
  const identityKinds = { runtime: 0, static: 0 };
  for (const e of perIdentity.values()) for (const k of e.kinds) identityKinds[k]++;
  return {
    source: REPLAY_SOURCE,
    fixtures: run.fixturesCount,
    identities: perIdentity.size,
    identityKinds,
    traces: run.traceCount,
    signatureGroups: bySignature.size,
    confusions: confusions.map((g) => ({
      identities: [...g.identities],
      groups: [...g.groups],
      fixtures: g.names,
    })),
    separation: run.separation.map((s) => ({ identity: s.pair.identity, a: s.pair.a, b: s.pair.b, ok: s.ok, problems: s.problems })),
    retrieval: {
      evaluable: run.retrieval.evaluableCount,
      recallAt1: run.retrieval.evaluableCount ? run.retrieval.hit1 / run.retrieval.evaluableCount : 0,
      recallAt3: run.retrieval.evaluableCount ? run.retrieval.hit3 / run.retrieval.evaluableCount : 0,
      crossIdentityLeaks: run.retrieval.crossIdentityLeaks,
    },
  };
}

// ───────────────────────────── 自检 ─────────────────────────────

function runSelfTest(core, doc, opts) {
  const assert = require('node:assert/strict');
  const checker = createChecker();
  const { python, text, errors } = core;

  let validation;
  let run;
  let report;

  checker.check('fixtures.schema', () => {
    validation = validateFixtures(doc);
    assert.equal(validation.problems.length, 0, `fixtures 结构有问题：\n    - ${validation.problems.join('\n    - ')}`);
    assert.ok(validation.identities.size >= MIN_IDENTITIES, `身份数 ${validation.identities.size} < ${MIN_IDENTITIES}`);
    assert.ok(validation.kinds.runtime > 0 && validation.kinds.static > 0, '必须同时包含运行时异常与静态诊断两类 fixture');
    return `${doc.fixtures.length} 条 fixture / ${validation.identities.size} 个身份（运行时 ${validation.kinds.runtime} 条 · 静态 ${validation.kinds.static} 条）`;
  });

  checker.check('fixtures.parse', () => {
    let runtimeOk = 0;
    for (const f of doc.fixtures) {
      if (f.kind !== 'runtime') continue;
      const p = python.parseTraceback(f.stderr);
      assert.ok(p, `${f.name}: parseTraceback 返回 null`);
      assert.equal(p.exceptionType, f.expectIdentity, `${f.name}: 异常类型不符`);
      assert.ok(p.userFrame, `${f.name}: 未定位到出错帧`);
      assert.ok(isWorkspaceRelative(p.userFrame.file.replace(/\\/g, '/')), `${f.name}: 帧路径不是工作区相对路径（${p.userFrame.file}）`);
      if (f.expectParserKind) assert.equal(p.kind, f.expectParserKind, `${f.name}: parser kind 不符`);
      if (f.expectLine !== undefined) assert.equal(p.userFrame.line, f.expectLine, `${f.name}: 行号不符`);
      if (f.expectSymbol !== undefined) assert.equal(p.userFrame.func, f.expectSymbol, `${f.name}: 符号不符`);
      runtimeOk++;
    }
    let staticOk = 0;
    for (const f of doc.fixtures) {
      if (f.kind !== 'static') continue;
      const asParsed = {
        kind: 'runtime',
        exceptionType: f.code,
        exceptionMessage: f.message,
        messageTemplate: errors.normalizeMessage(f.message),
        frames: [],
        userFrame: null,
        chained: false,
      };
      const ident = python.pyErrorIdentity(asParsed, f.code);
      assert.equal(ident.errorClass, f.code, `${f.name}: 静态身份必须等于 rule id`);
      assert.equal(ident.errorCode, f.code, `${f.name}: 静态错误码必须等于 rule id`);
      assert.ok(isWorkspaceRelative(f.pathRel), `${f.name}: pathRel 不是工作区相对路径`);
      staticOk++;
    }
    return `运行时 ${runtimeOk}/${runtimeOk} 解析一致 · 静态 ${staticOk}/${staticOk} 身份映射一致`;
  });

  checker.check('replay.run', () => {
    run = executeReplay(core, doc.fixtures, { keep: opts.keep });
    assert.ok(run.traceCount > 0, '临时库里没有任何轨迹');
    assert.ok(run.traceCount <= doc.fixtures.length, '入库轨迹数不应多于 fixture 数');
    return `入库 ${run.traceCount} 条轨迹（fixture ${doc.fixtures.length} 条）· 签名组 ${run.clustering.bySignature.size} 个`;
  });

  checker.check('dedupe.merge', () => {
    const pairs = doc.fixtures.filter((f) => f.expectMergeWith);
    assert.ok(pairs.length > 0, 'fixtures 里没有 expectMergeWith 标注，测不到去重合并');
    for (const f of pairs) {
      const a = run.records.find((r) => r.name === f.name);
      const b = run.records.find((r) => r.name === f.expectMergeWith);
      assert.ok(a && b, `${f.name}: 找不到合并对象 ${f.expectMergeWith}`);
      assert.equal(a.traceId, b.traceId, `${f.name} 与 ${b.name} 应合并为同一条轨迹（同根因只差变量名/文件名）`);
    }
    return `${pairs.map((f) => `${f.name} → ${f.expectMergeWith}`).join('；')}：已合并为同一条轨迹`;
  });

  checker.check('dedupe.idempotent', () => {
    // 同一条轨迹插两次：库里应当还是一条（否则真实的重复报错会把库撑爆）
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-replay-idem-'));
    let store;
    try {
      store = new core.store.DebugMemStore(path.join(dir, 'idem.db'));
      const sample = run.records[0].trace;
      const id1 = store.insertTrace(sample);
      const id2 = store.insertTrace({ ...sample, createdAt: new Date().toISOString() });
      assert.equal(id1, id2, '相同 signature 的重复插入应返回同一个 id');
      assert.equal(store.countTraces(), 1, '重复插入不应新增轨迹');
      return `同 signature 插两次 → id 相同（${id1}）、轨迹数仍为 1`;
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
  });

  checker.check('cluster.purity', () => {
    assert.equal(run.clustering.confusions.length, 0, `存在 ${run.clustering.confusions.length} 处身份/根因混淆`);
    for (const g of run.clustering.bySignature.values()) {
      assert.equal(g.identities.size, 1, `签名组 ${g.signature} 混进了多个身份：${[...g.identities].join(',')}`);
      assert.equal(g.groups.size, 1, `签名组 ${g.signature} 混进了多个根因组：${[...g.groups].join(',')}`);
    }
    return `${run.clustering.bySignature.size} 个签名组，组内身份与根因组均唯一`;
  });

  checker.check('cluster.group-coverage', () => {
    // 签名 = 异常类型|符号|路径桶|消息模板 —— 刻意**含位置**（"同一个函数的同一个报错"才是合并粒度）。
    // 所以这里断言的是：同一根因组里，凡位置（路径桶+符号）相同的 fixture，必须落进同一个签名组；
    // 位置不同的各成一组是设计预期，不是模板化不稳定。
    const { text } = core;
    let locations = 0;
    for (const e of run.clustering.perIdentity.values()) {
      for (const [group, recs] of e.groups.entries()) {
        const byLocation = new Map();
        for (const r of recs) {
          const key = `${text.pathBucket(r.pathRel)}|${r.symbol}`;
          const set = byLocation.get(key) || new Set();
          set.add(r.signature);
          byLocation.set(key, set);
        }
        for (const [key, sigs] of byLocation.entries()) {
          assert.equal(sigs.size, 1, `根因组 ${group} 在位置 ${key} 上被拆成了 ${sigs.size} 个签名组（模板化不稳定？）`);
          locations++;
        }
      }
    }
    return `${locations} 个"根因组 × 位置"组合都只对应 1 个签名组（同位置同根因必定合并；跨位置分开是预期）`;
  });

  checker.check('known.separation', () => {
    const required = run.separation.find((s) => s.pair.a === 'IndexError-list-out-of-range');
    assert.ok(required, '缺少 IndexError 的已知真实案例守卫（list index vs Replacement index）');
    for (const item of run.separation) {
      assert.ok(item.ok, `${item.pair.a} vs ${item.pair.b}：${item.problems.join('；')}`);
    }
    const first = run.separation[0];
    return (
      `${run.separation.length} 对已确认未合并；` +
      `IndexError 已知案例：'${first.a.messageNorm}' ≠ '${first.b.messageNorm}'`
    );
  });

  checker.check('retrieval.recall', () => {
    const r = run.retrieval;
    assert.ok(r.evaluableCount >= 8, `可评估样本只有 ${r.evaluableCount} 条，太少（twin 样本不够）`);
    assert.equal(r.crossIdentityLeaks, 0, `出现 ${r.crossIdentityLeaks} 次跨身份检索泄漏（类内检索失效）`);
    assert.equal(r.hit1, r.evaluableCount, `recall@1 = ${r.hit1}/${r.evaluableCount}，同根因没有排到第一`);
    assert.equal(r.hit3, r.evaluableCount, `recall@3 = ${r.hit3}/${r.evaluableCount}`);
    const misses = r.rows.filter((x) => x.evaluable && !x.hitAt1);
    assert.equal(misses.length, 0, `未命中：${misses.map((m) => `${m.name}→${m.top1 ? m.top1.name : '(无)'}`).join('、')}`);
    return `可评估 ${r.evaluableCount} 条：recall@1 ${r.hit1}/${r.evaluableCount}、recall@3 ${r.hit3}/${r.evaluableCount}、跨身份泄漏 0`;
  });

  checker.check('retrieval.known-case', () => {
    // 双向检查：查 list 越界不能拿到 format 占位符（反之亦然）
    const listRow = run.retrieval.byName.get('IndexError-list-out-of-range');
    const fmtRow = run.retrieval.byName.get('IndexError-format-placeholder');
    assert.ok(listRow && fmtRow, '缺少 IndexError 两个根因的 fixture');
    assert.ok(listRow.evaluable && fmtRow.evaluable, 'IndexError 两个根因都应可评估（需要 twin 样本）');
    assert.notEqual(listRow.top1 && listRow.top1.group, fmtRow.group, 'list 越界查询误命中了 format 占位符');
    assert.notEqual(fmtRow.top1 && fmtRow.top1.group, listRow.group, 'format 占位符查询误命中了 list 越界');
    return `list 越界 top-1 = ${listRow.top1.name}；format 占位符 top-1 = ${fmtRow.top1.name}（互不误命中）`;
  });

  checker.check('temp.cleanup', () => {
    const dir = run.dir;
    if (run.kept) {
      assert.ok(fs.existsSync(dir), '--keep 时临时库应保留');
      return `--keep：临时库保留在 ${dir}`;
    }
    assert.equal(fs.existsSync(dir), false, `临时目录没有清干净：${dir}`);
    return '临时库与 -wal/-shm 已随目录删除';
  });

  checker.check('no-vscode', () => {
    // vscode 不是真实 node 模块（由扩展宿主注入），所以 require.resolve 必然抛错。
    // 断言它抛错 = 断言回放确实跑在纯 node 下，而不是偷偷依赖了宿主 API。
    assertNoVscode(assert);
    return "require.resolve('vscode') 抛错 → 脚本运行在纯 node 下";
  });

  checker.check('report.contents', () => {
    report = buildReport(core, withFilePath(doc, opts.fixtures), run);
    assert.ok(report.length > 1200, `报告太短（${report.length} 字符），像是没生成内容`);
    for (const needle of ['## 二、按身份聚类', '## 三、身份混淆检查', '## 四、检索质量', '## 五、数据口径']) {
      assert.ok(report.includes(needle), `报告缺少小节：${needle}`);
    }
    assert.ok(report.includes('list index out of range'), '报告里没有出现 IndexError 已知真实案例的消息文本');
    assert.ok(report.includes('Replacement index'), '报告里没有出现 Replacement index 的消息文本');
    assert.ok(report.includes(REPLAY_SOURCE), '报告里没有声明回放数据的 source 标记');
    return `报告 ${report.length} 字符，含全部小节与 IndexError 已知案例`;
  });

  // —— 输出 ——
  return reportChecker('[replay --self-test] 回放装置自检（模式 A/C）', checker);
}

/** 报告里要显示 fixtures 的相对路径，顺手把文件路径挂到 doc 上（不污染 fixtures 本体结构） */
function withFilePath(doc, file) {
  return { ...doc, __file: file };
}

// ───────────────────────────── main ─────────────────────────────

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        '用法：node scripts/replay.js [选项]',
        '  --self-test            跑自检，断言全过才 exit 0',
        '  --fixtures <file>      指定 fixtures（默认 test/fixtures/errors.json）',
        '  --report <file.md>     把报告另存为文件',
        '  --json <file.json>     另存机器可读摘要',
        '  --keep                 保留临时库（默认跑完删除）',
      ].join('\n'),
    );
    return 0;
  }

  const core = loadCore();
  warnIfCoreStale();
  const doc = loadFixtures(opts.fixtures);
  const validation = validateFixtures(doc);
  if (validation.problems.length > 0) {
    cliFail(`fixtures 结构有问题：\n  - ${validation.problems.join('\n  - ')}`);
  }

  if (opts.selfTest) {
    // 自检优先用 --keep，好让人能进去翻库；默认仍是删掉
    const code = runSelfTest(core, doc, opts);
    process.exitCode = code;
    return code;
  }

  const run = executeReplay(core, doc.fixtures, { keep: opts.keep });
  const report = buildReport(core, withFilePath(doc, opts.fixtures), run);
  console.log(report);
  if (opts.report) {
    fs.writeFileSync(opts.report, report + '\n', 'utf8');
    console.log(`\n[replay] 报告已写入 ${opts.report}`);
  }
  if (opts.json) {
    fs.writeFileSync(opts.json, JSON.stringify(buildJson(run), null, 2) + '\n', 'utf8');
    console.log(`[replay] 摘要已写入 ${opts.json}`);
  }
  return 0;
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    // 默认只打人话；需要栈时设 DEBUGMEM_DEBUG=1（否则真正有用的提示会被栈淹掉）
    cliFail(process.env.DEBUGMEM_DEBUG && e && e.stack ? e.stack : (e && e.message) || String(e));
  }
}

module.exports = {
  KNOWN_SEPARATION,
  MIN_IDENTITIES,
  REPLAY_SOURCE,
  displayWidth,
  validateFixtures,
  buildRecords,
  loadCore,
};
