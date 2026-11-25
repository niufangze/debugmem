/**
 * 效果报告：回答"这东西到底有没有用"。
 *
 * 为什么不能只统计"发生了多少次"：
 *   次数只能证明**在录**，不能证明**有帮助**。修好一个 bug 本来就会发生一次报错，
 *   所以 traces/onsets 增长是必然的，拿它当效果等于用"我跑了"证明"我跑得快"。
 *
 * 因此这里把证据分成四级，每级都要被单独越过，且**每级都有样本量闸门**：
 *   E1 召回到位：下次同类报错时，库里真的把经验找出来了    （不是"曾经有过"）
 *   E2 有人使用：建议被点开                                  （不是"渲染过"）
 *   E3 有人认可：给出"有用/没用"的明确评价                    （不是"没反对"）
 *   E4 因果成立：对照组（扣下不推）vs 干预组，同一指标有差    （不是"感觉快了"）
 *
 * 为什么必须做对照组：
 *   同一台机器上，人是会学习的。第二次遇到 KeyError，你天然就快——
 *   把这种"人自己的进步"记在插件头上，就是全部效果证明里最常见的那种自欺。
 *   唯一能排除它的办法，是让一部分报错**随机不给提示**，再比较两组。
 *
 * 这个文件刻意保持**纯函数**：输入是行数据，输出是报告对象。
 * 这样测试可以直接构造"8 条干预组全修好、8 组对照组全没修"这种极端数据，
 * 而不必去碰真实库或扩展宿主。
 */

import { wilsonLowerBound } from './reliability';

/** 每个对照臂最低样本量：按 80% 把握度、α=0.05、可检出 20pp 差异反推约 30。 */
export const MIN_PER_ARM = 30;
/** 精确率可信闸门：20 条已评价时 Wilson 区间半宽约 ±20pp。 */
export const MIN_FEEDBACK = 20;
/** 精确率"初步可看"闸门：只用于展示方向，不下结论。 */
export const MIN_FEEDBACK_PRELIM = 5;
/** 复发观察窗：修复后 7 天内同一报错再次发生算复发。 */
export const RECURRENCE_WINDOW_MS = 7 * 24 * 3600 * 1000;

export interface OnsetRow {
  id: number;
  signature: string;
  errorFamily: string;
  errorClass: string;
  source: string;
  /** 当时是否记录了"库里已有可推送经验" */
  hadCandidate: number;
  /** 当时是否被对照组扣下 */
  withheld: number;
  traceId: number | null;
  createdAt: string;
}

export interface TraceRow {
  id: number;
  signature: string;
  errorFamily: string;
  createdAt: string;
}

export interface ExposureRow {
  id: number;
  signature: string;
  kind: string;
  accepted: number | null;
  helpful: number | null;
  withheld: number;
  createdAt: string;
}

export interface ReportInput {
  projectId: string;
  onsets: OnsetRow[];
  traces: TraceRow[];
  exposures: ExposureRow[];
  policies: Array<{ status: string }>;
  skills: Array<{ status: string }>;
  facts: Array<{ status: string }>;
  /** 报告生成时刻，便于测试固定 */
  now?: string;
}

export type ArmName = 'intervention' | 'control' | 'cold';

export interface ArmStats {
  arm: ArmName;
  n: number;
  resolved: number;
  resolutionRate: number;
  /** Wilson 下界：样本少时会明显低于点估计，正是要的 */
  resolutionLower: number;
  /** 修复耗时中位数（分钟），无样本时为 null */
  medianFixMinutes: number | null;
  /** 修复后 7 天内复发的次数 */
  recurred: number;
  recurrenceRate: number;
}

export type GateVerdict = 'pass' | 'insufficient';

export interface EvidenceGate {
  id: 'E1' | 'E2' | 'E3' | 'E4';
  question: string;
  have: number;
  need: number;
  verdict: GateVerdict;
  detail: string;
}

export interface FamilyRow {
  family: string;
  onsets: number;
  resolved: number;
  /** 下次再来时库里已有同签名经验的比例 */
  recallable: number;
  traces: number;
}

export interface HealthIssue {
  code: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
}

export interface EffectReport {
  projectId: string;
  generatedAt: string;
  /** 样本区间：第一条 onset 到最后一行的跨度（天） */
  spanDays: number;
  totals: {
    traces: number;
    onsets: number;
    onsetsResolved: number;
    families: number;
    exposures: number;
    accepted: number;
    evaluated: number;
    helpful: number;
    notHelpful: number;
    policies: number;
    policiesActive: number;
    skills: number;
    skillsActive: number;
    facts: number;
    factsActive: number;
  };
  funnel: {
    onsets: number;
    /** 客观机会：这次报错发生时，库里确实躺着同签名旧经验（按时间推算） */
    opportunities: number;
    /** 系统动作：当时确实命中了并记下 had_candidate=1 */
    recalled: number;
    used: number;
    accepted: number;
    evaluated: number;
    helpful: number;
  };
  arms: Record<ArmName, ArmStats>;
  /** 干预组 − 对照组的转化率差；任一臂样本不足时为 null */
  lift: number | null;
  families: FamilyRow[];
  gates: EvidenceGate[];
  health: HealthIssue[];
  /** 一句话结论（自动生成，不允许出现"有效"当样本不足） */
  verdict: string;
}

const pct = (a: number, b: number): number => (b === 0 ? 0 : a / b);

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function parse(ts: string): number {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : 0;
}

function round(x: number, digits = 3): number {
  const f = Math.pow(10, digits);
  return Math.round(x * f) / f;
}

/**
 * 按时间推算"这次报错发生时，库里是不是已经有可用的同签名经验"。
 *
 * 为什么不直接信 onsets.had_candidate：
 *   那个字段是采集时写的，代码有 bug 或埋点位置不对时它会恒为 0，
 *   而报表照抄它就会得出"复用率 0"这种假结论。真实数据里就出现过这种情况。
 *   所以这里用**时间轴上可推导的事实**独立算一遍，再和记录值对账。
 */
function computableRecall(onsets: OnsetRow[], traces: TraceRow[]): Map<number, number> {
  const bySig = new Map<string, number[]>();
  for (const t of traces) {
    const arr = bySig.get(t.signature) ?? [];
    arr.push(parse(t.createdAt));
    bySig.set(t.signature, arr);
  }
  for (const arr of bySig.values()) arr.sort((a, b) => a - b);

  const out = new Map<number, number>();
  for (const o of onsets) {
    const times = bySig.get(o.signature) ?? [];
    const at = parse(o.createdAt);
    out.set(o.id, times.filter((t) => t < at).length);
  }
  return out;
}

function armOf(o: OnsetRow): ArmName {
  if (o.hadCandidate !== 1) return 'cold';
  return o.withheld === 1 ? 'control' : 'intervention';
}

function statsFor(arm: ArmName, rows: OnsetRow[], fixMs: Map<number, number>, recurred: Set<number>): ArmStats {
  const n = rows.length;
  const resolved = rows.filter((o) => o.traceId !== null).length;
  const fixes: number[] = [];
  for (const o of rows) {
    const ms = fixMs.get(o.id);
    if (ms !== undefined) fixes.push(ms);
  }
  const rec = rows.filter((o) => recurred.has(o.id)).length;
  return {
    arm,
    n,
    resolved,
    resolutionRate: round(pct(resolved, n)),
    resolutionLower: round(wilsonLowerBound(resolved, n)),
    medianFixMinutes: fixes.length ? round(median(fixes)! / 60000, 1) : null,
    recurred: rec,
    recurrenceRate: round(pct(rec, resolved)),
  };
}

export function buildEffectReport(input: ReportInput): EffectReport {
  const { onsets, traces, exposures } = input;
  const sorted = [...onsets].sort((a, b) => parse(a.createdAt) - parse(b.createdAt));
  const traceById = new Map(traces.map((t) => [t.id, t]));

  // —— 修复耗时与复发 ——
  const fixMs = new Map<number, number>();
  for (const o of sorted) {
    if (o.traceId === null) continue;
    const t = traceById.get(o.traceId);
    if (!t) continue;
    const d = parse(t.createdAt) - parse(o.createdAt);
    if (d >= 0) fixMs.set(o.id, d);
  }

  const recurred = new Set<number>();
  for (const o of sorted) {
    const fixedAt = fixMs.has(o.id) ? parse(o.createdAt) + fixMs.get(o.id)! : null;
    if (fixedAt === null) continue;
    const again = sorted.some(
      (p) =>
        p.id !== o.id &&
        p.signature === o.signature &&
        parse(p.createdAt) > fixedAt &&
        parse(p.createdAt) <= fixedAt + RECURRENCE_WINDOW_MS,
    );
    if (again) recurred.add(o.id);
  }

  // —— 对照组三臂 ——
  const groups: Record<ArmName, OnsetRow[]> = { intervention: [], control: [], cold: [] };
  for (const o of sorted) groups[armOf(o)].push(o);

  const arms: Record<ArmName, ArmStats> = {
    intervention: statsFor('intervention', groups.intervention, fixMs, recurred),
    control: statsFor('control', groups.control, fixMs, recurred),
    cold: statsFor('cold', groups.cold, fixMs, recurred),
  };

  const lift =
    arms.intervention.n >= MIN_PER_ARM && arms.control.n >= MIN_PER_ARM
      ? round(arms.intervention.resolutionRate - arms.control.resolutionRate)
      : null;

  // —— 漏斗 ——
  // 注意两个口径："有机会"是客观条件（按时间推算），"记了命中"是系统真正做过的事。
  // 混成一个数会把"没接上"说成"没机会"，正好掩盖唯一值得看的那处断点。
  const recall = computableRecall(sorted, traces);
  const opportunities = sorted.filter((o) => (recall.get(o.id) ?? 0) > 0).length;
  const recalled = sorted.filter((o) => o.hadCandidate === 1).length;
  const accepted = exposures.filter((e) => e.accepted === 1 && e.withheld !== 1).length;
  const helpful = exposures.filter((e) => e.helpful === 1).length;
  const notHelpful = exposures.filter((e) => e.helpful === 0).length;
  const evaluated = helpful + notHelpful;

  // —— 错误族 ——
  const famMap = new Map<string, FamilyRow>();
  for (const o of sorted) {
    const key = o.errorFamily || '(未归类)';
    const row = famMap.get(key) ?? { family: key, onsets: 0, resolved: 0, recallable: 0, traces: 0 };
    row.onsets += 1;
    if (o.traceId !== null) row.resolved += 1;
    if ((recall.get(o.id) ?? 0) > 0) row.recallable += 1;
    famMap.set(key, row);
  }
  for (const t of traces) {
    const key = t.errorFamily || '(未归类)';
    const row = famMap.get(key) ?? { family: key, onsets: 0, resolved: 0, recallable: 0, traces: 0 };
    row.traces += 1;
    famMap.set(key, row);
  }
  const families = [...famMap.values()].sort((a, b) => b.onsets - a.onsets);

  // —— 数据健康：记录值 vs 可推算值 ——
  const health: HealthIssue[] = [];
  if (opportunities > recalled) {
    health.push({
      code: 'recall-flag-mismatch',
      severity: 'warn',
      message:
        `按时间推算有 ${opportunities} 次报错发生时库里已存在同签名旧经验，` +
        `但只记录了 ${recalled} 次真正命中。差 ${opportunities - recalled} 次，` +
        `要么埋点没记上，要么匹配/去重没接上——复用率会被系统性压低，先查这里再看效果。`,
    });
  }
  if (sorted.length > 0 && exposures.length === 0) {
    health.push({
      code: 'no-exposure',
      severity: 'warn',
      message: '库里一条曝光都没有：帮助从未被展示或从未被点开。此时任何"精确率/采纳率"都无意义。',
    });
  }
  if (sorted.length > 0 && input.policies.length === 0 && input.skills.length === 0) {
    health.push({
      code: 'no-l2',
      severity: 'info',
      message: 'L2 还是空的（无策略、无技能）。说明归纳/结晶没有跑过，或跑过但没产出。',
    });
  }
  const futureDates = sorted.filter((o) => parse(o.createdAt) > Date.now() + 86400000);
  if (futureDates.length > 0) {
    health.push({
      code: 'future-dates',
      severity: 'warn',
      message: `有 ${futureDates.length} 条记录的时间戳在未来（系统时钟或时区写入有问题），按时间排序会失真。`,
    });
  }

  // —— 证据闸门 ——
  const gates: EvidenceGate[] = [
    {
      id: 'E1',
      question: '下次同类报错时，库里的经验被找出来了吗？',
      have: recalled,
      need: 1,
      verdict: recalled > 0 ? 'pass' : 'insufficient',
      detail:
        recalled > 0
          ? `已记录 ${recalled} 次命中（同期有 ${opportunities} 次客观机会）。`
          : opportunities > 0
            ? `一次命中都没记下，但有 ${opportunities} 次客观机会——断在"找到并交给用户"这一段。`
            : '一次都没有发生"库里已有同类经验"的场面：要么全是首次遇到，要么召回没接上。',
    },
    {
      id: 'E2',
      question: '用户真的点开看一眼了吗？',
      have: exposures.filter((e) => e.accepted === 1).length,
      need: 10,
      verdict: exposures.some((e) => e.accepted === 1) ? 'pass' : 'insufficient',
      detail:
        exposures.length === 0
          ? '尚无任何曝光记录。'
          : `${exposures.length} 次曝光中 ${exposures.filter((e) => e.accepted === 1).length} 次被点开。`,
    },
    {
      id: 'E3',
      question: '被点开的建议，用户认为有用吗？',
      have: evaluated,
      need: MIN_FEEDBACK,
      verdict: evaluated >= MIN_FEEDBACK ? 'pass' : 'insufficient',
      detail:
        evaluated === 0
          ? '没有任何"有用/没用"的评价，精确率无定义。'
          : `已评价 ${evaluated} 条（门槛 ${MIN_FEEDBACK} 条才能给出可信精确率）。`,
    },
    {
      id: 'E4',
      question: '和"不给提示"相比，真的修得更快/更少复发吗？',
      have: Math.min(arms.intervention.n, arms.control.n),
      need: MIN_PER_ARM,
      verdict: lift !== null ? 'pass' : 'insufficient',
      detail:
        lift !== null
          ? `干预组 ${arms.intervention.n} 条 vs 对照组 ${arms.control.n} 条，转化率差 ${(lift * 100).toFixed(1)}pp。`
          : `干预组 ${arms.intervention.n} 条 / 对照组 ${arms.control.n} 条，两臂各需 ≥${MIN_PER_ARM} 条才能比较。`,
    },
  ];

  // 不在这里四舍五入：41 分钟被 round 到 0.0 天，展示层就只能写出"1 分钟"
  const spanDays =
    sorted.length > 1
      ? (parse(sorted[sorted.length - 1].createdAt) - parse(sorted[0].createdAt)) / 86400000
      : 0;

  const passed = gates.filter((g) => g.verdict === 'pass').map((g) => g.id);
  const verdict = buildVerdict(passed, sorted.length, arms, opportunities, recalled);

  return {
    projectId: input.projectId,
    generatedAt: input.now ?? new Date().toISOString(),
    spanDays,
    totals: {
      traces: traces.length,
      onsets: sorted.length,
      onsetsResolved: sorted.filter((o) => o.traceId !== null).length,
      families: families.filter((f) => f.onsets > 0).length,
      exposures: exposures.length,
      accepted,
      evaluated,
      helpful,
      notHelpful,
      policies: input.policies.length,
      policiesActive: input.policies.filter((p) => p.status === 'active').length,
      skills: input.skills.length,
      skillsActive: input.skills.filter((s) => s.status === 'active').length,
      facts: input.facts.length,
      factsActive: input.facts.filter((f) => f.status === 'active').length,
    },
    funnel: {
      onsets: sorted.length,
      opportunities,
      recalled,
      used: exposures.length,
      accepted,
      evaluated,
      helpful,
    },
    arms,
    lift,
    families,
    gates,
    health,
    verdict,
  };
}

function buildVerdict(
  passed: string[],
  onsets: number,
  arms: Record<ArmName, ArmStats>,
  opportunities: number,
  recalled: number,
): string {
  const e4 = passed.includes('E4');
  if (e4) {
    const d = arms.intervention.resolutionRate - arms.control.resolutionRate;
    if (d > 0.1) return '有正向因果证据：给提示的一组修复成功率明显更高（样本量已达标）。';
    if (d < -0.1) return '出现了反向信号：给提示的一组反而更差，需要先查是不是提示打断了思路。';
    return '样本量已达标，但两组没有可辨差异——目前没有证据说明它帮上了忙。';
  }
  if (passed.includes('E1') && passed.includes('E2') && passed.includes('E3')) {
    return '有"被召回、被点开、被认可"的证据，但还没有对照组，无法排除"人本来就会变快"。';
  }
  if (passed.includes('E1') && passed.includes('E2')) {
    return '经验能被召回、也能被点开，但评价样本还不够，效果仍属未证实。';
  }
  if (passed.includes('E1')) {
    return '召回链路是通的，但帮助还没被真正使用（无曝光）。当前只能证明"在录"，不能证明"有用"。';
  }
  if (opportunities > 0 && recalled === 0) {
    return `有 ${opportunities} 次"同类报错又来了"的机会，却一次都没记下命中——召回这一段没接上，效果无从谈起。`;
  }
  if (onsets === 0) return '库里还没有报错记录，什么都证明不了。';
  return '证据不足：连"下次同类报错能召回到经验"都还没发生过。';
}
