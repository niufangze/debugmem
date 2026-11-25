// 只读地把真实库摊开看一眼（诊断用，不写库、不进扩展）
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const dbPath =
  process.argv[2] ||
  path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', 'local.debugmem', 'debugmem.db');

const d = new DatabaseSync(dbPath, { readOnly: true });
const one = (sql) => {
  const r = d.prepare(sql).get();
  return r ? Object.values(r)[0] : 0;
};
const all = (sql) => d.prepare(sql).all();

console.log('db =', dbPath);
console.log('--- 行数 ---');
for (const t of all("select name from sqlite_master where type='table' order by name")) {
  console.log('  ' + String(t.name).padEnd(16), one('select count(*) from "' + t.name + '"'));
}

console.log('--- onsets 明细 ---');
for (const r of all(
  'select id, error_family, error_class, source, had_candidate, withheld, trace_id, created_at from onsets order by id',
)) {
  console.log(
    '  ' + String(r.id).padStart(3),
    String(r.error_family).padEnd(14),
    String(r.error_class).padEnd(18),
    String(r.source).padEnd(10),
    'cand=' + r.had_candidate,
    'withheld=' + r.withheld,
    'trace=' + (r.trace_id ?? '-'),
    r.created_at,
  );
}

console.log('--- traces 明细 ---');
for (const r of all(
  'select id, error_family, error_class, path_rel, signature, created_at from traces order by id',
)) {
  console.log('  ' + String(r.id).padStart(3), String(r.error_family).padEnd(14), String(r.error_class).padEnd(18), r.path_rel, r.signature.slice(0, 12));
}

console.log('--- exposures ---');
for (const r of all('select * from exposures order by id')) console.log(' ', JSON.stringify(r));

console.log('--- policies ---');
for (const r of all('select id, family, status, substr(text,1,60) as t from policies order by id')) console.log(' ', JSON.stringify(r));

console.log('--- skills ---');
for (const r of all('select id, family, status, successes, failures, candidate_fixes from skills order by id')) console.log(' ', JSON.stringify(r));

console.log('--- world_facts ---');
for (const r of all('select id, kind, scope_type, scope_value, status, confidence, substr(claim,1,70) as c from world_facts order by id')) console.log(' ', JSON.stringify(r));

console.log('--- meta ---');
for (const r of all('select * from meta')) console.log(' ', JSON.stringify(r));
