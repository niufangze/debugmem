/**
 * 扩展入口：把"采集 → 检索 → 激活 → 回填"这条闭环接到编辑器里。
 *
 * 第一版刻意只做三件事：
 *   1. 自动采集（Recorder）—— 用户什么都不用做；
 *   2. 同类报错出现时，在错误行旁边挂一个 CodeAction（灯泡）直接给经验；
 *   3. 侧边栏列出已沉淀的轨迹，可手动回填"有用/没用"。
 * 归纳（L1→L2→Skill）放在 v1.1：没有真实的 L1 数据之前，先做归纳只能造假数据。
 */
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { Recorder, DEFAULT_CAPTURE } from './capture';
import type { CaptureOptions } from './capture';
import { DebugMemStore } from './core/store';
import { decide } from './core/match';
import { normalizeMessage } from './core/errors';
import { classifyOpen, ROOT_CAUSE_FAMILIES } from './core/identity';
import { dayKey, shouldWithhold } from './core/control';
import { MIN_TRACES, MAX_TRACES_PER_BATCH, buildInductionPrompt, extractPolicies, validateDrafts } from './core/induce';
import { diagnoseInduction, renderReadiness } from './core/readiness';
import { makeVscodeLmProvider, countChatModels } from './llm/vscodeLm';
import { describeAge, pathBucket } from './core/text';
import { computeFacts, worldPrior, checkStaleness, projectIdOf } from './core/worldmodel';
import type { StructureInput, WorldFact } from './core/worldmodel';
import { draftFromPolicy, validateSkillDraft, summarizeSkill } from './core/skill';
import { chooseLegacyDb, shouldMigrate } from './core/migrate';
import type { LegacyCandidate } from './core/migrate';
import { reliability } from './core/reliability';
import { buildEffectReport } from './core/report';
import { renderEffectReport } from './core/reportFormat';
import { initLog, log, recentLog, showLog, disposeLog } from './log';
import type { Skill } from './core/types';

let store: DebugMemStore | undefined;
let recorder: Recorder | undefined;
let statusBar: vscode.StatusBarItem | undefined;
/** 对照组扣下比例（模块级：provider 是同步热路径，不能每次去读配置） */
let withholdRatioPct = 0;
/** 当前项目标识：记忆按项目隔离，避免 A 项目的经验干扰 B 项目（记忆干扰） */
let projectId = '';
/** 扩展存储根目录（效果报告要落盘，命令行工具也会读它） */
let storeRoot = '';
/** L3 环境事实缓存（provider 是热路径，不能每次查库） */
let worldFacts: WorldFact[] = [];
/** 记住最近一次曝光，让"标记刚才那条"不必让用户记 id */
let lastExposureId: number | null = null;
/** 记住最近一次查看的技能，供"这条有用/没用"回填（驱动退役状态机） */
let lastSkillId: number | null = null;

/**
 * 记录一次曝光事件。
 * **只在用户动作（点开/否决）时调用**，绝不在 provideCodeActions 里调用——
 * 那个回调是热路径，且"渲染过"不等于"用户看到了"。
 */
function recordExposure(e: {
  signature?: string;
  kind: 'skill' | 'history';
  refId?: number | null;
  accepted?: boolean | null;
  surface?: string;
}): void {
  if (!store) return;
  try {
    lastExposureId = store.insertExposure(e);
  } catch {
    // 统计写入失败不能影响主功能（用户点开经验这件事本身必须成功）
  }
}

/** 回填"有用/没用"。找不到目标时给出明确提示，而不是静默吞掉 */
function markLast(helpful: boolean): void {
  if (!store) return;
  const target = lastExposureId ?? store.latestExposure()?.id ?? null;
  if (target === null) {
    void vscode.window.showInformationMessage('DebugMem：还没有可评价的经验记录。');
    return;
  }
  const ok = store.markExposureHelpful(target, helpful);
  vscode.window.setStatusBarMessage(
    ok ? `DebugMem：已记为「${helpful ? '有用' : '没用'}」` : 'DebugMem：那条记录已失效',
    3000,
  );
}

export function activate(context: vscode.ExtensionContext): void {
  initLog();
  log(`activate（扩展 ${String((context.extension?.packageJSON as { version?: string })?.version ?? '?')}）`);
  const cfg = vscode.workspace.getConfiguration('debugmem');
  const opts: CaptureOptions = {
    ...DEFAULT_CAPTURE,
    minCaseMs: cfg.get<number>('capture.minCaseMs', DEFAULT_CAPTURE.minCaseMs),
    autoCommit: cfg.get<boolean>('capture.autoCommit', DEFAULT_CAPTURE.autoCommit),
    contextLines: cfg.get<number>('capture.contextLines', DEFAULT_CAPTURE.contextLines),
    captureTerminal: cfg.get<boolean>('capture.terminal', DEFAULT_CAPTURE.captureTerminal),
    withholdRatioPct: clampPct(cfg.get<number>('control.withholdRatio', DEFAULT_CAPTURE.withholdRatioPct)),
  };
  withholdRatioPct = opts.withholdRatioPct;
  // 项目标识：多根工作区取第一个文件夹（v1 不做跨根合并）
  const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  projectId = wsRoot ? projectIdOf(wsRoot) : 'no-workspace';
  opts.projectId = projectId;

  // 存储放在 globalStorage 下：扩展目录是只读的，卸载/升级也不会清空
  const dbDir = context.globalStorageUri.fsPath;
  storeRoot = dbDir;
  const dbFile = path.join(dbDir, 'debugmem.db');
  const failInit = (stage: string, e: unknown): void => {
    // 这一类失败必须让用户看见：库损坏、被别的进程占用、磁盘满，
    // 都表现为"扩展装好了但什么都不记"，而且**不报错**。
    // 静默吞掉等于让用户以为自己在攒数据，其实一条都没进。
    const detail = e instanceof Error ? e.message : String(e);
    log(`存储初始化失败（${stage}）：${detail}`);
    void vscode.window.showErrorMessage(
      `DebugMem：本地数据库不可用（${stage}）：${detail}\n` +
        `数据文件：${dbFile}\n` +
        '如果文件已损坏，删掉它再重载窗口即可（历史经验会丢失）；' +
        '如果是被别的窗口占用，关闭其它 VS Code 窗口后重载。',
    );
  };
  // Thenable 上没有 catch，先包成 Promise 才能统一处理失败路径
  void Promise.resolve(vscode.workspace.fs.createDirectory(context.globalStorageUri))
    .then(() => {
      // 扩展 id 变了（换 publisher）之后，旧库还在旁边那个目录里；
      // 不接过来，用户看到的就是"数据全没了"。只在当前库不存在时才迁移。
      try {
        migrateLegacyStore(dbDir, dbFile);
      } catch (e) {
        log(`旧库迁移失败（不影响新库使用）：${String(e)}`);
      }
      try {
        store = new DebugMemStore(dbFile);
      } catch (e) {
        failInit('打开数据库', e);
        return;
      }

      recorder = new Recorder(store, opts, () => refreshStatus());
      context.subscriptions.push(recorder);

      statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
      statusBar.command = 'debugmem.menu';
      context.subscriptions.push(statusBar);
      refreshStatus();

      const terms0 = vscode.window.terminals ?? [];
      log(
        `启动完成 vscode=${vscode.version} 库=${store.countTraces()} 轨迹/${store.countOnsets()} 报错 ｜ ` +
          `project=${projectId} ｜ captureTerminal=${opts.captureTerminal} ｜ ` +
          `终端事件API=${typeof vscode.window.onDidStartTerminalShellExecution === 'function' ? '有' : '无'} ｜ ` +
          `终端数=${terms0.length}(有 shellIntegration 的 ${terms0.filter((t) => t.shellIntegration).length})`,
      );

      // L3：启动时按最新统计重建环境事实（纯本地计算，很快），再载入缓存
      void recomputeWorld().catch(() => {
        /* 认知重建失败不应阻止扩展启动 */
      });

      showFirstRunNotice();
    })
    .catch((e) => failInit('创建存储目录', e));

  // —— 命令 ——
  context.subscriptions.push(
    // 总入口：19 条命令不用记，点状态栏或命令面板调这一个
    vscode.commands.registerCommand('debugmem.menu', () => void showMenu()),
    vscode.commands.registerCommand('debugmem.showTraces', async () => {
      const total = store?.countTraces() ?? 0;
      const onsets = store?.countOnsets() ?? 0;
      await vscode.window.showInformationMessage(
        `DebugMem 本地经验：${total} 条轨迹 / ${onsets} 次报错发生。数据库：${context.globalStorageUri.fsPath}`,
      );
    }),
    vscode.commands.registerCommand('debugmem.openStoreFolder', () => {
      void vscode.env.openExternal(context.globalStorageUri);
    }),
    // 历史直推的落地动作：把"当时改了什么"完整摊开给用户看。
    // 这里才写库（用户动作时），而不是在 provideCodeActions 里写——
    // 后者会被反复调用，写库会让涟漪变成性能问题，也会把"渲染"误记成"用户看到了"。
    vscode.commands.registerCommand('debugmem.showHistory', async (id: number) => {
      const t = store?.getTrace(id);
      if (!t) {
        vscode.window.showWarningMessage('DebugMem：这条历史记录已不存在。');
        return;
      }
      recordExposure({ signature: t.signature, kind: 'history', refId: id, accepted: true, surface: 'codeaction' });
      const doc = await vscode.workspace.openTextDocument({ content: renderTraceMarkdown(t), language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.commands.registerCommand('debugmem.showSkill', async (id: number) => {
      const s = store?.getSkill(id);
      if (!s) {
        vscode.window.showWarningMessage('DebugMem：这条技能已不存在。');
        return;
      }
      recordExposure({ kind: 'skill', refId: id, accepted: true, surface: 'codeaction' });
      lastSkillId = id;
      const doc = await vscode.workspace.openTextDocument({ content: renderSkillMarkdown(s), language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    // 反馈：不给用户弹窗打扰，改成"愿意给就给"的命令。
    // 指标上 helpful 允许大量 NULL——这比强迫评价、拿到一堆随手点更有信息量。
    vscode.commands.registerCommand('debugmem.markHelpful', () => markLast(true)),
    vscode.commands.registerCommand('debugmem.markNotHelpful', () => markLast(false)),
    // M3：归纳命令必须由用户动作触发（vscode.lm 的授权要求，也是隐私上的必要一步）
    vscode.commands.registerCommand('debugmem.induce', () => void runInduction()),
    // "L2 为什么是 0 条"：分辨是没料、没跑，还是跑了没激活
    vscode.commands.registerCommand('debugmem.inductionReady', () => void showInductionReadiness()),
    // 候选 → 生效：结晶只认 active，没有这一步 L2→Skill 是断的
    vscode.commands.registerCommand('debugmem.reviewPolicies', () => void reviewPolicies()),
    vscode.commands.registerCommand('debugmem.showStats', async () => {
      if (!store) return;
      const s = store.funnelStats();
      const l3 = store.listFacts(projectId);
      const ratio = (a: number, b: number): string => (b === 0 ? '—' : `${((a / b) * 100).toFixed(0)}%`);
      const lines = [
        `项目：${projectId || '(无工作区)'}`,
        '',
        `L1 报错发生：${s.onsets} 次`,
        `  其中当时库里有可推送经验：${s.onsetsWithCandidate} 次`,
        `  其中被对照组扣下：${s.onsetsWithheld} 次`,
        `  最终被修好并入库：${s.onsetsResolved} 次（转化 ${ratio(s.onsetsResolved, s.onsets)}）`,
        '',
        `帮助被点开：${s.exposures} 次`,
        `  其中评价"有用"：${s.helpful} 次 ／ "没用"：${s.notHelpful} 次`,
        `  激活精确率（有用 ÷ 已评价）：${ratio(s.helpful, s.helpful + s.notHelpful)}`,
        '',
        `L2 策略：${store.listPolicies().length} 条（其中 active ${store.listPolicies().filter((p) => p.status === 'active').length} 条）`,
        `L3 项目认知：${l3.filter((f) => f.status === 'active').length} 条生效 ／ ${l3.length} 条合计`,
        '',
        '注：全部数据只存本地，不上传。',
      ];
      await vscode.window.showInformationMessage(lines.join('\n'), { modal: true });
    }),
    // L3：查看与重建项目认知
    vscode.commands.registerCommand('debugmem.showWorld', () => void showWorld()),
    // 效果报告：回答"到底帮没帮上"，并自带"证据还不够"的闸门
    vscode.commands.registerCommand('debugmem.effectReport', () => void showEffectReport()),
    vscode.commands.registerCommand('debugmem.recomputeWorld', async () => {
      const n = await recomputeWorld();
      vscode.window.setStatusBarMessage(`DebugMem：已重建项目认知（${n} 条可计算事实）`, 4000);
    }),
    // M4：技能结晶与生命周期
    vscode.commands.registerCommand('debugmem.crystallize', () => void runCrystallize()),
    vscode.commands.registerCommand('debugmem.showSkills', () => void showSkillList()),
    vscode.commands.registerCommand('debugmem.skillWorked', () => recordSkillResult(true)),
    vscode.commands.registerCommand('debugmem.skillFailed', () => recordSkillResult(false)),
    // —— 诊断：把"看不见的环节"摊开（终端捕获依赖 Shell Integration，最容易静默失效）——
    vscode.commands.registerCommand('debugmem.showLog', () => showLog()),
    vscode.commands.registerCommand('debugmem.diagnose', async () => {
      const terms = vscode.window.terminals.map((t) => ({ name: t.name, si: t.shellIntegration ? '有' : '无' }));
      const c = vscode.workspace.getConfiguration('debugmem');
      const ti = vscode.workspace.getConfiguration('terminal.integrated');
      const lines = [
        '# DebugMem 环境诊断',
        '',
        '## 环境',
        `- VS Code：${vscode.version}`,
        `- 扩展版本：${String((context.extension?.packageJSON as { version?: string })?.version ?? '?')}`,
        `- 工作区：${vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '(无)'}`,
        `- 项目标识：${projectId}`,
        `- 数据库：${context.globalStorageUri.fsPath}`,
        '',
        '## 终端能力（决定能否捕获运行时异常）',
        `- onDidStartTerminalShellExecution 存在：${typeof vscode.window.onDidStartTerminalShellExecution === 'function' ? '是' : '**否**'}`,
        `- onDidEndTerminalShellExecution 存在：${typeof vscode.window.onDidEndTerminalShellExecution === 'function' ? '是' : '**否**'}`,
        `- 当前终端（${terms.length} 个）：${terms.length ? '' : '（还没有终端，请先开一个集成终端再跑一次）'}`,
        ...terms.map((t) => `  - ${t.name} ｜ shellIntegration：${t.si}`),
        '',
        '## 相关设置',
        `- debugmem.capture.terminal = ${String(c.get('capture.terminal'))}`,
        `- debugmem.control.withholdRatio = ${String(c.get('control.withholdRatio'))}`,
        `- terminal.integrated.shellIntegration.enabled = ${String(ti.get('shellIntegration.enabled'))}`,
        `- terminal.integrated.defaultProfile.windows = ${String(ti.get('defaultProfile.windows'))}`,
        '',
        '## 数据',
        `- 轨迹 ${store?.countTraces() ?? 0} 条 ／ 报错发生 ${store?.countOnsets() ?? 0} 次`,
        '',
        '## 最近日志',
        '',
        '```',
        ...recentLog(80),
        '```',
      ];
      const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
  );

  // —— 灯泡：在报错行直接给出同类经验（这是"调用"最省事的位置）——
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      new SkillCodeActionProvider(),
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );

  // —— 侧边栏 ——
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('debugmem.tracesView', new TraceTreeProvider()),
  );
}

/** 把一条历史轨迹渲染成 Markdown：要能回答"当时到底改了什么、为什么" */
function renderTraceMarkdown(t: NonNullable<ReturnType<DebugMemStore['getTrace']>>): string {
  return [
    `# ${t.errorClass} · ${t.pathRel}:${t.line}`,
    '',
    `- 记录时间：${t.createdAt}`,
    `- 所在符号：\`${t.symbolName || '(模块级)'}\``,
    `- 来源：${t.source || 'unknown'}`,
    '',
    '## 报错原文',
    '',
    '```',
    t.messageRaw || '(空)',
    '```',
    '',
    '## 修复内容（自动捕获的 diff）',
    '',
    '```diff',
    t.fixDiff || '(未捕获到改动)',
    '```',
    '',
    '## 报错处上下文',
    '',
    '```',
    t.codeBefore,
    '```',
    '',
    '```',
    t.codeAfter,
    '```',
    '',
    '> 这份记录由 DebugMem 自动采集。若"修复内容"为空，说明当时没有检测到代码改动。',
    '',
    '## 这条经验有用吗',
    '',
    '不打扰你，愿意给就给：命令面板运行 `DebugMem: 标记刚才的建议有用` 或 `DebugMem: 标记刚才的建议没用`。',
    '（这两个反馈决定"激活精确率"——只统计愿意评价的那部分，不做凑数式弹窗。）',
  ].join('\n');
}

function renderSkillMarkdown(s: Skill): string {
  const rel = (s.successes + 1) / (s.successes + s.failures + 2);
  return [
    `# ${s.name}`,
    '',
    `- 状态：\`${s.status}\``,
    `- 可靠性（下界估计）：${rel.toFixed(2)}（成功 ${s.successes} / 失败 ${s.failures} / 激活 ${s.activations}）`,
    '',
    '## 激活条件',
    '',
    `- 错误身份：\`${s.activation.errorClass}\``,
    `- 错误码：${s.activation.errorCodes.length ? s.activation.errorCodes.join(', ') : '(不限)'}`,
    `- 适用范围：${s.activation.pathGlobs.length ? s.activation.pathGlobs.join(', ') : '(全工作区)'}`,
    `- 关键词：${s.activation.messageKeywords.length ? s.activation.messageKeywords.join(', ') : '(不限)'}`,
    '',
    '## 执行步骤',
    '',
    ...s.steps.map((x, i) => `${i + 1}. ${x}`),
    '',
    '## 终止条件',
    '',
    s.termination || '(未填写)',
    '',
    '## 不适用的情况',
    '',
    s.notApplicable || '(未填写 —— 这条技能不该被启用)',
    '',
    '## 用完请回填',
    '',
    '命令面板运行 `DebugMem: 这条技能有效` 或 `DebugMem: 这条技能无效`。',
    '这是技能**唯一**的淘汰信号：连续 3 次无效会降级，降级后再 2 次会归档。不回填它就永远不会被淘汰。',
  ].join('\n');
}

export function deactivate(): void {
  recorder?.dispose();
  disposeLog();
  store?.close();
  store = undefined;
  recorder = undefined;
}

/** 上次重建 L3 事实时的轨迹数，用于判断"认知是否已经过期" */
let factsAtTraceCount = 0;

function refreshStatus(): void {
  if (!statusBar || !store) return;
  const total = store.countTraces();
  statusBar.text = `$(database) DebugMem ${total}`;
  statusBar.tooltip = `本地已沉淀 ${total} 条修复轨迹（点击打开功能菜单）`;
  statusBar.show();

  // L3 事实的**自动保鲜**：每新增 3 条轨迹就重算一次。
  //
  // 真实数据暴露过这个问题：事实只在扩展启动时算一次，于是库里已有 9 条轨迹、
  // 世界模型却只有 1 条（还是在 0 条数据时算出来的结构事实）。
  // "认知过期却不自知"是本项目最怕的静默失效——事实看起来权威，其实早已不成立。
  if (total - factsAtTraceCount >= 3) {
    factsAtTraceCount = total;
    void recomputeWorld().catch(() => {
      /* 重建失败不影响采集；下次计数变化还会再试 */
    });
  }
}


/**
 * 把"已沉淀的经验"挂到报错行上。两级：
 *   1. 已结晶的 Skill（M4 之后才有）——优先级最高；
 *   2. 历史修复直推（M2 核心）——没有 Skill 时退化为"你之前这么改过"。
 *
 * 第 2 级是本项目最重要的一个判断：**不做任何归纳就能交付价值**。
 * 它零 LLM 风险、零归纳质量风险，却能在第 3 周就回答"推过来的经验到底有没有用"。
 *
 * 注意：这个回调必须是**毫秒级、可离线、无副作用**的，否则编辑器会卡。
 * 所以这里绝不发起任何网络请求或 LLM 调用。
 */
class SkillCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    ctx: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (!store) return [];
    const errors = ctx.diagnostics.filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
    if (errors.length === 0) return [];

    const actions: vscode.CodeAction[] = [];
    for (const d of errors) {
      const raw = d.message;
      const code = String(d.code ?? '');
      // 开放类分类：诊断 code 直接当身份（Pylance report* / Ruff F821），
      // 再归到根因族。**技能与历史召回都按族匹配**——这才是跨"静态诊断/运行时异常"
      // 两套体系复用的关键（同一个 bug 在两侧叫两个名字）。
      const open = classifyOpen(raw, code, d.source ?? '');
      const pathRel = vscode.workspace.asRelativePath(document.uri, false).replace(/\\/g, '/');
      const messageNorm = normalizeMessage(raw);

      // —— 对照组：按确定性哈希决定这次"不给帮助" ——
      // 必须确定性，否则同一报错上的灯泡会随光标移动忽隐忽现（provideCodeActions 会被反复调用）。
      // 这里与 capture.ts 的分母埋点共用同一个纯函数，故"记什么"与"给不给看"必然一致。
      if (shouldWithhold(`${open.family}|${open.identity}|${messageNorm.slice(0, 120)}`, dayKey(), withholdRatioPct)) {
        continue;
      }

      // —— 一级：已结晶技能 ——
      const decision = decide(store.getAllSkills(), {
        errorClass: open.family,
        errorCode: code,
        pathRel,
        messageNorm,
        hints: [pathBucket(pathRel)],
      });
      if (decision.skill) {
        const a = new vscode.CodeAction(
          `DebugMem：${decision.skill.name}（可靠 ${(decision.confidence * 100).toFixed(0)}%）`,
          vscode.CodeActionKind.QuickFix,
        );
        a.diagnostics = [d];
        a.isPreferred = decision.level === 'exact';
        a.command = { command: 'debugmem.showSkill', title: '查看经验', arguments: [decision.skill.id] };
        actions.push(a);
        continue;
      }

      // —— 二级：历史修复直推（先同身份，再同族；同路径桶/同符号优先）——
      // L3 先验：让"历史上该族高发的位置"略微加分。上限由 worldPrior 保证（≤0.2），
      // 只重排不拦截——主导权必须留给"同身份/同族"这些直接证据。
      const prior = worldPrior(worldFacts, { family: open.family, bucket: pathBucket(pathRel) });
      const priorMark = prior.boost >= 0.1 ? '（环境认知优先）' : '';
      for (const t of store.searchSimilarByFamily(messageNorm, open.family, open.identity, 2, {
        pathRel,
        projectId,
        priorBoost: prior.boost,
      })) {
        const hint = summarizeFix(t.fixDiff);
        const label = hint ? `${hint}` : `${t.pathRel}:${t.line}`;
        const cross = t.errorFamily === open.family && t.errorClass !== open.identity ? '（同族异名）' : '';
        const a = new vscode.CodeAction(
          `DebugMem 历史：${describeAge(t.createdAt)} 这么修过${cross} → ${label}${priorMark}`,
          vscode.CodeActionKind.QuickFix,
        );
        a.diagnostics = [d];
        a.command = { command: 'debugmem.showHistory', title: '查看当时的修改', arguments: [t.id] };
        actions.push(a);
      }
    }
    return actions;
  }
}

// ————————————————— L3 世界模型 —————————————————

/** 扫描工作区结构（core 不碰文件系统，所以这一步在适配层做） */
async function scanStructure(): Promise<StructureInput> {
  const ex = '**/{node_modules,out,dist,.git}/**';
  const [py, ts, tests] = await Promise.all([
    vscode.workspace.findFiles('**/*.py', ex, 1),
    vscode.workspace.findFiles('**/*.{ts,tsx,js,jsx}', ex, 1),
    vscode.workspace.findFiles('**/{test,tests,__tests__,spec}/**', ex, 1),
  ]);
  const languages: string[] = [];
  if (py.length) languages.push('python');
  if (ts.length) languages.push('typescript/javascript');
  return { languages, hasTests: tests.length > 0, dirs: [] };
}

/**
 * 重建该项目的环境事实（L3）。
 *
 * 三件事：
 *   1. 用最新统计重算"可计算事实"（分布/高发区/解决率）与结构事实；
 *   2. 对 LLM 归纳出的事实做**过期检测**——代码结构会变，
 *      "空指针高发在 service 层"这种话一旦写进库就永远像真的，这是记忆系统最危险的失效；
 *   3. 刷新内存缓存供检索热路径使用。
 *
 * 注意只替换 source ∈ {computed, structure}：LLM 事实必须由人审核，不能被自动重算冲掉。
 */
async function recomputeWorld(): Promise<number> {
  const st = store;
  if (!st) return 0;
  const stats = st.statsForFacts(projectId);
  let structure: StructureInput | undefined;
  try {
    structure = await scanStructure();
  } catch {
    structure = undefined; // 扫不到工作区结构就只算统计事实
  }
  const drafts = computeFacts(projectId, stats, structure);
  const n = st.replaceComputedFacts(projectId, drafts);

  for (const f of st.listFacts(projectId)) {
    if (f.source !== 'llm') continue;
    if (f.status !== 'active' && f.status !== 'candidate') continue;
    const check = checkStaleness(f, stats);
    if (check.stale && f.id !== undefined) st.setFactStatus(f.id, 'stale', check.reason);
  }

  worldFacts = st.getFacts(projectId);
  factsAtTraceCount = st.countTraces();
  return n;
}

async function showWorld(): Promise<void> {
  const st = store;
  if (!st) return;
  const facts = st.listFacts(projectId);
  if (facts.length === 0) {
    await vscode.window.showInformationMessage(
      'DebugMem：还没有项目认知。攒到几条同类轨迹后会自动形成（也可以运行「重建项目认知」）。',
    );
    return;
  }
  const statusLabel: Record<string, string> = { active: '生效', candidate: '待审核', stale: '已过期', retired: '已归档' };
  const picked = await vscode.window.showQuickPick(
    facts.map((f) => ({
      label: `[${statusLabel[f.status] ?? f.status}] ${f.claim}`,
      description: `${f.source} · 置信 ${(f.confidence * 100).toFixed(0)}%`,
      detail: f.falsifier ? `推翻条件：${f.falsifier}` : '⚠ 缺少推翻条件',
      fact: f,
    })),
    { placeHolder: `项目认知（${projectId}）：选中一条查看支撑数据` },
  );
  if (!picked) return;
  const f = picked.fact;
  await vscode.window.showInformationMessage(
    `${f.claim}\n\n来源：${f.source} ｜ 状态：${f.status} ｜ 置信：${(f.confidence * 100).toFixed(0)}%\n` +
      `推翻条件：${f.falsifier || '(缺失)'}\n支撑数据：${JSON.stringify(f.data)}`,
    { modal: true },
  );
}

// ————————————————— 效果报告：回答"到底帮没帮上" —————————————————

/**
 * 生成并打开一份效果报告。
 *
 * 为什么落盘而不是只弹一个窗口：
 *   这份报告是要拿去"对照"和"给别人看"的（和自己两周前的数字比、
 *   和另一个项目的数字比），只活在编辑器里就比不了。
 * 为什么报告自己会说"证据不足"：
 *   9 条数据的精确率也是精确率，写出来很好看，但它是噪音。
 *   不如让报告直接告诉用户"现在还不能下结论，还差 N 条"。
 */
async function showEffectReport(): Promise<void> {
  const st = store;
  if (!st) {
    void vscode.window.showInformationMessage('DebugMem：存储还没就绪，稍等再试。');
    return;
  }
  let md: string;
  let summary: string;
  try {
    const report = buildEffectReport(st.reportInput(projectId));
    md = renderEffectReport(report);
    summary =
      `报错 ${report.totals.onsets} 次 / 经验 ${report.totals.traces} 条 ｜ ` +
      `已过证据关卡 ${report.gates.filter((g) => g.verdict === 'pass').length}/4`;
  } catch (e) {
    log(`效果报告生成失败：${String(e)}`);
    void vscode.window.showErrorMessage(`DebugMem：生成效果报告失败 —— ${String(e)}`);
    return;
  }

  let file: string | null = null;
  try {
    if (!storeRoot) throw new Error('存储根目录未知');
    const dir = path.join(storeRoot, 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    file = path.join(dir, `effect-report-${stamp}.md`);
    fs.writeFileSync(file, md, 'utf8');
  } catch (e) {
    // 落盘失败不算失败：内容还能在编辑器里看
    log(`效果报告落盘失败：${String(e)}`);
  }

  const doc = file
    ? await vscode.workspace.openTextDocument(vscode.Uri.file(file))
    : await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: true });
  log(`效果报告：${summary}${file ? ` ｜ ${file}` : ''}`);
  void vscode.window.setStatusBarMessage(`DebugMem：${summary}`, 6000);
}

// ————————————————— Skill（M4）：结晶 / 列表 / 结果回填 —————————————————

/**
 * 把一条 L2 策略结晶成技能。
 *
 * 机器只做草稿，**人补两刀**：
 *   1. 否定边界（什么情况下一定不适用）—— 必填，不能由模板生成；
 *   2. 确认启用 —— 草稿不会自动生效。
 */
async function runCrystallize(): Promise<void> {
  const st = store;
  if (!st) return;
  const policies = st.listPolicies().filter((p) => p.status === 'active');
  if (policies.length === 0) {
    void vscode.window.showInformationMessage(
      '还没有生效的 L2 策略。顺序是：归纳策略 → 审核策略（候选置为生效）→ 再来这里结晶。',
      '去审核',
    ).then((a) => {
      if (a === '去审核') void vscode.commands.executeCommand('debugmem.reviewPolicies');
    });
    return;
  }

  const pick = await vscode.window.showQuickPick(
    policies.map((p) => ({
      label: p.text.slice(0, 40) + (p.text.length > 40 ? '…' : ''),
      description: `${p.family || '(未归族)'} · #${p.id} · ${p.sourceTraceIds.length} 条溯源`,
      policy: p,
    })),
    { placeHolder: '选择要结晶成技能的 L2 策略' },
  );
  if (!pick) return;

  const evidence = st.getTracesByIds(pick.policy.sourceTraceIds).map((t) => ({ id: t.id, pathRel: t.pathRel }));
  const draft = draftFromPolicy(
    { id: pick.policy.id, family: pick.policy.family, identity: '', text: pick.policy.text, sourceTraceIds: pick.policy.sourceTraceIds },
    evidence,
  );

  const firstCheck = validateSkillDraft(draft);
  if (!firstCheck.ok) {
    void vscode.window.showWarningMessage(`这条策略还不能结晶成技能：\n\n${firstCheck.reasons.join('\n')}`, { modal: true });
    return;
  }

  // 人补第一刀：否定边界
  const na = await vscode.window.showInputBox({
    title: '这条技能什么时候一定不适用？',
    prompt: '否定边界（必填，≥6 字）。没有它，技能迟早被过度套用。',
    value: draft.notApplicable,
    ignoreFocusOut: true,
  });
  if (na === undefined) return;
  draft.notApplicable = na;

  const finalCheck = validateSkillDraft(draft, { requireNotApplicable: true });
  const preview = [
    `名称：${draft.name}`,
    `激活条件：根因族 ${draft.activation.errorClass}` +
      ` ｜ 范围 ${draft.activation.pathGlobs.length ? draft.activation.pathGlobs.join(', ') : '全工作区'}`,
    '',
    '执行步骤：',
    ...draft.steps.map((s, i) => `  ${i + 1}. ${s}`),
    '',
    `终止条件：${draft.termination || '(缺失)'}`,
    `否定边界：${draft.notApplicable || '(缺失)'}`,
    '',
    finalCheck.ok ? summarizeSkill(draft) : `⚠ 还不能启用：${finalCheck.reasons.join('；')}`,
  ].join('\n');

  const action = await vscode.window.showInformationMessage(preview, { modal: true }, '存为草稿', '存为草稿并启用');
  if (action !== '存为草稿' && action !== '存为草稿并启用') return;

  let id: number;
  try {
    id = st.insertSkill({
      policyId: pick.policy.id,
      name: draft.name,
      activation: draft.activation,
      steps: draft.steps,
      termination: draft.termination,
      notApplicable: draft.notApplicable,
    });
  } catch (e) {
    void vscode.window.showErrorMessage(`结晶失败：${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  if (action === '存为草稿并启用') {
    if (!finalCheck.ok) {
      void vscode.window.showWarningMessage(
        `已存为草稿 #${id}，但不能启用：${finalCheck.reasons.join('；')}`,
        { modal: true },
      );
      return;
    }
    st.setSkillStatus(id, 'active');
    vscode.window.setStatusBarMessage(`DebugMem：技能 #${id} 已启用`, 4000);
  } else {
    vscode.window.setStatusBarMessage(`DebugMem：技能 #${id} 已存为草稿（补完否定边界才能启用）`, 4000);
  }
}

async function showSkillList(): Promise<void> {
  const st = store;
  if (!st) return;
  const skills = st.listSkills();
  if (skills.length === 0) {
    void vscode.window.showInformationMessage('还没有技能。先结晶一条 L2 策略。');
    return;
  }
  const label: Record<string, string> = { draft: '草稿', active: '生效', degraded: '已降级', retired: '已归档' };
  const picked = await vscode.window.showQuickPick(
    skills.map((s) => ({
      label: `[${label[s.status] ?? s.status}] ${s.name}`,
      description: `可靠 ${(reliability(s.successes, s.failures) * 100).toFixed(0)}% · ${s.successes} 成 / ${s.failures} 败`,
      detail: `${s.steps.length} 步 ｜ 终止：${s.termination || '(缺失)'}`,
      skill: s,
    })),
    { placeHolder: '技能列表' },
  );
  if (!picked) return;
  lastSkillId = picked.skill.id;
  const doc = await vscode.workspace.openTextDocument({ content: renderSkillMarkdown(picked.skill), language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: true });
}

/** 回填一次技能使用结果（这是驱动退役的**唯一**输入，没有它技能永远不会被淘汰） */
function recordSkillResult(ok: boolean): void {
  const st = store;
  if (!st) return;
  const target = lastSkillId ?? st.listSkills()[0]?.id ?? null;
  if (target === null) {
    void vscode.window.showInformationMessage('DebugMem：还没有可回填的技能。');
    return;
  }
  const r = st.recordSkillOutcome(target, ok);
  if (!r) {
    void vscode.window.showInformationMessage('DebugMem：那条技能已不存在。');
    return;
  }
  const hint = r.status === 'retired' ? '（已归档，不再推荐）' : r.status === 'degraded' ? '（已降级）' : '';
  vscode.window.setStatusBarMessage(
    `DebugMem：技能 #${target} 记为「${ok ? '有效' : '无效'}」→ 可靠 ${(r.reliability * 100).toFixed(0)}% ｜ 状态 ${r.status}${hint}`,
    5000,
  );
}

/**
 * M3 归纳命令：把某个根因族下的多条轨迹交给语言模型，产出候选 L2 策略。
 *
 * 四个必须由人把关的点（不是流程装饰，每一个都对应一种真实失败）：
 *   1. 先告知"要把哪些报错文本发给模型"，用户确认后才调用（隐私 + vscode.lm 的授权要求）；
 *   2. 自动校验只做**初筛**，逐条把拒绝理由摊开给用户看，不静默丢弃；
 *   3. 每条候选都要人点"入库"，且入库状态是 `candidate`，真正生效还要再置 active；
 *   4. 若 LLM 不如手写基准，明确提示"先修 prompt / L1 字段，别急着扩量"。
 */
async function runInduction(): Promise<void> {
  // 捕获到局部：模块级 let 的窄化无法跨 await 保持（TS 也管不住跨异步的可变性）
  const st = store;
  if (!st) return;
  const chat = makeVscodeLmProvider();

  const families = st
    .distinctFamilies()
    .filter((f) => f.family && st.countSamplesForFamily(f.family, projectId) >= MIN_TRACES);
  if (families.length === 0) {
    // 只说"数量不够"会误导：用户看不到离门槛还差几条，也不知道是哪个族
    const counts = st
      .distinctFamilies()
      .map((f) => `${familyLabel(f.family)} ${st.countSamplesForFamily(f.family, projectId)}/${MIN_TRACES}`)
      .join('、');
    void vscode.window.showInformationMessage(
      `DebugMem：没有一个根因族凑到 ${MIN_TRACES} 条带修复的轨迹，现在还归纳不出东西。\n` +
        `当前分布：${counts || '(还没有轨迹)'}\n\n` +
        '先继续修几个 bug（同族错误重复出现才归得出来）。',
      { modal: true },
    );
    return;
  }

  const pick = await vscode.window.showQuickPick(
    families.map((f) => ({
      label: familyLabel(f.family),
      description: `${st.countSamplesForFamily(f.family, projectId)} 条可归纳`,
      family: f.family,
    })),
    { placeHolder: '选择要归纳的根因族（同一族内归纳才可迁移）' },
  );
  if (!pick) return;

  const samples = st.getSamplesForFamily(pick.family, MAX_TRACES_PER_BATCH, projectId);
  const identity = samples[0]?.identity ?? pick.family;

  // L3 → M3：把该族相关的环境事实喂给归纳器，让策略能引用环境而不是泛泛而谈
  const relevantFacts = worldFacts
    .filter((f) => f.status === 'active' && (f.scopeType === 'project' || f.scopeValue === pick.family))
    .slice(0, 8)
    .map((f) => f.claim);

  const consent = await vscode.window.showWarningMessage(
    `将把这 ${samples.length} 条轨迹的「报错原文 + 修复 diff」发送给语言模型。\n` +
      `数据已在本地脱敏，且不会写入任何远端存储。是否继续？`,
    { modal: true },
    '继续归纳',
  );
  if (consent !== '继续归纳') return;

  const prompt = buildInductionPrompt({ family: pick.family, identity, samples, worldFacts: relevantFacts });
  const res = await chat(prompt.system, prompt.user);
  if (!res.ok || !res.text) {
    void vscode.window.showErrorMessage(`DebugMem 归纳失败：${res.error ?? '模型未返回内容'}`);
    return;
  }

  const parsed = extractPolicies(res.text);
  if (parsed.drafts.length === 0) {
    void vscode.window.showInformationMessage(
      `模型没有给出可用策略（${parsed.errors.join('；') || '返回为空'}）。这是可接受的结果——数据不足时宁可空手而归。`,
    );
    return;
  }

  const { accepted, rejected } = validateDrafts(parsed.drafts, samples.map((s) => s.id), st.getPolicyTexts(pick.family));

  // 拒绝的也要让用户看见理由：静默丢弃会让人以为"模型什么都没产出"
  if (rejected.length > 0) {
    const lines = rejected.map((r, i) => `${i + 1}. ${r.draft.policyText.slice(0, 40)}…\n   原因：${r.reasons.join('；')}`);
    void vscode.window.showWarningMessage(`有 ${rejected.length} 条候选被自动拦下：\n\n${lines.join('\n\n')}`, { modal: true });
  }
  if (accepted.length === 0) {
    void vscode.window.showInformationMessage('DebugMem：没有通过初筛的候选，本次不写入任何策略。');
    return;
  }

  let inserted = 0;
  for (const d of accepted) {
    const action = await vscode.window.showInformationMessage(
      `${d.policyText}\n\n溯源轨迹：${d.sourceTraceIds.join(', ')}`,
      { modal: true },
      '入库（待审核）',
      '跳过',
    );
    if (action !== '入库（待审核）') continue;
    try {
      st.insertPolicy({
        errorClass: identity,
        errorFamily: pick.family,
        policyText: d.policyText,
        sourceTraceIds: d.sourceTraceIds,
        reviewNote: '由 LLM 归纳，人工确认入库',
      });
      inserted++;
    } catch (e) {
      void vscode.window.showErrorMessage(`入库失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  vscode.window.setStatusBarMessage(
    `DebugMem：已入库 ${inserted} 条候选策略（状态 candidate，需人工置为 active 才生效）`,
    5000,
  );
  if (inserted > 0) {
    // 入库 ≠ 生效：不提示这一步，用户会以为"归纳完了却没变化"
    const action = await vscode.window.showInformationMessage(
      `已入库 ${inserted} 条候选策略。它们还不会生效——需要审核后置为 active。`,
      '现在审核',
      '稍后',
    );
    if (action === '现在审核') await reviewPolicies();
  }
}

/**
 * 归纳准备度：把"L2 为什么是 0 条"的四种原因分辨清楚。
 *
 * 四种原因在界面上都是"0 条策略"，但下一步动作完全不同：
 *   没轨迹 / 不够门槛 / 够了但没跑 / 跑了但没激活。
 * 说错一句，用户就会去白攒数据（或者白等）。
 */
async function showInductionReadiness(): Promise<void> {
  const st = store;
  if (!st) return;
  const modelCount = await countChatModels();
  const families = st.distinctFamilies().map((f) => ({
    family: f.family,
    samples: st.countSamplesForFamily(f.family, projectId),
  }));
  const r = diagnoseInduction({
    families,
    policies: st.listPolicies(),
    skills: st.getAllSkills(),
    modelCount,
  });
  await vscode.window.showInformationMessage(renderReadiness(r, modelCount), { modal: true });
}

/**
 * 审核策略：把候选策略置为生效。
 *
 * 为什么必须有这个入口（这是本轮查出来的一个断链）：
 *   归纳入库的策略状态是 `candidate`，而「结晶成技能」只认 `active`。
 *   在补上这个命令之前，**没有任何代码路径能调用 `activatePolicy`**——
 *   于是 L2 永远停在候选、技能层永远拿不到原料，四层里 L2→Skill 这一段是死的。
 */
async function reviewPolicies(): Promise<void> {
  const st = store;
  if (!st) return;
  const all = st.listPolicies();
  if (all.length === 0) {
    void vscode.window.showInformationMessage(
      '还没有任何策略。先运行「DebugMem: 归纳策略」（需要同类轨迹 ≥3 条）。',
    );
    return;
  }
  const statusLabel: Record<string, string> = { active: '生效', candidate: '候选', retired: '归档' };
  const pick = await vscode.window.showQuickPick(
    all.map((p) => ({
      label: `[${statusLabel[p.status] ?? p.status}] ${p.text.slice(0, 40)}${p.text.length > 40 ? '…' : ''}`,
      description: `${familyLabel(p.family)} · #${p.id} · ${p.sourceTraceIds.length} 条溯源`,
      policy: p,
    })),
    { placeHolder: `共 ${all.length} 条策略（生效 ${all.filter((p) => p.status === 'active').length} 条）：选中一条审核` },
  );
  if (!pick) return;

  const p = pick.policy;
  if (p.status === 'active') {
    void vscode.window.showInformationMessage(`#${p.id} 已经是生效状态，可以拿去「结晶成技能」了。`);
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    `${p.text}\n\n根因族：${familyLabel(p.family)}\n溯源轨迹：${p.sourceTraceIds.join(', ')}\n\n` +
      '启用后它会参与检索提示，并成为「结晶成技能」的原料。',
    { modal: true },
    '启用',
    '保持候选',
  );
  if (choice !== '启用') return;
  const ok = st.activatePolicy(p.id, '人工审核后启用');
  void vscode.window.showInformationMessage(
    ok
      ? `DebugMem：策略 #${p.id} 已生效（当前生效 ${st.listPolicies().filter((x) => x.status === 'active').length} 条）。`
      : 'DebugMem：这条策略已不存在。',
  );
}

/**
 * 功能菜单：一条命令找到全部动作。
 *
 * 为什么要加它：命令已经 19 条，靠记忆敲命令面板的名字不现实——
 * 用户真的问过"「归纳策略」在哪里点"。把入口收敛成一个菜单，
 * 比写文档教人怎么找要可靠。
 */
async function showMenu(): Promise<void> {
  type Item = vscode.QuickPickItem & { run?: string };
  const sep = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const items: Item[] = [
    sep('归纳（把个案压成检查路径）'),
    { label: '$(beaker) 归纳准备度', description: 'L2 为什么是 0 条：没料 / 不够门槛 / 没跑 / 没激活', run: 'debugmem.inductionReady' },
    { label: '$(sparkle) 归纳策略', description: '选一个根因族，交给语言模型（需装 Copilot）', run: 'debugmem.induce' },
    { label: '$(pass) 审核策略（候选 → 生效）', description: '不生效的策略不会被结晶、也不参与提示', run: 'debugmem.reviewPolicies' },
    sep('技能（可执行的检查路径）'),
    { label: '$(tools) 把策略结晶成技能', description: '从一条生效策略生成草稿，人补否定边界', run: 'debugmem.crystallize' },
    { label: '$(list-unordered) 查看技能列表', run: 'debugmem.showSkills' },
    { label: '$(thumbsup) 这条技能有效', run: 'debugmem.skillWorked' },
    { label: '$(thumbsdown) 这条技能无效', run: 'debugmem.skillFailed' },
    sep('看数据 / 看效果'),
    { label: '$(database) 查看已沉淀的经验', run: 'debugmem.showTraces' },
    { label: '$(graph) 效果报告（到底帮没帮上忙）', description: '四道证据门，样本不够会直说', run: 'debugmem.effectReport' },
    { label: '$(pulse) 显示评估统计', run: 'debugmem.showStats' },
    { label: '$(globe) 查看项目认知', description: '这个项目里通常什么成立（L3）', run: 'debugmem.showWorld' },
    { label: '$(refresh) 重建项目认知', run: 'debugmem.recomputeWorld' },
    sep('反馈（决定精确率能不能算出来）'),
    { label: '$(thumbsup) 标记刚才的建议有用', run: 'debugmem.markHelpful' },
    { label: '$(thumbsdown) 标记刚才的建议没用', run: 'debugmem.markNotHelpful' },
    sep('排查'),
    { label: '$(checklist) 环境诊断', description: '为什么没记录：终端是否支持 Shell Integration', run: 'debugmem.diagnose' },
    { label: '$(output) 打开诊断日志', run: 'debugmem.showLog' },
    { label: '$(folder-opened) 打开数据库所在文件夹', run: 'debugmem.openStoreFolder' },
  ];
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: 'DebugMem：选一个动作（归纳 → 审核 → 结晶 是从经验到技能的固定顺序）',
    matchOnDescription: true,
  });
  if (pick?.run) await vscode.commands.executeCommand(pick.run);
}

/** 根因族 id → 中文标签（UI 展示用；未收录的族原样显示 id，不吞掉） */
const FAMILY_LABELS = new Map<string, string>(ROOT_CAUSE_FAMILIES.map((f) => [f.id as string, f.label]));
const familyLabel = (id: string): string => FAMILY_LABELS.get(id) ?? (id || '未分类');

/**
 * 把旧扩展目录（换 publisher 之前那个）里的库搬过来。
 *
 * 只在**当前库不存在**时动作，因此绝不会覆盖新数据；失败也只记日志，
 * 因为"迁移失败"不该阻止扩展启动（新库照样能用）。
 */
function migrateLegacyStore(dbDir: string, dbFile: string): void {
  if (fs.existsSync(dbFile)) return;
  const root = path.dirname(dbDir);
  const current = path.basename(dbDir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return; // globalStorage 读不了：交给后面的打开流程报错
  }
  const candidates: LegacyCandidate[] = [];
  for (const name of names) {
    if (!name.endsWith('.debugmem')) continue;
    const dbPath = path.join(root, name, 'debugmem.db');
    try {
      const st = fs.statSync(dbPath);
      candidates.push({ dir: name, dbPath, mtimeMs: st.mtimeMs, isCurrent: name === current });
    } catch {
      /* 目录在但没有库：忽略 */
    }
  }
  const legacy = chooseLegacyDb(candidates);
  if (!shouldMigrate(fs.existsSync(dbFile), legacy) || !legacy) return;

  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  fs.copyFileSync(legacy.dbPath, dbFile);
  // -wal / -shm 一并带走：WAL 模式下最近的写入可能还只在 -wal 里，只拷主库会丢一段历史
  for (const suffix of ['-wal', '-shm']) {
    const src = legacy.dbPath + suffix;
    if (!fs.existsSync(src)) continue;
    try {
      fs.copyFileSync(src, dbFile + suffix);
    } catch {
      /* 拷不动就算了，主库已经拿到 */
    }
  }
  log(`已迁移旧库：${legacy.dir} → ${current}`);
  void vscode.window.showInformationMessage(
    `DebugMem：检测到旧版本的数据目录（${legacy.dir}），已迁移到当前目录（${current}）。`,
  );
}

/**
 * 首次安装时说明一次"它会在后台做什么"。
 *
 * 为什么必须有：这个扩展装完**什么都不会发生**——要等到你下次写崩才动。
 * 没有这句话，用户会以为"没生效"，然后卸载。
 * 只弹一次（meta 里记标记）；而且只说事实，不吹效果。
 */
function showFirstRunNotice(): void {
  const st = store;
  if (!st) return;
  try {
    if (st.getMeta('welcomed') === '1') return;
    st.setMeta('welcomed', '1');
  } catch {
    return; // 标记写不进去也别打扰用户
  }
  void vscode.window
    .showInformationMessage(
      'DebugMem 已在后台开始工作：你下次把报错修好时，它会把「报错 + 你的改动」存在本地；' +
        '再遇到同类报错会主动提示。无账号、无遥测，数据只在你自己机器上。',
      '看看有哪些功能',
      '知道了',
    )
    .then((a) => {
      if (a === '看看有哪些功能') void vscode.commands.executeCommand('debugmem.menu');
    });
}

/** 配置值兜底：用户可能在 settings.json 里填 1e9 或负数，不能让它把开关变成未定义行为 */function clampPct(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** 把修复 diff 压成一句可读的提示：优先取新增行，其次取删除行 */
function summarizeFix(fixDiff: string): string {
  if (!fixDiff) return '';
  const lines = fixDiff.split(/\r?\n/);
  const added = lines.filter((l) => l.startsWith('+ ')).map((l) => l.slice(2).trim());
  const removed = lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim());
  const pick = (added.find((l) => l.length > 0) ?? removed.find((l) => l.length > 0) ?? '').trim();
  if (!pick) return '';
  return pick.length > 48 ? pick.slice(0, 47) + '…' : pick;
}

// describeAge 已移到 core/text（终端路径也要用，避免两处逻辑漂移）

/** 侧边栏：按报错大类聚合，展示已沉淀的 L1 轨迹 */
class TraceTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  refresh(): void {
    this._onDidChange.fire();
  }

  getTreeItem(el: vscode.TreeItem): vscode.TreeItem {
    return el;
  }

  getChildren(): vscode.TreeItem[] {
    if (!store) return [];
    // 按**根因族**分组：族只有 9 个，而身份是开放集合（可能上百个），后者一屏看不过来。
    // 族就是给"人看"的视角，身份留给检索内部用。
    const families = store.distinctFamilies();
    const out: vscode.TreeItem[] = [];
    for (const f of families) {
      const label = f.family ? familyLabel(f.family) : '未分类';
      const item = new vscode.TreeItem(`${label}（${f.count}）`, vscode.TreeItemCollapsibleState.None);
      item.contextValue = 'debugmem.family';
      item.iconPath = new vscode.ThemeIcon('bug');
      item.tooltip = `根因族 ${f.family || '(空)'}：已沉淀 ${f.count} 条轨迹`;
      out.push(item);
    }
    if (out.length === 0) {
      out.push(new vscode.TreeItem('还没有记录（继续写代码，报错会自动累积）'));
    }
    return out;
  }
}
