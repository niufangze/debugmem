// 只读诊断：归纳命令到底会看到几条样本（逐族、逐项目）
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const dbPath =
  process.argv[2] ||
  path.join(process.env.APPDATA || '.', 'Code', 'User', 'globalStorage', 'local.debugmem', 'debugmem.db');

const d = new DatabaseSync(dbPath, { readOnly: true });
const one = (sql) => {
  const r = d.prepare(sql).get();
  return r ? Object.values(r)[0] : 0;
};

console.log('=== traces 的 project_id 分布 ===');
for (const r of d.prepare('select project_id, count(*) c from traces group by project_id').all()) {
  console.log(`  ${JSON.stringify(r.project_id)}  ${r.c}`);
}

console.log('\n=== 逐族：可归纳样本数（fix_diff 非空） ===');
for (const { error_family } of d.prepare('select distinct error_family from traces').all()) {
  const global = d
    .prepare("select count(*) c from traces where error_family = ? and fix_diff <> ''")
    .get(error_family).c;
  const byProject = d
    .prepare(
      "select project_id, count(*) c from traces where error_family = ? and fix_diff <> '' group by project_id",
    )
    .all(error_family);
  const detail = byProject.map((p) => `${JSON.stringify(p.project_id)}=${p.c}`).join(' ');
  console.log(`  ${String(error_family).padEnd(16)} 全局 ${String(global).padStart(2)}  ｜ 按项目 ${detail}`);
}

console.log('\n=== traces 明细（看 project_id / fix_diff 是否为空） ===');
for (const r of d
  .prepare(
    'select id, error_family, project_id, length(fix_diff) len, substr(created_at,1,19) t from traces order by id',
  )
  .all()) {
  console.log(
    `  #${String(r.id).padStart(2)} ${String(r.error_family).padEnd(16)} project=${JSON.stringify(r.project_id).padEnd(14)} fix_diff 长度=${r.len} ${r.t}`,
  );
}

// —— 用编译后的真实诊断函数跑一遍，确认界面上会看到什么 ——
// 为什么复用它而不是在脚本里重写一份：诊断口径只有一处，脚本另写一份必然漂移
const ROOT = path.join(__dirname, '..');
const { diagnoseInduction, renderReadiness } = require(path.join(ROOT, 'extension', 'out', 'core', 'readiness.js'));
const { MIN_TRACES } = require(path.join(ROOT, 'extension', 'out', 'core', 'induce.js'));

const projectId =
  d.prepare('select project_id from traces group by project_id order by count(*) desc limit 1').get()?.project_id ??
  '';

const families = d
  .prepare(
    "select error_family family, count(*) samples from traces where fix_diff <> '' and project_id = ? group by error_family",
  )
  .all(projectId);
const policies = d.prepare('select status from policies').all();
const skills = d.prepare('select status from skills').all();

const r = diagnoseInduction({ families, policies, skills, modelCount: -1 });

console.log(`\n=== 真实诊断（项目 ${projectId} / MIN_TRACES=${MIN_TRACES} / 模型数未知）===`);
console.log(renderReadiness(r, -1));
console.log(`\nverdict = ${r.verdict}`);
void one;
