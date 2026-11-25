// Retrieve-quality probe: can a pure-JS normalizer + BM25 beat embeddings for "same-class error" matching?
// Uses realistic error texts across 3 languages.
const errors = [
  { id: 1, cls: "NPE",      msg: "java.lang.NullPointerException: Cannot invoke \"com.shop.User.getName()\" because the return value of \"com.shop.UserRepo.findById(Long)\" is null\n\tat com.shop.UserService.toDto(UserService.java:42)" },
  { id: 2, cls: "NPE",      msg: "java.lang.NullPointerException: Cannot invoke \"String.length()\" because \"req.getHeader(\"Authorization\") is null\"\n\tat com.shop.AuthFilter.doFilter(AuthFilter.java:88)" },
  { id: 3, cls: "NPE",      msg: "java.lang.NullPointerException: Cannot invoke \"java.util.List.size()\" because \"this.items\" is null\n\tat com.shop.Cart.total(Cart.java:15)" },
  { id: 4, cls: "INDEX",    msg: "panic: runtime error: index out of range [5] with length 3\ngoroutine 1 [running]:\nmain.sum(0xc000014070, 0x3)" },
  { id: 5, cls: "INDEX",    msg: "IndexError: list index out of range\n  File \"report.py\", line 27, in <module>\n    print(rows[10])" },
  { id: 6, cls: "INDEX",    msg: "TypeError: Cannot read properties of undefined (reading '0')\n    at renderList (list.js:12:20)" },
  { id: 7, cls: "TYPE",     msg: "TypeError: unsupported operand type(s) for +: 'int' and 'str'\n  File \"calc.py\", line 9, in total" },
  { id: 8, cls: "TYPE",     msg: "TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n  src/math.ts:14:22" },
  { id: 9, cls: "IMPORT",   msg: "ModuleNotFoundError: No module named 'requests'\n  File \"main.py\", line 3, in <module>" },
  { id: 10, cls: "IMPORT",  msg: "Error: Cannot find module 'lodash'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)" },
];

// ---- deterministic normalizer: strip volatile parts, keep discriminative skeleton ----
function normalize(msg) {
  return msg
    .replace(/0x[0-9a-f]+/gi, "<HEX>")
    .replace(/\b\d+(\.\d+)?\b/g, "<N>")
    .replace(/([A-Za-z]:)?[\\/][\w.\-\\/]+\.(java|py|js|ts|go|cs|cpp|c)\b(?::\d+)?(:\d+)?/gi, "<FILE>")
    .replace(/\b[a-z]+(\.[a-z]+){2,}\(\w*\)/gi, (m) => m.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).toLowerCase())
    .replace(/\b[\w$]+(?=(\(|\b))/g, (m) => m)          // keep identifiers
    .replace(/\s+/g, " ")
    .trim();
}

// classify by rule table (cheap, deterministic, explainable)
const RULES = [
  ["NPE",    /NullPointerException|\.getName\(\)|because the return value|is null|Cannot read properties of (null|undefined)/i],
  ["INDEX",  /index out of range|IndexError|list index|out of bounds|undefined \(reading/i],
  ["TYPE",   /TypeError|unsupported operand|not assignable|cannot convert|type mismatch/i],
  ["IMPORT", /ModuleNotFoundError|Cannot find module|No module named/i],
];
function classify(msg) {
  for (const [cls, re] of RULES) if (re.test(msg)) return cls;
  return "UNKNOWN";
}

// token set + BM25-ish scoring (idf weighted overlap)
function tokens(s) {
  return [...s.toLowerCase().matchAll(/[a-z_$][a-z0-9_$]{2,}|[\u4e00-\u9fa5]/gi)].map(m => m[0]);
}
function idfCorpus(docs) {
  const df = new Map();
  for (const d of docs) for (const t of new Set(tokens(d))) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length;
  return t => Math.log(1 + N / (1 + (df.get(t) || 0)));
}
const normed = errors.map(e => ({ ...e, norm: normalize(e.msg), cls2: classify(e.msg) }));
console.log("=== classification (rule table, no LLM) ===");
let classOk = 0;
for (const e of normed) { const hit = e.cls2 === e.cls; if (hit) classOk++; console.log((hit ? "OK  " : "MISS") + " " + e.id + " expect=" + e.cls + " got=" + e.cls2); }
console.log("classification accuracy=" + (classOk / normed.length).toFixed(3));

const idf = idfCorpus(normed.map(e => e.norm));
function score(a, b) {
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  let s = 0;
  for (const t of A) if (B.has(t)) s += idf(t);
  return s;
}
function rank(q) {
  const cands = normed.filter(e => e.id !== q.id && e.cls2 === q.cls2);
  return cands.map(c => ({ id: c.id, cls: c.cls, s: +score(q.norm, c.norm).toFixed(3) })).sort((x, y) => y.s - x.s);
}
console.log("\n=== within-class retrieval (top-2) ===");
for (const q of normed) {
  const r = rank(q);
  console.log("q" + q.id + " [" + q.cls + "] -> " + r.slice(0, 2).map(x => "t" + x.id + "(" + x.s + ")").join("  ") + (r.length ? "" : "  (no same-class candidate)"));
}
console.log("\nsample normalize output:");
for (const e of normed.slice(0, 3)) console.log("  " + e.id + ": " + e.norm.slice(0, 130));
