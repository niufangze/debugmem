/**
 * 归纳准备度诊断：回答"L2 为什么是 0 条"。
 *
 * 为什么值得单独一层：
 *   这个问题有**四种完全不同的原因**，而它们在界面上长得一模一样（都是 0 条）：
 *     1. 没有轨迹                  → 继续写代码
 *     2. 有轨迹，但没有一族到 3 条   → 再攒几条
 *     3. 够门槛了，但归纳命令没跑过  → 去点「归纳策略」
 *     4. 跑过了，候选策略没人激活    → 去点「审核策略」
 *   混在一起说"数量不够"是错的——第 3、4 种情况下数量早就够。
 *
 * 为什么是纯函数：这些判定会决定用户下一步干什么，必须能用构造数据钉死，
 * 而不是靠"看界面感觉对了"。
 */
import { MIN_TRACES } from './induce';

export interface FamilySamples {
  family: string;
  samples: number;
}

export interface ReadinessInput {
  families: FamilySamples[];
  policies: Array<{ status: string }>;
  skills: Array<{ status: string }>;
  /** 可用语言模型数量；-1 表示"没查"（离线场景不要因此拦住用户） */
  modelCount: number;
}

export interface FamilyReady extends FamilySamples {
  ok: boolean;
  /** 还差几条才到门槛；已达标为 0 */
  gap: number;
}

export type ReadinessVerdict =
  | 'no-traces'
  | 'below-threshold'
  | 'ready-never-ran'
  | 'candidates-only'
  | 'active';

export interface Readiness {
  verdict: ReadinessVerdict;
  /** 一句话结论（直接告诉用户卡在哪一环） */
  title: string;
  families: FamilyReady[];
  readyFamilies: string[];
  advice: string[];
}

export function diagnoseInduction(input: ReadinessInput): Readiness {
  const families: FamilyReady[] = input.families
    .map((f) => ({ ...f, ok: f.samples >= MIN_TRACES, gap: Math.max(0, MIN_TRACES - f.samples) }))
    .sort((a, b) => b.samples - a.samples || a.family.localeCompare(b.family));
  const readyFamilies = families.filter((f) => f.ok).map((f) => f.family);
  const activePolicies = input.policies.filter((p) => p.status === 'active').length;
  const advice: string[] = [];

  if (families.length === 0) {
    advice.push('先在项目里真实地修几个 bug（终端跑崩或 Pylance 报错都算），再回来看。');
    return {
      verdict: 'no-traces',
      title: '库里还没有任何带修复内容的轨迹，L1 是空的。',
      families,
      readyFamilies,
      advice,
    };
  }

  if (readyFamilies.length === 0) {
    const worst = families
      .slice(0, 3)
      .map((f) => `${f.family}（${f.samples}/${MIN_TRACES}）`)
      .join('、');
    advice.push(`再攒几条：${worst}。同族错误重复出现才归得出来。`);
    advice.push('注意：门槛是「同族 + 同项目 + 带 fix_diff」，跨族不能凑数。');
    return {
      verdict: 'below-threshold',
      title: `L1 不够：没有一个族到 ${MIN_TRACES} 条。`,
      families,
      readyFamilies,
      advice,
    };
  }

  // 到了这里，L1 已经达标 —— 后面两种原因都与"数量"无关
  if (input.policies.length === 0) {
    advice.push(`跑「DebugMem: 归纳策略」，选 ${readyFamilies[0]}（已有 ${families[0].samples} 条样本）。`);
    if (input.modelCount === 0) {
      advice.push('但归纳需要语言模型：先装 GitHub Copilot 并登录，否则命令会直接报"没有可用的模型"。');
    }
    advice.push('归纳结果是「候选」，需要人工逐条确认后才会入库。');
    return {
      verdict: 'ready-never-ran',
      title: `L1 已经够了（${readyFamilies.length} 个族达标），但归纳命令还没跑过——L2 为 0 是因为没跑，不是没料。`,
      families,
      readyFamilies,
      advice,
    };
  }

  if (activePolicies === 0) {
    advice.push('跑「DebugMem: 审核策略」，把候选逐条过一遍并置为生效。');
    advice.push('未生效的策略不会被结晶成技能，也不会参与检索。');
    return {
      verdict: 'candidates-only',
      title: `有 ${input.policies.length} 条候选策略，但没有一条生效——结晶拿不到原料。`,
      families,
      readyFamilies,
      advice,
    };
  }

  advice.push('L2 已生效。下一步跑「DebugMem: 把策略结晶成技能」，把检查路径变成可执行步骤。');
  return {
    verdict: 'active',
    title: `L2 已有 ${activePolicies} 条生效策略。`,
    families,
    readyFamilies,
    advice,
  };
}

/** 把诊断渲染成给人看的多行文本（命令面板弹窗用） */
export function renderReadiness(r: Readiness, modelCount: number): string {
  const lines: string[] = [];
  lines.push(r.title);
  lines.push('');
  lines.push(`归纳门槛：同族 + 同项目 + 有修复内容，≥ ${MIN_TRACES} 条`);
  for (const f of r.families) {
    const mark = f.ok ? '✅' : '⬜';
    const tail = f.ok ? '可归纳' : `还差 ${f.gap} 条`;
    lines.push(`  ${mark} ${f.family.padEnd(16)} ${String(f.samples).padStart(2)} 条  ${tail}`);
  }
  if (modelCount === 0) {
    lines.push('');
    lines.push('⚠ 当前没有可用的语言模型（未装 Copilot 或未登录）：归纳命令会失败。');
  }
  if (r.advice.length > 0) {
    lines.push('');
    lines.push('下一步：');
    for (const a of r.advice) lines.push(`  · ${a}`);
  }
  return lines.join('\n');
}
