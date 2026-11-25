/**
 * 文本处理：CJK 友好分词 + 加权重合打分。
 *
 * 为什么不用 embedding：
 *  - 报错消息在归一化后高度模板化，类内相似度几乎恒定，向量区分度消失（已实测，见验证报告）；
 *  - 用户的 locate/fix 笔记是中文，all-MiniLM-L6-v2 是纯英文模型，跨语言召回会崩；
 *  - 扩展里跑 ONNX 意味着 ~100MB 体积 + 原生二进制，装包/升级成本远高于收益。
 * 因此 v1 走"确定性规则 + 词法加权"，把 embedding 留到 v2 且有评估证据再上。
 */

/** 判断是否 CJK 单字 */
const isCjk = (ch: string): boolean => /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch);

/**
 * 分词：ASCII 走"字母数字下划线，长度>=2"，CJK 走**字二元组**。
 * 二元组是中文检索里最稳的折中：不需要词典，且"空指针"能被"空指/指针"命中。
 * （实测：SQLite 的 unicode61 对中文完全不切词，trigram 又要求至少 3 字，2 字词会漏）
 */
export function tokenize(input: string): string[] {
  const text = input.toLowerCase();
  const out: string[] = [];
  const ascii = text.match(/[a-z_$][a-z0-9_$#.]{1,}|[0-9]{2,}/g);
  if (ascii) out.push(...ascii);

  const chars = [...text];
  for (let i = 0; i < chars.length - 1; i++) {
    const a = chars[i];
    const b = chars[i + 1];
    if (isCjk(a) && isCjk(b)) out.push(a + b);
  }
  // 单字 CJK 也保留（短词场景，如"空"）
  for (const ch of chars) if (isCjk(ch)) out.push(ch);
  return out;
}

/** 词频表 */
export function termFreq(input: string): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of tokenize(input)) tf.set(t, (tf.get(t) ?? 0) + 1);
  return tf;
}

/**
 * 语料级 IDF。样本很小时加平滑，避免"只出现一次的词"权重爆炸。
 * 用的公式：idf = ln(1 + N / (1 + df))，恒为正数，便于累加成可解释分数。
 */
export function buildIdf(docs: string[]): (term: string) => number {
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(tokenize(d))) df.set(t, (df.get(t) ?? 0) + 1);
  const n = Math.max(docs.length, 1);
  return (term: string) => Math.log(1 + n / (1 + (df.get(term) ?? 0)));
}

/**
 * 加权重合度：对 query 的每个词，若 doc 命中则加 idf 权重并做饱和衰减。
 * 返回的是**未归一化的绝对分**，跨 query 不可比 —— 所以下游要么同一 query 内排序，
 * 要么除以 query 自身总权重得到 [0,1] 的覆盖率。
 */
export function weightedOverlap(
  queryTf: Map<string, number>,
  docTf: Map<string, number>,
  idf: (t: string) => number,
): { score: number; total: number; matched: string[] } {
  let score = 0;
  let total = 0;
  const matched: string[] = [];
  for (const [term, qCount] of queryTf) {
    const w = idf(term) * Math.min(qCount, 3);
    total += w;
    const dCount = docTf.get(term);
    if (dCount) {
      // 饱和：词在文档里出现越多，边际价值递减
      score += w * (Math.log(1 + dCount) / Math.log(2));
      matched.push(term);
    }
  }
  return { score, total, matched };
}

/** 覆盖率 [0,1]：有多少比例的 query 权重被文档命中。用于跨记录可比。 */
export function coverage(
  queryTf: Map<string, number>,
  docTf: Map<string, number>,
  idf: (t: string) => number,
): number {
  const { score, total } = weightedOverlap(queryTf, docTf, idf);
  if (total <= 0) return 0;
  return Math.min(1, score / total);
}

/**
 * 路径桶：把 `src/service/user_service.py` → `src/service`。
 * 报错的高发位置本身就是强先验（"service 层返回值没判空"），
 * 所以路径桶既是检索特征，也是 Skill 的适用边界。
 */
export function pathBucket(pathRel: string, depth = 2): string {
  const parts = pathRel.split('/').filter(Boolean);
  if (parts.length <= 1) return '.';
  return parts.slice(0, Math.min(depth, parts.length - 1)).join('/');
}

/** 极简 glob 匹配：支持 `**`（任意层级）与 `*`（单层任意）。够用即可，不引依赖。 */
export function globMatch(glob: string, pathRel: string): boolean {
  if (!glob) return true;
  const pattern = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${pattern}$`, 'i').test(pathRel);
}

/** 截断，保证入库体积可控（DB 体积直接决定扩展启动速度与同步成本）。 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

/**
 * ISO 时间戳 → "3 天前"这种人能读的相对时间。
 *
 * 放在 core 而不是 UI 层，是因为**终端路径也要用它**：运行时错误发生时也要能说
 * "你 X 天前修过类似的"。而 capture.ts 不该 import extension.ts（会形成环）。
 */
export function describeAge(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '之前';
  const mins = Math.floor((now - t) / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

/**
 * 脱敏：报错消息与代码片段里极容易混入密钥 / token / 内网地址。
 * 本地存储也必须脱敏 —— 否则文件被同步/误传就泄露。
 */
export function redact(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '<SECRET>')
    .replace(/\b(api[_-]?key|token|secret|password|passwd|pwd|authorization)\b(\s*[:=]\s*)(['"]?)([^\s'",;]{6,})/gi, '$1$2$3<REDACTED>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<EMAIL>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d{2,5})?\b/g, (m) => (/^\d{1,3}(\.\d{1,3}){3}$/.test(m) ? m : '<HOST>'));
}
