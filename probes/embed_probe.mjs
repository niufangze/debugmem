// 实验目的：验证原方案"最高相似度 > 0.75 就激活"这个阈值是否可校准。
// 方法：用 all-MiniLM-L6-v2 对同一批报错做 embedding，看类内 vs 类间余弦相似度分布。
import { pipeline, env } from "@huggingface/transformers";
env.remoteHost = "https://hf-mirror.com";
env.remotePathTemplate = "{model}/resolve/{revision}/";
env.allowRemoteModels = true;

const errors = [
  { id: 1, cls: "NPE",   msg: "java.lang.NullPointerException: Cannot invoke \"com.shop.User.getName()\" because the return value of \"com.shop.UserRepo.findById(Long)\" is null" },
  { id: 2, cls: "NPE",   msg: "java.lang.NullPointerException: Cannot invoke \"String.length()\" because \"req.getHeader(\"Authorization\")\" is null" },
  { id: 3, cls: "NPE",   msg: "java.lang.NullPointerException: Cannot invoke \"java.util.List.size()\" because \"this.items\" is null" },
  { id: 4, cls: "INDEX", msg: "panic: runtime error: index out of range [5] with length 3" },
  { id: 5, cls: "INDEX", msg: "IndexError: list index out of range" },
  { id: 6, cls: "INDEX", msg: "TypeError: Cannot read properties of undefined (reading '0')" },
  { id: 7, cls: "TYPE",  msg: "TypeError: unsupported operand type(s) for +: 'int' and 'str'" },
  { id: 8, cls: "TYPE",  msg: "TS2345: Argument of type 'string' is not assignable to parameter of type 'number'." },
  { id: 9, cls: "IMPORT",msg: "ModuleNotFoundError: No module named 'requests'" },
  { id: 10,cls: "IMPORT",msg: "Error: Cannot find module 'lodash'" },
  // 中文笔记（用户实际会写的中文）。
  { id: 11,cls: "NPE",   msg: "空指针异常：service 层直接使用 repository 返回值没有判空" },
  { id: 12,cls: "NPE",   msg: "空指针：上游返回值可能为空，未做 null check" },
];

const extract = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
const vecs = [];
for (const e of errors) {
  const out = await extract(e.msg, { pooling: "mean", normalize: true });
  vecs.push({ id: e.id, cls: e.cls, v: Array.from(out.data) });
}
const cos = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const same = [], diff = [], zhEn = [];
for (let i = 0; i < vecs.length; i++) {
  for (let j = i + 1; j < vecs.length; j++) {
    const c = cos(vecs[i].v, vecs[j].v);
    const a = vecs[i], b = vecs[j];
    const isZh = (s) => /[\u4e00-\u9fa5]/.test(s);
    if (isZh(errors[i].msg) !== isZh(errors[j].msg)) { zhEn.push(+c.toFixed(3)); continue; }
    if (a.cls === b.cls) same.push(+c.toFixed(3)); else diff.push(+c.toFixed(3));
  }
}
const stat = (arr) => arr.length ? { n: arr.length, min: Math.min(...arr), max: Math.max(...arr), mean: +(arr.reduce((a,b)=>a+b,0)/arr.length).toFixed(3) } : { n: 0 };
console.log("dims =", vecs[0].v.length);
console.log("类内(should be HIGH)  ", JSON.stringify(stat(same)));
console.log("类间(should be LOW)   ", JSON.stringify(stat(diff)));
console.log("中英跨语言(should be HIGH if multilingual)", JSON.stringify(stat(zhEn)));
const all = [...same, ...diff];
const overlap = same.filter((s) => s < Math.max(...diff)).length;
console.log("类内样本中，相似度低于最高类间相似度的条数 =", overlap, "/", same.length);
console.log("\n--- 0.75 阈值下的行为 ---");
const pairs = [];
for (let i = 0; i < vecs.length; i++) for (let j = i + 1; j < vecs.length; j++) pairs.push({ i: errors[i].cls, j: errors[j].cls, c: cos(vecs[i].v, vecs[j].v) });
const above = pairs.filter(p => p.c > 0.75);
console.log("相似度 >0.75 的对数 =", above.length, "/", pairs.length);
const aboveCross = above.filter(p => p.i !== p.j).length;
console.log("其中**跨类**误命中 =", aboveCross);
console.log("最高类间相似度 =", Math.max(...diff).toFixed(3), "（若 >0.75，阈值必然误命中）");
console.log("\n--- 中文对中文 ---");
const zhs = errors.filter(e => /[\u4e00-\u9fa5]/.test(e.msg)).map(e => e.id);
for (let a = 0; a < zhs.length; a++) for (let b = a+1; b < zhs.length; b++) {
  const va = vecs.find(x=>x.id===zhs[a]).v, vb = vecs.find(x=>x.id===zhs[b]).v;
  console.log("zh" + zhs[a] + " vs zh" + zhs[b] + " = " + cos(va,vb).toFixed(3));
}

