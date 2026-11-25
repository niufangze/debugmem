/**
 * L1 语料端到端：14 个真实缺陷 → 14 条轨迹，走**真实的 Recorder**。
 *
 * 为什么值得一个正式测试（而不是跑个脚本看一眼）：
 *   这批语料是"把 L1 喂大"的唯一来源，它的落点决定了归纳能不能达标。
 *   而"能不能落库"依赖一条很长的隐式约定：终端事件 → 输出流读取 → traceback 解析 →
 *   文件快照 → 改文件 → 同命令重跑 → diff → 落库 → 回填 onset。
 *   任何一环静默失效（本项目已经踩过三次），语料就白跑了——所以要让它在 CI 里一直绿。
 *
 * 用的是 `corpus/l1/tracebacks.json`（由 make_corpus.py 真实执行生成），
 * 而不是手写的假 traceback：路径、行号、消息都来自真实崩溃。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');

const CORPUS = path.join(__dirname, '..', '..', 'corpus', 'l1');
const BUGGY = path.join(CORPUS, 'buggy');
const FIXED = path.join(CORPUS, 'fixed');
const TBS = path.join(CORPUS, 'tracebacks.json');
const hasCorpus = fs.existsSync(BUGGY) && fs.existsSync(FIXED) && fs.existsSync(TBS);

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
  const em = { diag: new Emitter(), edit: new Emitter(), sel: new Emitter(), termStart: new Emitter(), termEnd: new Emitter() };
  return {
    Uri,
    Range: class { constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; } },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity ?? 0; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    EventEmitter: Emitter,
    StatusBarAlignment: { Left: 1, Right: 2 },
    languages: { onDidChangeDiagnostics: em.diag.event, getDiagnostics: () => [] },
    workspace: {
      onDidChangeTextDocument: em.edit.event,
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
      onDidChangeTextEditorSelection: em.sel.event,
      onDidStartTerminalShellExecution: em.termStart.event,
      onDidEndTerminalShellExecution: em.termEnd.event,
      get activeTextEditor() { return undefined; },
      createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
      showInformationMessage: async () => undefined,
      setStatusBarMessage: () => undefined,
      registerTreeDataProvider: () => ({ dispose() {} }),
    },
    env: { openExternal: async () => true },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => [] },
    __emitters: em,
  };
}

const stubState = { wsRoot: '', documents: [], config: {} };
const stub = makeStub(stubState);
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return stub;
  return origLoad.apply(this, arguments);
};

const waitFor = async (fn, ms, label) => {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const fakeExecution = (commandLine, chunks) => ({
  commandLine: { value: commandLine },
  read: () => (async function* () { for (const c of chunks) yield c; })(),
});

/** 把 traceback 里的真实路径换成本次临时工作区的路径 */
const retarget = (tb, name, wsRoot) => tb.replace(/File "[^"]*"/g, `File "${path.join(wsRoot, name)}"`);

test(
  'L1 语料存在且自洽（14 组 buggy/fixed + tracebacks.json）',
  { skip: !hasCorpus && '语料未生成：先跑 python corpus/l1/make_corpus.py' },
  () => {
    const buggy = fs.readdirSync(BUGGY).filter((f) => f.endsWith('.py')).sort();
    const fixed = fs.readdirSync(FIXED).filter((f) => f.endsWith('.py')).sort();
    const tbs = JSON.parse(fs.readFileSync(TBS, 'utf8'));
    assert.equal(buggy.length, 14);
    assert.deepEqual(buggy, fixed, 'buggy 与 fixed 的文件必须一一对应');
    assert.equal(Object.keys(tbs).length, 14, '每个文件都要有真实 traceback');
    for (const f of buggy) assert.ok(tbs[f] && tbs[f].includes('Traceback'), `${f} 缺少 traceback`);
  },
);

test('端到端：14 个缺陷走真实 Recorder → 14 条轨迹，三族各 3 条达归纳门槛', { skip: !hasCorpus && '语料未生成' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debugmem-l1-'));
  const wsRoot = path.join(root, 'ws');
  fs.mkdirSync(wsRoot, { recursive: true });
  stubState.wsRoot = wsRoot;
  stubState.documents = [];
  stubState.config = {};

  const { DebugMemStore } = require('../out/core/store.js');
  const { Recorder, DEFAULT_CAPTURE } = require('../out/capture.js');
  const store = new DebugMemStore(path.join(root, 'm.db'));
  const recorder = new Recorder(store, { ...DEFAULT_CAPTURE, minCaseMs: 0, autoCommit: true, captureTerminal: true }, () => {});

  const tbs = JSON.parse(fs.readFileSync(TBS, 'utf8'));
  const names = Object.keys(tbs).sort();

  try {
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const dst = path.join(wsRoot, name);
      const cmd = `python ${name}`;

      // —— 第 1 次：真实 traceback → 记分母 ——
      fs.writeFileSync(dst, fs.readFileSync(path.join(BUGGY, name), 'utf8'), 'utf8');
      const exec1 = fakeExecution(cmd, [retarget(tbs[name], name, wsRoot)]);
      stub.__emitters.termStart.fire({ terminal: {}, execution: exec1 });
      await waitFor(() => store.countOnsets() === i + 1, 4000, `${name} onset`);
      stub.__emitters.termEnd.fire({ terminal: {}, execution: exec1, exitCode: 1 });

      // 快照是在插入 onset **之后**异步读的：这里必须让出一拍，
      // 否则紧接着的"改文件"可能被快照读到，于是 diff 为空、这条静默不入库。
      // 真实脚本里有 2 秒 sleep，不会有这个问题；测试里省掉 sleep 就得自己让这一拍。
      await new Promise((r) => setTimeout(r, 80));

      // —— 改文件（等价于"你把它修好了"）——
      fs.writeFileSync(dst, fs.readFileSync(path.join(FIXED, name), 'utf8'), 'utf8');

      // —— 第 2 次：同一条命令跑通 → diff 出改动并落库 ——
      const exec2 = fakeExecution(cmd, ['ok\n']);
      stub.__emitters.termStart.fire({ terminal: {}, execution: exec2 });
      stub.__emitters.termEnd.fire({ terminal: {}, execution: exec2, exitCode: 0 });

      // 等的是"这次 onset 被解决了"，不是"又多了条轨迹"：
      // 同签名会被去重（这正是设计里要的），所以轨迹数可能少于报错数。
      await waitFor(() => store.funnelStats().onsetsResolved === i + 1, 4000, `${name} resolved`);
    }

    assert.equal(store.countOnsets(), 14, '14 次报错都该记下分母');
    assert.equal(store.funnelStats().onsetsResolved, 14, '14 次报错都该被解决');
    assert.equal(store.countTraces(), 14, `语料设计成 14 条互不相同的签名，实际 ${store.countTraces()}`);

    const fams = new Map(store.distinctFamilies().map((f) => [f.family, f.count]));
    console.log('[L1] 族分布', JSON.stringify(Object.fromEntries(fams)));
    for (const [fam, n] of [['null-deref', 3], ['missing-key', 3], ['type-mismatch', 3]]) {
      assert.equal(fams.get(fam), n, `${fam} 应有 ${n} 条`);
      assert.ok(store.countSamplesForFamily(fam) >= 3, `${fam} 应达归纳门槛`);
    }

    // 每条的 fix_diff 必须是真实代码改动，且不含本机绝对路径
    for (const t of store.getSamplesForFamily('null-deref')) {
      assert.ok(t.fixDiff.includes('+ ') || t.fixDiff.includes('- '), 'fix_diff 应为真实 diff');
      assert.ok(!/corpus[/\\]l1|debugmem-l1-/.test(t.fixDiff), 'diff 里不该出现本机绝对路径');
    }
  } finally {
    recorder.dispose();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
