/**
 * Python 专用层单测（src/core/python.ts）。
 * 语料来自 py_errors.json —— 由 gen_py_errors.py 真实执行生成，
 * 不是手写的假 traceback。这一点很关键：手写样本会漏掉真实格式的毛边
 * （caret 行、链式异常、三引号里的逗号、缩进错误无 Traceback 头等）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { parseTraceback, templateMessage, pySignature, pyErrorIdentity } = require('../out/core/python.js');

const corpusPath = path.join(__dirname, '..', '..', 'probes', 'py_errors.json');
const corpus = fs.existsSync(corpusPath) ? JSON.parse(fs.readFileSync(corpusPath, 'utf8')) : [];
const raised = corpus.filter((c) => c.stderr && c.stderr.trim());

test('真实 traceback 语料：解析成功率 100%', () => {
  assert.ok(raised.length >= 25, `语料不足（${raised.length} 条），先运行 probes/gen_py_errors.py`);
  let ok = 0;
  const fails = [];
  for (const c of raised) {
    const p = parseTraceback(c.stderr);
    if (p && p.exceptionType && p.exceptionType !== 'Unknown' && p.userFrame) ok++;
    else fails.push(c.name);
  }
  console.log(`  解析 ${ok}/${raised.length}`);
  if (fails.length) console.log(`  失败: ${fails.join(', ')}`);
  assert.equal(ok, raised.length, '存在解析失败的 case');
});

test('真实语料：异常类型与标注一致', () => {
  const bad = [];
  for (const c of raised) {
    const p = parseTraceback(c.stderr);
    if (!p) continue;
    if (!(p.exceptionType === c.expect || p.exceptionType.includes(c.expect))) {
      bad.push(`${c.name}: 期望 ${c.expect} 得到 ${p.exceptionType}`);
    }
  }
  if (bad.length) console.log('  不一致: ' + bad.join(' | '));
  assert.equal(bad.length, 0);
});

test('多帧调用：定位到最后一帧（真正的出错点），并跳过标准库帧', () => {
  const c = raised.find((x) => x.name === 'MultiFrame-NoneAttr');
  assert.ok(c, '语料缺少 MultiFrame-NoneAttr');
  const p = parseTraceback(c.stderr);
  assert.equal(p.exceptionType, 'AttributeError');
  assert.ok(p.frames.length >= 2, '应当解析出多帧');
  assert.equal(p.userFrame.func, 'render', `应定位到 render，实际 ${p.userFrame.func}`);
});

test('SyntaxError：没有 Traceback 头也能解析出位置', () => {
  const c = raised.find((x) => x.name === 'SyntaxError-colon');
  assert.ok(c);
  const p = parseTraceback(c.stderr);
  assert.equal(p.kind, 'syntax');
  assert.ok(['SyntaxError', 'IndentationError', 'TabError'].includes(p.exceptionType));
  assert.ok(p.userFrame && p.userFrame.line > 0, '语法错误必须能给出行号');
});

test('链式异常：识别 raise ... from，取最后抛出的那个', () => {
  const c = raised.find((x) => x.name === 'Chained-exception');
  assert.ok(c);
  const p = parseTraceback(c.stderr);
  assert.equal(p.exceptionType, 'RuntimeError', `应为最后抛出的 RuntimeError，实际 ${p.exceptionType}`);
  assert.equal(p.chained, true, '应标记为链式异常');
});

test('模板化：同根因合并、异根因分开', () => {
  // 同根因（都是 NoneType 属性访问）→ 模板必须一致
  const a = templateMessage('AttributeError', "'NoneType' object has no attribute 'name'");
  const b = templateMessage('AttributeError', "'NoneType' object has no attribute 'append'");
  assert.equal(a, b, 'NoneType 属性访问应合并为同一模板');

  // 异根因（list 下标越界 vs str.format 占位符越界）→ 绝不能合并
  const listOob = templateMessage('IndexError', 'list index out of range');
  const fmtOob = templateMessage('IndexError', 'Replacement index 2 out of range for positional args tuple');
  assert.notEqual(listOob, fmtOob, 'list 下标与 format 占位符是不同根因，不能合并');

  // 类型名是根因核心，必须保留
  const t = templateMessage('TypeError', "unsupported operand type(s) for +: 'int' and 'str'");
  assert.ok(t.includes("'int'") && t.includes("'str'"), '操作数类型名必须保留');
  console.log(`  模板示例: ${t}`);
});

test('模板化：抹掉变量名与具体值，保留结构', () => {
  const n1 = templateMessage('NameError', "name 'total_price' is not defined");
  const n2 = templateMessage('NameError', "name 'user_count' is not defined");
  assert.equal(n1, n2, '不同未定义变量名应合并（根因同类）');
  assert.ok(n1.includes('<NAME>'));
});

test('签名：位置不同则不同组，与行号无关', () => {
  const p = parseTraceback(raised.find((x) => x.name === 'MultiFrame-KeyError').stderr);
  const s1 = pySignature(p, 'src/service');
  const s2 = pySignature(p, 'src/service');
  const s3 = pySignature(p, 'src/view');
  assert.equal(s1, s2, '同内容签名必须稳定');
  assert.notEqual(s1, s3, '路径桶不同应产生不同签名');
  assert.ok(!/:\d+\|/.test(s1), '签名不应包含行号');
});

test('错误身份：运行时用异常类型，静态用 rule id', () => {
  const p = parseTraceback(raised.find((x) => x.name === 'KeyError').stderr);
  assert.equal(pyErrorIdentity(p).errorClass, 'KeyError');
  const d = pyErrorIdentity(p, 'reportOptionalMemberAccess');
  assert.equal(d.errorClass, 'reportOptionalMemberAccess');
  assert.equal(d.errorCode, 'reportOptionalMemberAccess');
});

test('真实直接运行输出：无 Traceback 头的语法/缩进错误也能解析', () => {
  // 这三个文件是 `python xxx.py 2> err.txt` 的真实输出（不是手写样本）。
  // 关键差异：直接运行时 SyntaxError **没有** Traceback 头，只有一层 File 行。
  const dir = path.join(__dirname, '..', '..', 'probes', 'direct_run');
  const cases = [
    { file: 'syntax_err.err.txt', type: 'SyntaxError', line: 1 },
    { file: 'indent_err.err.txt', type: 'IndentationError', line: 2 },
  ];
  for (const c of cases) {
    const p0 = path.join(dir, c.file);
    if (!fs.existsSync(p0)) {
      console.log(`  跳过（缺 fixture）: ${c.file}`);
      continue;
    }
    const raw = fs.readFileSync(p0, 'utf8');
    const p = parseTraceback(raw);
    assert.ok(p, `${c.file} 解析失败`);
    assert.equal(p.kind, 'syntax', `${c.file} 应判为语法错误`);
    assert.equal(p.exceptionType, c.type, `${c.file} 类型错：${p.exceptionType}`);
    assert.ok(p.userFrame, `${c.file} 未定位到位置`);
    assert.equal(p.userFrame.line, c.line, `${c.file} 行号错：${p.userFrame.line}`);
    console.log(`  ${c.file}: ${p.exceptionType} @ line ${p.userFrame.line} — ${p.messageTemplate}`);
  }
});

test('真实直接运行输出：运行时 traceback 定位到最深帧', () => {
  const p0 = path.join(__dirname, '..', '..', 'probes', 'direct_run', 'runtime_err.err.txt');
  if (!fs.existsSync(p0)) {
    console.log('  跳过（缺 fixture）');
    return;
  }
  const p = parseTraceback(fs.readFileSync(p0, 'utf8'));
  assert.equal(p.kind, 'runtime');
  assert.equal(p.exceptionType, 'AttributeError');
  assert.equal(p.userFrame.func, 'render', `应定位到 render，实际 ${p.userFrame.func}`);
  assert.equal(p.frames.length, 2, `应解析出 2 帧，实际 ${p.frames.length}`);
  assert.equal(p.messageTemplate, "'NoneType' object has no attribute '<ATTR>'");
});

test('鲁棒性：噪声输出不应让解析器崩或误报', () => {
  assert.equal(parseTraceback(''), null);
  assert.equal(parseTraceback('   \n\n'), null);
  assert.equal(parseTraceback('just some normal program output\nno error here'), null);
  // 真实运行里 stdout 会和 traceback 混在一起
  const mixed = 'loading config...\nstep 1 ok\n' + raised[0].stderr + 'cleanup done\n';
  assert.notEqual(parseTraceback(mixed), null, '混入正常输出后仍应解析成功');
});
