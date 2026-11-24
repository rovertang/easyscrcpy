#!/usr/bin/env node
/**
 * 挂载路径回归测试（纯 HTTP，无需 adb / 浏览器）。
 *
 * 默认部署是根路径；`/scrcpy` 只是 Caddy 等反代的外部前缀（剥除后转发）。
 * 为了兼容“反代不剥前缀”的旧部署，服务端仍支持 SCRCPY_BASE_PATH。
 *
 * 这里起两个临时实例：
 *   A. 默认根路径：页面、assets、healthz 都直接在 / 下；
 *   B. 子路径兼容：访问 /scrcpy（少结尾斜杠）时 308 到 /scrcpy/（保留查询串），
 *      规范地址下页面与 assets 正常；同时根路径直连也不被误重定向。
 *
 * 用法：node tests/base-path.e2e.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18400 + (process.pid % 300);
const ROOT_ORIGIN = 'http://127.0.0.1:' + PORT;
const SUB_ORIGIN = 'http://127.0.0.1:' + (PORT + 1);
const BASE = '/scrcpy';

const children = [];
const results = [];

function log(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? ' — ' + detail : ''));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function start(port, base) {
  const env = Object.assign({}, process.env, {
    SCRCPY_HOST: '127.0.0.1',
    SCRCPY_PORT: String(port),
    SCRCPY_LOG: '0',
  });
  if (base) env.SCRCPY_BASE_PATH = base;
  else delete env.SCRCPY_BASE_PATH;
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server.mjs'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { if (process.env.E2E_VERBOSE) process.stderr.write(chunk); });
  children.push(child);
  return child;
}

async function waitForServer(origin, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(origin + '/healthz');
      if (res.ok) return;
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  throw new Error('临时 scrcpy 服务未在 ' + timeoutMs + 'ms 内就绪：' + origin);
}

async function checkDefaultRoot() {
  start(PORT, '');
  await waitForServer(ROOT_ORIGIN);
  log('默认实例启动', true, ROOT_ORIGIN + '（根路径）');

  {
    const res = await fetch(ROOT_ORIGIN + '/healthz');
    const data = await res.json().catch(() => ({}));
    log('healthz 报告根路径', data.ok === true && data.base === '', 'base=' + JSON.stringify(data.base));
  }

  {
    const res = await fetch(ROOT_ORIGIN + '/');
    const html = await res.text();
    const type = res.headers.get('content-type') || '';
    log('默认 GET / 返回投屏页', res.status === 200 && type.includes('text/html') && html.includes('screen.js'),
      'HTTP ' + res.status + ', ' + type);
  }

  for (const asset of ['style.css', 'screen.js', 'logo.svg']) {
    const res = await fetch(ROOT_ORIGIN + '/assets/' + asset);
    const type = res.headers.get('content-type') || '';
    log('默认 GET /assets/' + asset, res.status === 200 && !type.includes('text/html'),
      'HTTP ' + res.status + ', ' + type);
  }

  {
    // 根路径部署下 /scrcpy 不应再被当作挂载点重定向。
    const res = await fetch(ROOT_ORIGIN + BASE, { redirect: 'manual' });
    log('根路径下 /scrcpy 不重定向', res.status !== 308, 'HTTP ' + res.status);
  }
}

async function checkSubPathCompat() {
  start(PORT + 1, BASE);
  await waitForServer(SUB_ORIGIN);
  log('子路径实例启动', true, SUB_ORIGIN + '（BASE=' + BASE + '）');

  // 1) 缺结尾斜杠 -> 308 到规范地址
  {
    const res = await fetch(SUB_ORIGIN + BASE, { redirect: 'manual' });
    const location = res.headers.get('location');
    log('GET /scrcpy 返回 308', res.status === 308 && location === BASE + '/',
      'HTTP ' + res.status + ', Location=' + location);
  }

  // 2) 带查询串也不能丢
  {
    const res = await fetch(SUB_ORIGIN + BASE + '?serial=abc&display=0', { redirect: 'manual' });
    const location = res.headers.get('location') || '';
    log('GET /scrcpy?serial=… 308 且保留查询串',
      res.status === 308 && location === BASE + '/?serial=abc&display=0',
      'Location=' + location);
  }

  // 3) 规范地址：页面 200，且引用的是相对路径（浏览器会解析到 /scrcpy/assets/…）
  {
    const res = await fetch(SUB_ORIGIN + BASE + '/');
    const html = await res.text();
    const type = res.headers.get('content-type') || '';
    log('GET /scrcpy/ 返回投屏页', res.status === 200 && type.includes('text/html') && html.includes('screen.js'),
      'HTTP ' + res.status + ', ' + type);
    const assetUrl = new URL('assets/style.css', SUB_ORIGIN + BASE + '/');
    assert.equal(assetUrl.pathname, BASE + '/assets/style.css');
    log('相对资源解析到子路径下', true, assetUrl.pathname);
  }

  // 4) 规范地址下的静态资源
  for (const asset of ['style.css', 'screen.js', 'common.js', 'logo.svg']) {
    const res = await fetch(SUB_ORIGIN + BASE + '/assets/' + asset);
    const type = res.headers.get('content-type') || '';
    const ok = res.status === 200 && !type.includes('text/html');
    log('GET ' + BASE + '/assets/' + asset, ok, 'HTTP ' + res.status + ', ' + type);
  }

  // 5) 反代剥前缀后直接打根路径（生产实际入口）不误重定向
  {
    const root = await fetch(SUB_ORIGIN + '/', { redirect: 'manual' });
    const rootHtml = root.status === 200 ? await root.text() : '';
    log('根路径 / 直连不重定向', root.status === 200 && rootHtml.includes('screen.js'),
      'HTTP ' + root.status);
    const css = await fetch(SUB_ORIGIN + '/assets/style.css');
    log('根路径 /assets/style.css', css.status === 200, 'HTTP ' + css.status);
  }

  // 6) 带斜杠的规范地址不会被再次重定向（防循环）
  {
    const res = await fetch(SUB_ORIGIN + BASE + '/', { redirect: 'manual' });
    log('规范地址不再重定向', res.status === 200, 'HTTP ' + res.status);
  }
}

async function main() {
  await checkDefaultRoot();
  await checkSubPathCompat();
}

function finish() {
  for (const child of children) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  const failed = results.filter((item) => !item.ok);
  console.log('\n  通过 ' + (results.length - failed.length) + '/' + results.length + ' 项');
  return failed.length === 0;
}

main()
  .then(() => process.exit(finish() ? 0 : 1))
  .catch((error) => {
    console.error('E2E 失败：', error);
    finish();
    process.exit(1);
  });
