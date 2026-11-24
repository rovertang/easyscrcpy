#!/usr/bin/env node
/**
 * 设备终端（adb shell）端到端测试 —— 不依赖浏览器。
 *
 * 自己起一个仅挂载 shell WebSocket 的临时 HTTP 服务，用本机 adb 上真实
 * 连接的设备验证：
 *   - 非法 serial 被拒绝；
 *   - PTY 建立、命令输出、UTF-8 分片、退出码；
 *   - 第二个观众重连时回放历史输出、复用同一个会话；
 *   - resize 后 stty 生效；
 *   - exit 事件与 restart。
 *
 * 没有设备时自动跳过真机部分（只做非法 serial / 关闭开关的检查）。
 *
 * 用法：
 *   node tests/shell-ws.e2e.mjs
 *   SHELL_E2E_SERIAL=RF8NA1RMCXF node tests/shell-ws.e2e.mjs
 */

import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { attachShellSocket, shutdownShell } from '../src/shell.mjs';

const OUT = process.env.SHELL_E2E_OUT || '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failed = 0;

function log(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed += 1;
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? ' — ' + detail : ''));
}

async function check(name, fn) {
  try {
    const detail = await fn();
    log(name, true, detail);
    return true;
  } catch (error) {
    log(name, false, error && error.message ? error.message : String(error));
    return false;
  }
}

function adbDevices() {
  try {
    const text = execFileSync(process.env.ADB_BIN || 'adb', ['devices'], { encoding: 'utf8', timeout: 8000 });
    return text.split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && parts[0] && !parts[0].startsWith('List') && parts[1] === 'device')
      .map((parts) => parts[0]);
  } catch {
    return [];
  }
}

function openClient(port, query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/screen/shell?' + query);
    ws.binaryType = 'arraybuffer';
    const state = {
      ws,
      text: [],
      output: '',
      closed: false,
      closeCode: 0,
      waiters: [],
    };
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        state.output += Buffer.from(data).toString('utf8');
      } else {
        let message;
        try { message = JSON.parse(data.toString('utf8')); } catch { return; }
        state.text.push(message);
      }
      for (const waiter of [...state.waiters]) {
        if (waiter.test(state)) {
          state.waiters.splice(state.waiters.indexOf(waiter), 1);
          waiter.resolve(state);
        }
      }
    });
    ws.on('close', (code) => {
      state.closed = true;
      state.closeCode = code;
      for (const waiter of [...state.waiters]) {
        if (waiter.test(state)) {
          state.waiters.splice(state.waiters.indexOf(waiter), 1);
          waiter.resolve(state);
        }
      }
    });
    ws.on('error', (error) => {
      for (const waiter of [...state.waiters]) waiter.reject(error);
      state.waiters.length = 0;
      if (!state.closed) reject(error);
    });
    ws.on('open', () => resolve(state));
  });
}

function waitFor(state, test, timeout = 8000, label = '') {
  return new Promise((resolve, reject) => {
    if (test(state)) { resolve(state); return; }
    const waiter = { test, resolve, reject };
    const timer = setTimeout(() => {
      state.waiters.splice(state.waiters.indexOf(waiter), 1);
      reject(new Error('等待超时' + (label ? '：' + label : '') +
        '｜output=' + JSON.stringify(state.output.slice(-300))));
    }, timeout);
    waiter.resolve = (value) => { clearTimeout(timer); resolve(value); };
    state.waiters.push(waiter);
  });
}

function writeText(state, text) {
  state.ws.send(Buffer.from(text, 'utf8'));
}

async function main() {
  const serial = process.env.SHELL_E2E_SERIAL || adbDevices()[0] || '';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('shell test');
  });
  attachShellSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log('  · shell test server on 127.0.0.1:' + port + ' serial=' + (serial || '(none)'));

  await check('非法 serial 被拒绝', async () => {
    const state = await openClient(port, 'serial=' + encodeURIComponent('-s ../x'));
    const done = await waitFor(state, (s) => s.text.some((m) => m.type === 'error') || s.closed, 4000, 'error');
    if (!done.text.some((m) => m.type === 'error')) throw new Error('没有收到 error 消息');
    return '已关闭/报错';
  });

  if (!serial) {
    console.log('  ⚠ 跳过真机用例：本机 adb 没有在线设备');
  } else {
    const q = 'serial=' + encodeURIComponent(serial) + '&cols=100&rows=30';
    const a = await openClient(port, q);
    const meta = await waitFor(a, (s) => s.text.find((m) => m.type === 'meta'), 5000, 'meta');
    log('PTY 会话建立', true, 'pid=' + meta.text.find((m) => m.type === 'meta').pid);

    writeText(a, 'echo __SHELL_A__\r');
    await waitFor(a, (s) => s.output.includes('__SHELL_A__'), 8000, 'echo');
    log('命令输出', true, 'echo 生效');

    writeText(a, 'echo 中文-✓\r');
    await waitFor(a, (s) => s.output.includes('中文-✓'), 8000, 'UTF-8');
    log('UTF-8 输出', true, '中文/符号正确');

    const b = await openClient(port, q);
    const bMeta = await waitFor(b, (s) => s.text.find((m) => m.type === 'meta'), 5000, 'meta2');
    const pidA = meta.text.find((m) => m.type === 'meta').pid;
    const pidB = bMeta.text.find((m) => m.type === 'meta').pid;
    if (pidA !== pidB) throw new Error('会话没有复用：' + pidA + ' != ' + pidB);
    await waitFor(b, (s) => s.output.includes('__SHELL_A__'), 5000, 'backlog');
    log('会话复用与历史回放', true, '同一 pid，历史输出已回放');

    a.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await sleep(2600);
    writeText(a, 'stty size\r');
    await waitFor(a, (s) => /40\s+120/.test(s.output), 8000, 'stty size');
    log('resize 生效', true, '40 120');

    writeText(a, 'exit\r');
    const exitState = await waitFor(a, (s) => s.text.some((m) => m.type === 'exit'), 8000, 'exit');
    log('会话退出事件', true, 'code=' + exitState.text.find((m) => m.type === 'exit').code);

    a.ws.send(JSON.stringify({ type: 'restart' }));
    await waitFor(a, (s) => s.text.filter((m) => m.type === 'state' && m.phase === 'live').length >= 2, 8000, 'restart');
    writeText(a, 'echo __RESTART_OK__\r');
    await waitFor(a, (s) => s.output.includes('__RESTART_OK__'), 8000, 'restart echo');
    log('restart 重开会话', true, '新 shell 可用');

    a.ws.close();
    b.ws.close();
    await sleep(200);
  }

  shutdownShell();
  await new Promise((resolve) => server.close(resolve));

  const total = results.length;
  const passed = total - failed;
  console.log('\n  ' + passed + '/' + total + ' 项通过' + (OUT ? '，输出：' + OUT : ''));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error('测试异常：', error);
  process.exitCode = 1;
}).finally(() => {
  try { shutdownShell(); } catch { /* ignore */ }
});
