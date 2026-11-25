/**
 * L1 采集器：把"报错 → 定位 → 修改 → 验证"的过程**自动**记下来。
 *
 * 这是整个项目相对原始文档方案最关键的改动。
 * 原方案要求用户手动执行 record.py 并传 7 个参数来录一条轨迹 ——
 * 按每条 2~4 分钟估算，录 15 条要花 30~60 分钟纯手工，还不算打断心流；
 * 更致命的是，"记录成本"会被算进"人工干预次数"这个核心指标里，指标直接失真。
 *
 * 在编辑器里，这些信息本来就是可观测的：
 *   - 报错出现 = onDidChangeDiagnostics 里新增的 Error 级诊断；
 *   - 报错消失 = 同一诊断从集合中移除；
 *   - 改了什么 = 期间 onDidChangeTextDocument 的累积，收尾时对快照做 diff；
 *   - 跑了什么 = onDidStartTerminalShellExecution。
 * 于是采集成本 ≈ 0，指标才是干净的。
 */
import * as vscode from 'vscode';
import { buildIdf, coverage, describeAge, pathBucket, redact, termFreq, truncate } from './core/text';
import { makeSignature, normalizeMessage } from './core/errors';
import { classifyOpen, normalizeIdentity } from './core/identity';
import { dayKey, shouldWithhold } from './core/control';
import { emptyIntervention } from './core/types';
import type { InterventionMetrics, Trace } from './core/types';
import type { DebugMemStore, TraceBrief } from './core/store';
import { TracebackScanner } from './core/terminal';
import { pySignature } from './core/python';
import type { ParsedTraceback } from './core/python';
import { log } from './log';

/** 同一 uri 上、同一诊断的键 */
const diagKey = (uri: vscode.Uri, d: vscode.Diagnostic): string =>
  `${uri.toString()}#${d.range.start.line}:${d.range.start.character}:${d.message.slice(0, 120)}`;

interface OpenCase {
  key: string;
  uri: vscode.Uri;
  diagnostic: vscode.Diagnostic;
  startedAt: number;
  /** 报错时各文档的内容快照，用于收尾算 diff */
  snapshots: Map<string, string>;
  intervention: InterventionMetrics;
  lastEditAt: number;
  editsThisBurst: number;
  skillId: number | null;
  /** 开放类身份（如 reportOptionalMemberAccess / AttributeError）。开 case 时算一次，收尾复用 */
  errorIdentity: string;
  /** 根因族（如 null-deref）。跨"静态诊断/运行时异常"两套体系归并靠它 */
  errorFamily: string;
}

/**
 * 一次"终端里跑崩了"的待定记录。
 *
 * 与诊断 case 的关键区别：**运行时异常没有"报错消失"这种信号**。
 * 修好了的唯一证据是"同一条命令再跑一次、退出码 0、且这次没有 traceback"。
 * 所以必须把错误时刻的文件内容快照下来，等那次成功运行时再做 diff——
 * 这样"改了什么"仍然能被自动捕获，而不是靠用户回忆。
 */
interface TerminalCase {
  key: string;
  commandLine: string;
  traceback: ParsedTraceback;
  /** 对应 onsets 表的行 id（分母），即使最后没修好也已经记账 */
  onsetId: number;
  /** 绝对路径 → 报错时刻的文件内容 */
  snapshot: Map<string, string>;
  startedAt: number;
  intervention: InterventionMetrics;
}

interface RunningExecution {
  scanner: TracebackScanner;
  commandLine: string;
  startedAt: number;
  /** 本次运行识别出的 traceback 数量：>0 说明这次跑崩了，不能用来判定"修好" */
  found: number;
}

export interface CaptureOptions {
  /** 诊断存活超过该毫秒数才值得记录（过滤输入过程中的瞬时错误） */
  minCaseMs: number;
  /** 超过该毫秒数未解决的 case 视为放弃 */
  maxCaseMs: number;
  /** 代码片段前后行数 */
  contextLines: number;
  /** 收尾时是否直接入库（false 则询问） */
  autoCommit: boolean;
  /** 是否捕获终端里的运行时异常（Python 的主要痛点走这条路） */
  captureTerminal: boolean;
  /**
   * 对照组扣下比例 0–100（默认 0 = 关闭）。
   * 必须在**收集评估数据之前**就位，否则事后无法证明"干预次数下降"不是熟练度造成的。
   */
  withholdRatioPct: number;
  /**
   * 项目标识（工作区路径哈希）。
   * 记忆必须按项目隔离：A 项目的 `src/service` 与 B 项目的 `src/service` 若共用一个池子，
   * 就会互相干扰——这在记忆系统里叫 interference，比"忘得快"更隐蔽。
   */
  projectId: string;
}

export const DEFAULT_CAPTURE: CaptureOptions = {
  minCaseMs: 1500,
  maxCaseMs: 45 * 60 * 1000,
  contextLines: 5,
  autoCommit: false,
  captureTerminal: true,
  projectId: '',
  withholdRatioPct: 0,
};

export class Recorder implements vscode.Disposable {
  private open = new Map<string, OpenCase>();
  private disposables: vscode.Disposable[] = [];
  private lastSnapshot = new Map<string, vscode.Diagnostic[]>();
  private lastEditorLine = -1;
  private pendingSearches = 0;
  /** 编辑时间线：终端异常的"改了几轮"要靠它回算（诊断 case 是实时累加的） */
  private editLog: Array<{ path: string; at: number }> = [];
  /** 正在运行的终端命令（WeakMap：命令结束即自动回收） */
  private running = new WeakMap<vscode.TerminalShellExecution, RunningExecution>();
  /** 跑崩了但还没被"成功重跑"确认的候选 */
  private pendingTerminal = new Map<string, TerminalCase>();

  constructor(
    private readonly store: DebugMemStore,
    private readonly opts: CaptureOptions,
    private readonly onCommitted: (t: Trace) => void,
  ) {
    this.lastSnapshot = this.snapshotAll();

    this.disposables.push(
      vscode.languages.onDidChangeDiagnostics((e) => this.onDiagnostics(e.uris)),
      vscode.workspace.onDidChangeTextDocument((e) => this.onEdit(e)),
      vscode.window.onDidChangeTextEditorSelection(() => this.onSelection()),
      // 终端有两个用途：① "验证了一次"的信号；② 运行时异常（Python 主要痛点）的唯一入口
      vscode.window.onDidStartTerminalShellExecution?.((e) => this.onTerminalStart(e)) ?? { dispose() {} },
      vscode.window.onDidEndTerminalShellExecution?.((e) => void this.onTerminalEnd(e)) ?? { dispose() {} },
      // 定时清理过期 case
      { dispose: () => undefined } as vscode.Disposable,
    );

    const sweep = setInterval(() => this.sweep(), 30_000);
    this.disposables.push({ dispose: () => clearInterval(sweep) });
  }

  private snapshotAll(): Map<string, vscode.Diagnostic[]> {
    const m = new Map<string, vscode.Diagnostic[]>();
    for (const [uri, diags] of vscode.languages.getDiagnostics()) m.set(uri.toString(), diags);
    return m;
  }

  private onDiagnostics(uris: readonly vscode.Uri[]): void {
    for (const uri of uris) {
      const key = uri.toString();
      const prev = this.lastSnapshot.get(key) ?? [];
      const next = vscode.languages.getDiagnostics(uri);
      this.lastSnapshot.set(key, next);

      const prevErrors = prev.filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
      const nextErrors = next.filter((d) => d.severity === vscode.DiagnosticSeverity.Error);

      const prevKeys = new Set(prevErrors.map((d) => diagKey(uri, d)));
      const nextKeys = new Set(nextErrors.map((d) => diagKey(uri, d)));

      // 新增报错 → 开 case
      for (const d of nextErrors) {
        const k = diagKey(uri, d);
        if (!prevKeys.has(k) && !this.open.has(k)) this.openCase(uri, d, k);
      }
      // 报错消失 → 收尾
      for (const d of prevErrors) {
        const k = diagKey(uri, d);
        if (!nextKeys.has(k) && this.open.has(k)) void this.closeCase(k, 'resolved');
      }
    }
  }

  private openCase(uri: vscode.Uri, d: vscode.Diagnostic, key: string): void {
    const snapshots = new Map<string, string>();
    const doc = vscode.workspace.textDocuments.find((x) => x.uri.toString() === uri.toString());
    if (doc) snapshots.set(uri.toString(), doc.getText());

    // 开放类分类：诊断的 code 就是工具自己给的身份（Pylance report* / Ruff F821），
    // 比从消息里猜更可信。算一次存在 case 上，收尾复用，避免两处判定漂移。
    const code = String(d.code ?? '');
    const rawMsg = redact(d.message);
    const open = classifyOpen(rawMsg, code, d.source ?? '');
    const pathRel = this.relOf(uri.fsPath);
    const norm = normalizeMessage(rawMsg);
    // 对照组决定：与 extension.ts 的展示端共用同一个纯函数，因此"记的分母"和"给不给看"
    // 按构造必然一致（这正是把 shouldWithhold 做成确定性纯函数的原因）。
    const withheld = shouldWithhold(`${open.family}|${open.identity}|${norm.slice(0, 120)}`, dayKey(), this.opts.withholdRatioPct);

    // 分母埋点：报错一出现就记账，不等修好。
    // 否则"没修好的报错"会凭空消失，复用率的分母永远偏小。
    try {
      this.store.insertOnset({
        errorClass: open.identity || code || 'UNKNOWN',
        errorCode: code,
        errorFamily: open.family,
        projectId: this.opts.projectId,
        pathRel,
        signature: makeSignature({
          errorClass: open.identity || code || 'UNKNOWN',
          errorCode: code,
          pathBucket: pathBucket(pathRel),
          messageNorm: norm,
        }),
        source: 'diagnostic',
        hadCandidate:
          this.store.searchSimilarByFamily(norm, open.family, open.identity, 1, { projectId: this.opts.projectId }).length > 0,
        withheld,
      });
    } catch {
      // 埋点失败绝不能影响采集主流程（它是"统计"，不是"功能"）
    }

    this.open.set(key, {
      key,
      uri,
      diagnostic: d,
      startedAt: Date.now(),
      snapshots,
      intervention: { ...emptyIntervention(), searches: this.pendingSearches },
      lastEditAt: 0,
      editsThisBurst: 0,
      skillId: null,
      errorIdentity: open.identity || code || 'UNKNOWN',
      errorFamily: open.family,
    });
    this.pendingSearches = 0;
  }

  private onEdit(e: vscode.TextDocumentChangeEvent): void {
    const key = e.document.uri.toString();
    const now = Date.now();
    this.logEdit(key, now);
    for (const c of this.open.values()) {
      if (c.uri.toString() !== key) continue;
      // 编辑突发：间隔 >1s 记为新一轮（近似"改了一轮"）
      if (now - c.lastEditAt > 1000) c.intervention.editBursts += 1;
      c.lastEditAt = now;
      c.editsThisBurst += 1;
      if (!c.snapshots.has(key)) c.snapshots.set(key, ''); // 快照缺失时至少占位
    }
  }

  /**
   * "找线索"的代理指标：编辑器里没有直接的"搜索"事件，
   * 用"光标大幅跳到别处"来近似（跳 >30 行或换了文件）。
   * 这是**代理量**，必须在评估章节里如实标注，不能当成精确计数。
   */
  private onSelection(): void {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    const line = ed.selection.active.line;
    if (this.lastEditorLine >= 0 && Math.abs(line - this.lastEditorLine) > 30) this.pendingSearches += 1;
    this.lastEditorLine = line;
  }

  // ————————————————— 终端运行时异常捕获 —————————————————

  private logEdit(uriString: string, at: number): void {
    this.editLog.push({ path: uriString, at });
    if (this.editLog.length > 800) this.editLog.splice(0, this.editLog.length - 800);
  }

  private onTerminalStart(e: vscode.TerminalShellExecutionStartEvent): void {
    // 老行为保留：终端里跑命令 ≈ "验证了一次"，计入诊断 case 的干预指标
    for (const c of this.open.values()) c.intervention.terminalRuns += 1;

    const commandLine = e.execution.commandLine?.value ?? '';
    const hasReader = typeof (e.execution as { read?: unknown }).read === 'function';
    log(`terminal:start cmd="${commandLine}" read()=${hasReader ? '有' : '无'} captureTerminal=${this.opts.captureTerminal}`);
    if (!this.opts.captureTerminal) return;

    const run: RunningExecution = {
      scanner: new TracebackScanner(),
      commandLine,
      startedAt: Date.now(),
      found: 0,
    };
    this.running.set(e.execution, run);
    void this.consumeExecution(e.execution, run);
  }

  /** 边跑边解析：长跑进程也能在看到崩溃的当下就入库，不必等命令结束 */
  private async consumeExecution(execution: vscode.TerminalShellExecution, run: RunningExecution): Promise<void> {
    let chunks = 0;
    let bytes = 0;
    try {
      for await (const chunk of execution.read()) {
        chunks++;
        bytes += chunk.length;
        // 只在前几块打日志，避免刷屏；但块数与总字节要记全
        if (chunks <= 3) log(`terminal:chunk#${chunks} len=${chunk.length} 前 120 字: ${JSON.stringify(chunk.slice(0, 120))}`);
        for (const tb of run.scanner.append(chunk)) await this.recordTerminalTraceback(tb, run);
      }
      log(`terminal:read 结束 共 ${chunks} 块 / ${bytes} 字节`);
    } catch (err) {
      // shell integration 中途失效（终端被关、命令被中断）。
      // 绝不能让它冒泡：这里的异常会打断编辑器的事件循环。
      // 但**必须留日志**——"read() 抛异常"和"没输出"是两种完全不同的故障。
      log(`terminal:read 抛异常（已忽略）chunks=${chunks} bytes=${bytes}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async onTerminalEnd(e: vscode.TerminalShellExecutionEndEvent): Promise<void> {
    const run = this.running.get(e.execution);
    if (!run) {
      log('terminal:end 没有对应的 run（可能 start 事件没收到）');
      return;
    }
    this.running.delete(e.execution);
    for (const tb of run.scanner.flush()) await this.recordTerminalTraceback(tb, run);

    // 判定"修好了"的条件：这次没跑崩 + 退出码不为失败 + 有对应的待定记录。
    // 注意 `exitCode` 可能是 undefined（Shell Integration 拿不到退出码）。
    // 早期写成 `!== 0` 就 return，等于把"未知"当成"失败"——那会让所有拿不到退出码的环境
    // 永远判定不出修复。现在只在**明确非 0**时拒绝。
    log(`terminal:end cmd="${run.commandLine}" found=${run.found} exitCode=${String(e.exitCode)}`);
    if (run.found > 0) return;
    if (e.exitCode !== undefined && e.exitCode !== 0) return;
    const pending = this.latestPendingFor(run.commandLine);
    if (!pending) {
      log(`terminal:end 没有待定记录可收尾（pending=${this.pendingTerminal.size}，cmd 需完全一致）`);
      return;
    }
    await this.resolveTerminalCase(pending);
  }

  private async recordTerminalTraceback(tb: ParsedTraceback, run: RunningExecution): Promise<void> {
    run.found += 1;
    const loc = this.locate(tb);
    const sig = pySignature(tb, pathBucket(loc.pathRel));
    log(
      `terminal:traceback #${run.found} ${tb.exceptionType} 帧=${tb.frames.length} ` +
        `位置=${tb.userFrame ? `${tb.userFrame.file}:${tb.userFrame.line}` : '无用户帧'} pathRel=${loc.pathRel || '(空)'}`,
    );
    // 运行时身份走 identity 层：带上**原始异常消息**做消歧，而不是 messageTemplate。
    // 原因（这是评审 R1 抓到的真 bug）：messageTemplate 是**有意损失信息**的派生表示
    // （把 'name'→<ATTR>、实参→<ARGS>、数字→<N>），拿去给语义分类器判族方向就是反的——
    // "unsupported operand type(s) for +" 会被改写成 "type(<ARGS>) for +"，
    // 于是 NoneType 参与运算这类错误永远判不出 null-deref，且**不报错**。
    // template 仍在 pySignature / messageNorm 里用于去重与检索，职责分开。
    const id = normalizeIdentity({ identity: tb.exceptionType, source: 'runtime', message: tb.exceptionMessage });

    // 检索"过去有没有同类修法"——**必须在插入本次 onset 之前算**，否则会把自己算进去。
    // 这个值就是复用率的**分母**（"当时库里有可推送经验"的次数）。
    // 真实数据暴露过：终端路径原先根本没算它，13 次报错全是 had_candidate=0，
    // 导致复用率的分母恒为 0、指标永远算不出来。
    const recall = this.store.searchSimilarByFamily(tb.messageTemplate, id.family, id.identity, 3, {
      pathRel: loc.pathRel,
      projectId: this.opts.projectId,
    });

    // 对照组：与诊断路径共用同一个确定性纯函数，保证"记什么"和"给不给看"一致。
    // 真实数据里终端 onset 的 withheld 也全是 0——因为以前只有诊断路径算了它，
    // 等于对照组对运行时错误完全没生效（而运行时恰恰是 Python 的主要痛点）。
    const withheld = shouldWithhold(
      `${id.family}|${id.identity || tb.exceptionType}|${tb.messageTemplate.slice(0, 120)}`,
      dayKey(),
      this.opts.withholdRatioPct,
    );

    // 先记分母：不管最后有没有修好，这次"发生过"都要留下。
    // 少了这张表，复用率永远算不出来（很多运行时异常修好后不会有人点确认）。
    const onsetId = this.store.insertOnset({
      errorClass: id.identity || tb.exceptionType,
      errorFamily: id.family,
      projectId: this.opts.projectId,
      pathRel: loc.pathRel,
      signature: sig,
      source: 'terminal',
      commandLine: run.commandLine,
      hadCandidate: recall.length > 0,
      withheld,
    });
    log(`terminal:onset 记入 #${onsetId} 候选=${recall.length} 扣下=${withheld ? '是' : '否'}`);

    // 运行时错误的推送面：终端报错时没有灯泡可挂，所以用状态栏做一次**非模态**提示。
    // 这是"遇到同类报错时主动出现"在运行时场景的落地——否则只有等到以后出现同类诊断才会推。
    if (recall.length > 0 && !withheld) this.showRecallHint(recall[0]);
    else if (withheld) log('terminal:对照组扣下本次提示（不打扰，也用于算基线）');

    const snapshot = new Map<string, string>();
    if (loc.absPath) {
      const text = await this.readFileText(loc.absPath);
      if (text !== null) snapshot.set(loc.absPath, text);
    }

    const key = `${run.commandLine}|${sig}`;
    this.pendingTerminal.set(key, {
      key,
      commandLine: run.commandLine,
      traceback: tb,
      onsetId,
      snapshot,
      startedAt: Date.now(),
      intervention: { ...emptyIntervention(), terminalRuns: 1 },
    });
    this.trimPendingTerminal();
  }

  /**
   * 运行时错误的提示位（状态栏，非模态、20 秒自动消失）。
   *
   * 为什么用状态栏而不是弹窗：弹出通知会打断"跑崩了正在看堆栈"的心流，
   * 而这条提示的价值只是"你可能想看看上次怎么改的"，够不上打扰的资格。
   * 点开才计入曝光（accepted），不点就不算——分母已经由 onsets 承担。
   */
  private showRecallHint(top: TraceBrief): void {
    try {
      const added = top.fixDiff
        .split('\n')
        .find((l) => l.startsWith('+ ') && l.trim().length > 3)
        ?.slice(2)
        .trim();
      const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 89);
      item.text = `$(history) 你 ${describeAge(top.createdAt)} 修过类似`;
      item.tooltip = `${top.pathRel}:${top.line}${top.symbolName ? ' in ' + top.symbolName : ''}\n上次改法：${added || '(无 diff)'}`;
      item.command = { command: 'debugmem.showHistory', title: '查看上次的修法', arguments: [top.id] };
      item.show();
      setTimeout(() => item.dispose(), 20000);
      log(`terminal:提示已给出 → 轨迹 #${top.id}（${top.pathRel}）`);
    } catch {
      // 提示失败不能影响采集主流程
    }
  }

  /**
   * 成功重跑后收尾：把"报错时刻的快照"与"当前内容"做 diff，得到自动捕获的修复内容。
   * 与诊断路径的关键差别：这里没有"诊断消失"事件可依赖，只有退出码与有无 traceback。
   */
  private async resolveTerminalCase(c: TerminalCase): Promise<void> {
    this.pendingTerminal.delete(c.key);

    const fixes: string[] = [];
    const fixFiles: string[] = [];
    for (const [abs, oldText] of c.snapshot) {
      const newText = await this.readFileText(abs);
      if (newText === null || newText === oldText) continue;
      const label = this.relOf(abs);
      const d = diffTexts(label, oldText, newText);
      if (d) {
        fixes.push(d);
        fixFiles.push(label);
      }
    }
    // 一行都没改却"第二次跑成功了"：多半是数据/环境问题（文件存在了、依赖装好了），
    // 不是"修 bug 的经验"，入库只会污染技能库。
    if (fixes.length === 0) {
      log(`terminal:resolve 跳过——没有捕获到代码改动（快照 ${c.snapshot.size} 个文件）`);
      return;
    }

    const loc = this.locate(c.traceback);
    const frame = c.traceback.userFrame;
    const snapText = loc.absPath ? c.snapshot.get(loc.absPath) ?? '' : '';
    const { before, after } = snippetFromText(snapText, frame?.line ?? 1, this.opts.contextLines);
    const now = Date.now();

    // 与 recordTerminalTraceback 用同一套判定，保证"分母"和"分子"归到同一个族。
    // 同样传**原始消息**而非模板（理由见 recordTerminalTraceback 的注释）。
    const ident = normalizeIdentity({ identity: c.traceback.exceptionType, source: 'runtime', message: c.traceback.exceptionMessage });

    const trace: Omit<Trace, 'id'> = {
      signature: pySignature(c.traceback, pathBucket(loc.pathRel)),
      errorClass: ident.identity || c.traceback.exceptionType,
      errorFamily: ident.family as Trace['errorFamily'],
      errorCode: '',
      language: 'python',
      source: 'terminal',
      messageNorm: c.traceback.messageTemplate,
      messageRaw: truncate(redact(c.traceback.exceptionMessage), 2000),
      pathRel: loc.pathRel,
      line: frame?.line ?? 0,
      symbolName: frame?.func ?? '',
      codeBefore: before,
      codeAfter: after,
      fixDiff: truncate(fixes.join('\n'), 4000),
      fixFiles: [...new Set(fixFiles)],
      verified: 1,
      outcome: 'resolved',
      intervention: {
        ...c.intervention,
        editBursts: this.countEditBursts(loc.absPath, c.startedAt, now),
        timeToGreenMs: now - c.startedAt,
      },
      skillId: null,
      projectId: this.opts.projectId,
      sessionId: this.sessionId,
      createdAt: new Date().toISOString(),
    };

    const id = this.store.insertTrace(trace);
    this.store.linkOnsetTrace(c.onsetId, id);
    this.onCommitted({ ...trace, id });
    vscode.window.setStatusBarMessage(
      `DebugMem：已记录一次运行时修复（${trace.errorClass}，同类共 ${this.store.countTraces(trace.errorClass)} 条）`,
      4000,
    );
  }

  private latestPendingFor(commandLine: string): TerminalCase | null {
    let best: TerminalCase | null = null;
    for (const c of this.pendingTerminal.values()) {
      if (c.commandLine !== commandLine) continue;
      if (!best || c.startedAt > best.startedAt) best = c;
    }
    return best;
  }

  private trimPendingTerminal(): void {
    const MAX = 20;
    if (this.pendingTerminal.size <= MAX) return;
    const sorted = [...this.pendingTerminal.values()].sort((a, b) => a.startedAt - b.startedAt);
    for (const c of sorted.slice(0, this.pendingTerminal.size - MAX)) this.pendingTerminal.delete(c.key);
  }

  /**
   * 由 traceback 的 user frame 推出"项目内哪个文件、哪一行"。
   * 标准库帧已在解析器里被跳过；这里再兜一层相对路径转换——绝对路径绝不入库（会泄露用户名且换机失效）。
   */
  private locate(tb: ParsedTraceback): { absPath: string | null; pathRel: string } {
    const f = tb.userFrame?.file ?? '';
    if (!f) return { absPath: null, pathRel: '' };

    let abs: string | null = null;
    if (/^[A-Za-z]:[\\/]/.test(f) || f.startsWith('/')) {
      abs = f;
    } else {
      const ws = vscode.workspace.workspaceFolders?.[0];
      const sep = ws && ws.uri.fsPath.includes('\\') ? '\\' : '/';
      if (ws) abs = `${ws.uri.fsPath}${sep}${f.replace(/^\.?[\\/]/, '')}`;
    }

    let pathRel = f.replace(/\\/g, '/');
    if (abs) pathRel = this.relOf(abs);
    return { absPath: abs, pathRel };
  }

  private relOf(absPath: string): string {
    try {
      const uri = vscode.Uri.file(absPath);
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      return folder ? vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/') : uri.path.replace(/^\//, '');
    } catch {
      return absPath.replace(/\\/g, '/');
    }
  }

  private async readFileText(absPath: string): Promise<string | null> {
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      return doc.getText();
    } catch {
      return null;
    }
  }

  /** 回算某文件在时间窗内的"编辑突发"次数（>1s 间隔算新的一轮） */
  private countEditBursts(absPath: string | null, from: number, to: number): number {
    if (!absPath) return 0;
    let target: string;
    try {
      target = vscode.Uri.file(absPath).toString();
    } catch {
      return 0;
    }
    let bursts = 0;
    let last = 0;
    for (const e of this.editLog) {
      if (e.path !== target || e.at < from || e.at > to) continue;
      if (e.at - last > 1000) bursts += 1;
      last = e.at;
    }
    return bursts;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, c] of this.open) {
      if (now - c.startedAt > this.opts.maxCaseMs) void this.closeCase(k, 'abandoned');
    }
    // 终端候选也要过期：一个跑崩了但再也没重跑的命令，不应无限占内存
    for (const [k, c] of this.pendingTerminal) {
      if (now - c.startedAt > this.opts.maxCaseMs) this.pendingTerminal.delete(k);
    }
  }

  /** 收尾：把 case 变成一条 Trace，必要时询问用户确认。 */
  private async closeCase(key: string, outcome: 'resolved' | 'abandoned' | 'partial'): Promise<void> {
    const c = this.open.get(key);
    if (!c) return;
    this.open.delete(key);

    const age = Date.now() - c.startedAt;
    if (age < this.opts.minCaseMs && outcome === 'resolved') return; // 瞬时错误，不记
    c.intervention.timeToGreenMs = age;

    const folder = vscode.workspace.getWorkspaceFolder(c.uri);
    const pathRel = folder
      ? vscode.workspace.asRelativePath(c.uri, false).replace(/\\/g, '/')
      : c.uri.path.replace(/^\//, '');

    const { before, after } = this.snippet(c.uri, c.diagnostic.range.start.line);
    const fixDiff = this.diffSnapshots(c);
    const fixFiles = [...c.snapshots.keys()]
      .map((u) => {
        const uri = vscode.Uri.parse(u);
        const f = vscode.workspace.getWorkspaceFolder(uri);
        return f ? vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/') : uri.path.replace(/^\//, '');
      })
      .filter(Boolean);

    const raw = redact(c.diagnostic.message);
    const norm = normalizeMessage(raw);
    const bucket = pathBucket(pathRel);

    const trace: Omit<Trace, 'id'> = {
      signature: makeSignature({ errorClass: c.errorIdentity, errorCode: String(c.diagnostic.code ?? ''), pathBucket: bucket, messageNorm: norm }),
      errorClass: c.errorIdentity,
      errorFamily: c.errorFamily as Trace['errorFamily'],
      errorCode: String(c.diagnostic.code ?? ''),
      language: 'python',
      source: c.diagnostic.source ?? '',
      messageNorm: norm,
      messageRaw: truncate(raw, 2000),
      pathRel,
      line: c.diagnostic.range.start.line + 1,
      symbolName: await this.symbolAt(c.uri, c.diagnostic.range.start.line),
      codeBefore: before,
      codeAfter: after,
      fixDiff,
      fixFiles: [...new Set(fixFiles)],
      verified: outcome === 'resolved' ? 0 : -1,
      outcome,
      intervention: c.intervention,
      skillId: c.skillId,
      projectId: this.opts.projectId,
      sessionId: this.sessionId,
      createdAt: new Date().toISOString(),
    };

    // 没有产生任何编辑的"报错消失"多半是重新编译，不值得进库
    const hadEdits = c.intervention.editBursts > 0;
    if (outcome === 'resolved' && !hadEdits) return;

    if (this.opts.autoCommit) {
      const id = this.store.insertTrace(trace);
      this.onCommitted({ ...trace, id });
      return;
    }

    const pick = await vscode.window.showInformationMessage(
      `DebugMem：检测到一次修复（${trace.errorClass} @ ${trace.pathRel}:${trace.line}）`,
      '记录这条经验',
      '忽略',
    );
    if (pick === '记录这条经验') {
      const id = this.store.insertTrace(trace);
      this.onCommitted({ ...trace, id });
      vscode.window.setStatusBarMessage(`DebugMem：已记录 · 同类共 ${this.store.countTraces(trace.errorClass)} 条`, 4000);
    }
  }

  private sessionId = `s-${Date.now().toString(36)}`;

  /** 取报错处前后 N 行代码（脱敏后） */
  private snippet(uri: vscode.Uri, line: number): { before: string; after: string } {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (!doc) return { before: '', after: '' };
    const n = this.opts.contextLines;
    const from = Math.max(0, line - n);
    const to = Math.min(doc.lineCount - 1, line + n);
    const before: string[] = [];
    for (let i = from; i <= line; i++) before.push(`${i + 1}: ${redact(doc.lineAt(i).text)}`);
    const after: string[] = [];
    for (let i = line + 1; i <= to; i++) after.push(`${i + 1}: ${redact(doc.lineAt(i).text)}`);
    return { before: truncate(before.join('\n'), 1200), after: truncate(after.join('\n'), 1200) };
  }

  /** 行级 diff：只保留变化块，避免把整文件存进库里 */
  private diffSnapshots(c: OpenCase): string {
    const out: string[] = [];
    for (const [uriKey, oldText] of c.snapshots) {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriKey);
      if (!doc) continue;
      const label = this.relOf(vscode.Uri.parse(uriKey).fsPath);
      const d = diffTexts(label, oldText, doc.getText());
      if (d) out.push(d);
    }
    return truncate(out.join('\n'), 4000);
  }

  /** 找报错位置所在符号（函数/类），作为匹配特征 */
  private async symbolAt(uri: vscode.Uri, line: number): Promise<string> {
    try {
      const symbols = (await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
        'vscode.executeDocumentSymbolProvider',
        uri,
      )) ?? [];
      const flat: vscode.DocumentSymbol[] = [];
      const walk = (list: vscode.DocumentSymbol[], prefix: string): void => {
        for (const s of list) {
          flat.push(s);
          if (s.children?.length) walk(s.children, `${prefix}${s.name}.`);
        }
      };
      walk(symbols, '');
      let best: vscode.DocumentSymbol | null = null;
      for (const s of flat) {
        if (s.range.start.line <= line && line <= s.range.end.line) {
          if (!best || s.range.end.line - s.range.start.line < best.range.end.line - best.range.start.line) best = s;
        }
      }
      return best?.name ?? '';
    } catch {
      return '';
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.open.clear();
    this.pendingTerminal.clear();
    this.editLog = [];
  }
}

/** 取某段文本指定行前后 N 行（带行号、脱敏），给终端异常的代码片段用 */
function snippetFromText(text: string, line: number, n: number): { before: string; after: string } {
  if (!text) return { before: '', after: '' };
  const lines = text.split(/\r?\n/);
  const idx = Math.max(1, Math.min(line, lines.length)) - 1;
  const before: string[] = [];
  for (let i = Math.max(0, idx - n); i <= idx; i++) before.push(`${i + 1}: ${redact(lines[i] ?? '')}`);
  const after: string[] = [];
  for (let i = idx + 1; i <= Math.min(lines.length - 1, idx + n); i++) after.push(`${i + 1}: ${redact(lines[i] ?? '')}`);
  return { before: truncate(before.join('\n'), 1200), after: truncate(after.join('\n'), 1200) };
}

/**
 * 单块行级 diff：找公共前后缀，中间即变化区。
 * 刻意抽成模块级函数，让"诊断路径"与"终端路径"共用同一套 diff 语义——
 * 两条路径产出的 fixDiff 必须在同一口径上，否则后续归纳会拿到两种格式的数据。
 */
function diffTexts(label: string, oldText: string, newText: string): string {
  if (oldText === newText) return '';
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  )
    tail++;
  const removed = oldLines.slice(head, oldLines.length - tail);
  const added = newLines.slice(head, newLines.length - tail);
  if (removed.length === 0 && added.length === 0) return '';
  const out = [`--- a/${label}`, `+++ b/${label}`, `@@ line ${head + 1} @@`];
  for (const l of removed.slice(0, 40)) out.push(`- ${redact(l)}`);
  for (const l of added.slice(0, 40)) out.push(`+ ${redact(l)}`);
  return out.join('\n');
}

/** 供测试/离线分析复用：把一组轨迹拼成语料算 idf 覆盖率（v2 归纳时用） */
export function corpusCoverage(a: string, b: string, corpus: string[]): number {
  const idf = buildIdf([...corpus, a, b]);
  return coverage(termFreq(a), termFreq(b), idf);
}
