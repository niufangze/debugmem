/**
 * 终端 traceback 扫描器测试。
 *
 * 这一层的失败模式很阴：终端输出是**按块到达**的，一个异常行可能被切成两半；
 * 而且带 ANSI 颜色码、混着程序自己的 print。用整段字符串测会全绿，
 * 上线却一条都抓不到。所以这里必须按"任意切分点"和"逐字符"测。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { TracebackScanner, extractTracebacks, stripAnsi } = require('../out/core/terminal.js');

const corpusPath = path.join(__dirname, '..', '..', 'probes', 'py_errors.json');
const corpus = fs.existsSync(corpusPath) ? JSON.parse(fs.readFileSync(corpusPath, 'utf8')) : [];
const raised = corpus.filter((c) => c.stderr && c.stderr.trim());

const directRun = path.join(__dirname, '..', '..', 'probes', 'direct_run');
const readFixture = (f) => {
  const p = path.join(directRun, f);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
};

test('基本抽取：整段输出能拿到异常类型与位置', () => {
  const raw = readFixture('runtime_err.err.txt');
  assert.ok(raw, '缺少 fixture runtime_err.err.txt');
  const found = extractTracebacks(raw);
  assert.equal(found.length, 1);
  assert.equal(found[0].exceptionType, 'AttributeError');
  assert.equal(found[0].userFrame.func, 'render');
});

test('ANSI 颜色码必须先剥掉，否则匹配静默失败', () => {
  const raw = readFixture('runtime_err.err.txt');
  // 真实终端会给 traceback 加上颜色
  const colored = '\u001b[31m' + raw.replace(/\n/g, '\u001b[0m\n') + '\u001b[0m';
  const found = extractTracebacks(colored);
  assert.equal(found.length, 1, 'ANSI 未剥离会导致完全抓不到');
  assert.equal(found[0].exceptionType, 'AttributeError');
  // stripAnsi 单独验一下，别只依赖整体路径
  assert.ok(!stripAnsi('\u001b[31mX\u001b[0m').includes('\u001b'));
});

test('分块到达：任意切分点都要得到相同结果', () => {
  const raw = readFixture('runtime_err.err.txt');
  assert.ok(raw);
  const whole = extractTracebacks(raw);
  assert.equal(whole.length, 1);
  const expect = whole[0].exceptionType;

  const failPoints = [];
  for (let cut = 1; cut < raw.length; cut += 7) {
    const s = new TracebackScanner();
    const got = [...s.append(raw.slice(0, cut)), ...s.append(raw.slice(cut)), ...s.flush()];
    if (got.length !== 1 || got[0].exceptionType !== expect) failPoints.push(cut);
  }
  if (failPoints.length) console.log(`  失败切分点: ${failPoints.slice(0, 10).join(',')}… 共 ${failPoints.length}`);
  assert.equal(failPoints.length, 0, '存在切分后抓不到的边界');
});

test('分块到达：逐字符喂入（最严苛情形）', () => {
  const raw = readFixture('runtime_err.err.txt');
  const s = new TracebackScanner();
  let got = [];
  for (const ch of raw) got = got.concat(s.append(ch));
  got = got.concat(s.flush());
  assert.equal(got.length, 1, `逐字符喂入应得到 1 条，实际 ${got.length}`);
  assert.equal(got[0].exceptionType, 'AttributeError');
  assert.equal(got[0].userFrame.func, 'render');
});

test('stdout 混入：程序自己的 print 不应干扰抽取', () => {
  const raw = readFixture('runtime_err.err.txt');
  const noisy = 'loading config...\nstep 1 ok\nTraceback (most recent call last):\n' + raw.split('\n').slice(1).join('\n') + 'cleanup done\n';
  const found = extractTracebacks(noisy);
  assert.equal(found.length, 1, `噪音下应得到 1 条，实际 ${found.length}`);
  assert.equal(found[0].exceptionType, 'AttributeError');
});

test('语法错误（无 Traceback 头）也能从终端输出抽出', () => {
  for (const [file, type] of [
    ['syntax_err.err.txt', 'SyntaxError'],
    ['indent_err.err.txt', 'IndentationError'],
  ]) {
    const raw = readFixture(file);
    if (!raw) continue;
    const found = extractTracebacks(raw);
    assert.equal(found.length, 1, `${file} 应抽出 1 条，实际 ${found.length}`);
    assert.equal(found[0].exceptionType, type);
    assert.equal(found[0].kind, 'syntax');
  }
});

test('正常输出不应误报（假阳性会污染记忆库）', () => {
  const clean = [
    'building project...',
    'ok: 12 tests passed',
    'Done in 3.21s',
    '',
    'warning: unused variable x',
  ].join('\n');
  assert.equal(extractTracebacks(clean).length, 0);
  assert.equal(extractTracebacks('').length, 0);
  assert.equal(extractTracebacks('\n\n\n').length, 0);
});

test('真实语料批量：32 条 traceback 全部能被终端层抽出', () => {
  assert.ok(raised.length >= 25, '语料不足');
  const misses = [];
  for (const c of raised) {
    const found = extractTracebacks(c.stderr);
    if (found.length === 0) misses.push(c.name);
  }
  if (misses.length) console.log(`  漏抽: ${misses.join(', ')}`);
  assert.equal(misses.length, 0, `有 ${misses.length} 条漏抽`);
});

test('缓冲上限：长跑进程的大量噪音不会把内存吃光', () => {
  const s = new TracebackScanner(200);
  for (let i = 0; i < 500; i++) s.append(`line ${i} of noisy output\n`);
  assert.ok(s.pendingLines <= 200, `缓冲未受控: ${s.pendingLines}`);
  // 噪音之后仍然能正常工作
  const raw = readFixture('runtime_err.err.txt');
  assert.ok(raw);
  const got = [...s.append(raw), ...s.flush()];
  assert.equal(got.length, 1, '刷屏之后仍应能抓到报错');
});

test('reset 清空状态（同一终端复用时不串味）', () => {
  const raw = readFixture('runtime_err.err.txt');
  const s = new TracebackScanner();
  s.append(raw);
  s.flush();
  s.reset();
  assert.equal(s.pendingLines, 0);
  assert.equal(s.foundCount, 0);
  const got = [...s.append(raw), ...s.flush()];
  assert.equal(got.length, 1);
});
