/**
 * L3 世界模型：关于"这个项目里通常什么成立"的环境认知。
 *
 * 与 L2/Skill 的区别（必须分清，否则 L3 会退化成"又一层策略"）：
 *   L2 / Skill 回答「该怎么做」——程序性知识，可执行、有终止条件。
 *   L3 回答「这里通常是什么样」——环境事实，可被观测推翻、会随代码结构变化而过期。
 * 所以 L3 的每一次输出都必须带**推翻条件**（falsifier）与**支撑数据**，否则它就是散文。
 *
 * 三层来源（置信度递减）：
 *   1. 统计事实   ：从库里算出来（"null-deref 在 src/service 高发 5/9"）——确定性，最高置信
 *   2. 结构事实   ：从工作区结构读出来（有 tests/、有 controller/）——确定性
 *   3. 归纳事实   ：LLM 从策略与轨迹里总结（"controller 层通常已有框架校验"）——需人工审核
 *
 * L3 怎么**被使用**（不能只是展示）：
 *   - 检索先验：给"历史上同类报错高发的位置"加权（有上限、有理由、只重排不拦截）
 *   - 归纳上下文：把环境事实喂给 L2 归纳，让策略能引用环境
 *   - 解释来源："为什么推这条"可以说出依据的环境事实
 *
 * L3 怎么**被评估**（这是当初砍掉它的原因，必须解决）：
 *   - 过期检测：重算统计，支撑不足或比例跌破阈值 → stale
 *   - 消融对比：带/不带先验各跑一次检索，比较排序质量（脚本 + 测试）
 *   - 误导率：因 L3 导致候选顺序变差、用户标记「没用」的比例（用 exposures 可算）
 */
import { fnv1a } from './errors';

/** 一条事实至少要有这么多条轨迹支撑，否则不叫"通常" */
export const MIN_SUPPORT = 3;
/** 判定"高发"的比例阈值 */
export const CONCENTRATION_RATIO = 0.5;
/** L3 先验对检索分数的**总加成上限**：只许微调排序，不许主导结果 */
export const MAX_PRIOR_BOOST = 0.2;

export type FactKind = 'distribution' | 'concentration' | 'resolution' | 'structure';
export type FactScope = 'project' | 'family' | 'bucket';
export type FactSource = 'computed' | 'structure' | 'llm';
export type FactStatus = 'candidate' | 'active' | 'stale' | 'retired';

export interface WorldFact {
  id?: number;
  projectId: string;
  kind: FactKind;
  scopeType: FactScope;
  scopeValue: string;
  /** 人类可读的一句话（要能贴给用户看，不是内部标记） */
  claim: string;
  /** 支撑数据：{count,total,ratio,traceIds} 之类，便于事后核对 */
  data: Record<string, unknown>;
  confidence: number;
  source: FactSource;
  status: FactStatus;
  /** 什么观察会推翻它。空字符串视为不合格（下游校验会拒绝） */
  falsifier: string;
  lastVerifiedAt: string;
  createdAt: string;
}

/** 统计输入：某个 (根因族 × 路径桶) 的计数 */
export interface FamilyBucketStat {
  family: string;
  bucket: string;
  count: number;
  /** 该项目所有轨迹数，用于算占比 */
  total: number;
  resolved: number;
}

/** 工作区结构输入（由适配层扫描后传入，core 不碰文件系统） */
export interface StructureInput {
  languages: string[];
  hasTests: boolean;
  dirs: string[];
}

export interface WorldFactDraft {
  kind: FactKind;
  scopeType: FactScope;
  scopeValue: string;
  claim: string;
  data: Record<string, unknown>;
  confidence: number;
  source: FactSource;
  falsifier: string;
}

/**
 * 从统计 + 结构算出环境事实。**纯函数**：同样的输入永远得到同样的输出，
 * 因此"这条事实为什么存在"永远可复现（这是它能被评估的前提）。
 */
export function computeFacts(projectId: string, stats: FamilyBucketStat[], structure?: StructureInput): WorldFactDraft[] {
  const out: WorldFactDraft[] = [];
  const total = stats.reduce((m, s) => Math.max(m, s.total), 0) || stats.reduce((a, s) => a + s.count, 0);

  // —— 1. 族 × 桶分布：某族在某个位置出现过多少次 ——
  for (const s of stats) {
    if (s.count < MIN_SUPPORT) continue;
    const ratio = total > 0 ? s.count / total : 0;
    out.push({
      kind: 'distribution',
      scopeType: 'family',
      scopeValue: s.family,
      claim: `「${s.family}」在 ${s.bucket} 出现过 ${s.count} 次（占全部报错 ${pct(ratio)}）`,
      data: { family: s.family, bucket: s.bucket, count: s.count, total, ratio: round(ratio) },
      confidence: round(Math.min(1, s.count / 10) * 0.6 + Math.min(0.4, ratio)),
      source: 'computed',
      falsifier: `若「${s.family}」在 ${s.bucket} 的新增轨迹少于 ${MIN_SUPPORT} 条，则此结论不成立`,
    });
  }

  // —— 2. 高发区：某族的报错是否集中在某个位置 ——
  const byFamily = new Map<string, FamilyBucketStat[]>();
  for (const s of stats) {
    const list = byFamily.get(s.family) ?? [];
    list.push(s);
    byFamily.set(s.family, list);
  }
  for (const [family, list] of byFamily) {
    const famTotal = list.reduce((a, s) => a + s.count, 0);
    if (famTotal < MIN_SUPPORT) continue;
    // 「高发区」必须建立在**有比较**的前提上。
    // 如果一个族只出现在一个位置，说它"集中在那个位置"是自我满足的废话（必然 100%），
    // 还会让它抢占检索先验。这种情况信息已由 distribution 事实承载，不必再叫"高发区"。
    if (list.length < 2) continue;
    const top = [...list].sort((a, b) => b.count - a.count)[0];
    const ratio = top.count / famTotal;
    if (ratio < CONCENTRATION_RATIO) continue;
    out.push({
      kind: 'concentration',
      scopeType: 'family',
      scopeValue: family,
      claim: `「${family}」的高发区是 ${top.bucket}（${top.count}/${famTotal}，${pct(ratio)}）—— 遇到该族报错时优先看这一层`,
      data: { family, bucket: top.bucket, count: top.count, familyTotal: famTotal, ratio: round(ratio) },
      confidence: round(Math.min(1, famTotal / 8) * 0.5 + ratio * 0.5),
      source: 'computed',
      falsifier: `若「${family}」在 ${top.bucket} 之外的轨迹累计超过 ${top.count} 条，则"高发区"不再成立`,
    });
  }

  // —— 3. 修复成功率：某族的经验能不能真的被用起来 ——
  for (const [family, list] of byFamily) {
    const cnt = list.reduce((a, s) => a + s.count, 0);
    const res = list.reduce((a, s) => a + s.resolved, 0);
    if (cnt < MIN_SUPPORT) continue;
    const ratio = res / cnt;
    out.push({
      kind: 'resolution',
      scopeType: 'family',
      scopeValue: family,
      claim: `「${family}」类报错在该项目的解决率 ${pct(ratio)}（${res}/${cnt}）`,
      data: { family, resolved: res, count: cnt, ratio: round(ratio) },
      confidence: 0.7,
      source: 'computed',
      falsifier: '若该族新增轨迹中有相当比例长期未解决，则此解决率不再代表当前情况',
    });
  }

  // —— 4. 结构事实：工作区的客观形态 ——
  if (structure) {
    if (structure.hasTests) {
      out.push({
        kind: 'structure',
        scopeType: 'project',
        scopeValue: projectId,
        claim: '该项目有测试目录：修复后应优先用测试验证，而不是只靠"看起来对了"',
        data: { hasTests: true },
        confidence: 0.95,
        source: 'structure',
        falsifier: '若测试目录被删除或测试长期不可运行，则此前提不成立',
      });
    }
    const langs = structure.languages.filter((l) => l && l !== 'unsupported' && l !== 'plaintext');
    if (langs.length > 0) {
      out.push({
        kind: 'structure',
        scopeType: 'project',
        scopeValue: projectId,
        claim: `该工作区的主要语言：${langs.slice(0, 5).join('、')}`,
        data: { languages: langs.slice(0, 5) },
        confidence: 0.9,
        source: 'structure',
        falsifier: '若工作区新增其它语言为主的目录，则该描述不完整',
      });
    }
  }

  return out;
}

// ———————————————— L3 如何被使用：检索先验 ————————————————

export interface PriorQuery {
  family: string;
  bucket: string;
}

export interface PriorResult {
  /** 加到检索分数上的总加成，[0, MAX_PRIOR_BOOST] */
  boost: number;
  /** 可展示的理由（要能放进"为什么推这条"里） */
  reasons: string[];
  /** 命中但加成被上限截断时置 true，便于观测"先验是否过强" */
  capped: boolean;
}

/**
 * 由环境事实推出检索先验。
 *
 * 两条硬约束，缺一条这个机制就会变成"凭感觉调分数"：
 *   1. **有上限**：总加成 ≤ MAX_PRIOR_BOOST（0.2）。L3 只能微调排序，不能主导结果——
 *      主导权必须留给"同身份/同族/同路径"这些直接证据。
 *   2. **有理由**：每条加成都要能说出依据的事实，否则无法解释、也无法评估。
 */
export function worldPrior(facts: WorldFact[], q: PriorQuery): PriorResult {
  const reasons: string[] = [];
  let boost = 0;

  for (const f of facts) {
    if (f.status !== 'active') continue;
    if (f.scopeType !== 'family' || f.scopeValue !== q.family) continue;

    if (f.kind === 'concentration') {
      const bucket = String((f.data as { bucket?: unknown }).bucket ?? '');
      if (bucket && bucket === q.bucket) {
        boost += 0.12;
        reasons.push(`环境认知：${f.claim}`);
      }
    } else if (f.kind === 'distribution') {
      const bucket = String((f.data as { bucket?: unknown }).bucket ?? '');
      const ratio = Number((f.data as { ratio?: unknown }).ratio ?? 0);
      if (bucket && bucket === q.bucket && ratio >= 0.3) {
        boost += 0.08;
        reasons.push(`环境认知：${f.claim}`);
      }
    }
  }

  const capped = boost > MAX_PRIOR_BOOST;
  boost = Math.min(boost, MAX_PRIOR_BOOST);
  return { boost: round(boost), reasons, capped };
}

// ———————————————— L3 如何被评估：过期检测 ————————————————

/**
 * 重算这条事实还成不成立。
 *
 * 为什么必须有：代码结构会变，而"这个项目里空指针高发在 service 层"这种话
 * 一旦写进库就永远像真的。记忆系统里最危险的不是忘，是**记着一个已经不成立的事实**。
 */
export function checkStaleness(fact: WorldFact, current: FamilyBucketStat[], fallbackTotal = 0): { stale: boolean; reason: string } {
  if (fact.kind === 'structure') {
    // 结构事实由适配层单独校验（要读工作区），这里不判
    return { stale: false, reason: '' };
  }
  const fam = String((fact.data as { family?: unknown }).family ?? '');
  const bucket = String((fact.data as { bucket?: unknown }).bucket ?? '');
  const total = current.reduce((m, s) => Math.max(m, s.total), 0) || fallbackTotal;

  if (fact.kind === 'distribution' || fact.kind === 'concentration') {
    const hit = current.filter((s) => s.family === fam && (!bucket || s.bucket === bucket));
    const count = hit.reduce((a, s) => a + s.count, 0);
    if (count < MIN_SUPPORT) {
      return { stale: true, reason: `支撑不足：现在只有 ${count} 条（门槛 ${MIN_SUPPORT}）` };
    }
    if (fact.kind === 'concentration') {
      const famTotal = current.filter((s) => s.family === fam).reduce((a, s) => a + s.count, 0);
      const ratio = famTotal > 0 ? count / famTotal : 0;
      if (ratio < CONCENTRATION_RATIO) {
        return { stale: true, reason: `高发区已转移：占比降到 ${pct(ratio)}（门槛 ${pct(CONCENTRATION_RATIO)}）` };
      }
    }
    void total;
    return { stale: false, reason: '' };
  }

  return { stale: false, reason: '' };
}

// ———————————————— 归纳事实（LLM 产出）的准入门槛 ————————————————

/**
 * 审核 LLM 提出的环境事实。
 * 要求比 L2 更严：事实没有"执行步骤"兜底，一旦错了会**静默地影响所有同类判断**。
 */
export function validateDistilledFact(
  draft: { claim: string; falsifier: string; sourceTraceIds: number[]; scopeType: FactScope; scopeValue: string },
  knownTraceIds: number[],
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const claim = (draft.claim ?? '').trim();
  if (claim.length < 10) reasons.push('claim 太短，不构成一条可核对的环境事实');
  if (claim.length > 200) reasons.push('claim 过长，应拆成多条');
  if (!draft.falsifier || draft.falsifier.trim().length < 8) {
    reasons.push('缺少推翻条件（falsifier）：不可证伪的"事实"不该进库');
  }
  if (!Array.isArray(draft.sourceTraceIds) || draft.sourceTraceIds.length === 0) {
    reasons.push('没有支撑轨迹 id：无法追溯这条认知从哪来');
  } else {
    const known = new Set(knownTraceIds);
    const bogus = draft.sourceTraceIds.filter((id) => !known.has(id));
    if (bogus.length) reasons.push(`支撑 id 不存在：${bogus.join(', ')}`);
  }
  if (!['project', 'family', 'bucket'].includes(draft.scopeType)) reasons.push('scopeType 非法');
  if (!draft.scopeValue || !draft.scopeValue.trim()) reasons.push('scopeValue 为空：事实必须限定在某个范围内');
  // 空话词表复用 L2 的思路：环境事实也不许是"代码质量很重要"这种
  if (/^.{0,6}(很重要|需要注意|要小心)/.test(claim)) reasons.push('像是套话而非可核对的事实');
  return { ok: reasons.length === 0, reasons };
}

// ———————————————— 工具 ————————————————

const round = (n: number): number => Math.round(n * 1000) / 1000;
const pct = (n: number): string => `${Math.round(n * 100)}%`;

/** 由工作区根路径算出稳定的项目标识（用于把记忆按项目隔离） */
export function projectIdOf(rootFsPath: string): string {
  const norm = rootFsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const name = norm.split('/').pop() || 'project';
  const safe = name.replace(/[^\w\u4e00-\u9fa5.-]/g, '_').slice(0, 24);
  return `${safe}#${fnv1a(norm.toLowerCase()).slice(0, 6)}`;
}
