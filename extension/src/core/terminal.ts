/**
 * 终端输出 → traceback 抽取（纯逻辑，不 import vscode）。
 *
 * 为什么需要这一层：
 * Python 的主要痛点是**运行时异常**，而运行时异常只出现在终端里，不会成为
 * VS Code 诊断。没有这一层，"支持 Python 全量报错"就只剩静态诊断那一半。
 *
 * 三个必须处理的现实问题（都是实测踩出来的）：
 *  1. **ANSI 转义**：终端输出带颜色码，不剥掉会让 "Traceback" 变成 "\u001b[31mTraceback"，
 *     匹配直接失败且不报错。
 *  2. **分块到达**：`execution.read()` 按块产出，一个异常行可能被切成两半。
 *     所以按**行**缓冲，最后一行不完整时留到下次拼接。
 *  3. **stdout 混入**：程序自己的 print 会和 traceback 交织。所以"块结束"的判定必须
 *     要求前面已经解析出至少一帧，而不是"遇到第一个顶格行就收尾"。
 */
import { parseTraceback, type ParsedTraceback } from './python';

/** 去掉 ANSI 颜色/控制序列（CSI 与 OSC 两类）。 */
export function stripAnsi(text: string): string {
  return text
    // CSI: ESC [ ... 终止符
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // OSC: ESC ] ... BEL 或 ESC \
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // 其余单字符转义
    .replace(/\u001b[@-Z\\-_]/g, '');
}

const RUNTIME_HEADER = 'Traceback (most recent call last):';
/** 运行时帧：带 ", in func" */
const RUNTIME_FRAME = /^\s*File "([^"]+)",\s*line\s+(\d+),\s*in\s+(.+?)\s*$/;
/** 语法错误的 File 行：**没有** ", in"（这是与运行时帧的关键区别） */
const SYNTAX_FILE = /^\s*File "([^"]+)",\s*line\s+(\d+)\s*$/;
/** 顶格的候选异常行：`Name` 或 `Name: msg` */
const EXC_LINE = /^([A-Za-z_][\w.]*)\s*(?::\s*(.*))?$/;

const isIndented = (line: string): boolean => /^[ \t]+\S/.test(line);
const isBlank = (line: string): boolean => line.trim() === '';

export interface ScanResult {
  /** 本次新增识别出的 traceback */
  found: ParsedTraceback[];
  /** 被丢弃的非报错行数（仅用于观测，不影响逻辑） */
  skipped: number;
}

/**
 * 增量扫描器：喂入终端输出块，吐出完整的 traceback。
 * 使用方式：每次 `execution.read()` 拿到一块就 append()，返回值为本次新完成的报错。
 */
export class TracebackScanner {
  /** 已完整接收的行（不含尚未收到换行符的尾部） */
  private lines: string[] = [];
  /** 尚未收到换行符的尾部片段 */
  private partial = '';
  private totalFound = 0;

  constructor(
    /** 行数上限：防止长跑进程把内存吃光。超出时丢最旧的。 */
    private readonly maxLines = 3000,
  ) {}

  /** 已识别出的报错总数（一个命令跑崩多次时会 >1，例如链式异常） */
  get foundCount(): number {
    return this.totalFound;
  }

  get pendingLines(): number {
    return this.lines.length;
  }

  append(chunk: string): ParsedTraceback[] {
    if (!chunk) return [];
    const text = this.partial + stripAnsi(chunk).replace(/\r\n?/g, '\n');
    const parts = text.split('\n');
    this.partial = parts.pop() ?? '';
    for (const p of parts) this.lines.push(p);
    const found = this.drain();
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - Math.floor(this.maxLines / 2));
    }
    return found;
  }

  /** 命令结束时调用：把无换行结尾的残留也当一行处理。 */
  flush(): ParsedTraceback[] {
    if (this.partial) {
      this.lines.push(this.partial);
      this.partial = '';
    }
    return this.drain();
  }

  reset(): void {
    this.lines = [];
    this.partial = '';
    this.totalFound = 0;
  }

  /** 反复抽取，直到没有完整的块为止；返回本次抽出的全部报错。 */
  private drain(): ParsedTraceback[] {
    const out: ParsedTraceback[] = [];
    for (;;) {
      const block = this.findBlock();
      if (!block) break;
      const text = this.lines.slice(block.start, block.end).join('\n');
      const parsed = parseTraceback(text);
      this.lines.splice(0, block.end);
      if (parsed) {
        out.push(parsed);
        this.totalFound++;
      }
    }
    this.trimConsumed();
    return out;
  }

  /**
   * 裁剪已消费的行。
   *
   * 这里有个曾经踩过的真 bug：如果无脑"只保留最后 8 行"，会把**尚未完成的块首**
   * （`Traceback (most recent call last):`）裁掉，于是逐字符喂入时永远等不到完整块，
   * 结果是 0 命中且不报错。必须先把"最靠前的潜在块首"之前的部分裁掉，
   * 块首之后一律保留。
   */
  private trimConsumed(): void {
    let keepFrom = -1;
    for (let i = 0; i < this.lines.length; i++) {
      const line = this.lines[i];
      const isPotentialStart = line.trim() === RUNTIME_HEADER || (SYNTAX_FILE.test(line) && !/, in\s/.test(line));
      if (isPotentialStart) {
        keepFrom = i;
        break;
      }
    }
    if (keepFrom > 0) {
      this.lines.splice(0, keepFrom);
    } else if (keepFrom < 0) {
      // 没有任何块首：留少量尾部上下文即可（块首可能被切在上一块的边界外）
      const KEEP = 8;
      if (this.lines.length > KEEP) this.lines.splice(0, this.lines.length - KEEP);
    }
  }

  /**
   * 在缓冲里找第一个**完整**的 traceback 块。
   * 返回 null 表示"没有完整块"——可能是还没等到，也可能根本没有报错。
   */
  private findBlock(): { start: number; end: number } | null {
    for (let i = 0; i < this.lines.length; i++) {
      const line = this.lines[i];
      const isRuntimeHeader = line.trim() === RUNTIME_HEADER;
      const isSyntaxStart = SYNTAX_FILE.test(line) && !/, in\s/.test(line);
      if (!isRuntimeHeader && !isSyntaxStart) continue;

      if (isRuntimeHeader) {
        // 从下一行开始收集帧，直到出现顶格的异常行
        let frames = 0;
        for (let j = i + 1; j < this.lines.length; j++) {
          const cur = this.lines[j];
          if (isBlank(cur)) continue;
          if (RUNTIME_FRAME.test(cur)) {
            frames++;
            continue;
          }
          if (isIndented(cur)) continue; // 源码行 / caret 行
          // 顶格行：只有在已经解析出帧的前提下才认定为异常行
          if (frames > 0 && EXC_LINE.test(cur)) {
            return { start: i, end: this.consumeTail(j) };
          }
          // 顶格但不是异常行（例如程序输出插进来）→ 这是假起点，继续往后找
          break;
        }
      } else {
        // 语法错误块：File 行 → 源码行 → caret 行 → 顶格异常行
        for (let j = i + 1; j < this.lines.length; j++) {
          const cur = this.lines[j];
          if (isBlank(cur)) continue;
          if (isIndented(cur)) continue;
          if (EXC_LINE.test(cur)) return { start: i, end: this.consumeTail(j) };
          break;
        }
      }
    }
    return null;
  }

  /** 异常行之后可能还有折行的消息（缩进行），一并纳入块 */
  private consumeTail(excIndex: number): number {
    let end = excIndex + 1;
    while (end < this.lines.length) {
      const line = this.lines[end];
      if (isBlank(line)) break;
      if (!isIndented(line)) break;
      end++;
    }
    return end;
  }
}

/**
 * 从一段完整终端输出里一次性抽出所有 traceback（用于测试与离线分析）。
 */
export function extractTracebacks(rawOutput: string): ParsedTraceback[] {
  const s = new TracebackScanner();
  const out = s.append(rawOutput);
  out.push(...s.flush());
  return out;
}
