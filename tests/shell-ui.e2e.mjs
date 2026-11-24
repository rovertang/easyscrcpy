#!/usr/bin/env node
/**
 * 设备终端（adb shell）浏览器端 E2E。
 *
 * 前提：目标投屏服务已运行，且本机有已授权的 adb 设备。
 * 验证：
 *   - 每台设备分组自动注入「终端」按钮；
 *   - 打开后右侧出现 xterm、出现设备提示符；
 *   - 设备卡片宽度保持不变、容器右扩、终端高度不超过视口；
 *   - 键盘输入经设备 shell 返回；
 *   - 关闭后布局回位；
 *   - 已有一台终端时切到另一台设备会弹确认，确认后只保留一个终端。
 *
 * 与 screen-ws.e2e.mjs 一样用 Chromium CDP，不引入额外依赖。
 *
 * 用法：
 *   node tests/shell-ui.e2e.mjs
 *   SCREEN_ORIGIN=https://127.0.0.1:8090 node tests/shell-ui.e2e.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const ORIGIN = (process.env.SCREEN_ORIGIN || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const PAGE_URL = ORIGIN + '/';
const OUT = process.env.SHELL_UI_E2E_OUT || '/tmp/shell-ui-e2e';
const PORT = 9820 + (process.pid % 100);
const PROFILE = path.join(os.tmpdir(), 'shell-ui-e2e-profile-' + process.pid);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failed = 0;

function log(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed += 1;
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? ' — ' + detail : ''));
}

function findChrome() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    path.join(home, '.cache/ms-playwright/chromium-1255/chrome-linux/chrome'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((item) => fs.existsSync(item)) || '';
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('  ⚠ 跳过：找不到 Chrome/Chromium');
    return 0;
  }

  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--ignore-certificate-errors',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    '--window-size=1920,1200',
    PAGE_URL,
  ], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(300);
    try {
      const list = await fetch('http://127.0.0.1:' + PORT + '/json/list').then((res) => res.json());
      page = list.find((item) => item.type === 'page' && item.url.includes('/scrcpy/'));
      if (page) break;
    } catch { /* chrome not ready */ }
  }
  if (!page) throw new Error('Chrome 没有打开目标页面');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(JSON.stringify(message.params.exceptionDetails).slice(0, 300));
    } else if (message.method === 'Log.entryAdded') {
      const entry = message.params.entry;
      if (entry.level === 'error') errors.push(entry.text);
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const send = (method, params) => new Promise((resolve) => {
    const callId = ++id;
    pending.set(callId, resolve);
    ws.send(JSON.stringify({ id: callId, method, params: params || {} }));
  });
  const evaluate = async (expression) => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (response.result && response.result.exceptionDetails) {
      throw new Error(JSON.stringify(response.result.exceptionDetails).slice(0, 300));
    }
    return response.result && response.result.result && response.result.result.value;
  };
  const waitFor = async (expression, timeout = 15000, label = '') => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (await evaluate(expression)) return true;
      } catch { /* retry */ }
      await sleep(250);
    }
    throw new Error('等待超时' + (label ? '：' + label : '') + '｜' + expression);
  };

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  try {
    await waitFor('document.querySelectorAll(".device-group").length > 0', 20000, '设备分组');
    await waitFor('document.querySelectorAll(".device-shell-btn").length > 0', 5000, '终端按钮');
    log('设备分组注入终端按钮', true,
      await evaluate('document.querySelectorAll(".device-group").length + " 台设备"'));

    const first = await evaluate(`JSON.stringify((() => {
      const group = document.querySelector('.device-group');
      return { serial: group.getAttribute('data-serial'), card: group.querySelector('.screen-card').getBoundingClientRect().width };
    })())`);
    const firstInfo = JSON.parse(first);

    await evaluate(`document.querySelector('.device-group .device-shell-btn').click(); true`);
    await waitFor('!!document.querySelector(".device-console")', 5000, '终端面板');
    await waitFor('document.body.classList.contains("shell-dock") || document.body.classList.contains("shell-overlay")', 5000, '布局模式');
    await waitFor(`(() => {
      const term = __shellDebug.active && __shellDebug.active.term;
      if (!term) return false;
      const buffer = term.buffer.active;
      for (let i = 0; i < buffer.length; i += 1) {
        if (buffer.getLine(i).translateToString(true).trim()) return true;
      }
      return false;
    })()`, 20000, '设备提示符');
    await sleep(500);

    const layout = JSON.parse(await evaluate(`JSON.stringify((() => {
      const cards = document.querySelector('.device-cards').getBoundingClientRect();
      const consoleEl = document.querySelector('.device-console').getBoundingClientRect();
      const top = document.querySelector('.topbar').getBoundingClientRect().height + 14;
      return {
        card: document.querySelector('.screen-card').getBoundingClientRect().width,
        cardsH: cards.height,
        consoleH: consoleEl.height,
        expectedH: Math.min(cards.height, window.innerHeight - top - 18),
        mode: document.body.classList.contains('shell-dock') ? 'dock' : 'overlay',
      };
    })())`));
    log('终端出现设备提示符', true,
      JSON.stringify(await evaluate(`(() => {
        const buffer = __shellDebug.active.term.buffer.active;
        for (let i = buffer.length - 1; i >= 0; i -= 1) {
          const text = buffer.getLine(i).translateToString(true);
          if (text.trim()) return text;
        }
        return '';
      })()`)));
    log('设备卡片宽度保持不变', Math.abs(layout.card - firstInfo.card) < 1.5,
      firstInfo.card.toFixed(1) + ' -> ' + layout.card.toFixed(1) + '（' + layout.mode + '）');
    log('终端高度适配设备区/视口', Math.abs(layout.consoleH - layout.expectedH) < 2,
      layout.consoleH.toFixed(1) + ' vs ' + layout.expectedH.toFixed(1));

    await evaluate('__shellDebug.active.term.focus(); true');
    await send('Input.insertText', { text: 'echo __SHELL_UI_OK__' });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await waitFor(`(() => {
      const buffer = __shellDebug.active.term.buffer.active;
      for (let i = 0; i < buffer.length; i += 1) {
        if (buffer.getLine(i).translateToString(true).includes('__SHELL_UI_OK__')) return true;
      }
      return false;
    })()`, 10000, '输入回显');
    log('键盘输入经设备 shell 返回', true, 'echo __SHELL_UI_OK__');

    fs.mkdirSync(OUT, { recursive: true });
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'terminal.png'), Buffer.from(shot.result.data, 'base64'));

    await evaluate(`document.querySelector('[data-shell-act="close"]').click(); true`);
    await waitFor('!document.querySelector(".device-console")', 5000, '关闭终端');
    const closed = JSON.parse(await evaluate(`JSON.stringify({
      card: document.querySelector('.screen-card').getBoundingClientRect().width,
      shellClass: /shell-(dock|overlay)/.test(document.body.className),
    })`));
    log('关闭后布局回位', Math.abs(closed.card - firstInfo.card) < 1.5 && !closed.shellClass,
      closed.card.toFixed(1));

    // 切换设备：只保留一个终端
    const groups = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.device-group')].map((group) => group.getAttribute('data-serial')))`));
    if (groups.length >= 2) {
      await evaluate(`document.querySelectorAll('.device-group')[0].querySelector('.device-shell-btn').click(); true`);
      await waitFor('!!document.querySelector(".device-console")', 5000, '第一台终端');
      await sleep(500);
      // 连点两次：必须只弹一个确认框，且确认框有全屏遮罩、居中。
      await evaluate(`(() => {
        const button = document.querySelectorAll('.device-group')[1].querySelector('.device-shell-btn');
        button.click();
        button.click();
        return true;
      })()`);
      await waitFor('!!document.querySelector(".overlay [data-ok]")', 5000, '切换确认框');
      await sleep(300);
      const dialog = JSON.parse(await evaluate(`JSON.stringify((() => {
        const overlays = [...document.querySelectorAll('.overlay')];
        const overlay = overlays[0];
        const style = getComputedStyle(overlay);
        const rect = overlay.getBoundingClientRect();
        const modal = document.querySelector('.overlay .modal').getBoundingClientRect();
        return {
          count: overlays.length,
          position: style.position,
          background: style.backgroundColor,
          covers: Math.abs(rect.width - innerWidth) < 1 && Math.abs(rect.height - innerHeight) < 1,
          centered: Math.abs(modal.x + modal.width / 2 - innerWidth / 2) < 2 &&
            Math.abs(modal.y + modal.height / 2 - innerHeight / 2) < 2,
          inside: modal.x >= 0 && modal.y >= 0 &&
            modal.x + modal.width <= innerWidth && modal.y + modal.height <= innerHeight,
        };
      })())`));
      log('确认框带全屏遮罩且居中', dialog.count === 1 && dialog.position === 'fixed' &&
        dialog.covers && dialog.centered && dialog.inside && /rgba?\(/.test(dialog.background),
        JSON.stringify(dialog));
      // 取消一次，确认防重复保护能复位；再次打开后走“确定”。
      await evaluate(`document.querySelector('.overlay [data-close]').click(); true`);
      await waitFor('!document.querySelector(".overlay")', 3000, '取消确认框');
      log('取消后弹窗关闭', true);
      await evaluate(`document.querySelectorAll('.device-group')[1].querySelector('.device-shell-btn').click(); true`);
      await waitFor('!!document.querySelector(".overlay [data-ok]")', 3000, '重新打开确认框');
      log('取消后可再次弹出', true);
      await evaluate(`document.querySelector('.overlay [data-ok]').click(); true`);
      await waitFor('document.querySelectorAll(".device-console").length === 1 && __shellDebug.active && __shellDebug.active.serial === ' + JSON.stringify(groups[1]), 8000, '切换完成');
      log('确认后只保留新设备终端', true, groups[1]);
      await evaluate(`document.querySelector('[data-shell-act="close"]').click(); true`);
    } else {
      console.log('  ⚠ 只有一台设备，跳过切换用例');
    }

    log('页面无未捕获异常', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    try { ws.close(); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }

  console.log('\n  ' + (results.length - failed) + '/' + results.length + ' 项通过，截图：' + OUT);
  return failed ? 1 : 0;
}

main().then((code) => {
  process.exitCode = code || 0;
}).catch((error) => {
  console.error('测试异常：' + (error.message || error));
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});
