/**
 * L2 → Skill 结晶（M4 的"造"那一半）。
 *
 * Skill 与 L2 策略的区别不在于"更高级"，而在于**可执行、可判定、可退役**：
 *   - L2 是一段人读的话（可对可错，但没法自动判断何时该用）；
 *   - Skill 必须三要素齐全：**激活条件**（什么报错触发）+ **执行步骤**（按顺序做）+ **终止条件**（何时立刻停手），
 *     外加一条**否定边界**（什么情况下一定不适用）。
 * 少了终止条件，技能会被过度套用；少了否定边界，它会退化成"遇到同类就推"，这正是本项目要避免的。
 *
 * 分工原则：机器只做"草稿 + 校验"，**人负责补最后一刀**。
 * 具体来说 `notApplicable`（否定边界）刻意不允许自动生成——它需要判断"这个项目的这个坑什么时候不成立"，
 * 那是策略质量的核心，不能由模板填空代替。
 */
import type { RootCauseFamily } from './types';
import { ROOT_CAUSE_FAMILIES } from './identity';

export interface PolicyLike {
  id: number;
  family: RootCauseFamily | string;
  identity: string;
  text: string;
  sourceTraceIds: number[];
}

export interface EvidenceTrace {
  id: number;
  /** 工作区相对路径（用来推导技能的适用范围） */
  pathRel: string;
}

export interface SkillActivationDraft {
  errorClass: string;
  errorCodes: string[];
  pathGlobs: string[];
  messageKeywords: string[];
}

export interface SkillDraft {
  name: string;
  activation: SkillActivationDraft;
  steps: string[];
  termination: string;
  /** 否定边界：机器留空，必须人来填 */
  notApplicable: string;
}

const TERMINATION_RE = /(终止条件|终止|停止条件|停手条件)\s*[：:]\s*([\s\S]+)$/;
const MAX_STEPS = 5;

/** 把一条策略拆成"正文 + 终止条件" */
export function splitPolicy(text: string): { body: string; termination: string } {
  const raw = (text ?? '').trim();
  const m = TERMINATION_RE.exec(raw);
  if (!m) return { body: raw, termination: '' };
  return { body: raw.slice(0, m.index).trim().replace(/[；;。]$/, ''), termination: m[2].trim() };
}

/** 把正文拆成步骤：按分号/句号切开，过短的碎片并入相邻步 */
export function splitSteps(body: string): string[] {
  const parts = (body ?? '')
    .split(/[；;。]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const steps: string[] = [];
  for (const p of parts) {
    if (p.length < 5 && steps.length > 0) {
      // 太短，多半是断句噪音，接回上一步
      steps[steps.length - 1] = `${steps[steps.length - 1]}；${p}`;
    } else {
      steps.push(p);
    }
  }
  if (steps.length > MAX_STEPS) {
    const head = steps.slice(0, MAX_STEPS - 1);
    head.push(steps.slice(MAX_STEPS - 1).join('；'));
    return head;
  }
  return steps;
}

const familyLabel = (family: string): string => {
  const f = ROOT_CAUSE_FAMILIES.find((x) => (x.id as string) === family);
  return f ? f.label : family || '未分类';
};

/**
 * 由 L2 策略生成 Skill 草稿。
 *
 * 三个刻意的设计：
 *   1. **适用范围从证据推**：若所有证据都落在同一个路径桶，就把技能限定在这个桶；
 *      否则不限。否则"在 service 层学到的东西"会被推到 view 层（过度套用）。
 *   2. **不提取 messageKeywords**：从自由文本里抠关键词噪声太大，而且族 + 范围已经是硬门控了。
 *   3. **notApplicable 留空**：必须人填，见文件头说明。
 */
export function draftFromPolicy(policy: PolicyLike, evidence: EvidenceTrace[]): SkillDraft {
  const { body, termination } = splitPolicy(policy.text);
  const steps = splitSteps(body);

  const buckets = new Set<string>();
  for (const e of evidence) {
    const parts = (e.pathRel || '').split('/').filter(Boolean);
    if (parts.length > 1) buckets.add(parts.slice(0, 2).join('/'));
  }
  // 只有一个桶 → 限定在该桶；多于一个桶 → 说明跨模块通用，不限
  const pathGlobs = buckets.size === 1 ? [`${[...buckets][0]}/**`] : [];

  const head = (steps[0] ?? body).replace(/^先/, '').slice(0, 16);
  return {
    name: `${familyLabel(String(policy.family))}：${head}`,
    activation: {
      errorClass: String(policy.family),
      errorCodes: [],
      pathGlobs,
      messageKeywords: [],
    },
    steps,
    termination,
    notApplicable: '',
  };
}

export interface SkillValidation {
  ok: boolean;
  reasons: string[];
  notes: string[];
}

/**
 * 草稿校验。分两档用途：
 *   - 存草稿（requireNotApplicable=false）：只要结构像样就收；
 *   - 转 active（requireNotApplicable=true）：**否定边界必须填**，否则不许生效。
 */
export function validateSkillDraft(draft: SkillDraft, opts: { requireNotApplicable?: boolean } = {}): SkillValidation {
  const reasons: string[] = [];
  const notes: string[] = [];

  const steps = (draft.steps ?? []).map((s) => (s ?? '').trim()).filter(Boolean);
  if (steps.length === 0) reasons.push('没有任何执行步骤');
  if (steps.length > MAX_STEPS) reasons.push(`步骤过多（${steps.length} 步），应合并到 ${MAX_STEPS} 步以内`);
  if (steps.length === 1) notes.push('只有一步：确认它真的构成的是一条"检查路径"，而不是一句提醒');
  if (steps.some((s) => s.length < 4)) reasons.push('有过短的步骤，无法执行');

  const term = (draft.termination ?? '').trim();
  if (term.length < 6) reasons.push('缺少终止条件：技能会因为过度套用而变成噪音');

  const fam = (draft.activation?.errorClass ?? '').trim();
  if (!fam || fam === 'unknown') reasons.push('激活条件缺少根因族（unknown 族不许结晶成技能）');

  for (const g of draft.activation?.pathGlobs ?? []) {
    if (/^([A-Za-z]:[\\/]|\/)/.test(g)) reasons.push(`范围写成绝对路径了：${g}`);
    if (g.includes('..')) reasons.push(`范围不得包含 ..：${g}`);
  }

  const name = (draft.name ?? '').trim();
  if (!name) reasons.push('技能没有名字');
  else if (name.length > 40) reasons.push('名字过长（>40 字），界面上展示不下');

  if (opts.requireNotApplicable) {
    const na = (draft.notApplicable ?? '').trim();
    if (na.length < 6) reasons.push('否定边界（什么情况下一定不适用）未填写：不许转 active');
    else notes.push('已填写否定边界');
  } else if (!(draft.notApplicable ?? '').trim()) {
    notes.push('否定边界为空：可以先存为草稿，但转 active 前必须补上');
  }

  return { ok: reasons.length === 0, reasons, notes };
}

/** 技能的一句话摘要，供列表与灯泡展示 */
export function summarizeSkill(draft: SkillDraft): string {
  const n = draft.steps.length;
  return `${n} 步 ｜ 终止条件${draft.termination ? '有' : '缺失'} ｜ 范围${draft.activation.pathGlobs.length ? draft.activation.pathGlobs.join(',') : '全工作区'}`;
}
