/**
 * 错误身份层：把"静态诊断身份"与"运行时异常身份"归一到同一根因族。
 *
 * 为什么必须有这一层（docs/02 §13.7）：
 *   同一个 bug「对 None 取属性」在两个体系里**叫两个名字**——
 *   编辑器里是 `reportOptionalMemberAccess`，运行时报 `AttributeError`。
 *   不建映射，同一问题会被沉淀成两条互不相干的经验，复用率被永久稀释。
 *
 * 两层结构，缺一不可：
 *   - family   ：少数几个根因族，**只负责跨体系归并**（同族 = 同一种 bug 的两种叫法）；
 *   - identity ：具体错误身份，保持**开放**（异常类型 / rule id 原样承载），
 *                负责精确召回与展示。未知身份一律降级成 family='unknown' 且
 *                identity 原样保留，**绝不抛异常**——否则任何一条没见过的长尾报错
 *                都会把采集链路打断，而"全量报错"恰恰要求长尾也能进库。
 *
 * 刻意不做的事：
 *   1. 不把 family 做得更细（比如一个异常类型一族）——那就是把封闭 5 类换个名字重写；
 *   2. 不因为"这个身份我没见过"就改写它——identity 是证据，不是我们编的标签；
 *   3. 不猜：长尾运行时身份（ValueError / RecursionError / …）没有可靠的静态孪生，
 *      就让它留在 unknown，而不是硬塞进一个"其他"族把族变成垃圾桶。
 *
 * 本文件不 import 'vscode'，也不依赖任何第三方包（core 层的硬约束）。
 */
import type { IdentitySource, RootCauseFamily } from './types';

// ————————————————————————————————————————————————————————————————
// 1. 根因族定义
// ————————————————————————————————————————————————————————————————

export interface RootCauseFamilyDef {
  id: RootCauseFamily;
  /** 中文短标签，可直接进 UI（侧边栏分组 / CodeAction 标题） */
  label: string;
  /** 判定边界：写清"什么算、什么不算"。不写边界，族迟早被当成万能桶 */
  boundary: string;
}

/**
 * 8 个根因族 + unknown。数量刻意压在 6–10：少于 6 会把不同修法的问题合成一类
 * （推错技能比不推更糟），多于 10 就退化成又一个封闭分类法。
 */
export const ROOT_CAUSE_FAMILIES: readonly RootCauseFamilyDef[] = [
  {
    id: 'null-deref',
    label: '空值解引用',
    boundary: '值确实为 None/null，失败发生在"用它"的那一步（取属性、取下标、调用、迭代、运算）。'
      + '对象存在但缺成员属于 missing-attr；对非 None 的值调用失败属于 type-mismatch。',
  },
  {
    id: 'undefined-name',
    label: '名字未定义',
    boundary: '名字在当前作用域里根本不存在（含"局部变量未绑定就使用"）。'
      + '对象存在但属性拼错属于 missing-attr。',
  },
  {
    id: 'missing-attr',
    label: '属性/成员缺失',
    boundary: '对象存在、类型明确，只是没有这个属性——修法是补属性或改调用，不是判空。'
      + '与 null-deref 必须分开，否则会推"上游判空"这种完全不对的技能。',
  },
  {
    id: 'missing-key',
    label: '键不存在',
    boundary: '映射类（dict/TypedDict）按键访问失败。序列按下标失败属于 index-oob。',
  },
  {
    id: 'index-oob',
    label: '越界/不可下标',
    boundary: '按下标取元素失败：越界，或对象不可下标（含对 None 取下标）。'
      + '族层面合并的原因是"失败都发生在取下标这一步"，identity 层面仍严格区分。',
  },
  {
    id: 'type-mismatch',
    label: '类型不匹配',
    boundary: '类型/参数/返回值不匹配或非法操作数。与"值非法"（ValueError 一类）分开。',
  },
  {
    id: 'import-missing',
    label: '导入失败',
    boundary: '模块或导入符号找不到。符号存在但未定义属于 undefined-name。',
  },
  {
    id: 'syntax',
    label: '语法/缩进',
    boundary: '解析阶段就编译不过（含缩进错误、tabs/spaces 混用）。运行时语义错误不算。',
  },
  {
    id: 'unknown',
    label: '未归类',
    boundary: '身份未知，或已知但两侧没有可靠对应（长尾运行时身份）。'
      + 'identity 原样保留，等真实数据积累后再补映射，绝不在采集时丢信息。',
  },
];

// ————————————————————————————————————————————————————————————————
// 2. alias 表（静态身份 ⇄ 运行时身份）
// ————————————————————————————————————————————————————————————————

export interface IdentityAlias {
  id: string;
  family: Exclude<RootCauseFamily, 'unknown'>;
  /** 运行时侧身份：CPython 异常类型。查表不区分大小写，输出保留原文 */
  runtime: readonly string[];
  /** 静态侧身份：Pylance 的 report* / Ruff·pyflakes·pycodestyle 的代码 */
  staticIds: readonly string[];
  /**
   * 消歧特征（可选）。同一个身份字面可能属于两个族——最典型的是 AttributeError：
   * 既可能是"对 None 取属性"，也可能是"对象存在但没这个属性"，两者修法完全相反。
   * 填了本字段的组**只有消息命中**才生效；未填的组是无条件兜底（按出现频率默认）。
   */
  messagePatterns?: readonly RegExp[];
  /** 为什么这两个身份算同一根因（审计用：族判错时先看这里） */
  why: string;
}

// 注意：下面各组的 messagePatterns 里"空值"的写法必须口径一致（NoneType / 'None' / "None"），
// 口径不一致是最难查的一类误判——同一个 None 在 Pylance 消息里是 "None"、在 CPython 里是 'NoneType'。
// （历史坑：旧规则用 \b 收尾，而引号后不成立，导致整条规则静默失效，见 errors.ts 的 py-none-attr）

/**
 * 表是**有序**的：同一身份的多个候选组里，靠前的"消歧组"优先，靠后的"无条件组"兜底。
 * 每加一组都要在 test/identity.test.js 里配一条样本，否则这张表会慢慢烂成 if 墙。
 *
 * 覆盖范围：只收 **Python 身份**（v1 的语言范围：Pylance/Ruff 的 rule id + CPython 异常类型）。
 * 非 Python 身份不硬塞进来——否则会为了 M0 遗留的多语言路径，把族稀释成"大杂烩"。
 */
export const ALIAS_GROUPS: readonly IdentityAlias[] = [
  {
    // 消歧组 1：消息里明确是"对 None 取属性" → 确证为 null-deref（高置信度）
    id: 'py-attr-on-none',
    family: 'null-deref',
    runtime: ['AttributeError'],
    staticIds: [],
    messagePatterns: [/['"]NoneType['"] object has no attribute|None object has no attribute|not a known attribute of "None"/i],
    why: '§13.7 的原型案例：运行时 AttributeError(NoneType) ⇄ 静态 reportOptionalMemberAccess，'
      + '同一个 bug 在两个体系里的两个名字。消息明确提到 None 时直接确证，不必靠频率猜。'
      + '必须排在 py-attr-missing 之前：两条消息都含 "object has no attribute"，只有对象类型能区分。',
  },
  {
    // 消歧组 2：对象真实存在、只是没这个成员 → missing-attr（修法完全不同）
    id: 'py-attr-missing',
    family: 'missing-attr',
    runtime: ['AttributeError'],
    staticIds: ['reportAttributeAccessIssue'],
    messagePatterns: [/object has no attribute|has no attribute ['"]/i],
    why: '同样是 AttributeError：对象真实存在、只是没有这个成员（含模块成员拼错）。'
      + '修法是补属性/改调用；与空引用混族会直接推错技能，所以必须先于兜底组匹配。',
  },
  {
    // 兜底组：没有消息上下文时，AttributeError 按最高频的那种解释（对 None 取属性）归族。
    // 静态侧的 reportOptional* 全部落在这里，因为它们本身就只由"值可能是 None"触发。
    id: 'py-attr-default',
    family: 'null-deref',
    runtime: ['AttributeError'],
    staticIds: ['reportOptionalMemberAccess', 'reportOptionalCall', 'reportOptionalIterable', 'reportOptionalOperand'],
    why: '同一身份的兜底归属：没有上下文时无法区分两族，按 Python 里最高频的成因（对 None 取属性）归；'
      + '置信度会随之调低，M2 做跨体系召回时可用 confidence 决定是否放宽。',
  },
  {
    id: 'py-subscript-none',
    family: 'index-oob',
    runtime: ['TypeError'],
    staticIds: [],
    messagePatterns: [/is not subscriptable/i],
    why: '运行时"None 不可下标"是 reportOptionalSubscript 的真实孪生（Pylance 侧叫 reportOptionalSubscript，'
      + 'CPython 侧抛的是 TypeError 而非 IndexError），因此与 IndexError 同族。',
  },
  {
    // 过度合并修复：str.format 的占位符越界 ≠ 序列下标越界。
    // 前者是格式串与实参对不上（改格式串/补参数），后者是循环边界/取值（改边界）；
    // 混在一族会把"改循环边界"的技能推到 format 报错上 —— 推错技能比不推更糟。
    // 必须排在 py-index-oob 之前（两条消息都抛 IndexError，只有措辞能区分）。
    id: 'py-format-index',
    family: 'type-mismatch',
    runtime: ['IndexError'],
    staticIds: [],
    // 刻意不依赖数字：capture 可能传模板，数字已被抹成 <N>（实测模板形如 "Replacement index <N> out of range ..."）
    messagePatterns: [/Replacement index .* out of range for positional args tuple/i],
    why: 'CPython 把 str.format 的占位符不匹配也抛成 IndexError（措辞里带 Replacement index / positional args tuple），'
      + '但修法是核对格式串与实参个数，与"序列下标越界"完全不同，故归"参数/类型不匹配"这一族。',
  },
  {
    id: 'py-index-oob',
    family: 'index-oob',
    runtime: ['IndexError'],
    staticIds: ['reportOptionalSubscript'],
    why: '越界与"对不可下标对象取下标"都发生在"按索引取元素"这一步，族层面合并；'
      + 'identity 层面仍严格区分（IndexError vs None 不可下标），召回不受影响。',
  },
  {
    id: 'py-none-operand',
    family: 'null-deref',
    runtime: ['TypeError'],
    staticIds: [],
    messagePatterns: [
      /['"]NoneType['"] object is not (?:callable|iterable|hashable)/i,
      // 注意：**不要依赖 "type(s)" 字面**。templateMessage 会把实参抹成 <ARGS>，
      // 于是同一句话有两种形态：
      //   原始：unsupported operand type(s) for +: 'NoneType' and 'int'
      //   模板：unsupported operand type(<ARGS>) for +: 'NoneType' and 'int'
      // 调用方传哪一种都可能（capture 传原始消息，历史调用点传模板），所以只锚定稳定前缀
      // "unsupported operand" + 后面出现 NoneType；`[^\n]*` 而不是 `.*` 是为了不被多行文本吃掉。
      /unsupported operand\b[^\n]*NoneType/i,
      /can only concatenate [^\n]*NoneType/i,
      /object of type ['"]NoneType['"] has no len\(\)/i,
      /not supported between instances of [^\n]*NoneType/i,
    ],
    why: 'None 参与调用/迭代/运算，与"对 None 取属性"同一根因（值本不该为 None），只是失败的操作不同：'
      + 'None+1（unsupported operand）、str+None（can only concatenate）、len(None)、None<3（between instances）都归这里。'
      + '注意要区分开"int 不可调用"——那是 type-mismatch，不是空值。',
  },
  {
    id: 'py-undefined-name',
    family: 'undefined-name',
    runtime: ['NameError'],
    staticIds: ['reportUndefinedVariable', 'F821'],
    why: 'NameError 与 Pylance reportUndefinedVariable、pyflakes F821（undefined name）说的是同一件事。',
  },
  {
    id: 'py-unbound-local',
    family: 'undefined-name',
    runtime: ['UnboundLocalError'],
    staticIds: ['reportUnboundVariable'],
    why: 'UnboundLocalError 是 NameError 的子类，语义同为"名字没有值"；静态侧对应 reportUnboundVariable。',
  },
  {
    id: 'py-missing-key',
    family: 'missing-key',
    runtime: ['KeyError'],
    staticIds: [],
    why: 'dict/TypedDict 缺键。静态侧没有稳定的一一对应（Pylance 按类型系统报另一类问题），故只有运行时一侧。',
  },
  {
    id: 'py-type-mismatch',
    family: 'type-mismatch',
    runtime: ['TypeError'],
    staticIds: [
      'reportArgumentType',
      'reportAssignmentType',
      'reportReturnType',
      'reportCallIssue',
      'reportOperatorIssue',
      'reportGeneralTypeIssues',
      'reportInvalidTypeArguments',
      'reportInvalidTypeForm',
    ],
    why: '运行时 TypeError（非法操作数/参数）与 Pylance 的各类 report*Type* 指向同一类"类型对不上"的问题；'
      + '具体是哪一种，交给 identity 精确区分。',
  },
  {
    id: 'py-import-missing',
    family: 'import-missing',
    runtime: ['ModuleNotFoundError', 'ImportError'],
    staticIds: ['reportMissingImports', 'reportMissingModuleSource'],
    why: 'ModuleNotFoundError/ImportError 与 reportMissingImports 是同一个失败：模块或导入符号不存在。',
  },
  {
    id: 'py-syntax',
    family: 'syntax',
    runtime: ['SyntaxError', 'IndentationError', 'TabError'],
    staticIds: ['E999', 'E101', 'E111', 'E117', 'W191'],
    why: '解析阶段就编译不过（含缩进/tabs-spaces 混用）：TabError ⇄ W191、IndentationError ⇄ E111 等。'
      + '这类以前除 SyntaxError 外全落 UNKNOWN。',
  },
];

// ————————————————————————————————————————————————————————————————
// 3. 查表与归一化
// ————————————————————————————————————————————————————————————————

/** 身份 → 候选组。用小写键：查表不区分大小写，但输出永远保留原文（看下一节） */
const RUNTIME_INDEX = new Map<string, IdentityAlias[]>();
const STATIC_INDEX = new Map<string, IdentityAlias[]>();

function indexPush(index: Map<string, IdentityAlias[]>, rawId: string, group: IdentityAlias): void {
  const key = rawId.toLowerCase();
  const bucket = index.get(key);
  if (bucket) bucket.push(group);
  else index.set(key, [group]);
}

// 模块加载时建索引（表是常量，索引也是一次性的）。重复身份是**有意**的：
// 它表示"这个身份有两种可能的根因"，靠 messagePatterns 消歧。
for (const group of ALIAS_GROUPS) {
  for (const id of group.runtime) indexPush(RUNTIME_INDEX, id, group);
  for (const id of group.staticIds) indexPush(STATIC_INDEX, id, group);
}

/** 静态诊断 rule id 的形状：Pylance 的 reportXxx，或 Ruff/pyflakes/pycodestyle 的"字母+数字"码 */
const STATIC_ID_SHAPE = /^(?:report[A-Z]\w*|[A-Z]{1,4}\d{3,4})$/;
/** 运行时异常类型的形状（允许 a.b.C 这种全限定名，如 json.JSONDecodeError） */
const RUNTIME_ID_SHAPE = /^[A-Za-z_][\w.]*(?:Error|Exception|Interrupt|Exit|Warning|Iteration)$/;

/** 只按形态推断来源；推不出来就返回 'unknown'，不硬猜 */
function inferSource(identity: string): IdentitySource {
  if (STATIC_ID_SHAPE.test(identity)) return 'static';
  if (RUNTIME_ID_SHAPE.test(identity)) return 'runtime';
  return 'unknown';
}

export interface IdentityInput {
  /** 错误身份原文：运行时异常类型，或静态诊断 rule id */
  identity: string;
  /**
   * 来源标记。'auto'（默认）= 按身份形态推断；显式给出更稳（同一个字面在两个体系里
   * 都可能出现时，只有调用方知道它是从哪一侧来的）。
   */
  source?: IdentitySource | 'auto';
  /** 可选上下文消息：同一身份字面可能属于不同族，用它消歧（如 AttributeError） */
  message?: string;
}

export interface NormalizedIdentity {
  /** 根因族，用于跨体系归并；无法判定时为 'unknown'（绝不抛异常） */
  family: RootCauseFamily;
  /** 具体错误身份，**原样保留**输入（trim 后）。未知身份也照样带着它走 */
  identity: string;
  /** 这条身份来自哪一侧体系（output 永远是具体一侧或 'unknown'，不会是 'auto'） */
  source: IdentitySource;
  /** 命中的 alias 组 id；未命中为空串（审计用：族判错时能一眼定位到哪条映射） */
  aliasId: string;
  /** 归族置信度 [0,1)：1 只在"规则精确且无歧义"时接近 */
  confidence: number;
}

interface ParsedInput {
  identity: string;
  source: IdentitySource | 'auto';
  message: string;
}

/**
 * 入参归一。这一层必须**极其宽容**：它是采集链路的地基，
 * 任何脏输入（null / 数字 / identity 缺失）都不许让整条链路抛掉。
 */
function parseInput(input: IdentityInput | string | null | undefined, hint: IdentitySource | 'auto'): ParsedInput {
  if (typeof input === 'string') return { identity: input.trim(), source: hint, message: '' };
  if (!input) return { identity: '', source: hint, message: '' };

  const rawIdentity: unknown = input.identity;
  const identity =
    typeof rawIdentity === 'string'
      ? rawIdentity.trim()
      : rawIdentity === null || rawIdentity === undefined
        ? ''
        : String(rawIdentity).trim();

  const rawSource = input.source;
  const source: IdentitySource | 'auto' =
    rawSource === 'static' || rawSource === 'runtime' || rawSource === 'auto' || rawSource === 'unknown'
      ? rawSource
      : hint;

  const rawMessage: unknown = input.message;
  const message = typeof rawMessage === 'string' ? rawMessage : '';

  return { identity, source, message };
}

/** 解析出"从哪一侧查表"；显式来源优先，其次形态，最后看表里实际有哪一侧 */
function resolveSide(identity: string, source: IdentitySource | 'auto'): IdentitySource {
  if (source === 'static' || source === 'runtime') return source;
  const inferred = inferSource(identity);
  if (inferred !== 'unknown') return inferred;
  const key = identity.toLowerCase();
  if (STATIC_INDEX.has(key)) return 'static';
  if (RUNTIME_INDEX.has(key)) return 'runtime';
  return 'unknown';
}

interface PickResult {
  group: IdentityAlias;
  /** 是否靠 messagePatterns 精确命中（区分"确证"与"按频率兜底"） */
  viaPattern: boolean;
}

/**
 * 在候选组里挑一个：消歧组必须消息命中才算数；否则退回第一个无条件组。
 * 顺序由 ALIAS_GROUPS 的书写顺序决定 —— 越具体的组越靠前。
 */
function pickGroup(candidates: readonly IdentityAlias[], message: string): PickResult | null {
  let fallback: IdentityAlias | null = null;
  let onlyPatternGroup: IdentityAlias | null = null;
  for (const group of candidates) {
    const patterns = group.messagePatterns;
    if (!patterns || patterns.length === 0) {
      if (!fallback) fallback = group;
      continue;
    }
    if (message && patterns.some((re) => re.test(message))) return { group, viaPattern: true };
    if (!onlyPatternGroup) onlyPatternGroup = group;
  }
  if (fallback) return { group: fallback, viaPattern: false };
  // 没有无条件组可兜底：若这个身份在表里只可能属于这一个族（例如静态 rule id
  // reportAttributeAccessIssue —— 它本身就只在"属性不存在"这一种语境下产生，无需消歧），
  // 仍然给出结论，而不是硬判成 unknown 把信息丢掉。
  if (onlyPatternGroup && candidates.length === 1) return { group: onlyPatternGroup, viaPattern: false };
  return null;
}

/**
 * 把一个错误身份归一成 { family, identity }。
 *
 * 用法（三种写法都支持，因为调用点写得顺手比 API 洁癖重要）：
 *   normalizeIdentity('AttributeError')                                  // 按形态推断来源
 *   normalizeIdentity('reportOptionalMemberAccess', 'static')            // 明确是从编辑器来的
 *   normalizeIdentity({ identity: 'AttributeError', source: 'runtime', message: "'User' object has no attribute 'x'" })
 *
 * 保证：任何输入都不抛异常；未知身份 family='unknown' 且 identity 原样返回。
 */
export function normalizeIdentity(
  input: IdentityInput | string | null | undefined,
  sourceHint: IdentitySource | 'auto' = 'auto',
): NormalizedIdentity {
  const parsed = parseInput(input, sourceHint);
  const identity = parsed.identity;

  // 没有身份就谈不上归族。identity 留空串而不是编一个名字——编名字等于制造假证据。
  if (!identity) {
    return { family: 'unknown', identity: '', source: 'unknown', aliasId: '', confidence: 0 };
  }

  const side = resolveSide(identity, parsed.source);
  const index = side === 'static' ? STATIC_INDEX : side === 'runtime' ? RUNTIME_INDEX : null;
  const candidates = index ? (index.get(identity.toLowerCase()) ?? []) : [];
  const picked = pickGroup(candidates, parsed.message);

  if (!picked) {
    // 长尾/未知身份：优雅降级。identity 必须原样带出去（这是"全量报错"能进库的前提）
    return {
      family: 'unknown',
      identity,
      source: side === 'unknown' ? inferSource(identity) : side,
      aliasId: '',
      confidence: 0,
    };
  }

  // 一个身份有多个候选组 = 这个身份本身有歧义（如 AttributeError 两族）
  const ambiguous = candidates.length > 1;
  const confidence = picked.viaPattern
    ? 0.95
    : parsed.message && !ambiguous
      ? 0.9
      : ambiguous
        ? parsed.message
          ? 0.75 // 给了消息但没命中消歧特征：按频率兜底，别给满信心
          : 0.6 // 连消息都没有：只是"最常见的那种叫法"
        : 0.9;

  return {
    family: picked.group.family,
    identity,
    source: side === 'unknown' ? inferSource(identity) : side,
    aliasId: picked.group.id,
    confidence,
  };
}

/**
 * 两个身份是否属于同一根因族（M2 去重/跨体系召回要用）。
 *
 * 刻意让 unknown **不等于** unknown：两个都没归族的身份之间没有任何证据表明它们
 * 是同一个 bug，把它们当同族就等于"不知道也算相同"，会直接制造错误合并。
 */
export function sameFamily(
  a: IdentityInput | string | null | undefined,
  b: IdentityInput | string | null | undefined,
): boolean {
  const fa = normalizeIdentity(a).family;
  const fb = normalizeIdentity(b).family;
  return fa !== 'unknown' && fa === fb;
}

// ————————————————————————————————————————————————————————————————
// 4. 开放类分类（消息 → 身份 → 族）
// ————————————————————————————————————————————————————————————————

export interface OpenClassifyResult {
  family: RootCauseFamily;
  /** 开放身份：运行时异常类型 / 静态 rule id；识别不出时为空串（不编造） */
  identity: string;
  source: IdentitySource;
  /** 诊断/输出提供方原样透传（如 'Pylance'、'runtime'），落库时写进 traces.source */
  provider: string;
  /** 识别规则 id，保证可解释：'static-code' / 'runtime-type' / 'none' */
  ruleId: string;
  confidence: number;
}

/**
 * traceback 里"最后抛出的那一个"才是用户真正看到的失败原因——
 * 链式异常（raise ... from）会叠好几段，前面那些是中间过程。
 * 异常类型行必然顶格（缩进的源码行/帧行不会命中），所以 ^ 是可靠的。
 */
const EXC_TYPE_LINE = /^([A-Za-z_][\w.]*(?:Error|Exception|Interrupt|Exit|Warning|Iteration))\b/gm;

/** 从一段终端输出里取最后一个异常类型；取不到返回空串 */
function detectRuntimeIdentity(text: string): string {
  let last = '';
  for (const m of text.matchAll(EXC_TYPE_LINE)) last = m[1];
  return last;
}

/**
 * 开放类分类：把一条报错归成"身份 + 根因族"。
 *
 * 与旧 `classify()` 的关系：旧函数是封闭 5 类的**过渡期兼容层**（多语言规则表，
 * 仍在给 UI/统计供数）；本函数是新代码该用的入口。两者并行的理由见 errors.ts 顶部。
 *
 * `code` 非空时优先把它当身份——VS Code 诊断的 code 就是工具自己给的身份，
 * 比我们从消息里猜更可信（Pylance 的 report*、Ruff 的 F821 都在这里）。
 */
export function classifyOpen(message: string, code = '', source = ''): OpenClassifyResult {
  const text = typeof message === 'string' ? message : '';
  const codeStr = typeof code === 'string' ? code.trim() : '';
  // provider 只是透传字段，但**类型必须稳定**：JS 调用方（诊断对象/终端来源）可能传 null/undefined，
  // 让它流进返回值就会把"我以为它是字符串"的假设带进落库与 UI 拼接里。
  const provider = typeof source === 'string' ? source : '';

  if (codeStr) {
    const n = normalizeIdentity({ identity: codeStr, source: 'static', message: text });
    return { family: n.family, identity: n.identity, source: 'static', provider, ruleId: 'static-code', confidence: n.confidence };
  }

  const detected = detectRuntimeIdentity(text);
  if (detected) {
    const n = normalizeIdentity({ identity: detected, source: 'runtime', message: text });
    return { family: n.family, identity: n.identity, source: 'runtime', provider, ruleId: 'runtime-type', confidence: n.confidence };
  }

  // 消息里没有任何可识别的身份：老规矩，unknown + identity 空串，绝不猜
  return { family: 'unknown', identity: '', source: 'unknown', provider, ruleId: 'none', confidence: 0 };
}
