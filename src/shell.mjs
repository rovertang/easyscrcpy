import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

/* ------------------------------------------------------------------------- *
 * Device shell（设备终端）—— 只操作 adb shell 内部的设备 shell。
 *
 * 链路：
 *   浏览器 xterm.js ⇄ WebSocket（二进制字节透传） ⇄ 本模块会话
 *     ⇄ child_process.spawn(ADB_BIN, ['-s', serial, 'shell', '-tt', 初始化串])
 *     ⇄ adb ⇄ USB/TCP ⇄ 设备端 PTY（/dev/pts/N 上的 sh）
 *
 * 边界（非常重要）：
 *   - 这里**只**启动 adb，命令最终在设备端执行；本机不经过 sh/bash，
 *     不使用 exec()，不拼接本机命令行。
 *   - serial 必须来自已发现的 adb 设备（由调用方/上层传入并校验），
 *     初始化串里的 cols/rows 是数字，不存在命令注入面。
 *   - 不提供任何“执行电脑命令”的入口。
 *
 * PTY 说明：
 *   - adb 在 stdin 不是 TTY 时不会分配设备 PTY；单个 -t 只会打印提示，
 *     必须用 -tt（两个 -t）强制分配。
 *   - 设备 pty 初始窗口大小是 0x0，且 adb 不传递 SIGWINCH，所以用
 *     `stty cols/rows` 在会话启动时设定；之后调整只能再次 stty（见 resize）。
 *   - 初始化串执行完后 exec sh，终端里不会看到这行命令的回显（实测）。
 * ------------------------------------------------------------------------- */

const WS_OPEN = 1;
const SHELL_PATH = '/api/screen/shell';
const SERIAL_RE = /^[A-Za-z0-9._:\-]{1,128}$/;

function envNum(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const ADB_BIN = process.env.ADB_BIN || 'adb';
const SHELL_ENABLED = process.env.SCRCPY_SHELL !== '0';
const IDLE_MS = envNum('SCRCPY_SHELL_IDLE_MS', 10 * 60 * 1000);
const MAX_SESSIONS = envNum('SCRCPY_SHELL_MAX_SESSIONS', 6);
const MAX_VIEWERS = envNum('SCRCPY_SHELL_MAX_VIEWERS', 4);
const BACKLOG_BYTES = envNum('SCRCPY_SHELL_BACKLOG_KB', 512) * 1024;
const VIEWER_MAX_BUFFERED = envNum('SCRCPY_SHELL_VIEWER_BUFFERED', 4 * 1024 * 1024);
const MAX_RATE_BYTES = envNum('SCRCPY_SHELL_MAX_RATE_KB', 4096) * 1024;
const MAX_INPUT_BYTES = envNum('SCRCPY_SHELL_MAX_INPUT_KB', 256) * 1024;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function initCommand(cols, rows) {
  // 只含数字常量：不会有本机/设备端命令注入。
  return 'stty cols ' + cols + ' rows ' + rows + ' 2>/dev/null; ' +
    'export TERM=xterm-256color; exec sh';
}

/* ------------------------------------------------------------------------- *
 * 会话
 * ------------------------------------------------------------------------- */

class ShellSession {
  constructor(serial, cols, rows) {
    this.serial = serial;
    this.cols = cols;
    this.rows = rows;
    this.proc = null;
    this.viewers = new Set();
    this.backlog = [];
    this.backlogBytes = 0;
    this.truncated = false;
    this.startedAt = 0;
    this.lastActiveAt = Date.now();
    this.lastViewerAt = Date.now();
    this.pauseTimer = null;
    this.exited = false;
    this.stopping = false;
    this.exitCode = null;
    this.rateWindowAt = 0;
    this.rateWindowBytes = 0;
    this.throttleTimer = null;
    this.resizeTimer = null;
    this.pendingResize = null;
  }

  touch() {
    this.lastActiveAt = Date.now();
  }

  statusPayload() {
    return {
      type: 'state',
      phase: 'live',
      pid: this.proc?.pid || 0,
      cols: this.cols,
      rows: this.rows,
    };
  }

  start() {
    if (this.stopping || this.proc) return;
    this.exited = false;
    this.exitCode = null;
    this.startedAt = Date.now();
    this.touch();

    let child;
    try {
      child = spawn(ADB_BIN, ['-s', this.serial, 'shell', '-tt', initCommand(this.cols, this.rows)], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.fail('无法启动 adb：' + (error.message || error));
      return;
    }
    this.proc = child;

    child.stdout.on('data', (chunk) => this.onOutput(chunk));
    child.stderr.on('data', (chunk) => this.onStderr(chunk));
    child.stdin.on('error', () => { /* adb 退出后写入会 EPIPE，忽略 */ });
    child.on('error', (error) => this.fail('adb 启动失败：' + (error.message || error)));
    child.on('exit', (code, signal) => this.onExit(code, signal));

    this.broadcastJson(this.statusPayload());
  }

  restart() {
    if (this.stopping) return;
    this.clearTimers();
    const old = this.proc;
    this.proc = null;
    if (old) {
      try { old.removeAllListeners('exit'); } catch { /* ignore */ }
      try { old.kill('SIGKILL'); } catch { /* ignore */ }
    }
    this.exited = false;
    this.exitCode = null;
    this.broadcastJson({ type: 'state', phase: 'restarting' });
    this.start();
  }

  onOutput(chunk) {
    this.touch();
    if (!chunk.length) return;

    // 输出洪泛保护：超过速率后短暂暂停 adb 的 stdout，让设备端 pty 自然
    // 背压（adb 阻塞 -> 设备 write 阻塞 -> 进程减速）。不丢字节，终端内容
    // 仍然完整，只是变慢。
    const now = Date.now();
    if (now - this.rateWindowAt > 1000) {
      this.rateWindowAt = now;
      this.rateWindowBytes = 0;
    }
    this.rateWindowBytes += chunk.length;
    if (this.rateWindowBytes > MAX_RATE_BYTES && !this.throttleTimer) {
      try { this.proc?.stdout.pause(); } catch { /* ignore */ }
      this.sendNotice('输出速度过高，已暂停约 0.6 秒…');
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null;
        this.rateWindowAt = Date.now();
        this.rateWindowBytes = 0;
        try { this.proc?.stdout.resume(); } catch { /* ignore */ }
      }, 600);
      this.throttleTimer.unref?.();
    }

    this.appendBacklog(chunk);
    this.broadcastBinary(chunk);
  }

  onStderr(chunk) {
    const text = chunk.toString('utf8');
    if (!text.trim()) return;
    this.sendNotice(text.replace(/\r?\n+$/g, ''));
  }

  appendBacklog(chunk) {
    if (!BACKLOG_BYTES) return;
    this.backlog.push(chunk);
    this.backlogBytes += chunk.length;
    while (this.backlogBytes > BACKLOG_BYTES && this.backlog.length > 1) {
      const dropped = this.backlog.shift();
      this.backlogBytes -= dropped.length;
      this.truncated = true;
    }
  }

  backlogBuffer() {
    if (!this.backlog.length) return null;
    let buffer = Buffer.concat(this.backlog, this.backlogBytes);
    if (this.truncated) {
      // 从第一个换行开始回放，避免缓冲开头是半条 ANSI 序列。
      const nl = buffer.indexOf(0x0a);
      buffer = nl >= 0 ? buffer.subarray(nl + 1) : buffer;
      if (!buffer.length) return null;
    }
    return buffer;
  }

  send(ws, payload) {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendJsonTo(ws, payload) {
    return this.send(ws, payload);
  }

  broadcastJson(payload) {
    const text = JSON.stringify(payload);
    for (const ws of [...this.viewers]) {
      if (ws.readyState !== WS_OPEN) { this.viewers.delete(ws); continue; }
      if (!this.send(ws, text)) this.viewers.delete(ws);
    }
  }

  sendNotice(text) {
    if (!this.viewers.size) return;
    this.broadcastJson({ type: 'notice', text: String(text).slice(0, 4000) });
  }

  broadcastBinary(chunk) {
    for (const ws of [...this.viewers]) {
      if (ws.readyState !== WS_OPEN) { this.viewers.delete(ws); continue; }
      if (ws.bufferedAmount > VIEWER_MAX_BUFFERED) {
        // 终端字节不能丢（丢一个字节后面全是乱的），只能让这个观众断开，
        // 重新连接时用会话缓冲回放。
        try { ws.close(1013, 'viewer too slow'); } catch { /* ignore */ }
        this.viewers.delete(ws);
        continue;
      }
      try { ws.send(chunk, { binary: true }); } catch { this.viewers.delete(ws); }
    }
  }

  addViewer(ws) {
    this.viewers.add(ws);
    this.lastViewerAt = Date.now();
    clearTimeout(this.pauseTimer);
    this.pauseTimer = null;
    // 有观众时恢复设备输出；之前没有观众时暂停了 adb 的 stdout 以节省资源。
    try { this.proc?.stdout.resume(); } catch { /* ignore */ }
    this.touch();
    this.sendJsonTo(ws, {
      type: 'meta',
      serial: this.serial,
      cols: this.cols,
      rows: this.rows,
      pid: this.proc?.pid || 0,
      startedAt: this.startedAt,
      backlogBytes: this.backlogBytes,
    });
    const backlog = this.backlogBuffer();
    if (backlog && ws.readyState === WS_OPEN) {
      try { ws.send(backlog, { binary: true }); } catch { /* ignore */ }
    }
    if (this.exited) {
      this.sendJsonTo(ws, { type: 'state', phase: 'exited', message: '终端会话已退出' });
      this.sendJsonTo(ws, { type: 'exit', code: this.exitCode });
    } else {
      this.sendJsonTo(ws, this.statusPayload());
    }
  }

  removeViewer(ws) {
    this.viewers.delete(ws);
    this.lastViewerAt = Date.now();
    this.touch();
    if (!this.viewers.size) {
      // 没人看的时候暂停 adb 的输出：logcat / top 之类的进程会因为管道
      // 满而自然阻塞，不再空转烧 CPU；重新打开终端时再 resume。
      clearTimeout(this.pauseTimer);
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = null;
        if (this.viewers.size) return;
        try { this.proc?.stdout.pause(); } catch { /* ignore */ }
      }, 2000);
      this.pauseTimer.unref?.();
    }
  }

  write(data) {
    if (!this.proc || this.exited) return false;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buffer.length > MAX_INPUT_BYTES) {
      this.sendNotice('单次输入超过 ' + Math.round(MAX_INPUT_BYTES / 1024) + ' KB，已拒绝');
      return false;
    }
    this.touch();
    try {
      this.proc.stdin.write(buffer);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 调整设备端 pty 的窗口大小。adb 没有 resize 协议，只能在设备 shell 里执行
   * stty；为了尽量不打断用户正在输入的命令，延迟到“空闲”后再发。
   * 全屏程序（top/vi）运行期间 stty 会被前台程序吃掉，属于已知限制。
   */
  resize(cols, rows, force) {
    const nextCols = clampInt(cols, 40, 240, this.cols);
    const nextRows = clampInt(rows, 10, 100, this.rows);
    if (nextCols === this.cols && nextRows === this.rows) {
      // 尺寸没变也要回一个 state，前端“适配”按钮的忙碌状态才能恢复。
      this.broadcastJson(this.statusPayload());
      return;
    }
    this.cols = nextCols;
    this.rows = nextRows;
    this.pendingResize = { cols: nextCols, rows: nextRows };
    clearTimeout(this.resizeTimer);
    if (force) {
      // 用户点“适配”明确要求同步：立即执行，不等空闲（logcat 持续输出时
      // 永远等不到空闲）。
      this.applyResize(true);
      return;
    }
    this.resizeTimer = setTimeout(() => this.applyResize(false), 1200);
    this.resizeTimer.unref?.();
  }

  applyResize(force) {
    const pending = this.pendingResize;
    if (!pending || !this.proc || this.exited) {
      this.pendingResize = null;
      return;
    }
    // 空闲判断：最近 1.5 秒没有输入/输出才发，避免把 stty 插进用户的半行命令。
    if (!force && Date.now() - this.lastActiveAt < 1500) {
      this.resizeTimer = setTimeout(() => this.applyResize(false), 800);
      this.resizeTimer.unref?.();
      return;
    }
    this.pendingResize = null;
    try {
      this.proc.stdin.write('stty cols ' + pending.cols + ' rows ' + pending.rows + '\r');
      this.broadcastJson(this.statusPayload());
    } catch { /* ignore */ }
  }

  onExit(code, signal) {
    if (this.stopping) return;
    this.proc = null;
    this.exited = true;
    this.exitCode = Number.isFinite(code) ? code : null;
    this.clearTimers();
    this.broadcastJson({ type: 'state', phase: 'exited', message: '终端会话已退出' });
    this.broadcastJson({ type: 'exit', code: this.exitCode, signal: signal || '' });
    this.touch();
  }

  fail(message) {
    this.proc = null;
    this.exited = true;
    this.clearTimers();
    this.broadcastJson({ type: 'error', message: String(message) });
    this.broadcastJson({ type: 'state', phase: 'error', message: String(message) });
    this.touch();
  }

  clearTimers() {
    clearTimeout(this.throttleTimer);
    clearTimeout(this.resizeTimer);
    clearTimeout(this.pauseTimer);
    this.throttleTimer = null;
    this.resizeTimer = null;
    this.pauseTimer = null;
    this.pendingResize = null;
  }

  stop(reason) {
    this.stopping = true;
    this.clearTimers();
    const child = this.proc;
    this.proc = null;
    if (child) {
      try { child.removeAllListeners('exit'); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 800);
      kill.unref?.();
    }
    for (const ws of [...this.viewers]) {
      try { ws.close(1001, reason || 'shell closed'); } catch { /* ignore */ }
    }
    this.viewers.clear();
  }

  info() {
    return {
      serial: this.serial,
      pid: this.proc?.pid || 0,
      cols: this.cols,
      rows: this.rows,
      viewers: this.viewers.size,
      backlogBytes: this.backlogBytes,
      exited: this.exited,
      startedAt: this.startedAt,
      idleMs: Date.now() - this.lastActiveAt,
    };
  }
}

/* ------------------------------------------------------------------------- *
 * 会话表 + 生命周期
 * ------------------------------------------------------------------------- */

const sessions = new Map();
const shellSockets = new Set();

function ensureSession(serial, cols, rows) {
  const existing = sessions.get(serial);
  if (existing && !existing.exited && !existing.stopping) {
    existing.touch();
    return existing;
  }
  if (existing) {
    existing.stop('replaced');
    sessions.delete(serial);
  }
  if (sessions.size >= MAX_SESSIONS) {
    throw new Error('终端会话已达上限（' + MAX_SESSIONS + ' 个），请先关闭其它设备的终端');
  }
  const session = new ShellSession(serial, cols, rows);
  sessions.set(serial, session);
  session.start();
  return session;
}

const reaper = setInterval(() => {
  const now = Date.now();
  for (const [serial, session] of [...sessions]) {
    if (session.viewers.size) continue;
    // 用“最后一个观众离开的时间”而不是最后输出时间：否则后台一直跑着
    // logcat 的会话永远不会回收。
    const timeout = session.exited ? 60 * 1000 : IDLE_MS;
    if (now - session.lastViewerAt > timeout) {
      session.stop('idle');
      sessions.delete(serial);
    }
  }
}, 30 * 1000);
reaper.unref?.();

function heartbeatLoop() {
  const timer = setInterval(() => {
    for (const ws of [...shellSockets]) {
      if (ws.readyState !== WS_OPEN) { shellSockets.delete(ws); continue; }
      if (ws.isAlive === false) {
        shellSockets.delete(ws);
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
    if (!shellSockets.size) {
      clearInterval(timer);
      heartbeatTimer = null;
    }
  }, 30000);
  timer.unref?.();
  return timer;
}

let heartbeatTimer = null;

/* ------------------------------------------------------------------------- *
 * WebSocket
 * ------------------------------------------------------------------------- */

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== WS_OPEN) return;
  try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
}

function reject(ws, message, code) {
  sendJson(ws, { type: 'error', message });
  try { ws.close(code || 1011, 'shell unavailable'); } catch { /* ignore */ }
}

/**
 * ws.mjs 的统一 upgrade 路由在确认路径/同源之后调用这里。
 * 该函数不依赖 wss.clients，自己维护 shell 观众和心跳。
 */
export function handleShellConnection(ws, url) {
  if (!SHELL_ENABLED) {
    reject(ws, '终端功能已关闭（SCRCPY_SHELL=0）', 1008);
    return;
  }

  const serial = String(url.searchParams.get('serial') || '').trim();
  if (!SERIAL_RE.test(serial)) {
    reject(ws, '设备序列号不合法', 1008);
    return;
  }
  const cols = clampInt(url.searchParams.get('cols'), 40, 240, DEFAULT_COLS);
  const rows = clampInt(url.searchParams.get('rows'), 10, 100, DEFAULT_ROWS);

  let session;
  try {
    session = ensureSession(serial, cols, rows);
  } catch (error) {
    reject(ws, error.message || '无法创建终端会话', 1013);
    return;
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  shellSockets.add(ws);
  if (!heartbeatTimer) heartbeatTimer = heartbeatLoop();

  sendJson(ws, { type: 'state', phase: 'starting' });
  session.addViewer(ws);

  ws.on('message', (data, isBinary) => {
    try {
      if (isBinary) {
        session.write(data);
        return;
      }
      let message;
      try { message = JSON.parse(data.toString('utf8')); } catch { return; }
      if (!message) return;
      if (message.type === 'resize') {
        session.resize(message.cols, message.rows, message.force === true);
        return;
      }
      if (message.type === 'restart') {
        session.restart();
        return;
      }
      if (message.type === 'ping') {
        sendJson(ws, { type: 'pong', at: Date.now() });
      }
    } catch (error) {
      sendJson(ws, { type: 'error', message: error.message || '终端操作失败' });
    }
  });

  ws.on('close', () => {
    shellSockets.delete(ws);
    session.removeViewer(ws);
  });
  ws.on('error', () => { /* close 里统一清理 */ });

  console.log('[shell] viewer attached ' + serial + ' total=' + session.viewers.size);
}

/**
 * 独立挂载（开发/测试用；生产由 server.mjs 的 attachScreenSocket 统一路由）。
 * 同一台 http(s) server 只应选择一种挂载方式，避免 upgrade 被处理两次。
 */
export function attachShellSocket(server, { normalizePath } = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_INPUT_BYTES,
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const pathname = normalizePath ? normalizePath(url.pathname) : url.pathname;
    if (pathname !== SHELL_PATH) {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) {
          try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
      } catch {
        try { socket.destroy(); } catch { /* ignore */ }
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleShellConnection(ws, url));
  });

  return wss;
}

export function describeSessions() {
  return [...sessions.values()].map((session) => session.info());
}

export function shutdownShell() {
  for (const session of [...sessions.values()]) session.stop('server shutdown');
  sessions.clear();
  for (const ws of [...shellSockets]) {
    try { ws.close(1001, 'server shutdown'); } catch { /* ignore */ }
  }
  shellSockets.clear();
}

export default {
  attachShellSocket,
  handleShellConnection,
  describeSessions,
  shutdownShell,
};
