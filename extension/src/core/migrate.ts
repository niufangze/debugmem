/**
 * 旧数据目录迁移：扩展 id（`<publisher>.<name>`）变了以后，把旧库接过来。
 *
 * 为什么必须有这一段：
 *   `globalStorage` 的目录名是 `<publisher>.<name>`。本扩展在本地开发时用 publisher=`local`，
 *   正式发布时会换成真实 publisher —— 一换，`globalStorage` 里就多出一个**全新的空目录**，
 *   用户之前攒的经验看起来全部消失。
 *   这种"数据还在磁盘上，但程序找不到"的失效最难解释，也最伤信任，所以宁可多写 30 行把它接上。
 *
 * 这里只做两件事的纯逻辑：从候选里挑一个、决定要不要拷。
 * 真正的文件操作留在扩展层（这一层保持零 vscode 依赖、可离线单测）。
 */

export interface LegacyCandidate {
  /** 目录名，例如 `local.debugmem` */
  dir: string;
  /** 库文件绝对路径 */
  dbPath: string;
  /** 库文件修改时间（毫秒） */
  mtimeMs: number;
  /** 是否与当前目录同名（同名说明不是"旧目录"，不能当成迁移源） */
  isCurrent: boolean;
}

/**
 * 选出应该迁过来的旧库。
 *
 * 规则刻意保守：
 *   1. 跳过与当前目录同名的候选（否则会自己迁自己）；
 *   2. 有多个候选时取**最近修改**的那个（用户可能装过好几个 publisher 版本）；
 *   3. 一个都没有就返回 null（新用户，正常）。
 */
export function chooseLegacyDb(candidates: LegacyCandidate[]): LegacyCandidate | null {
  const usable = candidates.filter((c) => !c.isCurrent && Number.isFinite(c.mtimeMs));
  if (usable.length === 0) return null;
  return [...usable].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
}

/** 要不要迁移：只在"当前库不存在"且"找到了旧库"时迁移，绝不覆盖已有数据 */
export function shouldMigrate(currentDbExists: boolean, legacy: LegacyCandidate | null): boolean {
  return !currentDbExists && legacy !== null;
}
