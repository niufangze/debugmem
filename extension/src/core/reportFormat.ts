/**
 * 效果报告的 Markdown 渲染。
 *
 * 单独一层的原因：算指标（report.ts）和给人看（这里）是两种失败模式。
 * 指标算错要能被单测抓住；排版啰嗦则会让用户根本不看第二段。
 * 所以这里只做一件事：把"能证明/不能证明"讲到一眼能懂。
 */
import type { ArmStats, EffectReport, EvidenceGate } from './report';
import { MIN_FEEDBACK, MIN_PER_ARM } from './report';

const ARM_LABEL: Record<string, string> = {
  intervention: '提示组',
  control: '对照组（扣下不给）',
  cold: '冷启动（库里没料）',
};

function n1(x: number): string {
  return x.toFixed(1);
}

function pctText(p: number): string {
  return `${(p * 100).toFixed(0)}%`;
}

function bar(value: number, width = 12): string {
  const filled = Math.round(Math.max(0, Math.min(1, value)) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function gateLine(g: EvidenceGate): string {
  const mark = g.verdict === 'pass' ? '✅' : '⬜';
  const need = g.id === 'E4' ? `每臂 ≥${MIN_PER_ARM}` : g.id === 'E3' ? `≥${MIN_FEEDBACK}` : `>0`;
  return `| ${mark} ${g.id} | ${g.question} | ${g.have} | ${need} |`;
}

function armRow(a: ArmStats): string {
  const fix = a.medianFixMinutes === null ? '—' : `${n1(a.medianFixMinutes)} 分钟`;
  return `| ${ARM_LABEL[a.arm]} | ${a.n} | ${a.resolved} | ${pctText(a.resolutionRate)} | ${fix} | ${
    a.resolved === 0 ? '—' : pctText(a.recurrenceRate)
  } |`;
}

/**
 * 把报告渲染成 Markdown。
 * 刻意不输出"整体评分"之类的单一数字：一个被压成 86 分的指标，
 * 会掩盖"其实只有 3 个样本"这件事，而这正是要防的。
 */
export function renderEffectReport(r: EffectReport, opts: { ansi?: boolean } = {}): string {
  const ansi = opts.ansi ?? false;
  const L: string[] = [];
  const t = r.totals;

  L.push('# DebugMem 效果报告');
  L.push('');
  L.push(`- 项目：${r.projectId || '(无工作区)'}`);
  L.push(`- 生成时间：${r.generatedAt}`);
  const spanText =
    r.spanDays >= 1 ? `${r.spanDays.toFixed(1)} 天` : `${Math.max(1, Math.round(r.spanDays * 1440))} 分钟`;
  L.push(`- 数据跨度：${spanText}，${t.onsets} 次报错 / ${t.traces} 条经验`);
  L.push('');

  L.push('## 一句话结论');
  L.push('');
  L.push(`> ${r.verdict}`);
  L.push('');

  // —— 证据阶梯 ——
  L.push('## 证据阶梯：四道门，现在过了几道');
  L.push('');
  L.push('| 关卡 | 问题 | 现有 | 门槛 |');
  L.push('| --- | --- | --- | --- |');
  for (const g of r.gates) L.push(gateLine(g));
  L.push('');
  for (const g of r.gates) {
    L.push(`- **${g.id}**（${g.verdict === 'pass' ? '已过' : '未过'}）：${g.detail}`);
  }
  L.push('');
  L.push('> E1 只说明链路通，E4 才说明有用。前三级全过但 E4 未过时，');
  L.push('> 结论只能是"用户觉得有帮助"，不能是"修得更快了"。');
  L.push('');

  // —— 漏斗 ——
  L.push('## 漏斗：一次报错走到哪一步就断了');
  L.push('');
  const f = r.funnel;
  const fSteps: Array<[string, number]> = [
    ['报错发生', f.onsets],
    ['库里有同签名旧经验（按时间推算）', f.opportunities],
    ['当时确实命中并记录', f.recalled],
    ['被展示/点开', f.used],
    ['点开并采纳', f.accepted],
    ['给出评价', f.evaluated],
    ['评价为有用', f.helpful],
  ];
  L.push('| 环节 | 次数 | 相对首环节 | 条图 |');
  L.push('| --- | --- | --- | --- |');
  for (const [name, v] of fSteps) {
    const rel = f.onsets === 0 ? 0 : v / f.onsets;
    L.push(`| ${name} | ${v} | ${pctText(rel)} | ${bar(rel)} |`);
  }
  L.push('');
  const firstBreak = fSteps.findIndex(([, v], i) => i > 0 && v === 0);
  if (firstBreak > 0) {
    L.push(`**断点在第 ${firstBreak} 步（${fSteps[firstBreak][0]}）**——它前面都有数，它自己是 0。`);
    L.push('后面的环节在它修好之前不会有任何有意义的数字。');
    L.push('');
  }

  // —— 对照组 ——
  L.push('## 因果检验：和"不给提示"比');
  L.push('');
  L.push('| 组别 | 报错数 | 修好数 | 转化率 | 修复耗时中位数 | 7 天内复发率 |');
  L.push('| --- | --- | --- | --- | --- | --- |');
  for (const arm of ['intervention', 'control', 'cold'] as const) L.push(armRow(r.arms[arm]));
  L.push('');
  if (r.lift === null) {
    const gapI = Math.max(0, MIN_PER_ARM - r.arms.intervention.n);
    const gapC = Math.max(0, MIN_PER_ARM - r.arms.control.n);
    L.push(`**还不能比。** 提示组还差 ${gapI} 条、对照组还差 ${gapC} 条（每臂 ${MIN_PER_ARM} 条）才能下结论。`);
    L.push('');
    L.push('为什么必须等：同一个人同一台机器，第二次遇到同类错天然就快。');
    L.push('没有对照组，快的部分全会被误记成插件的功劳——这是效果证明里最常见的一种自欺。');
  } else {
    const pp = (r.lift * 100).toFixed(1);
    const dir = r.lift > 0 ? '高' : '低';
    L.push(`转化率差：**${dir} ${Math.abs(Number(pp))} 个百分点**（提示组 − 对照组）。`);
    L.push('');
    L.push('置信说明：这是单臂 ${MIN_PER_ARM}+ 的粗略对比，仍未做显著性检验；');
    L.push('若差距 <10pp，按"没有可辨差异"处理更稳妥。');
  }
  L.push('');

  // —— 按错误族 ——
  L.push('## 按错误族看：哪一类是自己会重复的');
  L.push('');
  if (r.families.length === 0) {
    L.push('（还没有数据）');
  } else {
    L.push('| 错误族 | 报错次数 | 已修复 | 下次可召回 | 经验条数 |');
    L.push('| --- | --- | --- | --- | --- |');
    for (const row of r.families) {
      const rec = row.onsets === 0 ? '—' : `${row.recallable}/${row.onsets}`;
      L.push(`| ${row.family} | ${row.onsets} | ${row.resolved} | ${rec} | ${row.traces} |`);
    }
    L.push('');
    L.push('"下次可召回"= 该族报错再次发生时，库里已经躺着同签名经验的次数。');
    L.push('这个比例越高，第二类错误（记忆层）才越有存在意义。');
  }
  L.push('');

  // —— 记忆资产 ——
  L.push('## 四层记忆的资产量');
  L.push('');
  L.push('| 层 | 有内容 | 生效 |');
  L.push('| --- | --- | --- |');
  L.push(`| L1 轨迹 | ${t.traces} | — |`);
  L.push(`| L2 策略 | ${t.policies} | ${t.policiesActive} |`);
  L.push(`| L2 技能 | ${t.skills} | ${t.skillsActive} |`);
  L.push(`| L3 事实 | ${t.facts} | ${t.factsActive} |`);
  L.push('');
  if (t.policies === 0 && t.skills === 0) {
    L.push('L2 为空：经验还停留在"一条条个案"，没有压缩成"下次该查什么"。');
    L.push('这一步需要手动跑一次「DebugMem: 归纳策略」。');
    L.push('');
  }

  // —— 健康检查 ——
  if (r.health.length > 0) {
    L.push('## 数据健康');
    L.push('');
    for (const h of r.health) {
      const mark = h.severity === 'error' ? '❌' : h.severity === 'warn' ? '⚠️' : 'ℹ️';
      L.push(`- ${mark} \`${h.code}\`：${h.message}`);
    }
    L.push('');
  }

  // —— 下一步 ——
  L.push('## 想让它证明自己的作用，还差什么');
  L.push('');
  const todo: string[] = [];
  if (!r.gates.find((g) => g.id === 'E1')!.verdict.startsWith('pass')) {
    todo.push('先让"同类报错能召回"发生一次：制造同一个错误两次，第二次看有没有提示。');
  }
  if (r.gates.find((g) => g.id === 'E2')!.verdict !== 'pass') {
    todo.push('每次看到提示就点开（命令面板「DebugMem: 查看历史修复」也算一次曝光）。');
  }
  if (r.gates.find((g) => g.id === 'E3')!.verdict !== 'pass') {
    todo.push(`看到提示后随手用「标记刚才的建议有用/没用」表态，攒够 ${MIN_FEEDBACK} 条。`);
  }
  if (r.gates.find((g) => g.id === 'E4')!.verdict !== 'pass') {
    todo.push(
      `保持对照组开启（当前扣下比例在设置里），让提示组/对照组各攒到 ${MIN_PER_ARM} 次报错。`,
    );
  }
  if (todo.length === 0) todo.push('四道门都过了——此时可以开始关注"修复耗时的中位数下降"这类幅度指标。');
  for (const s of todo) L.push(`- ${s}`);
  L.push('');
  L.push('---');
  L.push('');
  L.push('*本报告全部由本地数据库计算，不含任何上传。*');

  const text = L.join('\n');
  return ansi ? text : text;
}
