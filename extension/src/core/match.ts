/**
 * 激活裁决：决定"当前这条报错，该不该推这条技能"。
 *
 * 相对原始方案的关键修改：
 *   原文用"最高相似度 > 0.75 且 reliability >= 0.5"单阈值。
 *   实测发现报错消息归一化后类内相似度几乎恒定（模板化），单一相似度阈值无法校准；
 *   于是改成**分级门控**：先用硬约束（错误类 + 错误码 + 路径范围）筛，再用软特征打分。
 *   好处是每一次激活都能给出可解释理由，评委/用户都能追问"为什么推它"。
 */
import type { ActivationDecision, Skill } from './types';
import { globMatch } from './text';
import { reliability } from './reliability';

/** 当前报错的查询侧特征 */
export interface Query {
  errorClass: string;
  errorCode: string;
  pathRel: string;
  messageNorm: string;
  /** 消息骨架里的结构化线索（如 getter 名、模块名、缺失包名） */
  hints?: string[];
}

export interface MatchOptions {
  /** weak 级别（只同类、无错误码/路径佐证）是否允许展示。默认不允许，避免噪音。 */
  allowWeak?: boolean;
  /** 低于该可靠性下界的技能不参与激活 */
  minReliability?: number;
}

/**
 * 判定单条技能能否覆盖该查询，返回 0~1 的覆盖强度。
 * 返回 null 表示**硬约束不符，直接出局**（不做任何打分）。
 */
export function scoreSkill(skill: Skill, q: Query): { strength: number; reasons: string[] } | null {
  const reasons: string[] = [];
  const a = skill.activation;

  // —— 硬约束 1：错误大类必须一致。跨类召回是纯噪音，宁可漏不要错。——
  if (a.errorClass !== q.errorClass) return null;

  // —— 硬约束 2：错误码（若技能限定）。同码 = 强证据。——
  const codeSpecified = a.errorCodes.length > 0;
  if (codeSpecified && q.errorCode && !a.errorCodes.includes(q.errorCode)) return null;

  // —— 硬约束 3：路径范围。技能若声明了自己只在某目录成立，越界即出局。——
  const globSpecified = a.pathGlobs.length > 0;
  if (globSpecified && !a.pathGlobs.some((g) => globMatch(g, q.pathRel))) return null;

  let strength = 0.4; // 仅同类，起步分
  reasons.push(`同类报错(${a.errorClass})`);

  if (codeSpecified && q.errorCode && a.errorCodes.includes(q.errorCode)) {
    strength += 0.25;
    reasons.push(`错误码命中(${q.errorCode})`);
  } else if (codeSpecified) {
    // 技能限定了错误码，但查询没有错误码 → 不能给满信心
    strength -= 0.15;
    reasons.push('查询缺少错误码');
  }

  if (globSpecified) {
    strength += 0.2;
    reasons.push(`路径落在适用范围(${a.pathGlobs.join(',')})`);
  }

  // —— 软特征：消息关键词。命中才加分，不命中不扣（表述差异是常态）。——
  const msg = q.messageNorm.toLowerCase();
  const kw = a.messageKeywords.filter((k) => k && msg.includes(k.toLowerCase()));
  if (a.messageKeywords.length > 0) {
    if (kw.length > 0) {
      strength += Math.min(0.2, 0.1 * kw.length);
      reasons.push(`关键词命中(${kw.join('/')})`);
    } else {
      strength -= 0.1;
      reasons.push('关键词未命中');
    }
  }

  return { strength: Math.max(0, Math.min(0.99, strength)), reasons };
}

/**
 * 在一批技能里选出该推的那条。
 * 排序不是只看 strength：**可靠性也要参与**，否则新技能会挤掉经过验证的老技能。
 * 综合分 = strength × (0.5 + 0.5 × reliability)，即可靠性只做"折扣因子"，不喧宾夺主。
 */
export function decide(skills: Skill[], q: Query, opts: MatchOptions = {}): ActivationDecision {
  const minRel = opts.minReliability ?? 0.3;
  const allowWeak = opts.allowWeak ?? false;

  const ranked = skills
    .filter((s) => s.status !== 'retired' && s.status !== 'degraded')
    .map((s) => {
      const scored = scoreSkill(s, q);
      if (!scored) return null;
      const rel = reliability(s.successes, s.failures);
      const composite = scored.strength * (0.5 + 0.5 * rel);
      return { skill: s, ...scored, rel, composite };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.composite - a.composite);

  if (ranked.length === 0) {
    return { level: 'none', skill: null, reasons: ['无同类技能'], confidence: 0 };
  }

  const best = ranked[0];

  // 等级判定：把"有多强的证据"与"技能有多可靠"分开表达
  let level: ActivationDecision['level'];
  if (best.strength >= 0.85) level = 'exact';
  else if (best.strength >= 0.6) level = 'strong';
  else level = 'weak';

  if (level === 'weak' && !allowWeak) {
    return {
      level: 'none',
      skill: null,
      reasons: [...best.reasons, '证据不足，暂不激活（仅同类匹配）'],
      confidence: best.composite,
    };
  }
  if (best.rel < minRel) {
    return {
      level: 'none',
      skill: null,
      reasons: [...best.reasons, `可靠性过低(${best.rel.toFixed(2)})，不激活`],
      confidence: best.composite,
    };
  }

  return { level, skill: best.skill, reasons: best.reasons, confidence: best.composite };
}
