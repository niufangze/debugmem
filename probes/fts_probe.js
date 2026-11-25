const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const dbPath = path.join(__dirname, "fts_probe.db");
try { fs.unlinkSync(dbPath); } catch {}
const db = new DatabaseSync(dbPath);
let ok = (label, fn) => { try { const r = fn(); console.log("PASS " + label + (r !== undefined ? " -> " + r : "")); return true; } catch (e) { console.log("FAIL " + label + " :: " + e.message); return false; } };

ok("sqlite_version", () => db.prepare("select sqlite_version() v").get().v);
ok("FTS5 create", () => { db.exec("CREATE VIRTUAL TABLE traces_fts USING fts5(sig, body, error_type UNINDEXED, tokenize='unicode61')"); return "created"; });
ok("insert", () => { db.prepare("INSERT INTO traces_fts(sig, body, error_type) VALUES (?,?,?)").run("index out of range", "panic: runtime error: index out of range [5] with length 3", "IndexOutOfBounds"); return "ok"; });
ok("bm25 query", () => {
  const rows = db.prepare("SELECT sig, error_type, bm25(traces_fts) AS score FROM traces_fts WHERE traces_fts MATCH ? ORDER BY score LIMIT 5").all("index OR range OR length");
  return JSON.stringify(rows);
});
ok("unicode61 tokenizer w/ chinese", () => {
  db.exec("CREATE VIRTUAL TABLE zh_fts USING fts5(t, tokenize='unicode61')");
  db.prepare("INSERT INTO zh_fts(t) VALUES (?)").run("空指针异常 上游返回值未判空");
  const r = db.prepare("SELECT t FROM zh_fts WHERE zh_fts MATCH ?").all("空指针");
  return "hits=" + r.length;
});
ok("json1 functions", () => db.prepare("select json_array_length('[1,2,3]') n").get().n);
ok("WAL + tx", () => { db.exec("PRAGMA journal_mode=WAL"); db.exec("BEGIN"); db.exec("COMMIT"); return "ok"; });
ok("transaction rollback", () => { try { db.exec("BEGIN"); db.exec("INSERT INTO zh_fts(t) VALUES('x')"); throw new Error("boom"); } catch { db.exec("ROLLBACK"); } return db.prepare("select count(*) c from zh_fts").get().c; });
db.close();
console.log("dbfile_bytes=" + fs.statSync(dbPath).size);
