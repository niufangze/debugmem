/**
 * Python 专用：traceback 解析 + 开放类分类 + 消息模板化。
 *
 * 为什么 Python 需要单独一层，而不是复用通用规则表：
 *  1. Python 的报错有**两套互不相干的体系**——
 *     静态诊断（Pylance/Ruff，出现在编辑器里）与运行时 traceback（出现在终端里）。
 *     前者有 rule id（reportOptionalMemberAccess / F821），后者只有异常类型名。
 *  2. 用户要求"支持 Python 所有报错"。既然要全量，就**不能再用封闭的 5 类分类法**
 *     （NPE/INDEX/TYPE/IMPORT/SYNTAX），而应把"工具自己给的错误身份"直接当类：
 *     运行时用异常类型（NameError/KeyError/…），静态用 rule id。
 *     这样新增错误类型不需要改代码，且天然可解释。
 *  3. traceback 高度模板化，消息模板既能聚类同根因，又能区分不同根因。
 */
import { redact, truncate } from './text';

export interface TraceFrame {
  file: string;
  line: number;
  func: string;
}

export interface ParsedTraceback {
  /** 'runtime' = 有 Traceback 头；'syntax' = 编译期错误 */
  kind: 'runtime' | 'syntax';
  /** 异常类型全名，如 NameError / json.JSONDecodeError */
  exceptionType: string;
  /** 原始异常消息（未模板化） */
  exceptionMessage: string;
  /** 模版化后的消息，用于聚类与去重 */
  messageTemplate: string;
  frames: TraceFrame[];
  /** 最后一个"用户代码"帧——真正的出错位置 */
  userFrame: TraceFrame | null;
  /** 是否存在链式异常（raise ... from） */
  chained: boolean;
}

/** 标准库路径特征：这些帧对"我的项目里怎么修"没有指导意义 */
const STDLIB_HINTS = [
  /[\\/]lib[\\/]python\d/i,
  /[\\/]Lib[\\/]/,
  /site-packages/i,
  /dist-packages/i,
  /[\\/]node_modules[\\/]/,
  /<frozen /,
];

const isStdlib = (file: string): boolean => STDLIB_HINTS.some((re) => re.test(file));

const FRAME_RE = /^\s*File "([^"]+)",\s*line\s+(\d+)(?:,\s*in\s+(.+?))?\s*$/;
const EXC_RE = /^([A-Za-z_][\w.]*)\s*(?::\s*(.*))?$/;

/**
 * 解析一段终端输出里的 traceback。
 * 取**最后一个** traceback 块：链式异常时最后抛出的那个才是用户看到的失败原因。
 */
export function parseTraceback(raw: string): ParsedTraceback | null {
  if (!raw || !raw.trim()) return null;
  const text = redact(raw);

  const headerRe = /^Traceback \(most recent call last\):\s*$/gm;
  const headers: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(text)) !== null) headers.push(m.index);

  if (headers.length === 0) return parseSyntaxError(text);

  const start = headers[headers.length - 1];
  const lines = text.slice(start).split(/\r?\n/);
  const frames: TraceFrame[] = [];
  let excLine = -1;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const fm = FRAME_RE.exec(line);
    if (fm) {
      frames.push({ file: fm[1], line: Number(fm[2]), func: (fm[3] ?? '<module>').trim() });
      continue;
    }
    // 跳过源码行与 caret 行
    if (/^\s{4}\S/.test(line) || /^\s*[\^~]+\s*$/.test(line)) continue;
    // 异常类行：顶格、形如 Name: msg
    if (/^\S/.test(line)) {
      const em = EXC_RE.exec(line.trim());
      if (em && /(Error|Exception|Interrupt|Exit|Warning|Iteration|KeyboardInterrupt|SystemExit)$/.test(em[1])) {
        excLine = i;
        break;
      }
      // 有些异常消息跨行，遇到顶格的非异常行也停
      if (em) {
        excLine = i;
        break;
      }
    }
  }

  if (excLine < 0) {
    // 没有异常行（例如被截断的输出）→ 仍返回帧信息
    return {
      kind: 'runtime',
      exceptionType: 'Unknown',
      exceptionMessage: '',
      messageTemplate: '',
      frames,
      userFrame: pickUserFrame(frames),
      chained: /During handling of the above exception|direct cause of the following exception/.test(text),
    };
  }

  const head = lines[excLine].trim();
  const em = EXC_RE.exec(head);
  const exceptionType = em ? em[1] : 'Unknown';
  let exceptionMessage = em && em[2] !== undefined ? em[2] : '';

  // 异常消息可能折行：后续以非顶格开始的行并入消息
  for (let j = excLine + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim()) continue;
    if (/^\S/.test(l)) break;
    exceptionMessage += ' ' + l.trim();
  }

  return {
    // 语法家族的错误**即使带 Traceback 头也属于编译期**——
    // 实测：直接 `python bad.py` 时没有 Traceback 头，但若这段代码是被别人的
    // compile()/exec() 触发的，format_exc() 会补上一个头。两种形态都要归到 syntax。
    kind: isSyntaxFamily(exceptionType) ? 'syntax' : 'runtime',
    exceptionType,
    exceptionMessage,
    messageTemplate: templateMessage(exceptionType, exceptionMessage),
    frames,
    userFrame: pickUserFrame(frames),
    chained: /During handling of the above exception|direct cause of the following exception/.test(text),
  };
}

/** 编译期错误家族（CPython 在 parse/compile 阶段抛出） */
function isSyntaxFamily(t: string): boolean {
  return /^(SyntaxError|IndentationError|TabError)$/.test(t);
}

/** 编译期错误：没有 Traceback 头，形如 `File "x.py", line N` + 源码 + caret + `SyntaxError: …` */
function parseSyntaxError(text: string): ParsedTraceback | null {
  const lines = text.split(/\r?\n/);
  let frame: TraceFrame | null = null;
  let excLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const fm = /^\s*File "([^"]+)",\s*line\s+(\d+)\s*$/.exec(lines[i]);
    if (fm) {
      frame = { file: fm[1], line: Number(fm[2]), func: '<module>' };
      continue;
    }
    const em = EXC_RE.exec(lines[i].trim());
    if (em && /(Error|Exception|Warning)$/.test(em[1]) && /^\S/.test(lines[i].trim())) {
      excLine = i;
      break;
    }
  }
  if (excLine < 0) return null;
  const em = EXC_RE.exec(lines[excLine].trim());
  const exceptionType = em ? em[1] : 'SyntaxError';
  const exceptionMessage = (em && em[2]) || '';
  const frames = frame ? [frame] : [];
  return {
    kind: 'syntax',
    exceptionType,
    exceptionMessage,
    messageTemplate: templateMessage(exceptionType, exceptionMessage),
    frames,
    userFrame: frame,
    chained: false,
  };
}

/** 真正的出错位置：最后一个非标准库帧；都在标准库时退回最后一帧 */
function pickUserFrame(frames: TraceFrame[]): TraceFrame | null {
  if (frames.length === 0) return null;
  for (let i = frames.length - 1; i >= 0; i--) {
    if (!isStdlib(frames[i].file)) return frames[i];
  }
  return frames[frames.length - 1];
}

/**
 * 消息模板化：抹掉"每次都不一样但与根因无关"的部分，保留"类型/操作符/属性语义"。
 * 关键取舍：**保留类型名**（'int' and 'str' 是根因核心），**抹掉具体值**（变量名、键值、下标）。
 */
export function templateMessage(exceptionType: string, message: string): string {
  let s = ` ${message} `;

  // 1) 保留类型名，抹掉属性/方法名：'NoneType' object has no attribute 'name' → <ATTR>
  s = s.replace(/(object has no attribute |has no attribute )(['"])([^'"]+)\2/gi, '$1$2<ATTR>$2');
  s = s.replace(/(attribute )(['"])([^'"]+)\2( is not a known attribute)/gi, '$1$2<ATTR>$2$4');

  // 2) 未定义名字
  s = s.replace(/(name )(['"])([^'"]+)\2( is not defined)/gi, '$1$2<NAME>$2$4');
  s = s.replace(/Did you mean: (['"]).*?\1/gi, 'Did you mean: <SUGGESTION>');

  // 3) KeyError 的消息**只有键本身**，抹掉后没有别的信息可留（靠 fn 区分）；
  //    但 IndexError 的措辞有区别（"list index out of range" vs "Replacement index 2 out of range
  //    for positional args tuple"），**不能整条抹掉**，否则会把 list 下标与 str.format 占位符
  //    两类完全不同的根因合并成一条策略。
  if (/^(KeyError|StopIteration)$/.test(exceptionType)) s = ` <VALUE> `;

  // 4) 函数签名里的实参去掉：f(1, 'a') → f(<ARGS>)
  s = s.replace(/([A-Za-z_][\w.]*)\(([^()]*)\)/g, (_mm, fn: string, args: string) =>
    args.trim() === '' ? `${fn}()` : `${fn}(<ARGS>)`,
  );

  // 5) 数字、地址、行号级噪音
  s = s.replace(/0x[0-9a-f]+/gi, '<HEX>');
  s = s.replace(/(?<![\w$])\d+(?:\.\d+)?(?![\w$])/g, '<N>');

  // 6) 文件路径
  s = s.replace(/(?:[A-Za-z]:)?[\\/][\w.\-\\/]*\.py\b(?::\d+)*/gi, '<FILE>');

  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 去重键：错误身份 + 出错位置语义 + 消息模板。
 * 不含行号与绝对路径（跨机、跨次稳定）。
 */
export function pySignature(p: ParsedTraceback, pathBucket: string): string {
  const fn = p.userFrame?.func ?? '<module>';
  return `${p.exceptionType}|${fn}|${pathBucket}|${truncate(p.messageTemplate, 120)}`;
}

/**
 * 把 Python 报错映射到统一轨迹的 error_class / error_code。
 * 设计：error_class 直接沿用"错误身份"（开放集合），error_code 存 rule id 或空。
 */
export function pyErrorIdentity(p: ParsedTraceback, diagnosticCode?: string): { errorClass: string; errorCode: string } {
  if (p.kind === 'syntax') return { errorClass: p.exceptionType, errorCode: '' };
  if (diagnosticCode) return { errorClass: diagnosticCode, errorCode: diagnosticCode };
  return { errorClass: p.exceptionType, errorCode: '' };
}
