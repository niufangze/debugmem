/**
 * 对照组（随机扣下）的判定逻辑。
 *
 * 为什么必须有这个东西（docs/03 §6.3）：
 *   "第 5 次干预次数比第 1 次少" 这个核心结论有一个致命的替代解释——
 *   **你自己变熟练了**，跟系统无关。唯一能削弱它的办法是"同类条件下随机不给帮助"，
 *   用被扣下的那些次做基线。没有它，评估数字怎么算都站不住。
 *
 * 两个关键设计约束：
 *  1. **必须确定性**：`provideCodeActions` 会被 VS Code 反复调用（光标移动、诊断变化都会触发）。
 *     若每次随机，同一报错上的灯泡会忽隐忽现——这是明显的 bug 级体验。
 *     所以按 (报错签名, 日期) 做哈希，同一天内同一报错的决定恒定。
 *  2. **必须可审计**：决定要能被复算。纯函数 + 只依赖 (key, dayKey, ratio) 三个输入，
 *     事后拿日志就能验证"当时到底该不该给"。
 *
 * 语义边界（写进评估报告，不能含糊）：
 *   这里的"扣下"是**暴露级**而非"用户真的看了"级——扩展拿不到"用户是否看向灯泡"的信号。
 *   所以打扰率/复用率都是上界，报告里必须注明。
 */
import { fnv1a } from './errors';

/** 本地日期键 YYYY-MM-DD（按天分桶，保证"同一天内决定恒定"） */
export function dayKey(at: Date = new Date()): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 是否应当把这次候选扣下（不给用户看）。
 * @param key     报错签名（同类报错的稳定标识）
 * @param day     日期桶
 * @param ratioPct 扣下比例 0–100。0 = 关闭；100 = 全扣（用于做"完全无帮助"的极端基线）
 */
export function shouldWithhold(key: string, day: string, ratioPct: number): boolean {
  if (!Number.isFinite(ratioPct) || ratioPct <= 0) return false;
  if (ratioPct >= 100) return true;
  const h = fnv1a(`${key}|${day}`);
  return parseInt(h, 16) % 100 < ratioPct;
}

/** 供日志/展示：这次决定的桶键（可复算） */
export function controlBucket(key: string, day: string): string {
  return `${key}|${day}`;
}
