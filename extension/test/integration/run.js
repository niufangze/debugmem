/**
 * 集成测试：在真实的 VS Code 扩展宿主里跑（不是 mock）。
 * 验证的东西只有一件 —— "这个设计能不能真的在编辑器里落地"：
 *   1. 扩展能被激活，且 activation 里创建数据库成功（node:sqlite 在宿主里真的可用）；
 *   2. 声明的命令都注册上了；
 *   3. 诊断事件是真实可订阅的，且能读到 Error 级诊断（自动采集的前提）；
 *   4. 工作区相对路径转换可用（存储可移植的前提）。
 *
 * 结果写文件而不是靠 stdout：测试宿主是被 Start-Process 拉起的，
 * 没有管道可读，落盘是唯一可靠的取证方式。
 */
const fs = require('node:fs');
const path = require('node:path');

const OUT = process.env.DEBUGMEM_TEST_OUT || 'debugmem-integration-result.json';
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`[integration] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

const flush = (fatal) => {
  try {
    fs.writeFileSync(OUT, JSON.stringify({ results, fatal: fatal ? String(fatal && fatal.stack || fatal) : null }, null, 2), 'utf8');
  } catch (e) {
    console.error('[integration] 无法写入结果文件', e);
  }
};

exports.run = async function run() {
  const vscode = require('vscode');
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      record(name, true, detail);
    } catch (e) {
      record(name, false, e && e.message);
      throw e;
    }
  };

  try {
    await step('扩展被发现并激活', async () => {
      // 扩展 id = `<publisher>.<name>`：默认 publisher 为 debugmem；换 publisher 后需同步（或用 DEBUGMEM_EXT_ID），
      // 否则集成测试会在"找不到扩展"这一步失败，而看起来像是代码坏了。
      const extId = process.env.DEBUGMEM_EXT_ID || 'debugmem.debugmem';
      const ext = vscode.extensions.getExtension(extId);
      if (!ext) throw new Error(`未发现扩展 ${extId}（检查 publisher/name，或用 DEBUGMEM_EXT_ID 覆盖）`);
      await ext.activate();
      if (!ext.isActive) throw new Error('activate 后 isActive 仍为 false');
      return `vscode=${vscode.version} ext=${extId}`;
    });

    await step('命令已注册', async () => {
      const cmds = await vscode.commands.getCommands(true);
      const need = ['debugmem.showTraces', 'debugmem.openStoreFolder'];
      const missing = need.filter((c) => !cmds.includes(c));
      if (missing.length) throw new Error('缺少命令: ' + missing.join(','));
      return need.join(', ');
    });

    await step('诊断 API 可用', async () => {
      if (typeof vscode.languages.onDidChangeDiagnostics !== 'function') throw new Error('onDidChangeDiagnostics 不存在');
      const all = vscode.languages.getDiagnostics();
      return `诊断集合=${all.length}`;
    });

    await step('能观测到真实诊断事件（自动采集的命脉）', async () => {
      const doc = await vscode.workspace.openTextDocument({
        language: 'typescript',
        content: 'const x: number = "not a number";\n',
      });
      await vscode.window.showTextDocument(doc);
      const seen = await new Promise((resolve) => {
        const to = setTimeout(() => resolve(null), 20000);
        const sub = vscode.languages.onDidChangeDiagnostics(() => {
          const d = vscode.languages.getDiagnostics(doc.uri).filter((x) => x.severity === vscode.DiagnosticSeverity.Error);
          if (d.length > 0) {
            clearTimeout(to);
            sub.dispose();
            resolve(d);
          }
        });
      });
      if (!seen) throw new Error('20s 内未收到含 Error 的诊断事件');
      return seen.map((d) => `[${d.source || '?'}] ${d.message.slice(0, 70)}`).join(' | ');
    });

    await step('工作区相对路径转换可用', async () => {
      const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'x' });
      const rel = vscode.workspace.asRelativePath(doc.uri, false);
      if (!rel || typeof rel !== 'string') throw new Error('asRelativePath 返回空');
      return rel;
    });

    await step('旧库迁移（仅当设置 DEBUGMEM_EXPECT_MIGRATION=1 时校验）', async () => {
      if (process.env.DEBUGMEM_EXPECT_MIGRATION !== '1') return '(跳过)';
      // 换成正式 publisher 后 globalStorage 目录会改名；扩展应把旧目录的库拷过来。
      // 这一步在真实宿主里验证"拷完能打开、数据还在"，而不是只信单测。
      const ud = process.env.DEBUGMEM_UD;
      if (!ud) throw new Error('需要 DEBUGMEM_UD 指向本次 --user-data-dir');
      const dbPath = path.join(ud, 'User', 'globalStorage', 'debugmem.debugmem', 'debugmem.db');
      if (!fs.existsSync(dbPath)) throw new Error(`迁移后当前目录没有库：${dbPath}`);
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const onsets = db.prepare('SELECT COUNT(*) c FROM onsets').get().c;
        const traces = db.prepare('SELECT COUNT(*) c FROM traces').get().c;
        if (onsets < 1) throw new Error('迁移过来的库里没有任何 onset，说明拷的是空库');
        return `onsets=${onsets} traces=${traces}`;
      } finally {
        db.close();
      }
    });

    await step('终端捕获：真实跑崩 → 改码 → 重跑成功 → 落库（DEBUGMEM_EXPECT_TERMINAL=1 时校验）', async () => {
      if (process.env.DEBUGMEM_EXPECT_TERMINAL !== '1') return '(跳过)';
      // 这是整条产品链路里最关键、也最容易静默失效的一段：
      // 依赖 Shell Integration、事件 API、输出流读取、traceback 解析、文件快照、diff。
      // 任何一环坏了，表现都是"装了但什么都不记"，所以必须在真实宿主里验一次。
      const ud = process.env.DEBUGMEM_UD;
      const ws = process.env.DEBUGMEM_WS;
      if (!ud || !ws) throw new Error('需要 DEBUGMEM_UD 与 DEBUGMEM_WS');
      const dbPath = path.join(ud, 'User', 'globalStorage', 'debugmem.debugmem', 'debugmem.db');
      const { DatabaseSync } = require('node:sqlite');
      const count = (sql) => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return db.prepare(sql).get().c;
        } finally {
          db.close();
        }
      };
      const waitFor = async (fn, ms, label) => {
        const t0 = Date.now();
        for (;;) {
          if (fn()) return;
          if (Date.now() - t0 > ms) throw new Error(`等待超时：${label}`);
          await new Promise((r) => setTimeout(r, 250));
        }
      };

      const file = path.join(ws, 'boom.py');
      const beforeOnsets = count('SELECT COUNT(*) c FROM onsets');
      fs.writeFileSync(file, 'value = None\nprint(value.name)\n', 'utf8');

      const term = vscode.window.createTerminal({ name: 'debugmem-integration', cwd: ws });
      term.show();
      // 真机实测：无界面的测试宿主里，Shell Integration 就绪可能要好几秒；
      // 拿不到就直接跳过并说明原因，而不是给一个"超时"的假失败。
      let hasSI = false;
      for (let i = 0; i < 60; i++) {
        if (term.shellIntegration) {
          hasSI = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!hasSI) {
        term.dispose();
        return '(跳过：该测试宿主未提供 Shell Integration，终端捕获无法在此环境验证)';
      }
      term.sendText(`python "${file}"`);
      await waitFor(() => count('SELECT COUNT(*) c FROM onsets') > beforeOnsets, 60000, '跑崩后记下 onset');

      // 改好，再用**同一条命令**重跑：扩展用「命令行|签名」匹配同一次回归
      fs.writeFileSync(file, 'value = None\nprint("" if value is None else value.name)\n', 'utf8');
      await new Promise((r) => setTimeout(r, 1500));
      const beforeTraces = count('SELECT COUNT(*) c FROM traces');
      term.sendText(`python "${file}"`);
      await waitFor(() => count('SELECT COUNT(*) c FROM traces') > beforeTraces, 60000, '重跑成功后落库');

      term.dispose();
      return `onsets +${count('SELECT COUNT(*) c FROM onsets') - beforeOnsets}, traces +${count('SELECT COUNT(*) c FROM traces') - beforeTraces}`;
    });

    flush(null);
    console.log('[integration] 全部通过 ✔');
  } catch (e) {
    flush(e);
    throw e;
  }
};
