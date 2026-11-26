#!/usr/bin/env node
/**
 * 仓库敏感内容扫描。
 *
 * 发布前 / CI 里运行，确保这些内容不会被提交：
 *   - 个人或内网基础设施的域名、主机名、用户名；
 *   - Gitea token、SUDO 口令等凭据变量；
 *   - 私钥块；
 *   - .env / *.key / *.pem / *.crt / *.p12 / *.pfx 等文件。
 *
 * 只允许 localhost、局域网 IP 和第三方公开组件地址。
 * 用法：node scripts/check-sensitive.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.toolchain', 'dist', 'data', '.git']);
const SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns',
  '.zip', '.gz', '.xz', '.jar', '.syso', '.woff', '.woff2', '.ttf',
]);

// 用拼接避免扫描脚本自己命中自己。
const FORBIDDEN = [
  { label: '外网入口 / 个人主机', re: new RegExp(['ds' + 'hp', 'rover' + 'tang', 'pa' + 'teo', 'ai-' + 'git'].join('|'), 'i') },
  { label: '凭据变量', re: new RegExp(['gitea' + '_token', 'SUDO' + '_PASSWORD'].join('|')) },
  { label: '个人目录路径', re: /\/(?:home|Users)\/(?!<|\$|\{)[a-zA-Z0-9_.-]+|[a-zA-Z]:\\(?:Users|Documents and Settings)\\(?!<|%|\$)[^\\\s"']+/i },
  { label: '私钥', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];
const FORBIDDEN_FILE = /^(\.env(\..*)?|id_rsa.*|.*\.(key|pem|crt|p12|pfx))$/i;

const hits = [];
let scanned = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.git')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;

    const rel = path.relative(ROOT, full);
    if (FORBIDDEN_FILE.test(entry.name)) {
      hits.push(`${rel}: 敏感文件（${entry.name}）`);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_EXT.has(ext)) continue;

    let text;
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (!text) continue;
    scanned += 1;

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of FORBIDDEN) {
        if (rule.re.test(lines[i])) {
          hits.push(`${rel}:${i + 1}: ${rule.label}`);
        }
      }
    }
  }
}

walk(ROOT);

if (hits.length) {
  console.error('发现不允许入库的内容：');
  for (const hit of hits) console.error('  ✘ ' + hit);
  console.error(`\n共 ${hits.length} 处，请删除后再提交。`);
  process.exit(1);
}

console.log(`✔ 敏感内容扫描通过（${scanned} 个文本文件）。`);
