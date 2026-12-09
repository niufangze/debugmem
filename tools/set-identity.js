#!/usr/bin/env node
/**
 * 一键改"发布身份"：publisher id + GitHub 仓库地址。
 *
 * 为什么需要它：这两样东西散落在 5 处（package.json 的 publisher/repository/homepage/bugs、
 * CHANGELOG 的版本链接、集成测试里的扩展 id 默认值、文档里的示例路径）。
 * 手工改必然漏一处，而漏掉的表现是"打包成功、发布被拒"或"测试里找不到扩展"。
 *
 * 用法：
 *   node tools/set-identity.js --check                          # 只报告当前身份与残留占位符
 *   node tools/set-identity.js --owner my-github                # 只改仓库地址
 *   node tools/set-identity.js --publisher my-pub --owner me    # 两个都改
 *   node tools/set-identity.js --publisher my-pub --owner me --repo debug-mem --dry-run
 *
 * 退出码：--check 时发现占位符 → 1（方便接进发布脚本）；其余 0/2（参数错误）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'extension', 'package.json');
const CHANGELOG = path.join(ROOT, 'extension', 'CHANGELOG.md');
const RUN_JS = path.join(ROOT, 'extension', 'test', 'integration', 'run.js');

const PUBLISHER_RE = /^[a-z0-9][a-z0-9-]{1,49}$/;

function parseArgs(argv) {
  const a = { publisher: null, owner: null, repo: null, dryRun: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--publisher') a.publisher = argv[++i];
    else if (k === '--owner') a.owner = argv[++i];
    else if (k === '--repo') a.repo = argv[++i];
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--check') a.check = true;
    else if (k === '-h' || k === '--help') a.help = true;
  }
  return a;
}

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => fs.writeFileSync(p, s, 'utf8');

function currentIdentity() {
  const pkg = JSON.parse(read(PKG));
  const url = (pkg.repository && pkg.repository.url) || pkg.homepage || '';
  const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(url);
  return {
    name: pkg.name,
    publisher: pkg.publisher,
    owner: m ? m[1] : '',
    repo: m ? m[2] : '',
    extensionId: `${pkg.publisher}.${pkg.name}`,
  };
}

function check() {
  const id = currentIdentity();
  const problems = [];
  if (id.publisher === 'local') problems.push('publisher 仍是开发占位 `local`（它决定扩展 id 与数据目录名，请固定一个）');
  if (!id.owner || id.owner === 'OWNER') problems.push('仓库地址仍是占位 `OWNER`（repository/homepage/bugs 会是 404）');

  const pkgRaw = read(PKG);
  for (const key of ['repository', 'homepage', 'bugs', 'license', 'icon']) {
    if (!pkgRaw.includes(`"${key}"`)) problems.push(`package.json 缺少 "${key}"`);
  }
  const icon = path.join(ROOT, 'extension', 'icon.png');
  if (!fs.existsSync(icon)) problems.push('缺少 icon.png（扩展详情页没有图标）');

  console.log('当前发布身份');
  console.log(`  扩展名    ${id.extensionId}`);
  console.log(`  仓库      https://github.com/${id.owner || 'OWNER'}/${id.repo || 'debugmem'}`);
  console.log(`  版本      ${JSON.parse(pkgRaw).version}`);
  console.log('');
  if (problems.length === 0) {
    console.log('✔ 没有残留占位符，可以发布');
    return 0;
  }
  console.log('待处理：');
  for (const p of problems) console.log(`  · ${p}`);
  console.log('\n用 --publisher/--owner 一次性改掉：node tools/set-identity.js --publisher <id> --owner <github>');
  return 1;
}

function rewriteAll({ publisher, owner, repo }) {
  const changes = [];
  const pkg = JSON.parse(read(PKG));

  if (publisher) {
    if (!PUBLISHER_RE.test(publisher)) {
      console.error(`publisher 不合法：${publisher}（只允许小写字母/数字/短横线，2–50 字符）`);
      return 2;
    }
    if (publisher === 'local') {
      console.error('publisher 不能用 `local`：那是开发占位，会让扩展 id 变来变去');
      return 2;
    }
    changes.push(['extension/package.json', 'publisher', pkg.publisher, publisher]);
    pkg.publisher = publisher;
  }

  if (owner || repo) {
    const nextOwner = owner || currentIdentity().owner;
    const nextRepo = repo || currentIdentity().repo || 'debugmem';
    const base = `https://github.com/${nextOwner}/${nextRepo}`;
    changes.push(['extension/package.json', 'repository/homepage/bugs', '(旧地址)', base]);
    pkg.repository = { type: 'git', url: `${base}.git` };
    pkg.homepage = `${base}#readme`;
    pkg.bugs = { url: `${base}/issues` };
  }

  // package.json 是 JSON：保持 2 空格缩进 + 结尾换行（与仓库一致，避免无意义 diff）
  const nextPkg = JSON.stringify(pkg, null, 2) + '\n';

  const targets = [[PKG, nextPkg]];

  if (publisher) {
    // CHANGELOG 的版本链接 + 集成测试里的默认扩展 id + 文档里的示例目录名
    const before = currentIdentity().publisher;
    for (const file of [CHANGELOG, RUN_JS]) {
      if (!fs.existsSync(file)) continue;
      const s = read(file);
      const next = s.split(`${before}.${pkg.name}`).join(`${publisher}.${pkg.name}`);
      if (next !== s) targets.push([file, next]);
    }
    // 文档中的示例数据目录（PRIVACY/RELEASING/docs）
    const docFiles = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) docFiles.push(full);
      }
    };
    walk(path.join(ROOT, 'docs'));
    for (const f of [path.join(ROOT, 'README.md'), path.join(ROOT, 'README.zh-CN.md'), path.join(ROOT, 'PRIVACY.md'), path.join(ROOT, 'RELEASING.md')]) {
      if (fs.existsSync(f)) docFiles.push(f);
    }
    for (const f of docFiles) {
      const s = read(f);
      const next = s.split(`${before}.${pkg.name}`).join(`${publisher}.${pkg.name}`);
      if (next !== s) targets.push([f, next]);
    }
  }

  for (const [file, content] of targets) {
    const rel = path.relative(ROOT, file);
    if (changes.every((c) => c[0] !== rel)) changes.push([rel, '内容替换', '', `${content.length} 字节`]);
    if (!dryRunGlobal) write(file, content);
  }

  console.log(dryRunGlobal ? '（--dry-run：只报告，不写文件）' : '已更新：');
  for (const [file, what, from, to] of changes) {
    const detail = from ? `${from} → ${to}` : to;
    console.log(`  ${file} :: ${what} ${detail}`);
  }
  if (!dryRunGlobal) {
    console.log('\n下一步：');
    console.log('  1) cd extension && npm run package     # 重新打包（扩展 id 会变）');
    console.log('  2) code --uninstall-extension <旧 id> && code --install-extension debugmem-*.vsix --force');
    console.log('  3) 旧数据会自动迁移（只在当前目录没有库时拷贝一次），无需手工搬');
    console.log('  4) node tools/set-identity.js --check   # 复查占位符已清零');
  }
  return 0;
}

let dryRunGlobal = false;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.check && !args.publisher && !args.owner && !args.repo)) {
    console.log('用法：');
    console.log('  node tools/set-identity.js --check');
    console.log('  node tools/set-identity.js --publisher <marketplace-id> --owner <github-user> [--repo <name>] [--dry-run]');
    return 0;
  }
  if (args.check) return check();
  dryRunGlobal = args.dryRun;
  const code = rewriteAll(args);
  return code;
}

process.exitCode = main();
