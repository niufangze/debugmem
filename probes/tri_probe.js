const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(":memory:");
const ok = (l, fn) => { try { console.log("PASS " + l + " -> " + JSON.stringify(fn())); } catch (e) { console.log("FAIL " + l + " :: " + e.message); } };

ok("trigram create", () => {
  db.exec("CREATE VIRTUAL TABLE tri USING fts5(body, tokenize=\"trigram\")");
  const ins = db.prepare("INSERT INTO tri(body) VALUES (?)");
  ins.run("空指针异常：service 层直接使用 repository 返回值没有判空");
  ins.run("数组越界：循环条件用了 <= 导致下标超出末尾");
  ins.run("类型不匹配：把 string 传给了只接受 number 的函数");
  return "ok";
});
ok("trigram search chinese 判空", () => db.prepare("SELECT body, bm25(tri) s FROM tri WHERE tri MATCH ? ORDER BY s").all("判空"));
ok("trigram search 空指针", () => db.prepare("SELECT body FROM tri WHERE tri MATCH ?").all("空指针"));
ok("trigram mixed 中英", () => db.prepare("SELECT body FROM tri WHERE tri MATCH ?").all("repository"));
ok("ngram-fallback via like", () => db.prepare("SELECT count(*) c FROM tri WHERE body LIKE ?").get("%空指针%"));

// CJK bigram pretokenization approach
ok("bigram pretokenize", () => {
  const bigram = (s) => { const out=[]; const cs=[...s.replace(/[^\p{Script=Han}a-zA-Z0-9]+/gu," ")]; for (let i=0;i<cs.length-1;i++){ if(cs[i].trim()&&cs[i+1].trim()) out.push(cs[i]+cs[i+1]); } return out.join(" "); };
  return bigram("空指针异常 service层未判空");
});
