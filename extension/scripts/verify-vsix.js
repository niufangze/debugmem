/**
 * 打包产物校验（打包后必须跑一遍，不能只看"Packaged"字样）。
 *
 * 检查四件事：
 *   1. package.json 合法，main 指向的文件真的在包里；
 *   2. 包内**所有相对 require 都能解析**（否则装上去一加载就崩）；
 *   3. 每个 .js 都能被 node 解析（语法检查）；
 *   4. 除了 `vscode`（宿主提供）之外**没有外部依赖**——本项目承诺零运行时依赖。
 *
 * 还检查"不该进包的东西"：源码 / 测试 / 脚本 / node_modules / .ts / .map。
 * 这类东西进包不会报错，只会让包变大、让用户看到噪音。
 *
 * 用法：node scripts/verify-vsix.js <解压后的 extension 目录>
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = process.argv[2];
if (!dir) {
  console.error('用法: node scripts/verify-vsix.js <解压后的 extension 目录>');
  process.exit(2);
}
if (!fs.existsSync(dir)) {
  console.error(`✘ 目录不存在: ${dir}`);
  process.exit(2);
}

let failed = 0;
const ok = (m) => console.log('  ✔ ' + m);
const bad = (m) => {
  failed++;
  console.log('  ✘ ' + m);
};

function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

// —— 1. package.json ——
console.log('1. package.json');
const pkgPath = path.join(dir, 'package.json');
if (!fs.existsSync(pkgPath)) {
  bad('package.json 不存在');
} else {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    bad('package.json 不是合法 JSON：' + e.message);
  }
  if (pkg) {
    const mainPath = path.join(dir, pkg.main ?? '');
    if (pkg.main && fs.existsSync(mainPath)) ok(`main = ${pkg.main}（文件存在）`);
    else bad(`main 指向的文件不存在: ${pkg.main}`);
    if (pkg.engines && pkg.engines.vscode) ok(`engines.vscode = ${pkg.engines.vscode}`);
    else bad('缺少 engines.vscode');
    const cmds = pkg.contributes?.commands?.length ?? 0;
    const cfgs = Object.keys(pkg.contributes?.configuration?.properties ?? {}).length;
    console.log(`     命令 ${cmds} 条 · 配置项 ${cfgs} 个`);
    const deps = Object.keys(pkg.dependencies ?? {});
    if (deps.length === 0) ok('dependencies 为空（零运行时依赖）');
    else bad(`存在运行时依赖: ${deps.join(', ')}`);
  }
}

// —— 2. 不该进包的东西 ——
console.log('\n2. 包内容洁癖');
const files = walk(dir);
for (const forbidden of ['src', 'test', 'scripts', 'node_modules']) {
  if (fs.existsSync(path.join(dir, forbidden))) bad(`不该进包的目录存在: ${forbidden}/`);
}
const tsFiles = files.filter((f) => f.endsWith('.ts'));
const mapFiles = files.filter((f) => f.endsWith('.map'));
if (tsFiles.length === 0) ok('无 .ts 源码');
else bad(`有 ${tsFiles.length} 个 .ts 源码进包`);
if (mapFiles.length === 0) ok('无 .map 源码映射');
else bad(`有 ${mapFiles.length} 个 .map 进包`);
console.log(`     包内文件总数 ${files.length}`);

// —— 3. 相对 require 自洽 ——
console.log('\n3. 内部引用自洽');
const jsFiles = files.filter((f) => f.endsWith('.js'));
let dangling = 0;
const external = new Set();
for (const f of jsFiles) {
  const src = fs.readFileSync(f, 'utf8');
  // 相对引用
  for (const m of src.matchAll(/require\(["'](\.[^"']+)["']\)/g)) {
    const target = path.resolve(path.dirname(f), m[1]);
    const exists = fs.existsSync(target) || fs.existsSync(target + '.js') || fs.existsSync(path.join(target, 'index.js'));
    if (!exists) {
      dangling++;
      bad(`${path.relative(dir, f)} → ${m[1]} 找不到`);
    }
  }
  // 外部引用
  for (const m of src.matchAll(/require\(["']([^."'][^"']*)["']\)/g)) external.add(m[1]);
}
if (dangling === 0) ok(`${jsFiles.length} 个 js 的相对引用全部可解析`);

// —— 4. 外部依赖 ——
console.log('\n4. 外部依赖');
const unexpected = [...external].filter((x) => x !== 'vscode' && !x.startsWith('node:'));
console.log('     外部模块: ' + ([...external].join(', ') || '(无)'));
if (unexpected.length === 0) ok('除 vscode / node: 内置模块外无外部依赖');
else bad('意外依赖: ' + unexpected.join(', '));

// —— 5. 语法 ——
console.log('\n5. 语法检查');
// 用 vm 在**进程内**编译校验，而不是 `node --check` 起子进程：
// 本环境禁止子进程管道，`execFileSync(..., {stdio:'pipe'})` 会对每个文件抛异常，
// 被误判成"全部语法错误"（踩过：14 个文件全红，实际全都没问题）。
// 校验它自己的失败方式，比校验本身更重要。
let syntaxBad = 0;
for (const f of jsFiles) {
  try {
    new vm.Script(fs.readFileSync(f, 'utf8'), { filename: f });
  } catch (e) {
    syntaxBad++;
    bad(`${path.relative(dir, f)} 语法错误：${e.message}`);
  }
}
if (syntaxBad === 0) ok(`${jsFiles.length} 个 js 语法正常（vm 编译通过）`);

console.log('');
if (failed === 0) {
  console.log('结论：打包产物可用于安装 ✔');
  process.exit(0);
} else {
  console.log(`结论：${failed} 项未通过 ✘ —— 装上去大概率会出问题`);
  process.exit(1);
}
