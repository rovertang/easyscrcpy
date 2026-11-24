#!/usr/bin/env node
/**
 * 从 public/assets/logo.svg 生成 Windows / macOS 图标。
 *
 * 依赖一个支持 headless 的 Chromium（Chrome / Edge / Playwright 缓存的 Chromium），
 * 用 CHROME_BIN 指定：
 *
 *   CHROME_BIN=/path/to/chrome node scripts/build-icons.mjs
 *
 * 产物（提交到仓库，构建绿色包时直接使用，不需要再跑本脚本）：
 *   build/icon.ico
 *   build/icon.icns
 *   build/icon-1024.png
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = path.join(ROOT, 'build');
const TMP = path.join(os.tmpdir(), 'scrcpy-icons-' + process.pid);
const SVG = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'logo.svg'), 'utf8');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const ICNS_TYPES = {
  16: 'icp4',
  32: 'icp5',
  64: 'icp6',
  128: 'ic07',
  256: 'ic08',
  512: 'ic09',
  1024: 'ic10',
};
const SIZES = [...new Set([...ICO_SIZES, ...Object.keys(ICNS_TYPES).map(Number)])].sort((a, b) => a - b);

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const home = os.homedir();
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    path.join(home, '.cache/ms-playwright/chromium-1255/chrome-linux/chrome'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function render(chrome, size) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;width:100%;height:100%}
svg{display:block;width:100vw;height:100vh}
</style></head><body>${SVG}</body></html>`;
  const htmlPath = path.join(TMP, `icon-${size}.html`);
  const pngPath = path.join(TMP, `icon-${size}.png`);
  fs.writeFileSync(htmlPath, html);
  const result = spawnSync(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--default-background-color=00000000',
    `--window-size=${size},${size}`,
    `--screenshot=${pngPath}`,
    'file://' + htmlPath,
  ], { encoding: 'utf8' });
  if (result.status !== 0 || !fs.existsSync(pngPath)) {
    throw new Error(`渲染 ${size}x${size} 失败：${result.stderr || result.stdout}`);
  }
  const png = fs.readFileSync(pngPath);
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error(`${size}x${size} 不是 PNG`);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== size || height !== size) {
    throw new Error(`尺寸不符：期望 ${size}，实际 ${width}x${height}`);
  }
  return png;
}

function buildIco(pngs) {
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  const chunks = [];
  for (const { size, png } of pngs) {
    const dimension = size >= 256 ? 0 : size;
    const header = Buffer.alloc(16);
    header[0] = dimension;
    header[1] = dimension;
    header[2] = 0;
    header[3] = 0;
    header.writeUInt16LE(1, 4);   // color planes
    header.writeUInt16LE(32, 6);  // bits per pixel
    header.writeUInt32LE(png.length, 8);
    header.writeUInt32LE(offset, 12);
    entries.push(header);
    chunks.push(png);
    offset += png.length;
  }
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  return Buffer.concat([head, ...entries, ...chunks]);
}

function buildIcns(pngs) {
  const chunks = [];
  for (const { size, png } of pngs) {
    const type = ICNS_TYPES[size];
    if (!type) continue;
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    chunks.push(head, png);
  }
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function main() {
  const chrome = findChrome();
  if (!chrome) {
    throw new Error('找不到 Chromium，请用 CHROME_BIN 指定 Chrome / Edge / Playwright Chromium');
  }
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });

  const pngs = SIZES.map((size) => {
    process.stdout.write(`渲染 ${size}x${size}… `);
    const png = render(chrome, size);
    console.log('ok');
    return { size, png };
  });

  fs.writeFileSync(path.join(BUILD, 'icon.ico'), buildIco(pngs.filter((item) => ICO_SIZES.includes(item.size))));
  fs.writeFileSync(path.join(BUILD, 'icon.icns'), buildIcns(pngs));
  fs.writeFileSync(path.join(BUILD, 'icon-1024.png'), pngs.find((item) => item.size === 1024).png);
  fs.rmSync(TMP, { recursive: true, force: true });

  console.log('已生成 build/icon.ico、build/icon.icns、build/icon-1024.png');
}

main();
