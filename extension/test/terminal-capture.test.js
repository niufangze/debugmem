/**
 * 终端捕获的端到端测试（桩宿主）。
 *
 * 这条链路是本轮新增的，也是"Python 全量报错"能否成立的关键：
 *   跑崩 → 记 onsets（分母）→ 快照文件 → 用户改代码 → 同命令重跑成功
 *   → diff 出修复内容 → 落 traces 并回填 onsets.trace_id
 *
 * 与诊断路径最大的语义差别：运行时异常**没有"报错消失"事件**。
 * 唯一可用的"修好了"信号是"同一条命令再次运行、退出码 0、且这次没有 traceback"。
 * 所以这里必须真的模拟两次执行，而不是只调一次函数。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');

// ——————————— 最小 vscode 桩（只覆盖 Recorder 用到的部分）———————————
function makeStub(state) {
  class Emitter {
    constructor() { this.l = []; }
    get event() { return (fn) => { this.l.push(fn); return { dispose: () => { this.l = this.l.filter((f) => f !== fn); } }; }; }
    fire(v) { for (const f of [...this.l]) f(v); }
    dispose() { this.l = []; }
  }
  class Uri {
    constructor(fsPath) { this.fsPath = fsPath; this.path = fsPath.replace(/\\/g, '/'); this.scheme = 'file'; }
    toString() { return 'file:///' + this.path.replace(/^\/+/, ''); }
    static file(p) { return new Uri(p); }
    static parse(s) { return new Uri(s.replace(/^file:\/\/\//, '')); }
  }
  const emitters = {
    diag: new Emitter(),
    edit: new Emitter(),
    sel: new Emitter(),
    termStart: new Emitter(),
    termEnd: new Emitter(),
  };
  return {
    Uri,
    Range: class { constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; } },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity ?? 0; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    EventEmitter: Emitter,
    StatusBarAlignment: { Left: 1, Right: 2 },
    languages: {
      onDidChangeDiagnostics: emitters.diag.event,
      getDiagnostics: (uri) => (uri ? state.diagnostics.get(uri.toString()) ?? [] : [...state.diagnostics.entries()].map(([k, v]) => [Uri.parse(k), v])),
    },
    workspace: {
      onDidChangeTextDocument: emitters.edit.event,
      get textDocuments() { return state.documents; },
      get workspaceFolders() { return [{ uri: Uri.file(state.wsRoot), name: 'ws', index: 0 }]; },
      getWorkspaceFolder: () => ({ uri: Uri.file(state.wsRoot), name: 'ws', index: 0 }),
      asRelativePath: (uri) => (uri.path ?? String(uri)).replace(state.wsRoot.replace(/\\/g, '/') + '/', ''),
      getConfiguration: () => ({ get: (k, d) => state.config[k] ?? d }),
      openTextDocument: async (uri) => {
        const text = fs.readFileSync(uri.fsPath, 'utf8');
        return { uri, getText: () => text, lineCount: text.split('\n').length, lineAt: (i) => ({ text: text.split('\n')[i] ?? '' }) };
      },
      fs: { createDirectory: async () => undefined },
    },
    window: {
      onDidChangeTextEditorSelection: emitters.sel.event,
      onDidStartTerminalShellExecution: emitters.termStart.event,
      onDidEndTerminalShellExecution: emitters.termEnd.event,
      get activeTextEditor() { return state.activeEditor; },
      createStatusBarItem: (align, priority) => {
        // 记录创建的每一件状态栏条目：运行时提示（showRecallHint）是 E2"被点开"的唯一入口，
        // 桩里如果不可观测，这条链路就等于没有测试——而它恰好是实测中曝光数长期为 0 的地方。
        const item = {
          align,
          priority,
          text: '',
          tooltip: '',
          command: '',
          shown: false,
          disposed: false,
          show() { this.shown = true; },
          dispose() { this.disposed = true; },
        };
        stubState.statusItems.push(item);
        return item;
      },
      showInformationMessage: async () => undefined,
      setStatusBarMessage: () => undefined,
      registerTreeDataProvider: () => ({ dispose() {} }),
    },
    env: { openExternal: async () => true },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => [] },
    __emitters: emitters,
  };
}

const waitFor = async (fn, ms = 2000, label = '') => {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - t0 > ms) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * 桩必须是**模块级单例**，不能每个测试新建一个。
 *
 * 原因：capture.js 在模块加载时就 `require('vscode')` 并持有引用，
 * 而 node 会缓存模块。若每个测试换一个新 stub，第二个测试里创建的 Recorder
 * 仍会订阅到**旧** stub 的事件发射器，于是永远等不到事件（踩过：表现为超时）。
 * 所以这里复用同一个 stub 对象，只替换它内部的状态。
 */
const stubState = { wsRoot: '', diagnostics: new Map(), documents: [], config: {}, activeEditor: undefined, statusItems: [] };
const stub = makeStub(stubState);
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'vscode') return stub;
  return origLoad.apply(this, arguments);
};
const resetStub = (patch) => {
  for (const e of Object.values(stub.__emitters)) e.dispose();
  stubState.diagnostics = new Map();
  stubState.documents = [];
  stubState.activeEditor = undefined;
  stubState.config = {};
  stubState.statusItems = [];
  Object.assign(stubState, patch);
};

/** 造一个"终端执行"对象：read() 返回异步迭代器，按给定块顺序吐出 */
function fakeExecution(commandLine, chunks) {
  return {
    commandLine: { value: commandLine },
    read: () => (async function* () { for (const c of chunks) yield c; })(),
  };
}

/**
 * 造一段真实形状的 traceback。**文件路径必须用真实临时路径**——
 * 否则快照阶段读不到文件，diff 永远是空的，"自动捕获修复内容"这条链路就测不到。
 */
const makeTraceback = (file) =>
  [
    'Traceback (most recent call last):',
    `  File "${file}", line 7, in <module>`,
    '    print(render(load()))',
    '          ^^^^^^^^^^^^^^',
    `  File "${file}", line 5, in render`,
    '    return u.name',
    '           ^^^^^^',
    "AttributeError: 'NoneType' object has no attribute 'name'",
    '',
  ].join('\n');

const BROKEN = ['def load():', '    return None', '', 'def render(u):', '    return u.name', '', 'print(render(load()))', ''].join('\n');
const FIXED = ['def load():', '    return None', '', 'def render(u):', '    if u is None:', '        return ""', '    return u.name', '', 'print(render(load()))', ''].join('\n');

test('端到端：跑崩 → 记分母 → 改代码 → 重跑成功 → 自动落库并回填', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-term-'));
  const wsRoot = path.join(root, 'ws');
  const storeDir = path.join(root, 'store');
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, BROKEN, 'utf8');

  resetStub({
    wsRoot,
    config: { 'capture.minCaseMs': 0, 'capture.autoCommit': true, 'capture.contextLines': 5, 'capture.terminal': true },
  });

  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');

  const store = new DebugMemStore(path.join(storeDir, 'debugmem.db'));
  const committed = [];
  const recorder = new Recorder(
    store,
    { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true, contextLines: 5 },
    (t) => committed.push(t),
  );

  // ---- 第一次执行：跑崩 ----
  const TB = makeTraceback(appPy);
  const exec1 = fakeExecution('python app.py', [TB.slice(0, 40), TB.slice(40, 120), TB.slice(120)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });

  await waitFor(() => store.countOnsets() === 1, 3000, 'onset 落库');
  assert.equal(store.countOnsets(), 1, '跑崩后必须先记一条分母（onsets）');
  assert.equal(store.countTraces(), 0, '只跑崩、还没修好时不应产生轨迹');

  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec1, exitCode: 1 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.countTraces(), 0, '退出码非 0 时不能判定修复');

  // ---- 用户修改代码 ----
  fs.writeFileSync(appPy, FIXED, 'utf8');
  stub.__emitters.edit.fire({ document: { uri: stub.Uri.file(appPy) }, contentChanges: [{}] });

  // ---- 第二次执行：同一条命令，跑通了 ----
  const exec2 = fakeExecution('python app.py', ['no output\n']);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec2 });
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec2, exitCode: 0 });

  await waitFor(() => store.countTraces() === 1, 3000, '轨迹落库');
  assert.equal(store.countTraces(), 1, '成功重跑后应记录一条轨迹');

  // ---- 校验轨迹内容 ----
  const db = new (require('node:sqlite').DatabaseSync)(path.join(storeDir, 'debugmem.db'));
  const row = db.prepare('SELECT * FROM traces').get();
  console.log('[trace]', JSON.stringify({
    error_class: row.error_class, language: row.language, source: row.source,
    path_rel: row.path_rel, line: row.line, symbol: row.symbol_name,
    verified: row.verified, outcome: row.outcome,
  }));

  assert.equal(row.error_class, 'AttributeError', '错误身份应为异常类型（开放类）');
  assert.equal(row.language, 'python');
  assert.equal(row.source, 'terminal');
  assert.equal(row.path_rel, 'app.py', '必须是工作区相对路径，不能存绝对路径');
  assert.equal(row.line, 5, '应定位到出错帧（render 函数内）');
  assert.equal(row.symbol_name, 'render');
  assert.equal(row.verified, 1);
  assert.equal(row.outcome, 'resolved');
  assert.ok(row.fix_diff.includes('if u is None'), 'fix_diff 应捕获用户实际改动:\n' + row.fix_diff);
  assert.ok(row.message_norm.length > 0, '消息模板不应为空（否则检索不到）');

  // 干预指标
  const iv = JSON.parse(row.intervention);
  assert.ok(iv.editBursts >= 1, `编辑突发应 ≥1，实际 ${iv.editBursts}`);
  assert.ok(iv.timeToGreenMs >= 0);

  // ---- onsets 回填：分母与分子打通 ----
  const onset = db.prepare('SELECT * FROM onsets').get();
  assert.ok(onset.trace_id !== null, 'onsets 必须回填 trace_id，否则复用率算不出分子');

  // ---- 反例：没改代码就重跑成功，不应入库 ----
  const exec3 = fakeExecution('python other.py', ['ok\n']);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec3 });
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec3, exitCode: 0 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(store.countTraces(), 1, '不同命令不应误判为修复');

  db.close();
  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('假修复防护：没改一行代码就"重跑成功"，不应产生轨迹', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-term2-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, BROKEN, 'utf8');

  const state = { wsRoot, diagnostics: new Map(), documents: [], config: {}, activeEditor: undefined };
  void state;
  resetStub({ wsRoot });

  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});

  const exec1 = fakeExecution('python app.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec1, exitCode: 1 });

  // 文件内容一字未改，但"重跑成功"了（现实中常见：数据修好了/依赖装上了）
  const exec2 = fakeExecution('python app.py', ['ok\n']);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec2 });
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec2, exitCode: 0 });
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(store.countTraces(), 0, '没有代码改动就不是"修 bug 的经验"，不应入库');
  assert.equal(store.countOnsets(), 1, '但分母仍然保留');

  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('回归（评审 R1）：None 参与运算必须落到 null-deref，而不是 type-mismatch', async () => {
  // 这个 bug 的本质是**契约错了**：capture 曾把 messageTemplate 传给语义分类器，
  // 而模板把 "type(s)" 改写成 "type(<ARGS>)"，于是这条规则在生产路径上永不命中，
  // 且不报错、测试也绿。纯单测抓不到（它不经过 capture 的选择），必须走端到端。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-r1-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const calcPy = path.join(wsRoot, 'calc.py');
  fs.writeFileSync(calcPy, 'x = None\ny = x + 1\nprint(y)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});

  const tb = [
    'Traceback (most recent call last):',
    `  File "${calcPy}", line 2, in <module>`,
    '    y = x + 1',
    '        ~~^~~',
    "TypeError: unsupported operand type(s) for +: 'NoneType' and 'int'",
    '',
  ].join('\n');

  const exec1 = fakeExecution('python calc.py', [tb]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec1, exitCode: 1 });

  fs.writeFileSync(calcPy, 'x = 0\ny = x + 1\nprint(y)\n', 'utf8');
  stub.__emitters.edit.fire({ document: { uri: stub.Uri.file(calcPy) }, contentChanges: [{}] });
  const exec2 = fakeExecution('python calc.py', ['1\n']);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec2 });
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec2, exitCode: 0 });

  await waitFor(() => store.countTraces() === 1, 3000, 'trace');
  const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'm.db'));
  const row = db.prepare('SELECT error_class, error_family FROM traces').get();
  console.log(`[R1] error_class=${row.error_class} error_family=${row.error_family}`);
  assert.equal(row.error_class, 'TypeError');
  assert.equal(
    row.error_family,
    'null-deref',
    "NoneType 参与运算属于'值确实为 None'，必须归 null-deref；判成 type-mismatch 会推'类型转换'而不是'判空'",
  );

  // 分母与分子必须同族，否则复用率两端口径不一致
  const onset = db.prepare('SELECT error_family FROM onsets').get();
  assert.equal(onset.error_family, row.error_family, 'onsets 与 traces 的族必须一致');

  db.close();
  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('退出码未知（undefined）时仍应判定修复，而不是把它当失败', async () => {
  // Shell Integration 在某些 shell/终端里拿不到退出码（exitCode === undefined）。
  // 早期写成 `if (e.exitCode !== 0) return;`，等于把"未知"当"失败"——
  // 那些环境里永远判定不出修复，表现为"跑崩有记录、修好了却不计数"。
  // 现在只在**明确非 0** 时拒绝；"没有 traceback" + "确实有代码改动"已足够作为证据。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-exitcode-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'case.py');
  fs.writeFileSync(appPy, 'x = None\nprint(x.name)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});

  const exec1 = fakeExecution('python case.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');
  // 第一次：明确失败
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec1, exitCode: 1 });

  fs.writeFileSync(appPy, 'x = None\nprint("" if x is None else x.name)\n', 'utf8');
  stub.__emitters.edit.fire({ document: { uri: stub.Uri.file(appPy) }, contentChanges: [{}] });

  const exec2 = fakeExecution('python case.py', ['\n']);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec2 });
  // 第二次：退出码未知
  stub.__emitters.termEnd.fire({ terminal: {}, execution: exec2, exitCode: undefined });

  await waitFor(() => store.countTraces() === 1, 3000, 'trace（退出码未知也应记录）');
  assert.equal(store.countTraces(), 1, '退出码 undefined 不该阻断修复判定');

  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});
test('终端 onset 必须记录 had_candidate（复用率的分母）', async () => {
  // 真实数据暴露过：13 次报错的 had_candidate 全是 0——终端路径压根没算它，
  // 于是"复用率"的分母恒为 0，指标永远算不出来。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-hadcand-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, 'x = None\nprint(x.name)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));

  // 先放一条同族同身份的旧轨迹，模拟"库里有可推送经验"
  store.insertTrace({
    signature: 'prior', errorClass: 'AttributeError', errorCode: '', errorFamily: 'null-deref',
    projectId: '', language: 'python', source: 'terminal',
    messageNorm: "'NoneType' object has no attribute '<ATTR>'",
    messageRaw: "AttributeError: 'NoneType' object has no attribute 'name'",
    pathRel: 'app.py', line: 2, symbolName: '<module>', codeBefore: '', codeAfter: '',
    fixDiff: '+ if x is None: pass', fixFiles: ['app.py'], verified: 1, outcome: 'resolved',
    intervention: { editBursts: 1, timeToGreenMs: 1, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
    skillId: null, sessionId: 's', createdAt: new Date().toISOString(),
  });

  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});
  const exec1 = fakeExecution('python app.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');

  const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'm.db'));
  const o = db.prepare('SELECT had_candidate, withheld FROM onsets').get();
  assert.equal(o.had_candidate, 1, '库里有同族历史时，had_candidate 必须为 1（这是分母）');
  assert.equal(o.withheld, 0, '对照组比例 0 时不应扣下');
  db.close();
  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('对照组：扣下时 onset 记 withheld=1 且不给提示', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-withhold-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, 'x = None\nprint(x.name)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  store.insertTrace({
    signature: 'prior', errorClass: 'AttributeError', errorCode: '', errorFamily: 'null-deref',
    projectId: '', language: 'python', source: 'terminal',
    messageNorm: "'NoneType' object has no attribute '<ATTR>'",
    messageRaw: "AttributeError: 'NoneType' object has no attribute 'name'",
    pathRel: 'app.py', line: 2, symbolName: '<module>', codeBefore: '', codeAfter: '',
    fixDiff: '+ if x is None: pass', fixFiles: ['app.py'], verified: 1, outcome: 'resolved',
    intervention: { editBursts: 1, timeToGreenMs: 1, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
    skillId: null, sessionId: 's', createdAt: new Date().toISOString(),
  });

  // 100% 扣下 = 全部不提示（用于做"完全无帮助"的极端基线）
  const recorder = new Recorder(
    store,
    { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true, withholdRatioPct: 100 },
    () => {},
  );
  const exec1 = fakeExecution('python app.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');

  const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'm.db'));
  const o = db.prepare('SELECT had_candidate, withheld FROM onsets').get();
  assert.equal(o.had_candidate, 1);
  assert.equal(o.withheld, 1, '100% 扣下时必须记 withheld=1，否则对照组数据是假的');
  // 光记 withheld 不够：提示位也不能出现，否则"对照组"照样被提示了，实验就废了
  assert.equal(stubState.statusItems.length, 0, '被扣下时不得创建任何提示位');
  db.close();
  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('运行时提示位：库里有同类修法时应出现，且点开能落到那条历史', async () => {
  // 这是 E2（"用户真的点开看了吗"）的唯一入口。
  // 实测中曝光数长期为 0，除了 had_candidate 恒为 0 之外，还有一层：
  // 提示位这条链路从来没有被断言过——它出错也只会静默（try/catch 吞掉）。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-hint-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, 'x = None\nprint(x.name)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const priorId = store.insertTrace({
    signature: 'prior', errorClass: 'AttributeError', errorCode: '', errorFamily: 'null-deref',
    projectId: '', language: 'python', source: 'terminal',
    messageNorm: "'NoneType' object has no attribute '<ATTR>'",
    messageRaw: "AttributeError: 'NoneType' object has no attribute 'name'",
    pathRel: 'app.py', line: 2, symbolName: '<module>', codeBefore: '', codeAfter: '',
    fixDiff: '+ print("" if x is None else x.name)',
    fixFiles: ['app.py'], verified: 1, outcome: 'resolved',
    intervention: { editBursts: 1, timeToGreenMs: 1, searches: 0, terminalRuns: 1, skillSurfaced: false, skillAccepted: false },
    skillId: null, sessionId: 's', createdAt: new Date().toISOString(),
  });

  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});
  const exec1 = fakeExecution('python app.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');
  await waitFor(() => stubState.statusItems.length > 0, 2000, '提示位创建');

  const hint = stubState.statusItems[0];
  assert.equal(hint.shown, true, '提示位必须真的 show()，否则用户看不到');
  assert.match(hint.text, /修过类似/, `提示文案应说明"以前修过"，实际：${hint.text}`);
  assert.equal(hint.command.command, 'debugmem.showHistory', '点开必须走 showHistory（那里才写曝光）');
  assert.deepEqual(hint.command.arguments, [priorId], '参数必须是那条历史轨迹的 id');
  assert.match(hint.tooltip, /if x is None/, 'tooltip 应摊开上次的改法，否则用户还得再点一次');

  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('运行时提示位：库里没有同类修法时不得出现（不打扰）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-nohint-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  const appPy = path.join(wsRoot, 'app.py');
  fs.writeFileSync(appPy, 'x = None\nprint(x.name)\n', 'utf8');

  resetStub({ wsRoot });
  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});

  const exec1 = fakeExecution('python app.py', [makeTraceback(appPy)]);
  stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
  await waitFor(() => store.countOnsets() === 1, 3000, 'onset');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stubState.statusItems.length, 0, '空库时应保持安静');

  recorder.dispose();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});