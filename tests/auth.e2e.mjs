#!/usr/bin/env node
/**
 * 访问口令 + 只读模式回归测试（纯 HTTP + WebSocket，无需 adb / 浏览器）。
 *
 * 覆盖：
 *   1. 未登录访问页面 → 303 到 /login；
 *   2. 登录页可访问，接口未登录返回 401；
 *   3. 错误口令 → 登录页带 e=1，不下发 Cookie；
 *   4. 正确口令 → 303 回首页并下发 HttpOnly Cookie；
 *   5. 带 Cookie 可访问页面与 /api/system，且只读权限正确；
 *   6. 只读模式下控制接口返回 403；
 *   7. 终端 WebSocket：无 Cookie 401，只读模式 403；
 *   8. 退出登录后旧 Cookie 失效。
 *
 * 用法：node tests/auth.e2e.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18500 + (process.pid % 300);
const ORIGIN = 'http://127.0.0.1:' + PORT;
const BASE = '';  // 默认根路径
const PASSWORD = 'e2e-pass-9271';

const children = [];
const results = [];

function log(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? ' — ' + detail : ''));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function start() {
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server.mjs'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      SCRCPY_HOST: '127.0.0.1',
      SCRCPY_PORT: String(PORT),
      SCRCPY_TLS: '0',
      SCRCPY_LOG: '0',
      SCRCPY_PASSWORD: PASSWORD,
      SCRCPY_READONLY: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => { if (process.env.E2E_VERBOSE) process.stderr.write(chunk); });
  children.push(child);
  return child;
}

async function waitForServer(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(ORIGIN + '/healthz');
      if (res.ok) return;
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  throw new Error('服务未能启动');
}

function wsStatus(url, cookie) {
  return new Promise((resolve, reject) => {
    const headers = cookie ? { Cookie: cookie } : {};
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error('WebSocket 超时'));
    }, 5000);
    ws.on('unexpected-response', (req, res) => {
      clearTimeout(timer);
      resolve(res.statusCode);
      try { ws.terminate(); } catch { /* ignore */ }
    });
    ws.on('open', () => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve(101);
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function main() {
  const child = start();
  let cookie = '';
  try {
    await waitForServer();

    console.log('\n[1/6] 未登录访问');
    let res = await fetch(ORIGIN + BASE + '/', { redirect: 'manual' });
    log('页面重定向到登录页', res.status === 303 && res.headers.get('location') === BASE + '/login',
      'HTTP ' + res.status + ' → ' + res.headers.get('location'));

    res = await fetch(ORIGIN + BASE + '/login');
    const loginHtml = await res.text();
    log('登录页可访问', res.status === 200 && loginHtml.includes('访问口令') && loginHtml.includes('name="password"'),
      'HTTP ' + res.status);

    res = await fetch(ORIGIN + BASE + '/api/system', { redirect: 'manual' });
    const systemBody = await res.json().catch(() => ({}));
    log('接口未登录返回 401', res.status === 401 && systemBody.ok === false,
      'HTTP ' + res.status + ' ' + JSON.stringify(systemBody));

    res = await fetch(ORIGIN + BASE + '/api/screen/devices', { redirect: 'manual' });
    log('设备接口未登录返回 401', res.status === 401, 'HTTP ' + res.status);

    console.log('\n[2/6] 口令校验');
    res = await fetch(ORIGIN + BASE + '/api/auth/login', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong-password' }),
    });
    log('错误口令回到登录页', res.status === 303 && res.headers.get('location').includes('e=1'),
      res.headers.get('location') || '');
    log('错误口令不下发 Cookie', !res.headers.get('set-cookie'));

    res = await fetch(ORIGIN + BASE + '/api/auth/login', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const setCookie = res.headers.get('set-cookie') || '';
    cookie = setCookie.split(';')[0];
    log('正确口令登录成功', res.status === 303 && res.headers.get('location') === BASE + '/',
      'HTTP ' + res.status + ' → ' + res.headers.get('location'));
    log('Cookie 带 HttpOnly / SameSite', /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie),
      setCookie.replace(/scrcpy_session=[^;]+/, 'scrcpy_session=<token>'));

    console.log('\n[3/6] 登录后访问');
    res = await fetch(ORIGIN + BASE + '/', { headers: { Cookie: cookie } });
    const page = await res.text();
    log('带 Cookie 打开投屏页', res.status === 200 && page.includes('<title>易镜 EasyScrcpy</title>'),
      'HTTP ' + res.status);

    res = await fetch(ORIGIN + BASE + '/api/system', { headers: { Cookie: cookie } });
    const sys = await res.json();
    log('只读状态与权限正确',
      sys.ok === true && sys.readonly === true && sys.authEnabled === true &&
      Array.isArray(sys.permissions) && sys.permissions.join(',') === 'screen.view',
      JSON.stringify(sys));

    console.log('\n[4/6] 只读模式拦截');
    res = await fetch(ORIGIN + BASE + '/api/screen/input', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ serial: 'FAKE123', action: 'tap', x: 1, y: 1 }),
    });
    const inputBody = await res.json().catch(() => ({}));
    log('控制接口返回 403', res.status === 403 && /只读/.test(inputBody.error || ''),
      'HTTP ' + res.status + ' ' + JSON.stringify(inputBody));

    console.log('\n[5/6] 终端 WebSocket');
    const shellUrl = 'ws://127.0.0.1:' + PORT + BASE + '/api/screen/shell?serial=FAKE123';
    log('无 Cookie 被拒绝（401）', (await wsStatus(shellUrl)) === 401);
    log('只读模式被拒绝（403）', (await wsStatus(shellUrl, cookie)) === 403);

    console.log('\n[6/6] 退出登录');
    res = await fetch(ORIGIN + BASE + '/api/auth/logout', {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie },
    });
    log('退出后 Cookie 被清除', res.status === 303 && /Max-Age=0/i.test(res.headers.get('set-cookie') || ''),
      'HTTP ' + res.status);
    res = await fetch(ORIGIN + BASE + '/', { redirect: 'manual', headers: { Cookie: cookie } });
    log('旧 Cookie 已失效', res.status === 303 && res.headers.get('location') === BASE + '/login',
      'HTTP ' + res.status);
  } finally {
    for (const child2 of children) {
      try { child2.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await sleep(100);
  }

  const failed = results.filter((item) => !item.ok);
  console.log('\n  通过 ' + (results.length - failed.length) + '/' + results.length + ' 项');
  if (failed.length) {
    console.error('  失败：' + failed.map((item) => item.name).join('、'));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  for (const child2 of children) {
    try { child2.kill('SIGTERM'); } catch { /* ignore */ }
  }
  process.exit(1);
});
