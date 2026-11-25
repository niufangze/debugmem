/**
 * DebugMem core types.
 *
 * 重要设计约束：本目录（src/core）不得 import 'vscode'。
 * 理由：核心判定逻辑（归一化 / 分类 / 打分 / 可靠性 / 激活）必须是纯函数，
 * 才能在 node 里直接跑单测，而不需要启动 VS Code 宿主（@vscode/test-electron 很慢）。
 */

/**
 * 报错类目（**开放类**）：`errorClass` 现在承载"错误身份"本身——
 * 运行时是异常类型（`NameError` / `TabError` / `RecursionError` / …），
 * 静态是诊断 rule id（`reportOptionalMemberAccess` / `F821` / …）。
 *
 * 为什么必须是开放类：v1 锁定"Python 全量报错"，而错误身份由工具自己给出
 * （Pylance 实测 120 条 report* + CPython 约 70 个异常类型）。只要还是封闭 5 类，
 * `NameError` / `TabError` / `RecursionError` 就全落进 UNKNOWN，既无法按身份召回，
 * 也无法解释"为什么不推"。
 *
 * 旧的封闭 5 类降级为"过渡期展示视图"（见 LegacyErrorClass），只留给尚未改造的
 * 旧调用路径；新代码一律读 `RootCauseFamily` + 身份字符串（见 core/identity.ts）。
 */
export type ErrorClass = string;

/** 旧封闭类目：仅过渡期兼容用，**不得**再用于新判定（否则长尾报错又会塌进 UNKNOWN）。 */
export type LegacyErrorClass =
  | 'NPE'        // 空引用 / undefined 解引用
  | 'INDEX'      // 越界 / index out of range
  | 'TYPE'       // 类型不匹配 / 不可赋值 / 非法操作数
  | 'IMPORT'     // 模块/符号找不到
  | 'SYNTAX'     // 语法错误
  | 'BUILD'      // 编译/构建失败（非单点报错）
  | 'UNKNOWN';

/** 旧封闭类目的取值清单（UI 按类目枚举历史数据时用；判定逻辑不许用它） */
export const LEGACY_ERROR_CLASSES: readonly LegacyErrorClass[] = [
  'NPE',
  'INDEX',
  'TYPE',
  'IMPORT',
  'SYNTAX',
  'BUILD',
  'UNKNOWN',
];

/**
 * 根因族：身份层的**归并维度**，回答"这两条经验是不是同一种 bug 的两种叫法"。
 *
 * 为什么需要它（见 docs/02 §13.7）：同一个 bug「对 None 取属性」在编辑器里
 * 叫 `reportOptionalMemberAccess`，在终端里报 `AttributeError`。不归并，
 * 同一问题会被沉淀成两条互不相干的经验，复用率被永久稀释。
 *
 * 族刻意"少而稳"（8 个 + unknown）：族再往细做，就等于把封闭分类法换个名字
 * 重写一遍，跨体系归并这一层价值也就没了。精确性由 identity 负责，不靠族。
 */
export type RootCauseFamily =
  | 'null-deref'      // 空值解引用：对 None/null 取属性、下标、调用、迭代
  | 'undefined-name'  // 名字未定义 / 未绑定局部变量
  | 'missing-attr'    // 对象存在但没有该属性/成员（与"空引用"修法完全不同）
  | 'missing-key'     // 映射类访问缺键
  | 'index-oob'       // 下标访问失败：越界，或对不可下标的对象取下标
  | 'type-mismatch'   // 类型 / 参数 / 返回值不匹配，非法操作数
  | 'import-missing'  // 模块或导入符号找不到
  | 'syntax'          // 语法 / 缩进（解析阶段就编译不过）
  | 'unknown';        // 未归类：身份原样保留，信息绝不丢（族不确定 ≠ 身份不确定）

/** 身份来自哪一侧体系：运行时异常（终端 traceback）还是静态诊断（编辑器 Problems）。 */
export type IdentitySource = 'runtime' | 'static' | 'unknown';

/** 一次"报错 → 修复"的完整轨迹（L1）。字段严格对齐"后续归纳时真的有用"这一标准。 */
export interface Trace {
  id: number;
  /** 稳定去重键：class|code|pathBucket|topFrameSymbol 的哈希 */
  signature: string;

  errorClass: ErrorClass;
  /**
   * 根因族（可选）。identity 层的归并结果：静态诊断学到的经验将来要能命中
   * 运行时的那条孪生报错，靠的就是这个字段。旧库/旧调用方没有它也能正常工作，
   * 因此设为可选；落库列由 store 侧迁移另行处理（不在本轮改动范围）。
   */
  errorFamily?: RootCauseFamily;
  /**
   * 项目标识：记忆按项目隔离，避免 A 项目的经验干扰 B 项目的推荐。
   * 旧库/旧调用方没有它也能工作（空串 = 未标注项目）。
   */
  projectId?: string;
  /** 工具给出的错误码，如 TS2345 / E0308 / PYLANCE-reportMissingImports。可为空串。 */
  errorCode: string;
  /** typescript | python | java | go | csharp | unknown */
  language: string;
  /** 产生该诊断的提供方，如 tsc / pylance / eslint / rust-analyzer */
  source: string;

  /** 剥离易变部分后的消息骨架，用于检索与聚类 */
  messageNorm: string;
  /** 原始消息（截断），用于人工阅读与审计 */
  messageRaw: string;

  /** 工作区相对路径（POSIX 分隔符）。绝不存绝对路径，避免泄露用户名与跨机失效。 */
  pathRel: string;
  line: number;
  /** 就近的符号名，如 UserService.toDto。可为空。 */
  symbolName: string;

  /** 报错处代码片段（前/后各 N 行，有字符上限） */
  codeBefore: string;
  codeAfter: string;

  /** 从"报错出现"到"报错消失"之间，用户实际改出来的差异 */
  fixDiff: string;
  fixFiles: string[];

  /** 1 = 验通过（诊断消失且测试/运行通过），0 = 未验证，-1 = 没修好 */
  verified: 1 | 0 | -1;
  /** resolved: 诊断消失；abandoned: 超时或被手动放弃；partial: 诊断变化但未消失 */
  outcome: 'resolved' | 'abandoned' | 'partial';

  /** 可观测的"人工干预成本"，这是本项目的核心指标来源 */
  intervention: InterventionMetrics;

  /** 本次修复过程中，如果曾弹出过某个 Skill，记下它的 id */
  skillId: number | null;
  /** 一次会话（约等于"一次坐下修 bug"），用于把多条轨迹归到同一语境 */
  sessionId: string;
  createdAt: string;
}

/**
 * "人工干预次数"的**可操作化定义**。文档里这个词是模糊的；
 * 在编辑器里它才能被真实观测，这本身就是本项目相对 CLI 方案的核心增量。
 */
export interface InterventionMetrics {
  /** 编辑突发次数：间隔 > 1s 的连续编辑算一次。近似"改了几轮" */
  editBursts: number;
  /** 从报错出现到诊断消失的墙钟毫秒 */
  timeToGreenMs: number;
  /** 期间发生的"找线索"动作次数：跳转定义、查找引用、全文搜索 */
  searches: number;
  /** 期间在终端里跑命令的次数（跑测试/跑程序） */
  terminalRuns: number;
  /** 是否有 Skill 被展示给用户 */
  skillSurfaced: boolean;
  /** 用户是否"采纳"了 Skill（点了采纳/按步骤操作） */
  skillAccepted: boolean;
}

export const emptyIntervention = (): InterventionMetrics => ({
  editBursts: 0,
  timeToGreenMs: 0,
  searches: 0,
  terminalRuns: 0,
  skillSurfaced: false,
  skillAccepted: false,
});

/** 归纳出的检查路径（L2）。由 LLM 产出候选 + 人工审核入库。 */
export interface Policy {
  id: number;
  errorClass: ErrorClass;
  errorCode: string;
  /** 一句可执行的检查路径，而不是一段总结 */
  policyText: string;
  /** 溯源：这条策略来自哪几条 L1。空数组视为不合法，禁止入库 */
  sourceTraceIds: number[];
  /** candidate: 未经审核；active: 可用作 Skill 的原料；retired: 归档 */
  status: 'candidate' | 'active' | 'retired';
  successCount: number;
  failCount: number;
  createdAt: string;
}

/** 可调用技能：由 L2 结晶而来，带激活条件 / 执行步骤 / 终止条件（Skill-MDP 三要素）。 */
export interface Skill {
  id: number;
  policyId: number | null;
  name: string;

  // —— 激活条件：必须是可判定的谓词，不能是"感觉像" ——
  activation: SkillActivation;

  /** 执行步骤，每步一句话、可勾选 */
  steps: string[];
  /** 终止条件：何时应当立刻停手，避免过度套用 */
  termination: string;
  /** 明确的否定边界：什么情况下这条技能一定不适用 */
  notApplicable: string;

  /** 激活次数 / 成功次数 / 失败次数（用于 Wilson 下界） */
  activations: number;
  successes: number;
  failures: number;

  status: 'draft' | 'active' | 'degraded' | 'retired';
  createdAt: string;
  lastUsedAt: string | null;
}

/** 激活谓词：全部为"与"关系，任何一个不满足就不激活。 */
export interface SkillActivation {
  errorClass: ErrorClass;
  /** 空数组 = 不限错误码 */
  errorCodes: string[];
  /** 路径 glob；空数组 = 全工作区。'**' 前缀表示任意层级 */
  pathGlobs: string[];
  /** 消息骨架里必须命中的关键词（小写）。空数组 = 不要求 */
  messageKeywords: string[];
}

/** 激活裁决结果。分级而不是单一阈值，是刻意设计（见 docs 中的理由）。 */
export interface ActivationDecision {
  level: 'exact' | 'strong' | 'weak' | 'none';
  skill: Skill | null;
  /** 可解释的得分明细，用于 UI 展示"为什么推这条" */
  reasons: string[];
  /** 综合置信度 [0,1) */
  confidence: number;
}
