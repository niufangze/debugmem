#!/usr/bin/env node
/**
 * 文档链接检查：仓库里所有 Markdown 的相对链接必须指向真实存在的文件/目录。
 *
 * 为什么值得单独做一个工具：
 *   项目里文档比代码多（readme / 6 篇设计文档 / 市场页 / 发布清单），
 *   而文档腐烂最先坏的就是链接——重构目录那次（spike/debugmem → extension）差点漏掉几处。
 *   人不会点每一条链接，CI 会。
 *
 * 用法：
 *   node tools/check-links.js            # 全仓库
 *   node tools/check-links.js --quiet    # 只打印失败
 *
 * 退出码：0 = 全部可解析；1 = 有断链。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', '.agent-teams', 'work']);
const quiet = process.argv.includes('--quiet');

/** 收集 Markdown 文件（跳过构建产物与被忽略目录） */
function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.name.toLowerCase().endsWith('.md')) acc.push(full);
  }
  return acc;
}

/** 抽出 [text](target) 里的 target */
function linksIn(text) {
  const out = [];
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

const isExternal = (t) => /^(https?:|mailto:|tel:|#|data:)/i.test(t);

const files = walk(ROOT);
const broken = [];
let checked = 0;

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of linksIn(text)) {
    if (isExternal(raw)) continue;
    const target = raw.split('#')[0].split('?')[0];
    if (!target) continue;
    checked += 1;
    // 去掉 URL 编码（中文路径可能被写成 %E4%B8%AD）
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      /* 非法编码就按原样查 */
    }
    const abs = path.resolve(path.dirname(file), decoded);
    if (!fs.existsSync(abs)) {
      broken.push({ file: path.relative(ROOT, file), target: raw });
    }
  }
}

const summary = `${files.length} 个 Markdown 文件，检查 ${checked} 条相对链接，断链 ${broken.length} 条`;
if (broken.length === 0) {
  if (!quiet) console.log(`✔ ${summary}`);
  process.exitCode = 0;
} else {
  console.error(`✖ ${summary}`);
  for (const b of broken) console.error(`  ${b.file} → ${b.target}`);
  process.exitCode = 1;
}
