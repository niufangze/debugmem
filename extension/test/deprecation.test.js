/**
 * 废弃守卫：阻止生产代码再调用旧的封闭类分类器 `classify()`。
 *
 * 为什么需要一条"测试"而不是只写 @deprecated：
 * JSDoc 的 @deprecated 只是**给人看**的，编辑器提示可以被忽略、也不会让 CI 变红。
 * 而这个函数的退役是必须完成的动作——它把 NameError / TabError / RecursionError 等
 * 长尾错误全塌成 UNKNOWN，与"Python 全量报错"的目标直接冲突。
 * 两套分类器并行太久，新代码会走错门，且两者的族判定可能不一致（format 占位符错就是一例）。
 *
 * 实现方式刻意简单：扫 src/**\/*.ts，找 `classify(` 调用（不含 `classifyOpen(`），
 * 排掉注释里的提及与定义处本身。局限是"同行 `//` 之后的匹配算注释"，
 * 对本仓库足够；真要严谨得上 AST，但不值得为一条守卫引入解析器。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
/** 定义处所在文件：允许出现 `export function classify(` */
const DEFINITION_FILE = path.join('core', 'errors.ts');
/** 调用语法：前面不能是词字符或点（排除 xxx.classify( 与 classifyOpen(） */
const CALL = /(?<![\w$])classify\s*\(/g;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** 粗略判断该位置是否在注释里（JSDoc 的 `*` 行与 `//` 之后） */
function inComment(line, col) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return true;
  const idx = line.indexOf('//');
  return idx >= 0 && idx < col;
}

test('守卫：生产代码不得调用已废弃的 classify()（请改用 classifyOpen()）', () => {
  const files = walk(SRC);
  assert.ok(files.length > 5, `扫描到的源文件过少（${files.length}），路径可能不对`);

  const violations = [];
  for (const file of files) {
    const rel = path.relative(path.join(__dirname, '..', 'src'), file);
    const isDefinitionFile = rel === DEFINITION_FILE;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      CALL.lastIndex = 0;
      let m;
      while ((m = CALL.exec(line)) !== null) {
        if (inComment(line, m.index)) continue;
        // 定义处本身放行
        if (isDefinitionFile && /export\s+function\s+classify\s*\(/.test(line)) continue;
        violations.push(`${rel}:${i + 1}  ${line.trim()}`);
      }
    }
  }

  if (violations.length) {
    console.log('  违规调用点：');
    for (const v of violations) console.log('    ' + v);
  }
  assert.equal(
    violations.length,
    0,
    'classify() 已废弃：新代码请用 src/core/identity.ts 的 classifyOpen()。\n' +
      '理由：旧函数返回封闭 5 类，会把长尾 Python 报错塌成 UNKNOWN，且族判定与身份层可能不一致。',
  );
  console.log(`  已扫描 ${files.length} 个源文件，0 处违规调用`);
});

test('守卫本身有效：注入一行调用必须被抓到', () => {
  // 反向验证规则没过宽——否则"守卫通过"毫无意义。
  const sample = 'const r = classify(msg, code, source);';
  CALL.lastIndex = 0;
  assert.ok(CALL.test(sample), '调用语法应被识别');

  // classifyOpen 不能被误伤
  CALL.lastIndex = 0;
  assert.equal(CALL.test('const o = classifyOpen(msg, code, src);'), false, 'classifyOpen 不应被误判');

  // 注释里的提及也不应误伤
  CALL.lastIndex = 0;
  const commentLine = ' * 与旧 `classify()` 的关系：…';
  const m = CALL.exec(commentLine);
  assert.ok(m, '注释行里确实出现了该字符串');
  assert.equal(inComment(commentLine, m.index), true, '注释行应被排除');
});
