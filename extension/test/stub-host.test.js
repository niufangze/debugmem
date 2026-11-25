/**
 * 桩宿主测试（**不是**真实 VS Code，务必这样标注）。
 *
 * 为什么需要它：本机执行环境是受限沙箱，VS Code GUI 进程起不来（主进程秒退、连 logs 都不生成），
 * 所以无法用 @vscode/test-electron 跑真实宿主。退而求其次：把 vscode 模块换成最小桩，
 * 直接跑 extension.js 的 activate 与采集状态机。
 *
 * 它能证明什么：
 *   - activate() 的调用顺序正确、用到的 API 确实存在于我们的使用方式里（拼错/漏参数会立刻炸）；
 *   - 采集状态机（报错出现 → 编辑 → 报错消失 → 落库）这条主链路是通的；
 *   - 去重、看板计数、CodeAction 查询这些副作用符合预期。
 * 它**不能**证明：真实事件时序、VS Code 版本差异、UI 呈现效果。
 * 真实宿主验证命令写在 docs/03 的"未完成的验证"一节，需要你在本机双击运行一次。
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');

// ————————————————— 最小 vscode 桩 —————————————————
function makeVscodeStub(state) {
  class EventEmitter {
    constructor() { this.listeners = []; }
    get event() { return (fn) => { this.listeners.push(fn); return { dispose: () => { this.listeners = this.listeners.filter((f) => f !== fn); } }; }; }
    fire(v) { for (const f of [...this.listeners]) f(v); }
    dispose() { this.listeners = []; }
  }

  class Uri {
    constructor(fsPath) { this.fsPath = fsPath; this.path = fsPath.replace(/\\/g, '/'); this.scheme = 'file'; }
    toString() { return 'file:///' + this.path.replace(/^\/+/, ''); }
    static file(p) { return new Uri(p); }
    static parse(s) { return new Uri(s.replace(/^file:\/\/\//, '')); }
  }
  class Position { constructor(line, character) { this.line = line; this.character = character; } }
  class Range {
    constructor(a, b, c, d) {
      if (typeof a === 'number') { this.start = new Position(a, b); this.end = new Position(c, d); }
      else { this.start = a; this.end = b; }
    }
  }
  class Diagnostic {
    constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity ?? 0; }
  }
  class CodeAction {
    constructor(title, kind) { this.title = title; this.kind = kind; this.command = undefined; this.diagnostics = undefined; this.isPreferred = false; }
  }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  class ThemeIcon { constructor(id) { this.id = id; } }

  const onDidChangeDiagnostics = new EventEmitter();
  const onDidChangeTextDocument = new EventEmitter();
  const onDidChangeTextEditorSelection = new EventEmitter();
  const onDidStartTerminalShellExecution = new EventEmitter();

  const stub = {
    version: '1.113.0-stub',
    Uri, Range, Position, Diagnostic, CodeAction, TreeItem, ThemeIcon,
    EventEmitter,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CodeActionKind: { QuickFix: { value: 'quickfix' } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    env: { openExternal: async () => true },
    languages: {
      onDidChangeDiagnostics: onDidChangeDiagnostics.event,
      getDiagnostics: (uri) => {
        if (!uri) return [...state.diagnostics.entries()].map(([k, v]) => [Uri.parse(k), v]);
        return state.diagnostics.get(uri.toString()) ?? [];
      },
      registerCodeActionsProvider: (selector, provider) => { state.codeActionProvider = provider; return { dispose() {} }; },
    },
    workspace: {
      onDidChangeTextDocument: onDidChangeTextDocument.event,
      get textDocuments() { return state.documents; },
      getWorkspaceFolder: () => ({ uri: Uri.file(state.wsRoot), name: 'ws', index: 0 }),
      asRelativePath: (uri) => (uri.path ?? String(uri)).replace(state.wsRoot.replace(/\\/g, '/') + '/', ''),
      getConfiguration: () => ({ get: (k, d) => state.config[k] ?? d }),
      fs: { createDirectory: async () => undefined },
    },
    window: {
      onDidChangeTextEditorSelection: onDidChangeTextEditorSelection.event,
      onDidStartTerminalShellExecution: onDidStartTerminalShellExecution.event,
      get activeTextEditor() { return state.activeEditor; },
      createStatusBarItem: () => { const i = { text: '', tooltip: '', command: '', show() { state.statusBarShown = true; }, dispose() {} }; state.statusItem = i; return i; },
      showInformationMessage: async (msg, ...actions) => { state.messages.push(msg); return state.userAnswer ?? undefined; },
      setStatusBarMessage: (m) => state.messages.push(m),
      registerTreeDataProvider: (id, provider) => { state.treeProvider = provider; return { dispose() {} }; },
    },
    commands: {
      registerCommand: (id, fn) => { state.commands.set(id, fn); return { dispose() {} }; },
      executeCommand: async (id) => (id === 'vscode.executeDocumentSymbolProvider' ? state.symbols : undefined),
    },
    // 暴露内部事件通道给测试
    __emitters: { onDidChangeDiagnostics, onDidChangeTextDocument, onDidChangeTextEditorSelection, onDidStartTerminalShellExecution },
  };
  return stub;
}

// ————————————————— 装上桩 —————————————————
const state = {
  wsRoot: path.join(os.tmpdir(), 'debugmem-ws'),
  diagnostics: new Map(),
  documents: [],
  symbols: [],
  config: { 'capture.minCaseMs': 0, 'capture.autoCommit': false, 'capture.contextLines': 5 },
  messages: [],
  commands: new Map(),
  userAnswer: '记录这条经验',
  activeEditor: undefined,
  statusItem: undefined,
  statusBarShown: false,
  codeActionProvider: undefined,
  treeProvider: undefined,
};
const stub = makeVscodeStub(state);

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return stub;
  return origLoad.apply(this, arguments);
};

// ————————————————— 测试主体 —————————————————
(async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-activate-'));
  fs.mkdirSync(state.wsRoot, { recursive: true });

  const extension = require('../out/extension.js');
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: storageDir, path: storageDir },
  };

  // —— 1. activate 不抛异常，且声明的东西都注册了 ——
  extension.activate(context);
  await new Promise((r) => setTimeout(r, 100)); // 等 createDirectory().then 里的异步初始化
  assert.ok(state.statusItem, '状态栏未创建');
  assert.ok(state.commands.has('debugmem.showTraces'), '命令未注册');
  assert.ok(state.codeActionProvider, 'CodeAction provider 未注册');
  assert.ok(state.treeProvider, 'TreeView provider 未注册');
  console.log('[stub] PASS activate() 完成，命令/视图/状态栏/CodeAction 均已注册');

  // —— 2. 采集主链路：报错出现 → 编辑 → 报错消失 → 落库 ——
  const uri = stub.Uri.file(path.join(state.wsRoot, 'src', 'service', 'user_service.py'));
  const doc = {
    uri,
    getText: () => 'def to_dto(u):\n    return {"n": u.name}\n',
    lineCount: 2,
    lineAt: (i) => ({ text: ['def to_dto(u):', '    return {"n": u.name}'][i] ?? '' }),
  };
  state.documents = [doc];
  state.activeEditor = { selection: { active: { line: 1 } }, document: doc };

  const diag = new stub.Diagnostic(new stub.Range(1, 15, 1, 20), "AttributeError: 'NoneType' object has no attribute 'name'", 0);
  diag.source = 'pyright';
  state.diagnostics.set(uri.toString(), []);
  stub.__emitters.onDidChangeDiagnostics.fire({ uris: [uri] }); // 基线：无报错

  state.diagnostics.set(uri.toString(), [diag]);
  stub.__emitters.onDidChangeDiagnostics.fire({ uris: [uri] }); // 报错出现 → 开 case
  console.log('[stub] PASS 报错事件已消费（开 case）');

  // 模拟用户改了两轮：连打两次（同一突发），间隔 1.1s 后再打一次（第二个突发）
  stub.__emitters.onDidChangeTextDocument.fire({ document: doc, contentChanges: [{}] });
  await new Promise((r) => setTimeout(r, 5));
  stub.__emitters.onDidChangeTextDocument.fire({ document: doc, contentChanges: [{}] });
  await new Promise((r) => setTimeout(r, 1100)); // 跨过 1s 的"突发"边界
  stub.__emitters.onDidChangeTextDocument.fire({ document: doc, contentChanges: [{}] });

  // 报错消失 → 收尾（minCaseMs 已通过配置设为 0，所以立即满足）
  doc.getText = () => 'def to_dto(u):\n    if u is None:\n        return None\n    return {"n": u.name}\n';
  doc.lineCount = 4;
  doc.lineAt = (i) => ({ text: ['def to_dto(u):', '    if u is None:', '        return None', '    return {"n": u.name}'][i] ?? '' });
  state.diagnostics.set(uri.toString(), []);
  stub.__emitters.onDidChangeDiagnostics.fire({ uris: [uri] });
  await new Promise((r) => setTimeout(r, 150));

  // 校验：库文件已建立，且真的写进去了一条
  const dbPath = path.join(storageDir, 'debugmem.db');
  assert.ok(fs.existsSync(dbPath), '数据库文件未创建');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare('SELECT error_class, error_family, path_rel, line, verified, outcome, intervention, fix_diff FROM traces').all();
  assert.equal(rows.length, 1, `期望落库 1 条，实际 ${rows.length} 条`);
  const r = rows[0];
  console.log('[stub] 落库内容:', JSON.stringify({
    error_class: r.error_class, path_rel: r.path_rel, line: r.line, verified: r.verified, outcome: r.outcome,
  }));
  assert.equal(r.error_class, 'AttributeError', '开放类：错误身份应是异常类型原文，不再压成封闭 5 类');
  assert.equal(
    r.error_family,
    'null-deref',
    "根因族应为空值解引用——这是跨'静态诊断/运行时异常'两套体系归并的关键（docs/02 §13.7）",
  );
  assert.ok(r.path_rel.includes('user_service.py'), '路径应为工作区相对路径: ' + r.path_rel);
  assert.equal(r.line, 2);
  assert.equal(r.outcome, 'resolved');

  const iv = JSON.parse(r.intervention);
  assert.equal(iv.editBursts, 2, `编辑突发应为 2，实际 ${iv.editBursts}`);
  assert.ok(iv.timeToGreenMs >= 0);
  assert.ok(r.fix_diff.includes('u is None'), '应捕获到修复 diff: ' + r.fix_diff.slice(0, 120));
  console.log('[stub] PASS 采集闭环：class/path/line/diff/干预指标 全部正确');

  // —— 3. 去重：同一报错再发生一次不应插新行 ——
  const before = db.prepare('SELECT COUNT(*) c FROM traces').get().c;
  state.diagnostics.set(uri.toString(), [diag]);
  stub.__emitters.onDidChangeDiagnostics.fire({ uris: [uri] });
  stub.__emitters.onDidChangeTextDocument.fire({ document: doc, contentChanges: [{}] });
  state.diagnostics.set(uri.toString(), []);
  stub.__emitters.onDidChangeDiagnostics.fire({ uris: [uri] });
  await new Promise((r) => setTimeout(r, 150));
  const after = db.prepare('SELECT COUNT(*) c FROM traces').get().c;
  assert.equal(after, before, `同签名重复应去重，条数从 ${before} 变成 ${after}`);
  console.log('[stub] PASS 重复报错被签名去重');

  // —— 4a. CodeAction 二级：没有技能时，退化为"历史修复直推"（M2 核心，零 LLM 风险）——
  const history = state.codeActionProvider.provideCodeActions(doc, new stub.Range(1, 0, 1, 5), { diagnostics: [diag] });
  assert.ok(history.length >= 1, '有历史轨迹时应给出历史直推动作');
  assert.match(history[0].title, /历史/, '动作标题应标明这是历史经验: ' + history[0].title);
  console.log('[stub] PASS 历史直推命中: ' + history[0].title);

  // —— 4b. 没有同类历史时不应打扰（宁缺勿噪）——
  const otherDiag = new stub.Diagnostic(new stub.Range(0, 0, 0, 6), "KeyError: 'missing_key'", 0);
  otherDiag.source = 'runtime';
  const none = state.codeActionProvider.provideCodeActions(doc, new stub.Range(0, 0, 0, 6), { diagnostics: [otherDiag] });
  assert.equal(none.length, 0, '没有同类历史也没有技能时不应返回动作');
  console.log('[stub] PASS 无同类历史时 CodeAction 为空（不打扰用户）');

  db.prepare(`INSERT INTO skills (policy_id, name, activation, steps, termination, not_applicable, activations, successes, failures, status, created_at)
              VALUES (NULL, ?, ?, ?, ?, ?, 6, 5, 1, 'active', ?)`).run(
    '上游返回值判空检查',
    JSON.stringify({ errorClass: 'null-deref', errorCodes: [], pathGlobs: ['src/service/**'], messageKeywords: ['attributeerror'] }),
    JSON.stringify(['定位 u 的来源', '追溯上游返回值', '在使用前加 is None 判断']),
    '上游不可能为空时停止',
    '常量或字面量',
    new Date().toISOString(),
  );
  db.close();
  const actions = state.codeActionProvider.provideCodeActions(doc, new stub.Range(1, 0, 1, 5), { diagnostics: [diag] });
  assert.ok(actions.length >= 1, '有匹配技能时应返回动作');
  console.log('[stub] PASS CodeAction 命中: ' + actions[0].title);

  // —— 5. 侧边栏聚合 ——
  const tree = state.treeProvider.getChildren();
  assert.ok(tree.length >= 1);
  console.log('[stub] PASS 侧边栏渲染: ' + tree.map((t) => t.label).join(', '));

  extension.deactivate();
  fs.rmSync(storageDir, { recursive: true, force: true });
  fs.rmSync(state.wsRoot, { recursive: true, force: true });
  console.log('\n[stub] 全部桩测试通过 ✔（注意：这是桩宿主，不是真实 VS Code）');
})().catch((e) => {
  console.error('[stub] 失败:', e);
  process.exit(1);
});
