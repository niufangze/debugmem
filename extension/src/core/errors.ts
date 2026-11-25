/**
 * 报错归一化与分类。
 *
 * 这一步是整个系统的"地基"：如果归一化把不该抹掉的东西抹掉了，
 * 后面的检索再怎么调都是错的；如果分类错了，召回直接跨类误命中。
 * 所以两条硬规则：
 *  1. 归一化只抹"易变且与根因无关"的字符（行号、地址、数值、绝对路径、引号里的值）；
 *  2. 分类用有序规则表 + 显式置信度，并且**必须可解释**（记录命中了哪条规则）。
 *
 * ⚠ 分类的双层现状（M1 改造，理由见 docs/03 §2.6 与 docs/02 §13.7）：
 *  - 本文件的 `classify()` 是**封闭 5 类的过渡期兼容层**：多语言规则表按"消息文本特征"
 *    判类，给 UI/统计供数。它存在的唯一理由是还没改造完的调用点（capture/extension/UI），
 *    以及"旧数据按旧类目分类"这件事本身要保持可解释。
 *  - 新代码请用 `identity.ts` 的 `classifyOpen()`：`error_class = 异常类型 / rule id`
 *    （开放集），再加一层 `family` 做跨体系归并。Python 全量报错下，封闭 5 类必然把
 *    `NameError`/`TabError`/`RecursionError` 全塌进 UNKNOWN，这是已实测的结论。
 *  - `classify()` 的返回值里现在也带 `family`/`identity`：旧调用点不改一行代码，
 *    也能把根因族落库，为 M2 的跨体系召回攒数据（这一轮不动 capture/extension）。
 *  - 边界说明：alias 表目前只覆盖 **Python 身份**（v1 的语言范围）。多语言消息的
 *    `family` 可能落到 unknown 或 type-mismatch，而 `errorClass` 仍是多语言视图——
 *    两者不一致是**设计如此**，不要拿 family 去回判旧类目。
 */
import type { LegacyErrorClass, RootCauseFamily } from './types';
import { classifyOpen } from './identity';

export interface ClassifyResult {
  /** 旧封闭类目（过渡期视图）。新代码请读 family + identity */
  errorClass: LegacyErrorClass;
  /** 命中的规则 id，便于审计与调参 */
  ruleId: string;
  confidence: number;
  /** 开放身份层的根因族：族相同 = 同一种 bug 的两种叫法（静态/运行时） */
  family: RootCauseFamily;
  /** 开放身份：本次报错究竟是什么（异常类型 / rule id）。识别不出为空串 */
  identity: string;
}

interface Rule {
  id: string;
  errorClass: LegacyErrorClass;
  pattern: RegExp;
  /** 该规则的置信度：越具体的语法特征越可信 */
  confidence: number;
}

/**
 * 规则表：**有序**。前面的更具体，命中即返回。
 * 每加一条规则都应配一条单测样本，否则规则表会慢慢塌成不可维护的 if 墙。
 */
const RULES: Rule[] = [
  // —— 明确的错误码优先（最可信：工具自己给的分类） ——
  { id: 'ts-code', errorClass: 'TYPE', pattern: /\bTS(1\d{3}|2\d{3}|7\d{3})\b/, confidence: 0.98 },
  { id: 'eslint-code', errorClass: 'UNKNOWN', pattern: /\beslint\(([a-z-]+)\)/, confidence: 0.6 },
  { id: 'rust-code', errorClass: 'BUILD', pattern: /\bE0(1|2|3|4|5)\d{2}\b/, confidence: 0.95 },
  { id: 'py-import', errorClass: 'IMPORT', pattern: /\b(ModuleNotFoundError|ImportError|No module named)\b/i, confidence: 0.97 },
  { id: 'node-import', errorClass: 'IMPORT', pattern: /\b(Cannot find module|MODULE_NOT_FOUND)\b/i, confidence: 0.97 },
  { id: 'java-import', errorClass: 'IMPORT', pattern: /\b(package .* does not exist|cannot find symbol)\b/i, confidence: 0.9 },

  // —— 空引用家族（含 JS 的 undefined 解引用，本质同类） ——
  // 注意：Python 的 AttributeError 单独处理。裸 AttributeError 可能是"对象存在但没这个属性"
  // （与空值无关），只有明确牵扯 NoneType/'None' 时才算空引用。
  // 另一处坑：老写法的 \b 收尾在引号后（如 'NoneType'）不成立，会整条规则静默失效。
  { id: 'py-none-attr', errorClass: 'NPE', pattern: /AttributeError[\s\S]{0,80}?(NoneType|'None'|None object)/i, confidence: 0.95 },
  {
    id: 'null-deref',
    errorClass: 'NPE',
    pattern: /(NullPointerException|Cannot read propert(y|ies) of (null|undefined)|Cannot invoke [\s\S]{0,200}?because|Object reference not set|nil pointer dereference)/i,
    confidence: 0.95,
  },
  { id: 'nn-chain', errorClass: 'NPE', pattern: /\b(cannot invoke|is null|is undefined|was null)\b/i, confidence: 0.7 },

  // —— 越界家族 ——
  {
    id: 'oob',
    errorClass: 'INDEX',
    pattern: /\b(index out of range|out of bounds|IndexError|list index out of range|String index out of range|ArrayIndexOutOfBounds)\b/i,
    confidence: 0.96,
  },

  // —— 类型不匹配家族 ——
  {
    id: 'type-mismatch',
    errorClass: 'TYPE',
    pattern: /\b(not assignable to|unsupported operand type|TypeError:|cannot convert|no implicit conversion|incompatible types|type mismatch|was expected but)\b/i,
    confidence: 0.9,
  },

  // —— 语法 ——
  { id: 'syntax', errorClass: 'SYNTAX', pattern: /\b(SyntaxError|unexpected token|expected .* but found|ParseError|IndentationError)\b/i, confidence: 0.93 },
];

/**
 * 旧封闭类分类（**过渡期兼容层**，保持逐字节不变的行为）。
 *
 * 为什么不直接把这里改成走 identity 层：两者粒度不同，强行合并会破坏既有回归。
 * 例：裸 `AttributeError`（对象存在但没这个属性）在旧规则里**不能**归 NPE——
 * 否则会误触发"上游判空"类技能；而身份层里 AttributeError 的默认族确实是空引用
 * （靠 message 消歧退回 missing-attr）。旧路径没有"消息上下文分级"的位置，
 * 因此保留原规则表，另把 identity 结果并行放进返回值，供渐进替换。
 *
 * @deprecated 新代码一律用 {@link classifyOpen}（`src/core/identity.ts`）。
 *   本函数只为"过渡期既有回归"保留，计划在 M4 移除。
 *   退役理由：它返回的 `errorClass` 是封闭 5 类，会把 `NameError` / `TabError` /
 *   `RecursionError` 等长尾错误全塌成 `UNKNOWN`，与"Python 全量报错"的目标直接冲突；
 *   且它的族判定与 identity 层可能不一致（例：format 占位符错 → 旧路径 INDEX、新层 type-mismatch）。
 *   两套并行的分类函数长期共存会让人困惑，也会让新代码走错门。
 *   **`test/deprecation.test.js` 会阻止生产代码再调用它。**
 */
export function classify(message: string, code = '', source = ''): ClassifyResult {
  const probe = `${message}\n${code}\n${source}`;
  const open = classifyOpen(message, code, source);
  for (const rule of RULES) {
    if (rule.pattern.test(probe)) {
      return {
        errorClass: rule.errorClass,
        ruleId: rule.id,
        confidence: rule.confidence,
        family: open.family,
        identity: open.identity,
      };
    }
  }
  return { errorClass: 'UNKNOWN', ruleId: 'no-match', confidence: 0.2, family: open.family, identity: open.identity };
}

/**
 * 归一化：抹掉"每次都不一样但与根因无关"的部分。
 *
 * 顺序有讲究：先抹长结构（堆栈、路径、引号里的动态值），再抹短片段（数字、hex），
 * 否则路径里的数字会先被抹掉，导致路径规则匹配不上。
 */
export function normalizeMessage(raw: string): string {
  let s = raw;

  // 1) 去掉堆栈帧整体（帧里的行号/文件名/地址全是噪音，且会把类内相似度拉平）
  s = s.replace(/^\s*at\s+.+$/gim, ' ');
  s = s.replace(/^\s*File\s+"[^"]+",\s*line\s+\d+.*$/gim, ' ');
  s = s.replace(/^\s*#\d+\s+.*$/gm, ' ');
  s = s.replace(/goroutine\s+\d+\s+\[[^\]]*\]:/gi, ' ');

  // 2) 绝对/相对路径 → <PATH>（跨机一致的前提）
  s = s.replace(/(?:[A-Za-z]:)?[\\/][\w.\-\\/]+\.(?:java|kt|py|js|jsx|ts|tsx|go|rs|cs|cpp|c|h|rb|php|swift|scala|vue|svelte)\b(?::\d+)*(?::\d+)?/gi, ' <PATH> ');
  // 2b) 裸文件名 + 行号（`UserService.java:42:15` 这种没有目录前缀的写法极为常见，
  //     漏了它会导致同一异常在不同行号下被当成不同记录，签名去重直接失效）
  s = s.replace(/\b[\w.-]+\.(?:java|kt|py|js|jsx|ts|tsx|go|rs|cs|cpp|c|h|rb|php|swift|scala|vue|svelte)\b(?::\d+)*/gi, ' <PATH> ');

  // 3) 地址 / UUID / 长哈希
  s = s.replace(/\b0x[0-9a-f]+\b/gi, ' <HEX> ');
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' <UUID> ');
  s = s.replace(/\b[0-9a-f]{16,}\b/gi, ' <HASH> ');

  // 4) 引号里的字面值：保留引号表示"这里有个动态值"，但抹掉值本身
  //    （"req.getHeader("Authorization") is null" 里 Authorization 其实有信息量，
  //      所以只抹纯数字/纯路径/超长值，其余保留 —— 宁可少抹，不要错抹）
  s = s.replace(/"([^"]{60,})"/g, '"<LONG>"');

  // 5) 裸数字（保留错误码里的数字，故要求两侧非字母数字）
  s = s.replace(/(?<![\w$])\d+(?:\.\d+)?(?![\w$])/g, ' <N> ');

  // 6) 收尾：折叠空白
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 稳定去重键。目的：同一类报错反复出现时不要每次插一条新记录，
 * 而是命中已有 signature 并累加出现次数（否则库里全是重复垃圾）。
 *
 * 刻意**不含**易变字段（行号、时间），但含路径桶与符号名 ——
 * "同一个函数里的同一个报错"才是真正值得合并的粒度。
 */
export function makeSignature(parts: {
  errorClass: string;
  errorCode: string;
  pathBucket: string;
  messageNorm: string;
}): string {
  // 只取归一化消息的前 160 字符做骨架指纹：够区分，又能容忍尾部差异
  const skeleton = parts.messageNorm.slice(0, 160);
  const raw = `${parts.errorClass}|${parts.errorCode}|${parts.pathBucket}|${skeleton}`;
  return fnv1a(raw);
}

/** FNV-1a 32 位哈希：无依赖、稳定、足够做去重键。 */
export function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
