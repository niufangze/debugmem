/**
 * L1 → L2 归纳（M3）。**纯逻辑，不 import vscode**，因此可以完全离线测试。
 *
 * 设计原则（对应 docs/03 §5.2 M3）：
 *   1. LLM 只负责"提出候选"，**入库必须人工审核**——这是质量闸门，不能自动化。
 *   2. 候选必须过四道自动校验，逐条给出拒绝理由（不能只说"不合格"）：
 *        可执行 / 可证伪 / 可迁移 / 有溯源
 *   3. 最大的失败模式是产出"正确的废话"（"仔细检查代码"）。所以废话检测是硬要求，
 *      并且要有**手写基准**做对照——如果 LLM 写得不如手写那条，就别扩量。
 *
 * 一条重要边界：这里的 rubric 是**启发式**，只能筛掉明显不合格的，
 * 判断"这条策略是否真的可迁移"仍然只能靠人。自动校验的作用是**减少人的阅读量**，不是替代人。
 */
import { tokenize } from './text';

/** 一次归纳能用的最小样本数（计划书 §5.2 M3：少于 3 条不归纳） */
export const MIN_TRACES = 3;
/** 单批最多喂多少条样本（多了会超模型上下文，也让 LLM 抓不住主线） */
export const MAX_TRACES_PER_BATCH = 12;

/** 喂给 LLM 的一条 L1 样本（只带归纳需要的字段，不整表丢过去） */
export interface TraceSample {
  id: number;
  identity: string;
  family: string;
  /** 可读的报错原文（已脱敏、已截断）——注意不能用 message_norm，那是检索用的切词文本 */
  errorText: string;
  symbolName: string;
  pathRel: string;
  /** 自动捕获的修复 diff */
  fixDiff: string;
}

export interface InductionRequest {
  family: string;
  identity: string;
  samples: TraceSample[];
  /**
   * L3 环境事实（可选）。把"这个项目里通常什么成立"喂给归纳器，
   * 策略才能写出"在 service 层先查…"这种带环境限定的内容，而不是放之四海的空话。
   * 传进来的是 human-readable 的 claim 列表，不是数据库行。
   */
  worldFacts?: string[];
}

export interface PolicyDraft {
  policyText: string;
  sourceTraceIds: number[];
}

export interface RejectReason {
  draft: PolicyDraft;
  reasons: string[];
}

/** ———————————————— 1. Prompt 构造 ———————————————— */

export function buildInductionPrompt(req: InductionRequest): { system: string; user: string } {
  const system = [
    '你是一个"调试经验归纳器"。你的唯一任务：把若干条**同一根因族**的真实修复轨迹，压缩成一条可执行的检查路径。',
    '',
    '硬性要求：',
    '1. 只输出 JSON，不要任何解释文字、不要 Markdown 围栏。',
    '2. 每条策略必须带 sourceTraceIds，且只能使用我给你的 trace id。',
    '3. 策略写法必须是"先查 X，再改 Y"这种**可执行步骤**，不是总结、不是感想。',
    '4. 必须写出**终止条件**：什么信号说明这条策略不适用、应当立刻停手。',
    '5. 禁止输出空话：例如"仔细检查代码""注意边界条件""确保逻辑正确"。这类内容一律视为无效。',
    '6. 如果这些轨迹**不足以**归纳出可迁移的策略，就返回 {"policies": []}。宁可空手而归，也不要编。',
    '',
    '输出格式：',
    '{"policies":[{"policyText":"…","sourceTraceIds":[1,2]}]}',
  ].join('\n');

  const lines: string[] = [
    `根因族：${req.family}`,
    `错误身份：${req.identity}`,
    `样本数：${req.samples.length}`,
    '',
  ];

  // L3 环境事实：有就带上，让策略能引用环境而不是泛泛而谈
  if (req.worldFacts && req.worldFacts.length > 0) {
    lines.push('该项目的环境事实（可引用，但不要把它们当成就一定成立）：');
    for (const f of req.worldFacts.slice(0, 8)) lines.push(`- ${f}`);
    lines.push('');
  }

  for (const s of req.samples) {
    lines.push(`--- trace #${s.id} ---`);
    lines.push(`位置：${s.pathRel}${s.symbolName ? ' in ' + s.symbolName : ''}`);
    lines.push(`报错：${s.errorText.slice(0, 400)}`);
    lines.push(`当时的修复：`);
    lines.push(s.fixDiff ? s.fixDiff.slice(0, 600) : '(未捕获到代码改动)');
    lines.push('');
  }
  lines.push('请只输出 JSON。');

  return { system, user: lines.join('\n') };
}

/** ———————————————— 2. 把 LLM 的回复解析成候选 ———————————————— */

/**
 * 从模型回复里抽出策略数组。
 *
 * 必须容忍的现实情况（都在测试里覆盖）：
 *   - 明明要求只回 JSON，它还是加了 ```json 围栏或前置解释；
 *   - 字段名写成 source_trace_ids / sourceTraceIds 两种；
 *   - 返回单个对象而不是数组；
 *   - 完全不是 JSON（此时返回 errors，不抛异常——一次失败不该让整条链路崩）。
 */
export function extractPolicies(raw: string): { drafts: PolicyDraft[]; errors: string[] } {
  const errors: string[] = [];
  if (!raw || !raw.trim()) return { drafts: [], errors: ['回复为空'] };

  const candidates: string[] = [];
  // 1) 优先抓 ```json ... ``` 围栏
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(raw)) !== null) candidates.push(m[1].trim());
  // 2) 再试整段
  candidates.push(raw.trim());
  // 3) 退而求其次：抓第一个 { 到最后一个 }
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));

  for (const text of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const list = normalizeShape(parsed);
    if (list === null) continue;
    const drafts: PolicyDraft[] = [];
    for (const item of list) {
      const d = toDraft(item);
      if (d) drafts.push(d);
      else errors.push('有一条策略缺少 policyText 或 sourceTraceIds，已丢弃');
    }
    return { drafts, errors };
  }
  return { drafts: [], errors: [...errors, '回复里没有可解析的 JSON'] };
}

function normalizeShape(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['policies', 'strategies', 'result', 'items']) {
      const v = obj[key];
      if (Array.isArray(v)) return v;
    }
    // 单个策略对象
    if ('policyText' in obj || 'policy_text' in obj) return [obj];
  }
  return null;
}

function toDraft(item: unknown): PolicyDraft | null {
  if (!item || typeof item !== 'object') return null;
  const o = item as Record<string, unknown>;
  const textRaw = o.policyText ?? o.policy_text ?? o.text;
  if (typeof textRaw !== 'string' || !textRaw.trim()) return null;
  const idsRaw = o.sourceTraceIds ?? o.source_trace_ids ?? o.sourceIds ?? o.source_ids;
  const sourceTraceIds = Array.isArray(idsRaw)
    ? idsRaw.map((x) => (typeof x === 'number' ? x : Number(x))).filter((n) => Number.isFinite(n))
    : [];
  return { policyText: textRaw.trim(), sourceTraceIds };
}

/** ———————————————— 3. 四道 rubric（启发式） ———————————————— */

/** "正确的废话"词表。命中任意一个且句子没有可执行内容 → 判废 */
const PLATITUDES = [
  '仔细检查',
  '认真检查',
  '仔细阅读',
  '注意边界',
  '注意细节',
  '小心谨慎',
  '多加注意',
  '确保正确',
  '确保逻辑正确',
  '避免错误',
  '多想想',
  '关注代码质量',
  '遵循最佳实践',
  '好好调试',
];

/** 可执行性：出现"动作"词，说明它真的在指导操作，而不是在发表感想 */
const ACTION_MARKERS = [
  '先',
  '首先',
  '第一步',
  '再',
  '然后',
  '检查',
  '追溯',
  '确认',
  '定位',
  '改为',
  '改成',
  '替换',
  '加上',
  '加入',
  '删除',
  '移出',
  '打印',
  '断言',
  '断言',
  '向上',
  '向上游',
];

/** 可证伪性：必须写得出"什么时候不成立 / 何时停手" */
const STOP_MARKERS = ['停止', '终止', '停手', '不适用', '否则', '若不', '如果发现', '排除', '改为检查', '不要继续'];

/** 可迁移性：出现具体行号 / 具体文件，说明它在复述一次性事实 */
const ONE_OFF_PATTERNS = [/第\s*\d+\s*行/, /\bline\s*\d+/i, /:\d+:\d+/];

export interface RubricResult {
  passed: boolean;
  checks: { executable: boolean; falsifiable: boolean; transferable: boolean; provenance: boolean };
  reasons: string[];
  /** 不致命但值得人看一眼的提示（不参与 pass/fail 判定） */
  notes: string[];
}

/**
 * 剥掉空话短语，再看剩下的还有没有"真动作"。
 *
 * 为什么必须剥：空话里天然带动作词——"仔细**检查**代码里的空值判断，**注意**边界条件"
 * 会因为含"检查/注意"被判定为"可执行"。早期版本就是这样，它只是碰巧被
 * "没有终止条件"拦下的（换个写法就漏了）。剥掉之后剩下的"代码里的空值判断"没有动作词，
 * 才判得准。
 */
function stripPlatitudes(text: string): string {
  let t = text;
  for (const w of PLATITUDES) t = t.split(w).join(' ');
  return t;
}

/** 提示用什么"检查位置"的限定词，缺了通常意味着策略太笼统（只提示，不拒绝） */
const SCOPE_WORDS = ['上游', '下游', '第一个', '边界', '入参', '调用处', '来源', '返回值', '签名', '参数', '外部'];

/**
 * 检查前三条（有溯源需要外部 id 集合，见 validateDrafts）。
 * 注意：这是**启发式**，不是语义判断。它的价值是减少人的阅读量，不是替代人。
 */
export function checkRubric(policyText: string): RubricResult {
  const text = (policyText ?? '').trim();
  const reasons: string[] = [];
  const notes: string[] = [];

  // 1) 可执行：剥掉空话后仍要有动作，且有对象
  const stripped = stripPlatitudes(text);
  const hasAction = ACTION_MARKERS.some((w) => stripped.includes(w));
  const hasPlatitude = PLATITUDES.some((w) => text.includes(w));
  const executable = hasAction && text.length >= 15 && text.length <= 300;
  if (!executable) {
    if (hasPlatitude && !hasAction) reasons.push('只有空话，剥掉套话后没有可执行动作（如"仔细检查代码"）');
    else if (text.length < 15) reasons.push('太短，不构成可执行步骤');
    else if (text.length > 300) reasons.push('过长，包含多条策略，应拆开');
    else reasons.push('看不出"先查什么、再改什么"的动作序列');
  } else if (hasPlatitude) {
    notes.push('含有套话措辞，建议去掉以免显得空洞');
  }

  // 2) 可证伪
  const falsifiable = STOP_MARKERS.some((w) => text.includes(w));
  if (!falsifiable) reasons.push('没有终止条件：读者无法判断什么时候该停手');

  // 3) 可迁移
  const oneOff = ONE_OFF_PATTERNS.some((re) => re.test(text));
  const transferable = !oneOff;
  if (!transferable) reasons.push('包含具体行号/坐标，属于一次性事实，不可迁移');

  // 4) 溯源（占位，由 validateDrafts 填）
  const provenance = true;

  // 非致命提示
  if (!SCOPE_WORDS.some((w) => text.includes(w))) {
    notes.push('未指出具体检查位置（如"上游/入参/调用处"），可能过于笼统');
  }

  return {
    passed: executable && falsifiable && transferable && provenance,
    checks: { executable, falsifiable, transferable, provenance },
    reasons,
    notes,
  };
}

/** ———————————————— 4. 校验 + 去重 ———————————————— */

/** 分词后的 Jaccard 相似度，用于"与已有策略是否重复" */
export function jaccard(a: string, b: string): number {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** 相似度超过该值视为与已有策略重复（该合并而不是新增） */
export const DUP_THRESHOLD = 0.82;

export function validateDrafts(
  drafts: PolicyDraft[],
  knownTraceIds: number[],
  existingPolicyTexts: string[] = [],
): { accepted: PolicyDraft[]; rejected: RejectReason[] } {
  const known = new Set(knownTraceIds);
  const accepted: PolicyDraft[] = [];
  const rejected: RejectReason[] = [];

  for (const draft of drafts) {
    const reasons: string[] = [];

    // 溯源：id 必须真实存在。**编造 id 是最危险的失败模式**——
    // 它会让"这条策略来自实证"变成一句空话，而人很难逐条核对。
    if (draft.sourceTraceIds.length === 0) reasons.push('没有 sourceTraceIds：无法追溯来自哪几条经验');
    const bogus = draft.sourceTraceIds.filter((id) => !known.has(id));
    if (bogus.length) reasons.push(`sourceTraceIds 里有不存在的 id：${bogus.join(', ')}（可能是编造的）`);

    const rubric = checkRubric(draft.policyText);
    reasons.push(...rubric.reasons);

    // 与已有策略重复
    let bestDup = { text: '', score: 0 };
    for (const ex of existingPolicyTexts) {
      const s = jaccard(draft.policyText, ex);
      if (s > bestDup.score) bestDup = { text: ex, score: s };
    }
    if (bestDup.score >= DUP_THRESHOLD) {
      reasons.push(`与已有策略重复（相似度 ${bestDup.score.toFixed(2)}）：应合并而不是新增`);
    }

    // 两条候选内部互相重复
    const dupAccepted = accepted.find((a) => jaccard(a.policyText, draft.policyText) >= DUP_THRESHOLD);
    if (dupAccepted) reasons.push('与本批已接受的另一条候选重复');

    if (reasons.length) rejected.push({ draft, reasons });
    else accepted.push(draft);
  }

  return { accepted, rejected };
}

/** ———————————————— 5. 与手写基准对比 ———————————————— */

export interface BaselineComparison {
  llm: { text: string; rubric: RubricResult };
  baseline: { text: string; rubric: RubricResult };
  /** LLM 在四项检查上的通过数 vs 手写基准的通过数 */
  llmVerdict: string;
}

/**
 * 把 LLM 产出与**手写基准**并排比。
 *
 * 为什么必须有这一步（计划书原话）：如果 LLM 写的还不如自己手写的那条，
 * 那问题不在 LLM，而在 L1 字段设计或 prompt —— 先修那个，再扩量。
 * 所以这里不追求"自动判优劣"，只把两边的结构差异摊开，判断权交给人。
 */
export function compareWithBaseline(llmText: string, baselineText: string): BaselineComparison {
  const llmRubric = checkRubric(llmText);
  const baseRubric = checkRubric(baselineText);
  const count = (r: RubricResult): number => Object.values(r.checks).filter(Boolean).length;
  const a = count(llmRubric);
  const b = count(baseRubric);
  const verdict = a > b ? 'LLM 通过项更多' : a < b ? 'LLM 不如手写基准' : '两者通过项相同（需人工判断语义质量）';
  return { llm: { text: llmText, rubric: llmRubric }, baseline: { text: baselineText, rubric: baseRubric }, llmVerdict: verdict };
}

/** ———————————————— 6. 批量切分 ———————————————— */

/** 样本超过上限就分批归纳（每批最多 MAX_TRACES_PER_BATCH 条） */
export function batchSamples(samples: TraceSample[], size = MAX_TRACES_PER_BATCH): TraceSample[][] {
  if (size <= 0) return [samples];
  const out: TraceSample[][] = [];
  for (let i = 0; i < samples.length; i += size) out.push(samples.slice(i, i + size));
  return out;
}
