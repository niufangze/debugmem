/**
 * 存储层：node:sqlite（VS Code 扩展宿主自带，无需原生编译）。
 *
 * 已经实测确认（VS Code 1.113 / Electron 39 / Node 22.22.1）：
 *   - 扩展宿主可直接 require('node:sqlite')，DatabaseSync 可用；
 *   - 内置 SQLite 3.51.2，**FTS5 / bm25 / json1 / WAL 全部可用**；
 *   - 因此原方案里的 better-sqlite3 + sqlite-vec + Python 全部可以不要。
 *
 * 为什么不用 sqlite-vec：它需要按 Electron ABI 重编译的原生二进制，
 * 扩展升级/换机都要重新处理，收益（向量检索）在 v1 并不存在。见 docs 的技术决策。
 */
import { DatabaseSync } from 'node:sqlite';
import type { ErrorClass, Skill, Trace } from './types';
import type { TraceSample } from './induce';
import type { FamilyBucketStat, WorldFact, WorldFactDraft } from './worldmodel';
import type { ReportInput } from './report';
import { applyOutcome, deriveStatus, reliability, DEFAULT_POLICY } from './reliability';
import { tokenize, truncate, pathBucket } from './text';

const SCHEMA_VERSION = 1;

/**
 * FTS5 索引用的"预切词"文本。
 * 中文不能交给 unicode61（实测完全不切，检索恒为 0 命中），
 * 也不用 trigram（实测 2 字词如"判空"会漏）。
 * 折中方案：入库前自己切好（CJK 二元组 + ASCII 词），用 unicode61 按空格切 —— 稳定可控。
 */
function ftsText(text: string): string {
  return tokenize(text).join(' ');
}

/** 检索结果里"给人看"的最小切片：只带用户决策所需的字段，避免把整库读进内存 */
export interface TraceBrief {
  id: number;
  errorClass: string;
  errorCode: string;
  /** 根因族（跨体系归并用）：'null-deref' / 'missing-key' / … */
  errorFamily: string;
  pathRel: string;
  line: number;
  symbolName: string;
  fixDiff: string;
  createdAt: string;
  source: string;
}

export class DebugMemStore {
  private db: DatabaseSync;

  /**
   * @param readOnly 只读分析（命令行报表、事后审计）用：不建表、不改 journal 模式。
   *   效果报告最常被拿来审的就是**别人的**库，只读是那个场景的基本礼貌。
   */
  constructor(dbPath: string, opts: { readOnly?: boolean } = {}) {
    this.db = new DatabaseSync(dbPath, opts.readOnly ? { readOnly: true } : {});
    if (opts.readOnly) return;
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS traces (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        signature    TEXT NOT NULL,
        error_class  TEXT NOT NULL,
        error_code   TEXT NOT NULL DEFAULT '',
        error_family TEXT NOT NULL DEFAULT '',   -- 根因族：跨"静态诊断/运行时异常"两套身份归并
        project_id   TEXT NOT NULL DEFAULT '',   -- 项目标识：记忆按项目隔离，避免跨项目干扰
        language     TEXT NOT NULL DEFAULT 'unknown',
        source       TEXT NOT NULL DEFAULT '',
        message_norm TEXT NOT NULL,
        message_raw  TEXT NOT NULL,
        path_rel     TEXT NOT NULL,
        line         INTEGER NOT NULL DEFAULT 0,
        symbol_name  TEXT NOT NULL DEFAULT '',
        code_before  TEXT NOT NULL DEFAULT '',
        code_after   TEXT NOT NULL DEFAULT '',
        fix_diff     TEXT NOT NULL DEFAULT '',
        fix_files    TEXT NOT NULL DEFAULT '[]',
        verified     INTEGER NOT NULL DEFAULT 0,
        outcome      TEXT NOT NULL DEFAULT 'resolved',
        intervention TEXT NOT NULL DEFAULT '{}',
        skill_id     INTEGER,
        session_id   TEXT NOT NULL DEFAULT '',
        created_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_traces_sig   ON traces(signature);
      CREATE INDEX IF NOT EXISTS idx_traces_class ON traces(error_class, error_code);
      CREATE INDEX IF NOT EXISTS idx_traces_path  ON traces(path_rel);

      CREATE TABLE IF NOT EXISTS policies (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        error_class  TEXT NOT NULL,
        error_code   TEXT NOT NULL DEFAULT '',
        policy_text  TEXT NOT NULL,
        source_trace_ids TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'candidate',
        success_count INTEGER NOT NULL DEFAULT 0,
        fail_count    INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skills (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        policy_id    INTEGER,
        name         TEXT NOT NULL,
        activation   TEXT NOT NULL,
        steps        TEXT NOT NULL,
        termination  TEXT NOT NULL DEFAULT '',
        not_applicable TEXT NOT NULL DEFAULT '',
        activations  INTEGER NOT NULL DEFAULT 0,
        successes    INTEGER NOT NULL DEFAULT 0,
        failures     INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        status       TEXT NOT NULL DEFAULT 'draft',
        created_at   TEXT NOT NULL,
        last_used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activations (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id   INTEGER NOT NULL,
        trace_id   INTEGER,
        level      TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0,
        accepted   INTEGER NOT NULL DEFAULT 0,
        helpful    INTEGER,
        reasons    TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_act_skill ON activations(skill_id);

      -- ★ 报错发生日志：这是"复用率"的分母。
      -- 只在激活成功时记日志，就永远算不出分母——这是设计里最容易漏的一张表。
      -- 终端运行时异常尤其重要：它多数时候修好了也不会有人点确认，必须靠这张表留下"发生过"。
      CREATE TABLE IF NOT EXISTS onsets (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        error_class  TEXT NOT NULL,
        error_code   TEXT NOT NULL DEFAULT '',
        error_family TEXT NOT NULL DEFAULT '',
        project_id   TEXT NOT NULL DEFAULT '',
        path_rel     TEXT NOT NULL DEFAULT '',
        signature    TEXT NOT NULL DEFAULT '',
        source       TEXT NOT NULL DEFAULT '',     -- diagnostic | terminal
        command_line TEXT NOT NULL DEFAULT '',     -- 终端来源时的命令行
        had_candidate INTEGER NOT NULL DEFAULT 0,
        activated_skill_id INTEGER,
        trace_id     INTEGER,                      -- 后来被哪条轨迹接上
        withheld     INTEGER NOT NULL DEFAULT 0,   -- 对照组扣下的
        created_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_onsets_class ON onsets(error_class, created_at);
      CREATE INDEX IF NOT EXISTS idx_onsets_cmd   ON onsets(command_line, created_at);

      -- ★ 曝光与反馈：记录"哪一次帮助被展示/被采纳/被评价"。
      --
      -- 为什么不能复用 activations 表：那张表 skill_id 非空、语义是"某条技能的激活计数"，
      -- 而 M2 的历史直推**根本没有 skill**（它直接召回一条历史轨迹）。
      -- 两者的粒度也不同：activations 是每技能的聚合计数，exposures 是逐事件的流水。
      -- 而且"曝光率"的分母不能靠这张表——它只能记用户动作，记不到"渲染过但没人点"。
      -- 分母用 onsets.had_candidate（见 funnelStats），这样 CodeAction 渲染时无需写库。
      CREATE TABLE IF NOT EXISTS exposures (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        signature   TEXT NOT NULL DEFAULT '',   -- 报错签名，用于和 onsets 对齐
        kind        TEXT NOT NULL,              -- skill | history
        ref_id      INTEGER,                    -- skill id 或 trace id
        candidates  INTEGER NOT NULL DEFAULT 1, -- 本次给了几条候选
        surface     TEXT NOT NULL DEFAULT 'codeaction',
        accepted    INTEGER,                    -- NULL=未表态；1=点开；0=明确否决
        helpful     INTEGER,                    -- NULL=未评价；1=有用；0=没用
        withheld    INTEGER NOT NULL DEFAULT 0,
        reasons     TEXT NOT NULL DEFAULT '[]',
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_exposures_sig ON exposures(signature, created_at);

      -- ★ L3 世界模型：关于"这个项目里通常什么成立"的环境事实。
      -- 与 policies 的区别：策略是"该怎么做"（可执行、有终止条件），
      -- 事实是"这里通常是什么样"（可被观测推翻、会随代码变化而过期）。
      -- 每条事实都强制带 falsifier（推翻条件）与 data（支撑数据），否则它会退化成散文。
      CREATE TABLE IF NOT EXISTS world_facts (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id       TEXT NOT NULL DEFAULT '',
        kind             TEXT NOT NULL,             -- distribution | concentration | resolution | structure
        scope_type       TEXT NOT NULL,             -- project | family | bucket
        scope_value      TEXT NOT NULL DEFAULT '',
        claim            TEXT NOT NULL,
        data             TEXT NOT NULL DEFAULT '{}',
        confidence       REAL NOT NULL DEFAULT 0,
        source           TEXT NOT NULL,             -- computed | structure | llm
        status           TEXT NOT NULL DEFAULT 'candidate',
        falsifier        TEXT NOT NULL DEFAULT '',
        stale_reason     TEXT NOT NULL DEFAULT '',
        last_verified_at TEXT NOT NULL,
        created_at       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_facts_project ON world_facts(project_id, status);
    `);

    // FTS5 外部内容表（content='traces'），避免双份存储
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS traces_fts USING fts5(
        message_norm, symbol_name, fix_diff,
        content='traces', content_rowid='id', tokenize='unicode61'
      );
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS traces_ai AFTER INSERT ON traces BEGIN
        INSERT INTO traces_fts(rowid, message_norm, symbol_name, fix_diff)
        VALUES (new.id, new.message_norm, new.symbol_name, new.fix_diff);
      END;
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS traces_ad AFTER DELETE ON traces BEGIN
        INSERT INTO traces_fts(traces_fts, rowid, message_norm, symbol_name, fix_diff)
        VALUES ('delete', old.id, old.message_norm, old.symbol_name, old.fix_diff);
      END;
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS traces_au AFTER UPDATE ON traces BEGIN
        INSERT INTO traces_fts(traces_fts, rowid, message_norm, symbol_name, fix_diff)
        VALUES ('delete', old.id, old.message_norm, old.symbol_name, old.fix_diff);
        INSERT INTO traces_fts(rowid, message_norm, symbol_name, fix_diff)
        VALUES (new.id, new.message_norm, new.symbol_name, new.fix_diff);
      END;
    `);

    // 轻量迁移：v1 期间也可能已经攒了数据，不能为了加列而丢库重来
    this.ensureColumn('traces', 'error_family', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('onsets', 'error_family', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('policies', 'error_family', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('policies', 'review_note', "TEXT NOT NULL DEFAULT ''");
    // 项目隔离：老库里的行 project_id 为空串，视为"未标注项目"，仍然可见但不会被误算进某个项目
    this.ensureColumn('traces', 'project_id', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('onsets', 'project_id', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('world_facts', 'stale_reason', "TEXT NOT NULL DEFAULT ''");

    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('schema_version', String(SCHEMA_VERSION));
  }

  /**
   * 读一条键值元数据。
   *
   * 用途是"只做一次的界面行为"（首次安装提示）与"跨版本的状态标记"。
   * 刻意不复用 schema_version：那是结构版本，语义不同，混用会让迁移判断出错。
   */
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, value);
  }

  /** 幂等加列：老库升级用，避免"加一个字段就要用户删库" */
  private ensureColumn(table: string, column: string, decl: string): void {
    try {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === column)) return;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    } catch {
      // 迁移失败不应阻止扩展启动：缺列时读出来是空串，功能降级但不崩
    }
  }

  /** 插入一条轨迹；若 signature 已存在则返回已有 id（合并而非重复堆积）。 */
  insertTrace(t: Omit<Trace, 'id'>): number {
    const existing = this.db
      .prepare('SELECT id FROM traces WHERE signature = ? ORDER BY id DESC LIMIT 1')
      .get(t.signature) as { id: number } | undefined;
    if (existing) return existing.id;

    const stmt = this.db.prepare(`
      INSERT INTO traces (
        signature, error_class, error_code, error_family, project_id, language, source,
        message_norm, message_raw, path_rel, line, symbol_name,
        code_before, code_after, fix_diff, fix_files,
        verified, outcome, intervention, skill_id, session_id, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const info = stmt.run(
      t.signature,
      t.errorClass,
      t.errorCode,
      t.errorFamily ?? '',
      t.projectId ?? '',
      t.language,
      t.source,
      // 入库即预切词，检索时同样切，保证两侧一致
      ftsText(t.messageNorm),
      truncate(t.messageRaw, 2000),
      t.pathRel,
      t.line,
      t.symbolName,
      truncate(t.codeBefore, 1200),
      truncate(t.codeAfter, 1200),
      truncate(t.fixDiff, 4000),
      JSON.stringify(t.fixFiles),
      t.verified,
      t.outcome,
      JSON.stringify(t.intervention),
      t.skillId,
      t.sessionId,
      t.createdAt,
    );
    return Number(info.lastInsertRowid);
  }

  /**
   * 记录一次"报错发生过"。这是复用率的分母，**必须比轨迹更早、更全**——
   * 很多运行时异常修好后不会被点确认，如果没有这张表，这些样本就凭空消失了。
   */
  insertOnset(o: {
    errorClass: string;
    errorCode?: string;
    errorFamily?: string;
    projectId?: string;
    pathRel?: string;
    signature?: string;
    source: 'diagnostic' | 'terminal';
    commandLine?: string;
    hadCandidate?: boolean;
    withheld?: boolean;
  }): number {
    const stmt = this.db.prepare(`
      INSERT INTO onsets (error_class, error_code, error_family, project_id, path_rel, signature, source, command_line, had_candidate, withheld, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `);
    const info = stmt.run(
      o.errorClass,
      o.errorCode ?? '',
      o.errorFamily ?? '',
      o.projectId ?? '',
      o.pathRel ?? '',
      o.signature ?? '',
      o.source,
      o.commandLine ?? '',
      o.hadCandidate ? 1 : 0,
      o.withheld ? 1 : 0,
      new Date().toISOString(),
    );
    return Number(info.lastInsertRowid);
  }

  /** 把一条 onset 与后来成功记录下来的轨迹关联起来（打通"发生过 → 怎么修的"） */
  linkOnsetTrace(onsetId: number, traceId: number): void {
    this.db.prepare('UPDATE onsets SET trace_id = ? WHERE id = ?').run(traceId, onsetId);
  }

  countOnsets(errorClass?: string): number {
    const row = errorClass
      ? (this.db.prepare('SELECT COUNT(*) c FROM onsets WHERE error_class = ?').get(errorClass) as { c: number })
      : (this.db.prepare('SELECT COUNT(*) c FROM onsets').get() as { c: number });
    return row?.c ?? 0;
  }

  /** 命中率用的观测：有多少同类报错最后被记成了轨迹 */
  conversionRate(errorClass: string): { onsets: number; resolved: number } {
    const onsets = this.countOnsets(errorClass);
    const row = this.db
      .prepare('SELECT COUNT(*) c FROM onsets WHERE error_class = ? AND trace_id IS NOT NULL')
      .get(errorClass) as { c: number };
    return { onsets, resolved: row?.c ?? 0 };
  }

  /** FTS5 + BM25 检索（类内排序），返回候选轨迹 id 与分数。 */
  searchTraces(
    queryText: string,
    opts: { errorClass?: ErrorClass; projectId?: string; limit?: number } = {},
  ): Array<{ id: number; score: number }> {
    const q = ftsText(queryText).split(' ').filter(Boolean).map((t) => `"${t}"`).join(' OR ');
    if (!q) return [];
    const limit = opts.limit ?? 20;

    // 项目隔离：给了 projectId 就只在该项目内检索。
    // 不给（旧调用方/测试）则维持原行为——向后兼容，避免"加个字段就把老调用全弄坏"。
    const conds: string[] = ['traces_fts MATCH ?'];
    const params: Array<string | number> = [q];
    if (opts.errorClass) {
      conds.push('t.error_class = ?');
      params.push(opts.errorClass);
    }
    if (opts.projectId !== undefined && opts.projectId !== null) {
      conds.push('t.project_id = ?');
      params.push(opts.projectId);
    }
    const sql = `SELECT t.id AS id, bm25(traces_fts, 1.0, 2.0, 0.5) AS score
                   FROM traces_fts JOIN traces t ON t.id = traces_fts.rowid
                  WHERE ${conds.join(' AND ')}
                  ORDER BY score LIMIT ?`;
    params.push(limit);

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{ id: number; score: number }>;
      // ⚠ 极性问题：SQLite 的 bm25() 返回**负数，且越负越相关**（-10 比 -1 好）。
      // 这里统一转成 [0,1)、**越大越相关**，供下游直接降序排。
      //
      // 这条曾经写错过：`1/(1+(-bm25))` 得到的是"越小越相关"，而下游按降序排，
      // 于是返回的恰好是**最不相关的几条**。而且测试全绿——因为没人断言过排序精度，
      // 直到合成数据做自检索（recall@1 只有 27/81）才暴露。**极性问题必须由测试钉死。**
      return rows
        .map((r) => {
          const rel = Math.max(0, -r.score);
          return { id: r.id, score: rel / (1 + rel) };
        })
        .sort((a, b) => b.score - a.score);
    } catch {
      return []; // 查询语法异常不应让扩展崩掉
    }
  }

  /**
   * 相似历史轨迹召回（M2「L1 直推」的核心）。
   *
   * 为什么先做这个、而不是先做 L2 归纳：
   * 不做任何归纳，直接把"上次这类报错你是怎么改的"推出来，就能提供原方案描述的 MVP 体验，
   * 而且零 LLM 风险、零归纳质量风险。它让"推过来的经验有没有用"这个最核心的假设
   * 能在第 3 周就被验证，而不是等到归纳做完。
   */
  searchSimilar(queryText: string, errorClass: string | undefined, limit = 3, projectId?: string): TraceBrief[] {
    const hits = this.searchTraces(queryText, { errorClass: errorClass as ErrorClass | undefined, projectId, limit: limit * 3 });
    if (hits.length === 0) return [];
    const byId = new Map(hits.map((h) => [h.id, h.score]));
    const ids = hits.map((h) => h.id);
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, error_class, error_code, error_family, path_rel, line, symbol_name, fix_diff, created_at, source
           FROM traces WHERE id IN (${placeholders})`,
      )
      .all(...ids) as any[];
    return rows
      .map((r) => ({
        id: r.id,
        errorClass: r.error_class,
        errorCode: r.error_code,
        errorFamily: r.error_family ?? '',
        pathRel: r.path_rel,
        line: r.line,
        symbolName: r.symbol_name,
        fixDiff: r.fix_diff,
        createdAt: r.created_at,
        source: r.source,
        _score: byId.get(r.id) ?? 0,
      }))
      .sort((a, b) => b._score - a._score)
      .slice(0, limit)
      .map(({ _score, ...rest }) => rest as TraceBrief);
  }

  /**
   * 跨体系召回：先给"同一错误身份"的历史，再退到"同一根因族"。
   *
   * 这是 identity alias 层的直接收益——编辑器里叫 `reportOptionalMemberAccess` 的报错，
   * 能召回运行时叫 `AttributeError` 的那次修复。没有这层，两套体系的历史互不可见，
   * 复用率会被永久稀释（docs/02 §13.7）。
   */
  searchSimilarByFamily(
    queryText: string,
    family: string,
    identity: string,
    limit = 3,
    hint: {
      pathRel?: string;
      symbolName?: string;
      /** 项目隔离：给了就只在本项目内召回 */
      projectId?: string;
      /** L3 环境先验带来的加成（由 worldPrior 算好，有上限、有理由） */
      priorBoost?: number;
    } = {},
  ): TraceBrief[] {
    const collected: Array<{ t: TraceBrief; origin: number }> = [];
    const seen = new Set<number>();
    const push = (list: TraceBrief[], origin: number): void => {
      for (const t of list) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        collected.push({ t, origin });
      }
    };

    // 同身份优先——但**必须再过一次族门控**。
    //
    // 真实数据暴露的问题：`searchSimilar` 只按 error_class（身份）过滤，而身份比族更宽。
    // 于是 `missing-attr` 的查询会召回 `null-deref` 的轨迹（两者身份都是 AttributeError），
    // 自检索里表现为"问 A 答 B"。族本来就是为了防这件事才存在，这里必须真的用它。
    const gateByFamily = !!family && family !== 'unknown';
    const identityHits = identity ? this.searchSimilar(queryText, identity, limit * 2, hint.projectId) : [];
    push(gateByFamily ? identityHits.filter((t) => t.errorFamily === family) : identityHits, 1);
    if (collected.length < limit && family && family !== 'unknown') {
      const projectClause = hint.projectId !== undefined ? ' AND project_id = ?' : '';
      const params: Array<string | number> = hint.projectId !== undefined ? [family, hint.projectId, limit * 3] : [family, limit * 3];
      const rows = this.db
        .prepare(
          `SELECT id, error_class, error_code, error_family, path_rel, line, symbol_name, fix_diff, created_at, source
             FROM traces WHERE error_family = ?${projectClause} ORDER BY created_at DESC LIMIT ?`,
        )
        .all(...params) as any[];
      push(
        rows.map((r) => ({
          id: r.id,
          errorClass: r.error_class,
          errorCode: r.error_code,
          errorFamily: r.error_family ?? '',
          pathRel: r.path_rel,
          line: r.line,
          symbolName: r.symbol_name,
          fixDiff: r.fix_diff,
          createdAt: r.created_at,
          source: r.source,
        })),
        0,
      );
    }

    // 加权重排：同身份 > 同族；再看上下文（路径桶/符号名）与环境先验（L3）。
    // 二者都只是**微调**：L3 的加成上限由 worldPrior 保证（≤0.2），
    // 主导权始终留给"同身份/同族"这些直接证据。
    const hintBucket = hint.pathRel ? pathBucket(hint.pathRel) : '';
    const prior = Math.max(0, Math.min(0.2, hint.priorBoost ?? 0));
    const scored = collected.map(({ t, origin }) => {
      let s = origin; // 1 = 同身份，0 = 同族
      if (hintBucket && pathBucket(t.pathRel) === hintBucket) s += 0.3;
      if (hint.symbolName && t.symbolName && t.symbolName === hint.symbolName) s += 0.5;
      // 先验只在"候选本身就与本查询同类/同族"时才有意义，这里不做额外过滤：
      // 候选已经过族门控，加成只是把"历史上高发位置"往前挪一点。
      s += prior;
      return { t, s };
    });
    // 稳定排序：分数相同保持原插入顺序（同身份命中不会因为恰好同目录被同族反超）
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, limit).map((x) => x.t);
  }

  // ———————————————— L3 世界模型：环境事实的存取 ————————————————

  /** 取某个项目的环境事实（默认只取 active） */
  getFacts(projectId: string, statuses: string[] = ['active']): WorldFact[] {
    const placeholders = statuses.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM world_facts WHERE project_id = ? AND status IN (${placeholders}) ORDER BY confidence DESC, id DESC`)
      .all(projectId, ...statuses) as any[];
    return rows.map(rowToFact);
  }

  /** 全量事实（含候选/过期），供 UI 展示与诊断 */
  listFacts(projectId: string): WorldFact[] {
    return this.getFacts(projectId, ['candidate', 'active', 'stale', 'retired']);
  }

  /**
   * 用最新统计重建"可计算事实"。
   * 只替换 source ∈ {computed, structure} 的行；LLM 归纳出的事实（source='llm'）
   * 必须由人审核，不能被自动重算冲掉。
   */
  replaceComputedFacts(projectId: string, drafts: WorldFactDraft[]): number {
    this.db.prepare(`DELETE FROM world_facts WHERE project_id = ? AND source IN ('computed','structure')`).run(projectId);
    const stmt = this.db.prepare(`
      INSERT INTO world_facts (project_id, kind, scope_type, scope_value, claim, data, confidence, source, status, falsifier, last_verified_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const now = new Date().toISOString();
    let n = 0;
    for (const d of drafts) {
      stmt.run(
        projectId,
        d.kind,
        d.scopeType,
        d.scopeValue,
        d.claim,
        JSON.stringify(d.data),
        d.confidence,
        d.source,
        // 统计/结构事实是确定性算出来的，直接 active；LLM 事实必须 candidate
        d.source === 'llm' ? 'candidate' : 'active',
        d.falsifier,
        now,
        now,
      );
      n++;
    }
    return n;
  }

  /** LLM 归纳出的环境事实：一律以 candidate 入库，等人工审核 */
  insertDistilledFact(projectId: string, d: WorldFactDraft): number {
    if (!d.falsifier || d.falsifier.trim().length < 8) {
      throw new Error('缺少推翻条件（falsifier）的环境事实不允许入库');
    }
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO world_facts (project_id, kind, scope_type, scope_value, claim, data, confidence, source, status, falsifier, last_verified_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(projectId, d.kind, d.scopeType, d.scopeValue, d.claim, JSON.stringify(d.data), d.confidence, 'llm', 'candidate', d.falsifier, now, now);
    return Number(info.lastInsertRowid);
  }

  /** 事实状态流转（active ↔ stale ↔ retired）；人工可 approve 候选 */
  setFactStatus(id: number, status: string, reason = ''): boolean {
    const info = this.db
      .prepare('UPDATE world_facts SET status = ?, stale_reason = ?, last_verified_at = ? WHERE id = ?')
      .run(status, reason, new Date().toISOString(), id);
    return Number(info.changes) > 0;
  }

  /**
   * 供 L3 计算用的统计：(根因族 × 路径桶) 的计数与解决数。
   * 只统计本项目——L3 是"这个项目的环境认知"，混入别的项目就失去意义。
   */
  statsForFacts(projectId: string): FamilyBucketStat[] {
    const rows = this.db
      .prepare(
        `SELECT error_family AS family, path_rel AS pathRel, COUNT(*) AS count,
                SUM(CASE WHEN outcome = 'resolved' THEN 1 ELSE 0 END) AS resolved
           FROM traces
          WHERE project_id = ?
          GROUP BY error_family, path_rel`,
      )
      .all(projectId) as Array<{ family: string; pathRel: string; count: number; resolved: number }>;
    const total = rows.reduce((a, r) => a + r.count, 0);
    const map = new Map<string, FamilyBucketStat>();
    for (const r of rows) {
      const family = r.family || 'unknown';
      const bucket = pathBucket(r.pathRel || '') || '.';
      const key = `${family}|${bucket}`;
      const cur = map.get(key) ?? { family, bucket, count: 0, total, resolved: 0 };
      cur.count += r.count;
      cur.resolved += r.resolved;
      cur.total = total;
      map.set(key, cur);
    }
    return [...map.values()];
  }

  /** 取一条轨迹的完整内容（用于展示"当时到底改了什么"） */
  getTrace(id: number): (TraceBrief & { signature: string; messageRaw: string; messageNorm: string; codeBefore: string; codeAfter: string }) | null {
    const r = this.db.prepare('SELECT * FROM traces WHERE id = ?').get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      signature: r.signature,
      errorClass: r.error_class,
      errorCode: r.error_code,
      errorFamily: r.error_family ?? '',
      pathRel: r.path_rel,
      line: r.line,
      symbolName: r.symbol_name,
      fixDiff: r.fix_diff,
      createdAt: r.created_at,
      source: r.source,
      messageRaw: r.message_raw,
      messageNorm: r.message_norm,
      codeBefore: r.code_before,
      codeAfter: r.code_after,
    };
  }

  /** 记录一次"帮助被采纳/被评价"的事件（只在用户动作时写，不在渲染时写） */
  insertExposure(e: {
    signature?: string;
    kind: 'skill' | 'history';
    refId?: number | null;
    candidates?: number;
    surface?: string;
    accepted?: boolean | null;
    helpful?: boolean | null;
    withheld?: boolean;
    reasons?: string[];
  }): number {
    const info = this.db
      .prepare(
        `INSERT INTO exposures (signature, kind, ref_id, candidates, surface, accepted, helpful, withheld, reasons, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        e.signature ?? '',
        e.kind,
        e.refId ?? null,
        e.candidates ?? 1,
        e.surface ?? 'codeaction',
        e.accepted === undefined || e.accepted === null ? null : e.accepted ? 1 : 0,
        e.helpful === undefined || e.helpful === null ? null : e.helpful ? 1 : 0,
        e.withheld ? 1 : 0,
        JSON.stringify(e.reasons ?? []),
        new Date().toISOString(),
      );
    return Number(info.lastInsertRowid);
  }

  /** 回填评价。只允许改 helpful，改不到已删除的记录时返回 false */
  markExposureHelpful(id: number, helpful: boolean): boolean {
    const info = this.db.prepare('UPDATE exposures SET helpful = ? WHERE id = ?').run(helpful ? 1 : 0, id);
    return Number(info.changes) > 0;
  }

  markExposureAccepted(id: number, accepted: boolean): boolean {
    const info = this.db.prepare('UPDATE exposures SET accepted = ? WHERE id = ?').run(accepted ? 1 : 0, id);
    return Number(info.changes) > 0;
  }

  getExposure(id: number): { id: number; signature: string; kind: string; refId: number | null; accepted: number | null; helpful: number | null } | null {
    const r = this.db.prepare('SELECT id, signature, kind, ref_id, accepted, helpful FROM exposures WHERE id = ?').get(id) as any;
    if (!r) return null;
    return { id: r.id, signature: r.signature, kind: r.kind, refId: r.ref_id ?? null, accepted: r.accepted ?? null, helpful: r.helpful ?? null };
  }

  /**
   * 评估漏斗：一次查询拿到计划书 §4.1 需要的全部原始计数。
   *
   * 分母端的两个关键量都在 onsets 里（因为渲染路径不能写库）：
   *   - hadCandidate=1 且 withheld=0 → 实验组分母（有机会看到帮助）
   *   - hadCandidate=1 且 withheld=1 → 对照组分母（被扣下）
   * 分子端（accepted / helpful）在 exposures 里，只在用户动作时产生。
   * 这样"渲染"与"记录"彻底解耦，CodeAction 回调可以保持零副作用。
   */
  funnelStats(): {
    onsets: number;
    onsetsWithCandidate: number;
    onsetsWithheld: number;
    onsetsResolved: number;
    exposures: number;
    accepted: number;
    helpful: number;
    notHelpful: number;
  } {
    const one = (sql: string): number => ((this.db.prepare(sql).get() as { c: number } | undefined)?.c ?? 0);
    return {
      onsets: one('SELECT COUNT(*) c FROM onsets'),
      onsetsWithCandidate: one('SELECT COUNT(*) c FROM onsets WHERE had_candidate = 1'),
      onsetsWithheld: one('SELECT COUNT(*) c FROM onsets WHERE withheld = 1'),
      onsetsResolved: one('SELECT COUNT(*) c FROM onsets WHERE trace_id IS NOT NULL'),
      exposures: one('SELECT COUNT(*) c FROM exposures'),
      accepted: one('SELECT COUNT(*) c FROM exposures WHERE accepted = 1'),
      helpful: one('SELECT COUNT(*) c FROM exposures WHERE helpful = 1'),
      notHelpful: one('SELECT COUNT(*) c FROM exposures WHERE helpful = 0'),
    };
  }

  /** 取最近一次曝光（供"标记刚才那条"类命令使用，避免让用户记 id） */
  latestExposure(): { id: number; kind: string; refId: number | null; helpful: number | null } | null {
    const r = this.db.prepare('SELECT id, kind, ref_id, helpful FROM exposures ORDER BY id DESC LIMIT 1').get() as any;
    if (!r) return null;
    return { id: r.id, kind: r.kind, refId: r.ref_id ?? null, helpful: r.helpful ?? null };
  }

  /** 库里出现过的错误身份及计数（错误身份是开放集合，不能再写死 7 个类） */
  distinctErrorClasses(): Array<{ name: string; count: number }> {
    const rows = this.db
      .prepare('SELECT error_class AS name, COUNT(*) AS count FROM traces GROUP BY error_class ORDER BY count DESC')
      .all() as Array<{ name: string; count: number }>;
    return rows;
  }

  /**
   * 库里出现过的**根因族**及计数。
   * 侧边栏按族分组比按身份分组更有用：族只有 9 个，而身份是开放集合（可能上百个），
   * 后者在一屏里根本看不过来。
   */
  distinctFamilies(): Array<{ family: string; count: number }> {
    const rows = this.db
      .prepare(
        `SELECT error_family AS family, COUNT(*) AS count FROM traces
          GROUP BY error_family ORDER BY count DESC`,
      )
      .all() as Array<{ family: string; count: number }>;
    return rows;
  }

  /** 取某个根因族下的 L1 样本，供 M3 归纳使用 */
  getSamplesForFamily(family: string, limit = 12, projectId?: string): TraceSample[] {
    const projectClause = projectId !== undefined ? ' AND project_id = ?' : '';
    const params: Array<string | number> = projectId !== undefined ? [family, projectId, limit] : [family, limit];
    const rows = this.db
      .prepare(
        `SELECT id, error_class, error_family, message_raw, symbol_name, path_rel, fix_diff
           FROM traces
          WHERE error_family = ? AND fix_diff <> ''${projectClause}
          ORDER BY created_at DESC
          LIMIT ?`,
      )
      .all(...params) as any[];
    return rows.map((r) => ({
      id: r.id,
      identity: r.error_class,
      family: r.error_family,
      // 用 message_raw 而不是 message_norm：后者是检索用的**切词文本**（不可读），
      // 拿去喂 LLM 会让 prompt 里全是空格分隔的碎词。
      errorText: r.message_raw,
      symbolName: r.symbol_name,
      pathRel: r.path_rel,
      fixDiff: r.fix_diff,
    }));
  }

  /** 族内可用于归纳的轨迹数（决定"够不够归纳"） */
  countSamplesForFamily(family: string, projectId?: string): number {
    const r = (projectId !== undefined
      ? this.db
          .prepare(`SELECT COUNT(*) c FROM traces WHERE error_family = ? AND fix_diff <> '' AND project_id = ?`)
          .get(family, projectId)
      : this.db.prepare(`SELECT COUNT(*) c FROM traces WHERE error_family = ? AND fix_diff <> ''`).get(family)) as
      | { c: number }
      | undefined;
    return r?.c ?? 0;
  }

  /** 某族已入库的策略文本，用于"与已有策略是否重复"的判断 */
  getPolicyTexts(family: string): string[] {
    const rows = this.db.prepare('SELECT policy_text FROM policies WHERE error_family = ?').all(family) as Array<{
      policy_text: string;
    }>;
    return rows.map((r) => r.policy_text);
  }

  /**
   * 插入一条 L1→L2 策略。
   * **只应由人工审核通过后调用**（status 默认 candidate，真正生效要等人工置 active）。
   */
  insertPolicy(p: {
    errorClass: string;
    errorFamily: string;
    errorCode?: string;
    policyText: string;
    sourceTraceIds: number[];
    reviewNote?: string;
  }): number {
    // 溯源为空的策略一律不许入库：它是"这条策略来自实证"的唯一凭据
    if (!Array.isArray(p.sourceTraceIds) || p.sourceTraceIds.length === 0) {
      throw new Error('sourceTraceIds 不能为空：无法溯源的策略不允许入库');
    }
    const info = this.db
      .prepare(
        `INSERT INTO policies (error_class, error_code, error_family, policy_text, source_trace_ids, status, review_note, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        p.errorClass,
        p.errorCode ?? '',
        p.errorFamily,
        p.policyText,
        JSON.stringify(p.sourceTraceIds),
        'candidate',
        p.reviewNote ?? '',
        new Date().toISOString(),
      );
    return Number(info.lastInsertRowid);
  }

  /** 取某族所有策略（含候选），供审核 UI 与统计 */
  listPolicies(family?: string): Array<{ id: number; family: string; text: string; status: string; sourceTraceIds: number[] }> {
    const rows = family
      ? (this.db.prepare('SELECT * FROM policies WHERE error_family = ? ORDER BY id DESC').all(family) as any[])
      : (this.db.prepare('SELECT * FROM policies ORDER BY id DESC').all() as any[]);
    return rows.map((r) => ({
      id: r.id,
      family: r.error_family ?? '',
      text: r.policy_text,
      status: r.status,
      sourceTraceIds: safeJsonArray(r.source_trace_ids),
    }));
  }

  /** 人工审核：把候选置为 active（这是唯一让策略"生效"的入口） */
  activatePolicy(id: number, reviewNote = ''): boolean {
    const info = this.db.prepare(`UPDATE policies SET status = 'active', review_note = ? WHERE id = ?`).run(reviewNote, id);
    return Number(info.changes) > 0;
  }

  // ———————————————— Skill（M4）：结晶、回填、退役 ————————————————

  /** 取若干条轨迹的证据字段（用于从策略推导技能的适用范围） */
  getTracesByIds(ids: number[]): Array<{ id: number; pathRel: string; errorFamily: string; errorClass: string }> {
    if (!ids || ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT id, path_rel, error_family, error_class FROM traces WHERE id IN (${placeholders})`)
      .all(...ids) as any[];
    return rows.map((r) => ({ id: r.id, pathRel: r.path_rel, errorFamily: r.error_family ?? '', errorClass: r.error_class }));
  }

  /** 插入一条技能草稿（status=draft；转 active 需要人填否定边界后由命令触发） */
  insertSkill(s: {
    policyId: number | null;
    name: string;
    activation: unknown;
    steps: string[];
    termination: string;
    notApplicable: string;
  }): number {
    if (!Array.isArray(s.steps) || s.steps.length === 0) {
      throw new Error('技能必须至少有一个执行步骤');
    }
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO skills (policy_id, name, activation, steps, termination, not_applicable,
                             activations, successes, failures, consecutive_failures, status, created_at)
         VALUES (?,?,?,?,?,?,0,0,0,0,'draft',?)`,
      )
      .run(
        s.policyId,
        s.name,
        JSON.stringify(s.activation),
        JSON.stringify(s.steps),
        s.termination,
        s.notApplicable,
        now,
      );
    return Number(info.lastInsertRowid);
  }

  listSkills(): Skill[] {
    const rows = this.db.prepare('SELECT * FROM skills ORDER BY id DESC').all() as any[];
    return rows.map(rowToSkill);
  }

  setSkillStatus(id: number, status: string): boolean {
    const info = this.db.prepare('UPDATE skills SET status = ? WHERE id = ?').run(status, id);
    return Number(info.changes) > 0;
  }

  /**
   * 回填一次技能使用结果，并按状态机迁移。
   *
   * ⚠ 这里有一个必须显式处理的冲突：
   *   `deriveStatus` 的规则是"激活次数 ≥3 且可靠性 ≥0.35 才算 active"。
   *   但技能是**人工批准**转 active 的——如果直接采信 deriveStatus，
   *   一条刚批准、只用过一次的技能会被悄悄降回 `draft`，等于批准被撤销了。
   *   所以：人工批准的 active 只有在**出现真实负面信号**（连续失败/可靠性跌破）时才降级，
   *   不会因为"样本还少"而被降回草稿。
   */
  recordSkillOutcome(
    skillId: number,
    ok: boolean,
    policy = DEFAULT_POLICY,
  ): { status: string; reliability: number; activations: number; successes: number; failures: number } | null {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as any;
    if (!row) return null;

    const prev = {
      activations: row.activations ?? 0,
      successes: row.successes ?? 0,
      failures: row.failures ?? 0,
      consecutiveFailures: row.consecutive_failures ?? 0,
      status: row.status as ReturnType<typeof deriveStatus>,
      reliability: reliability(row.successes ?? 0, row.failures ?? 0),
    };
    const next = applyOutcome(prev, ok ? 'success' : 'fail', policy);

    // 人工批准的 active 不因"样本少"被降回 draft
    const status = prev.status === 'active' && next.status === 'draft' ? 'active' : next.status;

    this.db
      .prepare(
        `UPDATE skills SET activations = ?, successes = ?, failures = ?, consecutive_failures = ?,
                           status = ?, last_used_at = ? WHERE id = ?`,
      )
      .run(next.activations, next.successes, next.failures, next.consecutiveFailures, status, new Date().toISOString(), skillId);

    return { status, reliability: next.reliability, activations: next.activations, successes: next.successes, failures: next.failures };
  }

  /** 取某族全部技能（供激活裁决） */
  getSkillsByFamily(family: string): Skill[] {
    const rows = this.db
      .prepare(`SELECT * FROM skills WHERE json_extract(activation, '$.errorClass') = ?`)
      .all(family) as any[];
    return rows.map(rowToSkill);
  }

  getAllSkills(): Skill[] {
    const rows = this.db.prepare('SELECT * FROM skills').all() as any[];
    return rows.map(rowToSkill);
  }

  getSkill(id: number): Skill | null {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as any;
    return row ? rowToSkill(row) : null;
  }

  /**
   * 效果报告的原始行。
   *
   * 为什么不在这里直接算指标：指标口径(哪个算"召回"、哪个算"复发")
   * 和统计闸门会反复调整，把它们留在纯函数里才能用构造数据单测；
   * 存储层只负责把行原样摊开，不掺业务判断。
   */
  reportInput(projectId: string): ReportInput {
    const onsets = this.db
      .prepare(
        `SELECT id, signature, error_family, error_class, source, had_candidate, withheld, trace_id, created_at
         FROM onsets ORDER BY created_at ASC, id ASC`,
      )
      .all() as any[];
    const traces = this.db
      .prepare('SELECT id, signature, error_family, created_at FROM traces ORDER BY created_at ASC, id ASC')
      .all() as any[];
    const exposures = this.db
      .prepare(
        `SELECT id, signature, kind, accepted, helpful, withheld, created_at
         FROM exposures ORDER BY created_at ASC, id ASC`,
      )
      .all() as any[];
    const policies = this.db.prepare('SELECT status FROM policies').all() as Array<{ status: string }>;
    const skills = this.db.prepare('SELECT status FROM skills').all() as Array<{ status: string }>;
    const facts = this.db.prepare('SELECT status FROM world_facts').all() as Array<{ status: string }>;

    return {
      projectId,
      onsets: onsets.map((r) => ({
        id: r.id,
        signature: r.signature ?? '',
        errorFamily: r.error_family ?? '',
        errorClass: r.error_class ?? '',
        source: r.source ?? '',
        hadCandidate: r.had_candidate ?? 0,
        withheld: r.withheld ?? 0,
        traceId: r.trace_id ?? null,
        createdAt: r.created_at ?? '',
      })),
      traces: traces.map((r) => ({
        id: r.id,
        signature: r.signature ?? '',
        errorFamily: r.error_family ?? '',
        createdAt: r.created_at ?? '',
      })),
      exposures: exposures.map((r) => ({
        id: r.id,
        signature: r.signature ?? '',
        kind: r.kind ?? '',
        accepted: r.accepted ?? null,
        helpful: r.helpful ?? null,
        withheld: r.withheld ?? 0,
        createdAt: r.created_at ?? '',
      })),
      policies,
      skills,
      facts,
    };
  }

  countTraces(errorClass?: ErrorClass): number {
    const row = errorClass
      ? (this.db.prepare('SELECT COUNT(*) c FROM traces WHERE error_class = ?').get(errorClass) as { c: number })
      : (this.db.prepare('SELECT COUNT(*) c FROM traces').get() as { c: number });
    return row?.c ?? 0;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 关闭失败不影响宿主退出 */
    }
  }
}

/** 行 → L3 事实对象（JSON 字段容错，坏数据降级为空对象而不是抛异常） */
function rowToFact(r: any): WorldFact {
  let data: Record<string, unknown> = {};
  try {
    const v = JSON.parse(r.data ?? '{}');
    if (v && typeof v === 'object' && !Array.isArray(v)) data = v as Record<string, unknown>;
  } catch {
    /* 坏 JSON 就当没有支撑数据，事实本身仍可展示 */
  }
  return {
    id: r.id,
    projectId: r.project_id ?? '',
    kind: r.kind,
    scopeType: r.scope_type,
    scopeValue: r.scope_value ?? '',
    claim: r.claim,
    data,
    confidence: r.confidence ?? 0,
    source: r.source,
    status: r.status,
    falsifier: r.falsifier ?? '',
    lastVerifiedAt: r.last_verified_at ?? '',
    createdAt: r.created_at ?? '',
  };
}

/** 容错解析 JSON 数组：库里的 JSON 字段可能因历史版本或手改而损坏 */
function safeJsonArray(text: unknown): number[] {  if (typeof text !== 'string') return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v.map((x) => Number(x)).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

function rowToSkill(r: any): Skill {
  return {
    id: r.id,
    policyId: r.policy_id ?? null,
    name: r.name,
    activation: JSON.parse(r.activation),
    steps: JSON.parse(r.steps),
    termination: r.termination,
    notApplicable: r.not_applicable,
    activations: r.activations,
    successes: r.successes,
    failures: r.failures,
    status: r.status,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at ?? null,
  } as Skill;
}
