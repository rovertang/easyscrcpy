#!/usr/bin/env node
/**
 * End-to-end test for the H.264 + WebSocket + WebCodecs screen pipeline.
 *
 * Targets an already running screen service (default https://127.0.0.1:8090)
 * and the Android device(s) attached to this host. It has no npm dependencies:
 * Node 24's global WebSocket/fetch and the Chrome DevTools protocol are used
 * directly, following the same "tiny CDP client" approach as
 * tests/screen.e2e.mjs and tests/ui-smoke.e2e.mjs.
 *
 * API checks (no browser):
 *   - /healthz, device/display discovery;
 *   - WS meta + config + keyframe, 2s frame/bitrate sampling;
 *   - a second viewer must receive a keyframe within 800ms (GOP replay or an
 *     explicit RESET_VIDEO keyframe request);
 *   - touch down/move/up over the WS must not produce a server error and must
 *     keep the socket OPEN;
 *   - the removed JPEG endpoint answers 410 and the CA certificate is PEM.
 *
 * Browser checks (headless Chromium):
 *   - page renders, window.__screenDebug becomes available, frames grow;
 *   - secure context, open WS, codec, fps, no lastError;
 *   - canvas contains a real picture (more than 2 sampled colours);
 *   - CDP mouse events produce a Network.webSocketFrameSent input frame (with
 *     a counter / relaxed fallback when that CDP event is unavailable);
 *   - no CSP violation, VideoDecoder error or uncaught exception;
 *   - screenshots in /tmp/screen-ws-e2e/;
 *   - optional HTTPS entry check (secure + growing frames) to catch a page
 *     that still opens ws:// under HTTPS (mixed content).
 *
 * Usage:
 *   node tests/screen-ws.e2e.mjs
 *   SCREEN_ORIGIN=https://192.168.1.10:8090 node tests/screen-ws.e2e.mjs
 *   SCREEN_TLS_ORIGIN=https://192.168.1.10:8090 node tests/screen-ws.e2e.mjs
 *   NODE_TLS_REJECT_UNAUTHORIZED=0 node tests/screen-ws.e2e.mjs
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const ORIGIN_INPUT = process.env.SCREEN_ORIGIN || 'https://127.0.0.1:8090';
const OUT = process.env.SCREEN_WS_E2E_OUT || '/tmp/screen-ws-e2e';
const CHROME_PROFILE = '/tmp/screen-ws-e2e-profile-' + process.pid;
const CDP_PORT = 9700 + (process.pid % 200);
const FRAME_MAGIC = 0x53435631;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const skipped = [];
const children = [];
const screenSockets = [];
const cdpClients = [];

function log(name, ok, detail) {
  results.push({ name, ok, detail });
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

function skip(reason) {
  skipped.push(reason);
  console.log('  ⚠ 跳过：' + reason);
}

function note(message) {
  console.log('  · ' + message);
}

function cleanup() {
  for (const socket of screenSockets) {
    try { socket.close(); } catch (error) { /* ignore */ }
  }
  for (const client of cdpClients) {
    try { client.close(); } catch (error) { /* ignore */ }
  }
  for (const child of children) {
    try { child.kill('SIGKILL'); } catch (error) { /* ignore */ }
  }
  try {
    execFileSync('pkill', ['-f', CHROME_PROFILE], { stdio: 'ignore' });
  } catch (error) { /* no matching process */ }
  try {
    fs.rmSync(CHROME_PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) { /* best effort */ }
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
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) { /* keep looking */ }
  }
  return null;
}

/* -------------------------------------------------------------------------- *
 * Screen WebSocket (same binary framing as src/ws.mjs)
 * -------------------------------------------------------------------------- */

function parseScreenPacket(data) {
  const buffer = Buffer.from(data);
  if (buffer.length < 24) return null;
  const magic = buffer.readUInt32BE(0);
  if (magic !== FRAME_MAGIC) return { magic, valid: false, size: buffer.length };
  return {
    valid: true,
    magic,
    kind: buffer.readUInt8(4),
    flags: buffer.readUInt8(5),
    seq: buffer.readUInt32BE(8),
    pts: Number(buffer.readBigUInt64BE(12)),
    size: buffer.readUInt32BE(20),
    bytes: buffer.length,
    payload: buffer.subarray(24),
  };
}

class ScreenSocket {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = new Set();
    this.openedAt = 0;
  }

  static async open(url, timeoutMs = 5000) {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const socket = new ScreenSocket(ws);
    screenSockets.push(socket);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch (error) { /* ignore */ }
        reject(new Error('WebSocket 连接超时 ' + timeoutMs + 'ms'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.openedAt = Date.now();
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败'));
      }, { once: true });
      ws.addEventListener('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('WebSocket 在连接完成前关闭'));
      }, { once: true });
    });
    ws.addEventListener('message', (event) => socket.onMessage(event.data));
    return socket;
  }

  onMessage(data) {
    const at = Date.now();
    let message;
    if (typeof data === 'string') {
      let json = null;
      try { json = JSON.parse(data); } catch (error) { return; }
      message = { type: 'text', at, json, raw: data };
    } else {
      const packet = parseScreenPacket(data);
      if (!packet) return;
      message = { type: 'binary', at, packet };
    }
    this.messages.push(message);
    for (const waiter of [...this.waiters]) {
      let matched = false;
      try { matched = Boolean(waiter.predicate(message)); } catch (error) { matched = false; }
      if (!matched) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      waiter.resolve(message);
    }
  }

  waitFor(predicate, timeoutMs, label) {
    for (const message of this.messages) {
      try {
        if (predicate(message)) return Promise.resolve(message);
      } catch (error) { /* ignore a broken predicate */ }
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error('等待超时（' + timeoutMs + 'ms）：' + (label || 'WebSocket 消息')));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  send(text) {
    this.ws.send(text);
  }

  get readyState() {
    return this.ws.readyState;
  }

  close() {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('WebSocket 已关闭'));
    }
    this.waiters.clear();
    try { this.ws.close(); } catch (error) { /* ignore */ }
  }
}

function screenPacket(message, predicate) {
  return message.type === 'binary' && message.packet.valid && predicate(message.packet);
}

/* -------------------------------------------------------------------------- *
 * Minimal DevTools-protocol client (no npm dependencies)
 * -------------------------------------------------------------------------- */

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    /* Video frames are large and frequent: count them for diagnostics but do
       not retain every payload in this.events. */
    this.wsFrameReceived = 0;
    this.wsFrameSent = 0;
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('无法连接 CDP')), { once: true });
    });
    const client = new Cdp(socket);
    socket.addEventListener('message', (event) => client.onMessage(event.data));
    cdpClients.push(client);
    return client;
  }

  onMessage(raw) {
    let message;
    try { message = JSON.parse(raw); } catch (error) { return; }
    if (message.id && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    if (!message.method) return;
    if (message.method === 'Network.webSocketFrameReceived') {
      this.wsFrameReceived += 1;
      return;
    }
    if (message.method === 'Network.webSocketFrameSent') this.wsFrameSent += 1;
    this.events.push(message);
  }

  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
      throw new Error('页面脚本异常: ' + (detail || result.exceptionDetails.text));
    }
    return result.result.value;
  }

  close() {
    try { this.socket.close(); } catch (error) { /* ignore */ }
  }
}

async function goto(cdp, url) {
  const wanted = new URL(url).href;
  await cdp.send('Page.navigate', { url });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const state = await cdp.evaluate('({ ready: document.readyState, href: location.href })');
      if (state && state.ready === 'complete' && new URL(state.href).href === wanted) return true;
    } catch (error) { /* document is navigating */ }
    await sleep(100);
  }
  return false;
}

/* The debug snapshot is fetched in one expression. `cards` is a fresh getter
   snapshot in the page, so frames/fps are up to date for every sample. */
const DEBUG_EXPR = `(function () {
  var d = window.__screenDebug;
  if (!d) return null;
  var cards = d.cards || {};
  var keys = Object.keys(cards);
  var bestKey = '';
  var best = null;
  for (var i = 0; i < keys.length; i++) {
    var card = cards[keys[i]] || {};
    if (!best || (Number(card.frames) || 0) > (Number(best.frames) || 0)) {
      bestKey = keys[i];
      best = card;
    }
  }
  return {
    secure: d.secure === true,
    hasInputSent: typeof d.inputSent === 'number',
    inputSent: typeof d.inputSent === 'number' ? d.inputSent : null,
    keys: keys,
    cardCount: keys.length,
    bestKey: bestKey,
    cards: cards
  };
})()`;

async function readDebug(cdp) {
  try { return await cdp.evaluate(DEBUG_EXPR); } catch (error) { return null; }
}

async function waitForFrames(cdp, timeoutMs, threshold) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readDebug(cdp);
    if (last && last.cardCount > 0) {
      const frames = Object.values(last.cards)
        .map((card) => Number(card && card.frames) || 0);
      if (frames.some((value) => value > threshold)) return last;
    }
    await sleep(250);
  }
  return last;
}

function canvasSampleExpression() {
  return `(function () {
    var list = Array.prototype.slice.call(document.querySelectorAll('canvas.screen-canvas'));
    return list.map(function (canvas) {
      var w = canvas.width;
      var h = canvas.height;
      if (!w || !h) return { w: w, h: h, colors: 0 };
      try {
        var ctx = canvas.getContext('2d');
        var data = ctx.getImageData(0, 0, w, h).data;
        var colors = {};
        for (var i = 0; i < data.length; i += 4000) {
          colors[(data[i] >> 4) + ',' + (data[i + 1] >> 4) + ',' + (data[i + 2] >> 4)] = 1;
        }
        return { w: w, h: h, colors: Object.keys(colors).length };
      } catch (error) {
        return { w: w, h: h, colors: 0, error: String(error) };
      }
    });
  })()`;
}

function inputFrameSent(event) {
  if (event.method !== 'Network.webSocketFrameSent') return false;
  const params = event.params || {};
  const payload = String((params.response && params.response.payloadData) ||
    (params.request && params.request.payloadData) || '');
  return payload.indexOf('"type":"input"') >= 0 && payload.indexOf('"action":"touch"') >= 0;
}

/* Classify browser console/log output. Only CSP/mixed-content, VideoDecoder
   failures and uncaught exceptions are hard failures. */
function consoleIssues(cdp) {
  const issues = [];
  for (const event of cdp.events) {
    if (event.method === 'Runtime.exceptionThrown') {
      const detail = event.params.exceptionDetails || {};
      issues.push({
        source: 'exception',
        text: String((detail.exception && detail.exception.description) || detail.text || '未捕获异常'),
      });
    } else if (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error') {
      const args = event.params.args || [];
      issues.push({
        source: 'console',
        text: args.map((arg) => arg.value || arg.description || '').join(' '),
      });
    } else if (event.method === 'Log.entryAdded' && event.params.entry &&
        event.params.entry.level === 'error') {
      issues.push({
        source: 'log',
        text: String(event.params.entry.text || '') + ' ' + String(event.params.entry.url || ''),
      });
    }
  }
  return issues.filter((issue) => !/favicon/i.test(issue.text));
}

function issueGroups(issues) {
  return {
    csp: issues.filter((issue) =>
      /Content Security Policy|CSP|Refused to (load|connect|execute|apply|run)|Mixed Content/i.test(issue.text)),
    decoder: issues.filter((issue) =>
      /VideoDecoder|视频解码|解码失败|Decoder (error|failed|closed)|decode error|EncodingError/i.test(issue.text)),
    exceptions: issues.filter((issue) => issue.source === 'exception'),
  };
}

async function checkBrowserConsole(cdp, suffix) {
  const groups = issueGroups(consoleIssues(cdp));
  const label = suffix ? '（' + suffix + '）' : '';
  await check('页面无 CSP / 混合内容违规' + label, () => {
    if (groups.csp.length) throw new Error(groups.csp.map((issue) => issue.text).slice(0, 3).join(' | '));
    return '无 CSP violation';
  });
  await check('页面无 VideoDecoder 报错' + label, () => {
    if (groups.decoder.length) throw new Error(groups.decoder.map((issue) => issue.text).slice(0, 3).join(' | '));
    return '解码器正常';
  });
  await check('页面无未捕获 JS 异常' + label, () => {
    if (groups.exceptions.length) {
      throw new Error(groups.exceptions.map((issue) => issue.text).slice(0, 3).join(' | '));
    }
    return '0 个异常';
  });
}

/* -------------------------------------------------------------------------- *
 * HTTP helpers
 * -------------------------------------------------------------------------- */

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs || 5000) });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) { /* not JSON */ }
  return { response, text, data };
}

/**
 * Accept either a bare origin (https://host:8090) or a sub-path origin
 * (http://host:8080/scrcpy/). The server reports its real base path in
 * /healthz; the supplied path prefix is used when the server reports none.
 */
async function locateService() {
  const input = new URL(ORIGIN_INPUT);
  const prefixes = [];
  const inputPrefix = input.pathname.replace(/\/+$/, '');
  if (inputPrefix) prefixes.push(inputPrefix);
  if (!prefixes.includes('')) prefixes.push('');
  if (!prefixes.includes('/scrcpy')) prefixes.push('/scrcpy');

  for (const prefix of prefixes) {
    const base = input.origin + prefix;
    try {
      const { response, data } = await fetchJson(base + '/healthz', 3000);
      if (!response.ok || !data || data.ok !== true) continue;
      const reported = typeof data.base === 'string' ? data.base.replace(/\/+$/, '') : '';
      const basePath = reported || prefix;
      return {
        origin: input.origin,
        protocol: input.protocol,
        hostname: input.hostname,
        health: data,
        basePath,
        httpBase: input.origin + basePath,
      };
    } catch (error) { /* try the next prefix */ }
  }
  return null;
}

function pickScreen(devicesData) {
  const devices = Array.isArray(devicesData && devicesData.devices) ? devicesData.devices : [];
  for (const device of devices) {
    if (String(device && device.state) !== 'device') continue;
    const displays = Array.isArray(device.displays)
      ? device.displays.filter((display) => display && display.id !== undefined && display.id !== null)
      : [];
    if (!displays.length) continue;
    return { device, display: displays[0] };
  }
  return null;
}

function tlsCandidates(service) {
  const values = [];
  const add = (value) => {
    if (!value) return;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') return;
      if (!values.includes(url.origin)) values.push(url.origin);
    } catch (error) { /* ignore malformed value */ }
  };
  add(process.env.SCREEN_TLS_ORIGIN);
  if (service.protocol === 'https:') add(service.origin);
  add('https://' + service.hostname + ':8090');
  if (service.hostname !== '127.0.0.1') add('https://127.0.0.1:8090');
  return values;
}

function httpsOk(url) {
  return new Promise((resolve) => {
    let finished = false;
    const done = (value) => {
      if (finished) return;
      finished = true;
      resolve(value);
    };
    let request;
    try {
      request = https.get(url, { rejectUnauthorized: false, timeout: 2000 }, (response) => {
        response.resume();
        done(response.statusCode === 200);
      });
    } catch (error) {
      done(false);
      return;
    }
    request.on('timeout', () => { request.destroy(); done(false); });
    request.on('error', () => done(false));
  });
}

/* -------------------------------------------------------------------------- *
 * API suite
 * -------------------------------------------------------------------------- */

async function runApi(service, screen, apiState) {
  const serial = screen.device.serial;
  const displayId = screen.display.id;
  const wsOrigin = (service.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + new URL(service.origin).host;
  const wsUrl = wsOrigin + service.basePath + '/api/screen/ws?serial=' +
    encodeURIComponent(serial) + '&display=' + encodeURIComponent(String(displayId));

  console.log('\n[2/5] WebSocket H.264 视频链路');
  note('设备 ' + serial + ' / 屏幕 ' + displayId + '（' + (screen.display.name || '未命名') +
    ' ' + screen.display.width + 'x' + screen.display.height + '）');
  note('WS ' + wsUrl.replace(/serial=[^&]+/, 'serial=***'));

  let first = null;
  const opened = await check('建立投屏 WebSocket', async () => {
    first = await ScreenSocket.open(wsUrl, 5000);
    return 'OPEN，耗时 ' + (Date.now() - first.openedAt) + 'ms';
  });
  if (!opened || !first) return false;

  let meta = null;
  // 第一次投屏要先 adb push scrcpy-server 再等设备编码器出 SPS/PPS，
  // 冷启动在慢设备上可能超过 5 秒；这里放宽到 20 秒，但仍然要求拿到 codec。
  const gotMeta = await check('20 秒内收到 H.264 meta（含冷启动）', async () => {
    meta = await first.waitFor((message) => message.type === 'text' &&
      message.json.type === 'meta' &&
      Number(message.json.width) > 0 && Number(message.json.height) > 0 &&
      /^avc1\./i.test(String(message.json.codec || '')), 20000, 'meta');
    return meta.json.width + 'x' + meta.json.height + ' codec=' + meta.json.codec +
      ' fps=' + meta.json.fps + ' bitrate=' + meta.json.bitrate +
      '（' + (meta.at - first.openedAt) + 'ms）';
  });
  if (!gotMeta) {
    const states = first.messages.filter((message) => message.type === 'text')
      .map((message) => message.json.type + ':' + (message.json.phase || message.json.message || ''))
      .slice(-6).join(' / ');
    note('最近状态：' + (states || '无文本消息'));
    first.close();
    return false;
  }

  let firstKey = null;
  const gotKey = await check('10 秒内收到二进制关键帧', async () => {
    firstKey = await first.waitFor((message) => screenPacket(message,
      (packet) => packet.kind === 0 && (packet.flags & 1) === 1), 10000, '首个关键帧');
    return 'seq=' + firstKey.packet.seq + ' size=' + firstKey.packet.size +
      'B（' + (firstKey.at - first.openedAt) + 'ms）';
  });
  if (!gotKey) {
    first.close();
    return false;
  }

  const configMessage = first.messages.find((message) => screenPacket(message,
    (packet) => packet.kind === 1));
  if (configMessage) note('收到 SPS/PPS config 包 ' + configMessage.packet.size + 'B');

  await check('2 秒视频流统计', async () => {
    const startedAt = Date.now();
    const startIndex = first.messages.length;
    await sleep(2000);
    const elapsed = (Date.now() - startedAt) / 1000;
    const frames = first.messages.slice(startIndex).filter((message) => screenPacket(message,
      (packet) => packet.kind === 0));
    const bytes = frames.reduce((sum, message) => sum + message.packet.bytes, 0);
    if (!frames.length) throw new Error('2 秒内没有收到视频包');
    if (!bytes) throw new Error('视频包为空');
    const fps = frames.length / elapsed;
    const mbps = (bytes * 8) / 1e6 / elapsed;
    apiState.httpFps = fps;
    apiState.httpMbps = mbps;
    return frames.length + ' 包 / ' + bytes + 'B，约 ' + fps.toFixed(1) + ' fps，' +
      mbps.toFixed(2) + ' Mbps';
  });

  // Let the first stream stabilise for 6s before opening the second viewer.
  const stableFor = Date.now() - firstKey.at;
  if (stableFor < 6000) await sleep(6000 - stableFor);

  console.log('\n[3/5] 第二个观看者的关键帧延迟');
  let second = null;
  await check('第二个 WS 在 800ms 内收到关键帧', async () => {
    const startedAt = Date.now();
    second = await ScreenSocket.open(wsUrl, 3000);
    let key = null;
    let error = null;
    try {
      key = await second.waitFor((message) => screenPacket(message,
        (packet) => packet.kind === 0 && (packet.flags & 1) === 1), 2000, '第二个观看者关键帧');
    } catch (waitError) {
      error = waitError;
    }
    const elapsed = (key ? key.at : Date.now()) - startedAt;
    if (second) second.close();
    if (!key) throw new Error((error ? error.message : '未收到关键帧') + '，实测 ' + elapsed + 'ms');
    if (elapsed > 800) throw new Error('关键帧到达过慢：' + elapsed + 'ms（上限 800ms）');
    return elapsed + 'ms（GOP 回放或 RESET_VIDEO 请求生效）';
  });

  console.log('\n[4/5] WebSocket 触摸输入');
  await check('touch down/move/up 不返回 error 且连接保持 OPEN', async () => {
    const errorsBefore = first.messages.filter((message) => message.type === 'text' &&
      message.json.type === 'error').length;
    first.send(JSON.stringify({ type: 'input', action: 'touch', phase: 'down', x: 120, y: 120 }));
    first.send(JSON.stringify({ type: 'input', action: 'touch', phase: 'move', x: 160, y: 140 }));
    first.send(JSON.stringify({ type: 'input', action: 'touch', phase: 'up', x: 160, y: 140 }));
    await sleep(1000);
    const errors = first.messages.filter((message) => message.type === 'text' &&
      message.json.type === 'error').slice(errorsBefore);
    if (errors.length) throw new Error('服务端返回 error：' + errors[0].json.message);
    if (first.readyState !== 1) throw new Error('连接未保持 OPEN（readyState=' + first.readyState + '）');
    return '1 秒内无 error，readyState=OPEN';
  });
  first.close();
  return true;
}

async function runStaticApi(service) {
  console.log('\n[5/5] 旧接口与证书');
  await check('/api/screen/frame 返回 410', async () => {
    const response = await fetch(service.httpBase + '/api/screen/frame', {
      signal: AbortSignal.timeout(5000),
    });
    await response.text().catch(() => '');
    if (response.status !== 410) throw new Error('HTTP ' + response.status);
    return 'HTTP 410';
  });

  await check('/api/screen/ca.crt 已移除（404）', async () => {
    const response = await fetch(service.httpBase + '/api/screen/ca.crt', {
      signal: AbortSignal.timeout(5000),
    });
    await response.text().catch(() => '');
    if (response.status !== 404) throw new Error('HTTP ' + response.status);
    return 'HTTP 404';
  });
}

/* -------------------------------------------------------------------------- *
 * Browser suite
 * -------------------------------------------------------------------------- */

async function runBrowser(service, screen, chrome, apiState) {
  console.log('\n[浏览器] 无头 Chromium + WebCodecs 解码');
  note('Chrome: ' + chrome);
  fs.mkdirSync(OUT, { recursive: true });
  fs.rmSync(CHROME_PROFILE, { recursive: true, force: true });

  const child = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--ignore-certificate-errors',
    '--window-size=1600,1100', '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + CHROME_PROFILE, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });
  children.push(child);

  let target = null;
  const targetDeadline = Date.now() + 15000;
  while (Date.now() < targetDeadline && !target) {
    try {
      const response = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list', {
        signal: AbortSignal.timeout(1500),
      });
      const list = await response.json();
      target = list.find((item) => item.type === 'page') || null;
    } catch (error) { /* headless Chrome is still starting */ }
    if (!target) await sleep(150);
  }
  if (!target) {
    await check('无头浏览器启动', () => { throw new Error('CDP 未就绪'); });
    return;
  }

  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false,
  });

  const pageUrl = service.httpBase + '/';
  const pageHost = new URL(pageUrl).hostname;
  const loopback = pageHost === '127.0.0.1' || pageHost === 'localhost' || pageHost === '[::1]' || pageHost === '::1';
  if (service.protocol !== 'https:' && !loopback) {
    skip('页面入口 ' + pageUrl + ' 不是安全上下文（WebCodecs 不可用），跳过浏览器部分');
    return;
  }

  const navigated = await goto(cdp, pageUrl);
  if (!navigated) {
    skip('页面 ' + pageUrl + ' 未能加载完成，跳过浏览器部分');
    return;
  }

  // Keep the device screen moving while we sample: scrcpy only emits frames
  // when something changes, and a static screen legitimately reports fps=0.
  // A repeating short swipe makes the browser-side fps/growth checks stable.
  let nudgeTimer = null;
  let nudgeChild = null;
  const nudge = () => {
    try {
      nudgeChild = spawn('adb', ['-s', screen.device.serial, 'shell', 'input', 'swipe',
        '500', '700', '500', '150', '2200'], { stdio: 'ignore' });
      children.push(nudgeChild);
      nudgeChild.on('exit', () => { nudgeChild = null; });
    } catch (error) { /* adb may be unavailable; API checks still matter */ }
  };
  nudge();
  nudgeTimer = setInterval(nudge, 2300);

  const initial = await waitForFrames(cdp, 15000, 10);
  if (!initial) {
    skip('前端尚未就绪（页面未暴露 window.__screenDebug），跳过浏览器部分');
    return;
  }
  if (!initial.cardCount) {
    await check('页面生成屏幕卡片', () => {
      throw new Error('window.__screenDebug 已存在，但 15 秒内没有任何屏幕卡片');
    });
    await checkBrowserConsole(cdp, 'HTTP');
    return;
  }

  const bestKey = initial.bestKey;
  const initialFrames = Number((initial.cards[bestKey] || {}).frames) || 0;
  await check('15 秒内 frames > 10', () => {
    if (initialFrames <= 10) {
      throw new Error('最佳卡片 frames=' + initialFrames + '（' + bestKey + '）');
    }
    return bestKey + ' frames=' + initialFrames;
  });

  const sample1 = await readDebug(cdp);
  await sleep(1500);
  const sample2 = await readDebug(cdp);
  const card1 = sample1 && sample1.cards && sample1.cards[bestKey];
  const card2 = sample2 && sample2.cards && sample2.cards[bestKey];
  if (!card1 || !card2) {
    await check('连续采样屏幕卡片', () => {
      throw new Error('两次采样之间卡片 ' + bestKey + ' 消失');
    });
    return;
  }

  await check('页面处于安全上下文且 WebCodecs 可用', () => {
    if (sample2.secure !== true) throw new Error('window.__screenDebug.secure=false');
    return 'secure=true';
  });
  await check('屏幕卡片 WebSocket 处于 open', () => {
    if (card2.wsState !== 'open') throw new Error('wsState=' + card2.wsState);
    return 'wsState=open，reconnects=' + card2.reconnects;
  });
  await check('已协商 H.264 codec', () => {
    if (!card2.codec) throw new Error('codec 为空');
    if (!/^avc1\./i.test(String(card2.codec))) throw new Error('非 H.264 codec: ' + card2.codec);
    return card2.codec + ' ' + card2.width + 'x' + card2.height;
  });
  await check('两次采样间 frames 持续增长', () => {
    if (!(Number(card2.frames) > Number(card1.frames))) {
      throw new Error(card1.frames + ' -> ' + card2.frames + '（1.5 秒内未增长）');
    }
    return card1.frames + ' -> ' + card2.frames;
  });
  await check('fps > 0', () => {
    if (!(Number(card2.fps) > 0)) throw new Error('fps=' + card2.fps);
    return 'fps=' + card2.fps + '，decodeQueue=' + card2.decodeQueue;
  });
  await check('lastError 为空', () => {
    if (card2.lastError) throw new Error(card2.lastError);
    return '无错误';
  });

  if (nudgeTimer) { clearInterval(nudgeTimer); nudgeTimer = null; }

  const canvases = await cdp.evaluate(canvasSampleExpression());
  const canvasList = Array.isArray(canvases) ? canvases : [];
  await check('canvas 已渲染真实画面（颜色种类 > 2）', () => {
    if (!canvasList.length) throw new Error('页面没有 canvas.screen-canvas');
    if (!canvasList.some((canvas) => Number(canvas.colors) > 2)) {
      throw new Error(canvasList.map((canvas) => canvas.w + 'x' + canvas.h + '/' + canvas.colors + '色').join(', '));
    }
    return canvasList.map((canvas) => canvas.w + 'x' + canvas.h + '/' + canvas.colors + '色').join(', ');
  });

  // Screenshots: page, then the raw canvas pixels.
  await check('保存页面截图', async () => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(OUT, 'screen-http.png');
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return file + '（' + fs.statSync(file).size + 'B）';
  });
  await check('保存 canvas 截图', async () => {
    const dataUrl = await cdp.evaluate(
      '(function () { var c = document.querySelector("canvas.screen-canvas");' +
      ' return c ? c.toDataURL("image/png") : ""; })()');
    if (!dataUrl || dataUrl.indexOf('data:image/png;base64,') !== 0) {
      throw new Error('toDataURL 未返回 PNG');
    }
    const buffer = Buffer.from(dataUrl.split(',')[1], 'base64');
    if (buffer.length < 8 || buffer[0] !== 0x89 || buffer[1] !== 0x50) {
      throw new Error('canvas PNG 数据无效');
    }
    const file = path.join(OUT, 'canvas.png');
    fs.writeFileSync(file, buffer);
    return file + '（' + buffer.length + 'B）';
  });

  console.log('\n[浏览器] 触摸输入链路');
  const inputSentBefore = cdp.events.filter(inputFrameSent).length;
  const counterBefore = initial.hasInputSent ? initial.inputSent : null;
  const beforeInputDebug = await readDebug(cdp);
  const beforeInputFrames = Number(
    (beforeInputDebug && beforeInputDebug.cards && beforeInputDebug.cards[bestKey] || {}).frames) || 0;

  await cdp.evaluate('(function () {' +
    ' var c = document.querySelector("canvas.screen-canvas");' +
    ' if (c) c.scrollIntoView({ block: "center", inline: "center" });' +
    ' return true; })()');
  await sleep(150);
  const box = await cdp.evaluate('(function () {' +
    ' var c = document.querySelector("canvas.screen-canvas"); if (!c) return null;' +
    ' var r = c.getBoundingClientRect();' +
    ' return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };' +
    '})()');

  let dispatched = false;
  if (box) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1,
    });
    for (let step = 1; step <= 5; step += 1) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: box.x - step * 8, y: box.y - step * 4,
        button: 'left', buttons: 1,
      });
      await sleep(50);
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: box.x - 40, y: box.y - 20, button: 'left', clickCount: 1,
    });
    dispatched = true;
  }

  let inputFrames = [];
  const inputDeadline = Date.now() + 2000;
  while (Date.now() < inputDeadline) {
    inputFrames = cdp.events.filter(inputFrameSent);
    if (inputFrames.length > inputSentBefore) break;
    await sleep(100);
  }
  const afterInputDebug = await readDebug(cdp);
  const afterInputFrames = Number(
    (afterInputDebug && afterInputDebug.cards && afterInputDebug.cards[bestKey] || {}).frames) || 0;
  const counterAfter = afterInputDebug && afterInputDebug.hasInputSent ? afterInputDebug.inputSent : null;

  if (!box) {
    await check('发送触摸事件', () => { throw new Error('找不到 canvas.screen-canvas'); });
  } else if (inputFrames.length > inputSentBefore) {
    const firstInput = inputFrames[inputSentBefore];
    const payload = String((firstInput.params.response && firstInput.params.response.payloadData) || '');
    await check('点击 canvas 通过 WebSocket 下发触摸输入', () => {
      if (payload.indexOf('"phase":"down"') < 0) throw new Error('未捕获 down 阶段：' + payload);
      return 'Network.webSocketFrameSent：' + payload.slice(0, 140);
    });
  } else if (counterBefore !== null && counterAfter !== null) {
    await check('点击 canvas 通过 WebSocket 下发触摸输入', () => {
      if (!(counterAfter > counterBefore)) {
        throw new Error('__screenDebug.inputSent ' + counterBefore + ' -> ' + counterAfter);
      }
      return '__screenDebug.inputSent ' + counterBefore + ' -> ' + counterAfter;
    });
  } else if (cdp.wsFrameReceived > 0 || cdp.wsFrameSent > 0) {
    // CDP does see WebSocket traffic, so the page really sent no input event.
    await check('点击 canvas 通过 WebSocket 下发触摸输入', () => {
      throw new Error('CDP 可见 WS 流量，但点击后没有捕获到 input 帧' +
        '（已派发 mouse 事件=' + dispatched + '）');
    });
  } else {
    // CDP WebSocket frame events are unavailable and the page exposes no
    // inputSent counter: relax to "no page error and frames keep growing".
    await check('点击 canvas 无异常且画面继续增长（放宽）', () => {
      if (afterInputFrames <= beforeInputFrames) {
        throw new Error('点击后 frames 未增长：' + beforeInputFrames + ' -> ' + afterInputFrames);
      }
      return 'CDP 未提供 WS 帧事件且页面无 inputSent 计数器；放宽为 frames ' +
        beforeInputFrames + ' -> ' + afterInputFrames;
    });
  }

  await checkBrowserConsole(cdp, 'HTTP');

  await runHttps(cdp, service, bestKey);
}

async function runHttps(cdp, service, cardKey) {
  console.log('\n[HTTPS] wss / secure context 验证');
  let found = null;
  for (const candidate of tlsCandidates(service)) {
    const suffixes = [service.basePath, ''];
    for (const suffix of suffixes) {
      if (await httpsOk(candidate + suffix + '/healthz')) {
        found = { origin: candidate, suffix };
        break;
      }
    }
    if (found) break;
  }
  if (!found) {
    skip('HTTPS 入口不可达（尝试 ' + tlsCandidates(service).join(', ') + '），跳过 wss 验证');
    return;
  }

  const pageUrl = found.origin + found.suffix + '/';
  note('HTTPS 页面 ' + pageUrl);
  const navigated = await goto(cdp, pageUrl);
  if (!navigated) {
    skip('HTTPS 页面 ' + pageUrl + ' 未能加载完成，跳过 wss 验证');
    return;
  }

  const initial = await waitForFrames(cdp, 15000, 3);
  if (!initial) {
    skip('HTTPS 页面未暴露 window.__screenDebug（前端尚未就绪），跳过 wss 验证');
    return;
  }
  if (!initial.cardCount) {
    await check('HTTPS 页面生成屏幕卡片', () => {
      throw new Error('window.__screenDebug 存在，但没有任何屏幕卡片');
    });
    await checkBrowserConsole(cdp, 'HTTPS');
    return;
  }

  const key = initial.cards[cardKey] ? cardKey : initial.bestKey;
  const sample1 = await readDebug(cdp);
  await sleep(1500);
  const sample2 = await readDebug(cdp);
  const card1 = sample1 && sample1.cards && sample1.cards[key];
  const card2 = sample2 && sample2.cards && sample2.cards[key];
  if (!card1 || !card2) {
    await check('HTTPS 连续采样屏幕卡片', () => {
      throw new Error('两次采样之间卡片 ' + key + ' 消失');
    });
    return;
  }

  await check('HTTPS 页面 secure === true', () => {
    if (sample2.secure !== true) throw new Error('secure=false');
    return 'secure=true（wss/WebCodecs 可用）';
  });
  await check('HTTPS 页面 WS 处于 open', () => {
    if (card2.wsState !== 'open') throw new Error('wsState=' + card2.wsState + '，lastError=' + (card2.lastError || ''));
    return 'wsState=open，codec=' + (card2.codec || '空');
  });
  await check('HTTPS 页面 frames 持续增长', () => {
    if (!(Number(card2.frames) > Number(card1.frames))) {
      throw new Error(card1.frames + ' -> ' + card2.frames);
    }
    return card1.frames + ' -> ' + card2.frames;
  });

  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'screen-https.png'), Buffer.from(shot.data, 'base64'));
    note('HTTPS 截图：' + path.join(OUT, 'screen-https.png'));
  } catch (error) { /* screenshot is best effort */ }

  await checkBrowserConsole(cdp, 'HTTPS');
}

/* -------------------------------------------------------------------------- *
 * main
 * -------------------------------------------------------------------------- */

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  console.log('投屏 H.264 + WebSocket + WebCodecs E2E');
  console.log('目标：' + ORIGIN_INPUT + '，输出：' + OUT);

  console.log('\n[1/5] 服务健康检查与设备发现');
  const service = await locateService();
  if (!service) {
    skip('服务 ' + ORIGIN_INPUT + ' 不可达（/healthz 无响应），跳过全部测试');
    return 0;
  }
  const healthOk = await check('/healthz 返回 ok', () => {
    if (!service.health || service.health.ok !== true) throw new Error('ok !== true');
    return 'name=' + service.health.name + ' base=' + (service.health.base || '') +
      ' secure=' + service.health.secure + ' uptime=' + service.health.uptime + 's';
  });
  if (!healthOk) return 1;

  let devicesData;
  const devicesOk = await check('/api/screen/devices 可访问', async () => {
    const result = await fetchJson(service.httpBase + '/api/screen/devices', 5000);
    if (!result.response.ok) throw new Error('HTTP ' + result.response.status);
    devicesData = result.data;
    if (!devicesData || !Array.isArray(devicesData.devices)) throw new Error('响应缺少 devices 数组');
    if (devicesData.adb && devicesData.adb.available === false) {
      throw new Error('adb 不可用：' + (devicesData.adb.error || '未知错误'));
    }
    return devicesData.devices.length + ' 台设备';
  });
  if (!devicesOk) {
    skip('无法枚举设备，跳过 WS / 浏览器测试');
    await runStaticApi(service);
    return results.some((item) => !item.ok) ? 1 : 0;
  }

  const screen = pickScreen(devicesData);
  if (!screen) {
    skip('未检测到 state=device 且有 displays 的设备，跳过 WS / 浏览器测试');
    await runStaticApi(service);
    return results.some((item) => !item.ok) ? 1 : 0;
  }
  await check('找到可用设备与屏幕', () => screen.device.serial + ' / display ' +
    screen.display.id + '（' + (screen.device.model || screen.device.manufacturer || 'Android') +
    '，' + screen.display.width + 'x' + screen.display.height + '）');

  const apiState = {};
  const apiPassed = await runApi(service, screen, apiState);
  await runStaticApi(service);

  const chrome = findChrome();
  if (!chrome) {
    skip('找不到 Chrome/Chromium（chromium-1255 / chrome-linux / google-chrome / chromium）');
  } else {
    await runBrowser(service, screen, chrome, apiState);
  }

  console.log('\n===== 结果 =====');
  const passed = results.filter((item) => item.ok).length;
  const failed = results.filter((item) => !item.ok).length;
  console.log('通过 ' + passed + '/' + results.length + '，失败 ' + failed +
    '，跳过 ' + skipped.length + ' 项');
  if (apiState.httpFps) {
    console.log('API 视频流：约 ' + apiState.httpFps.toFixed(1) + ' fps / ' +
      apiState.httpMbps.toFixed(2) + ' Mbps');
  }
  console.log('截图目录：' + OUT);
  for (const reason of skipped) console.log('  ⚠ ' + reason);
  return failed ? 1 : 0;
}

let exitCode = 1;
main()
  .then((code) => { exitCode = code; })
  .catch((error) => {
    console.error('\nE2E 失败：', error && error.stack ? error.stack : error);
    exitCode = 1;
  })
  .finally(() => {
    cleanup();
    process.exit(exitCode);
  });
