/**
 * 诊断日志（OutputChannel）。
 *
 * 为什么要专门做这个：终端捕获依赖 Shell Integration + `execution.read()`，
 * 而这两步在**真实宿主里是否生效**我在开发环境验证不了（沙箱起不来 VS Code）。
 * 于是"数字是 0"这个现象可能来自 5 个不同环节：
 *   ① 事件根本没触发（Shell Integration 没生效）
 *   ② 触发了但 read() 拿不到输出
 *   ③ 拿到输出但没解析出 traceback
 *   ④ 解析出来了但"修好了"没判定
 *   ⑤ 判定通过但写库失败
 * 光看"数字是 0"无法区分。所以把每一环都打日志——**让沉默的失败开口**。
 *
 * 日志同时留一份内存环形缓冲，便于 `DebugMem: 环境诊断` 一键导出。
 */
import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;
const RING_MAX = 400;
const ring: string[] = [];

export function initLog(): void {
  if (channel) return;
  try {
    channel = vscode.window.createOutputChannel('DebugMem');
  } catch {
    // 测试桩/极老版本可能没有 createOutputChannel。
    // 日志是诊断辅助，绝不能因为它缺失就让扩展启动失败——内存环形缓冲仍然可用。
  }
}

export function log(msg: string): void {
  const line = `[${new Date().toISOString().slice(11, 23)}] ${msg}`;
  ring.push(line);
  if (ring.length > RING_MAX) ring.shift();
  channel?.appendLine(line);
}

export function recentLog(n = 80): string[] {
  return ring.slice(-n);
}

export function showLog(): void {
  channel?.show(true);
}

export function disposeLog(): void {
  channel?.dispose();
  channel = undefined;
}
