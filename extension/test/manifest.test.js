/**
 * 清单一致性测试：package.json 里声明的命令，必须真的被注册。
 *
 * 为什么要单独测这个：
 *   上一轮踩过一个同类的坑——`activatePolicy()` 写好了、测过了，却没有任何一处调用它，
 *   于是 L2→Skill 整段是死的，而每个部件单独看都对。
 *   命令这一层同理：`contributes.commands` 里写了 `debugmem.xxx` 但代码里没 registerCommand，
 *   表现是"命令面板能看到、点下去报 command not found"——最容易被当成"软件坏了"。
 *
 * 用静态扫描而不是跑桩宿主：这里要防的是"声明了却没接线"，
 * 桩宿主里跑 activate 反而会漏掉那些只在特定分支注册的命令。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const src = fs.readFileSync(path.join(ROOT, 'out', 'extension.js'), 'utf8');

const declared = (pkg.contributes?.commands ?? []).map((c) => c.command);

test('声明的命令都非空且不重复', () => {
  assert.ok(declared.length > 0, '至少要有命令');
  const dup = declared.filter((c, i) => declared.indexOf(c) !== i);
  assert.deepEqual(dup, [], `命令 id 重复：${dup.join(', ')}`);
});

test('每个声明的命令都在代码里注册了（否则点了会报 command not found）', () => {
  const missing = declared.filter((id) => !src.includes(`registerCommand('${id}'`));
  assert.deepEqual(missing, [], `声明了但没注册：${missing.join(', ')}`);
});

test('注册的命令也都声明了（否则用户在命令面板里找不到）', () => {
  const registered = [...src.matchAll(/registerCommand\('(debugmem\.[a-zA-Z]+)'/g)].map((m) => m[1]);
  const undeclared = registered.filter((id) => !declared.includes(id));
  assert.deepEqual(undeclared, [], `注册了但没在 package.json 声明：${undeclared.join(', ')}`);
});

test('菜单能把所有命令都挂上（新增命令别忘了加进菜单）', () => {
  // 菜单是主入口：漏挂一条，用户就永远找不到它——除了翻文档
  const menuBody = src.slice(src.indexOf('async function showMenu'), src.indexOf('根因族 id → 中文标签'));
  assert.ok(menuBody.length > 0, '没找到 showMenu 实现');
  // 这两个命令**必须带参数**（trace id / skill id），从菜单空手调用只会传 undefined，
  // 它们的入口是报错行的灯泡与状态栏提示，不是菜单——所以显式列为例外，而不是默默跳过。
  const needsArg = ['debugmem.showHistory', 'debugmem.showSkill'];
  const missing = declared.filter(
    (id) => id !== 'debugmem.menu' && !needsArg.includes(id) && !menuBody.includes(`'${id}'`),
  );
  assert.deepEqual(missing, [], `菜单里没有这些命令：${missing.join(', ')}`);
});
