/* ------------------------------------------------------------------------- *
 * 设备终端面板（adb shell）
 *
 * 不修改 screen.js：本文件观察 #screenGrid，在每台设备的 header 上加“终端”
 * 按钮，并把 .device-cards 包进 .device-body，打开时在右侧挂一个 xterm。
 * 全页同一时间只开一个终端；切换设备时先确认关闭旧终端。
 *
 * 与后端 /api/screen/shell 的约定：
 *   C→S binary : 键盘/粘贴的原始字节
 *   C→S text   : {type:'resize', cols, rows} / {type:'restart'} / {type:'ping'}
 *   S→C binary : 设备输出原始字节（UTF-8，可能跨块）
 *   S→C text   : meta / state / exit / notice / error / pong
 * ------------------------------------------------------------------------- */

(function () {
  'use strict';

  if (typeof window.Terminal !== 'function' || !window.FitAddon || !window.FitAddon.FitAddon) {
    return;
  }

  var Terminal = window.Terminal;
  var FitAddon = window.FitAddon.FitAddon;
  var Portal = window.Portal || {};
  var GRID_ID = 'screenGrid';
  var WIDTH_KEY = 'screen.shell.width';
  var MIN_WIDTH = 360;
  var MAX_WIDTH = 760;
  var DEFAULT_WIDTH = 520;
  var RETRY_LIMIT = 3;
  var encoder = new TextEncoder();

  var active = null;
  var confirmPending = null;
  var savedWidth = readSavedWidth();
  var observer = null;

  /* 调试/自动化钩子：CDP 读取 active.term.buffer 即可判断输出是否写入。 */
  var debug = { bytes: 0, messages: 0, lastError: '' };
  Object.defineProperty(debug, 'active', { enumerable: true, get: function () { return active; } });
  window.__shellDebug = debug;

  function readSavedWidth() {
    try {
      var value = Number(window.localStorage.getItem(WIDTH_KEY));
      if (Number.isFinite(value) && value >= MIN_WIDTH && value <= MAX_WIDTH) return Math.round(value);
    } catch (error) { /* ignore */ }
    return 0;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function basePath(path) {
    return typeof Portal.withBase === 'function' ? Portal.withBase(path) : path;
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function stickyTop() {
    var topbar = document.querySelector('.topbar');
    var height = topbar ? topbar.getBoundingClientRect().height : 64;
    return Math.round(height) + 14;
  }

  function connectedText(rec) {
    var text = '已连接';
    if (rec.pid) text += ' · pid ' + rec.pid;
    if (rec.cols) text += ' · ' + rec.cols + '×' + rec.rows;
    return text;
  }

  function setStatus(rec, kind, text) {
    if (!rec.statusEl) return;
    rec.statusEl.className = 'shell-status' + (kind ? ' ' + kind : '');
    if (rec.statusTextEl) rec.statusTextEl.textContent = text;
    if (rec.dotEl) rec.dotEl.className = 'shell-dot' + (kind ? ' ' + kind : '');
  }

  /* ---------------- 设备分组增强 ---------------- */

  function enhance(group) {
    if (!group || group.__shellRec) return;
    var head = group.querySelector('.device-head');
    var cards = group.querySelector('[data-role="cards"]');
    if (!head || !cards) return;

    var serial = group.getAttribute('data-serial') || '';
    var canControl = typeof Portal.has !== 'function' || Portal.has('screen.control');
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost sm device-shell-btn';
    button.setAttribute('aria-pressed', 'false');
    button.title = canControl
      ? '打开设备终端（adb shell，命令在设备端执行）'
      : '只读模式：没有设备控制权限，不能打开终端';
    button.innerHTML = '<span class="shell-glyph">&gt;_</span><span>终端</span>';
    if (canControl) {
      button.addEventListener('click', function () { toggle(group); });
    } else {
      button.disabled = true;
    }
    head.appendChild(button);

    var body = document.createElement('div');
    body.className = 'device-body';
    cards.parentNode.insertBefore(body, cards);
    body.appendChild(cards);

    var rec = {
      group: group,
      serial: serial,
      head: head,
      cards: cards,
      body: body,
      button: button,
      panel: null,
      termEl: null,
      statusEl: null,
      statusTextEl: null,
      dotEl: null,
      term: null,
      fit: null,
      ws: null,
      mode: '',
      width: 0,
      baseW: 0,
      retry: 0,
      retryTimer: null,
      intentional: false,
      connectedOnce: false,
      exited: false,
      ro: null,
      termRo: null,
      fitTimer: null,
      onWinResize: null,
      splitter: null,
      splitMove: null,
      splitUp: null,
    };
    group.__shellRec = rec;
  }

  function enhanceAll() {
    var grid = document.getElementById(GRID_ID);
    if (!grid) return;
    var groups = grid.querySelectorAll('.device-group');
    for (var i = 0; i < groups.length; i += 1) enhance(groups[i]);
  }

  function watchGrid() {
    var grid = document.getElementById(GRID_ID);
    if (!grid || observer) return;
    observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i += 1) {
        var mutation = mutations[i];
        for (var a = 0; a < mutation.addedNodes.length; a += 1) {
          var added = mutation.addedNodes[a];
          if (added.nodeType !== 1) continue;
          if (added.classList && added.classList.contains('device-group')) enhance(added);
          if (added.querySelectorAll) {
            var nested = added.querySelectorAll('.device-group');
            for (var n = 0; n < nested.length; n += 1) enhance(nested[n]);
          }
        }
        for (var r = 0; r < mutation.removedNodes.length; r += 1) {
          var removed = mutation.removedNodes[r];
          if (removed.nodeType !== 1) continue;
          var group = removed.classList && removed.classList.contains('device-group')
            ? removed
            : (removed.querySelector ? removed.querySelector('.device-group[data-serial]') : null);
          if (!group) continue;
          // 设备列表每 5 秒轮询一次，screen.js 用 insertBefore 调整分组顺序，
          // 这会被 MutationObserver 记成“移除 + 添加”。延后一个 tick 再判断
          // 是否真的离开了文档，避免把正在使用的终端误关。
          (function (candidate) {
            setTimeout(function () {
              if (!candidate.isConnected && candidate.__shellRec && candidate.__shellRec.panel) {
                closeConsole(candidate.__shellRec);
              }
            }, 0);
          })(group);
        }
      }
    });
    observer.observe(grid, { childList: true, subtree: true });
    enhanceAll();
  }

  /* ---------------- 打开 / 关闭 ---------------- */

  function toggle(group) {
    var rec = group.__shellRec;
    if (!rec) return;
    if (active === rec) { closeConsole(rec); return; }

    // 设备离线/未授权时不去起 adb shell（会等到超时才报错）。
    var badge = rec.head.querySelector('.badge');
    if (badge && badge.textContent.indexOf('在线') < 0) {
      if (typeof Portal.toast === 'function') {
        Portal.toast('设备当前不在线（' + (badge.textContent || '状态未知') + '），无法打开终端', 'error', '设备终端');
      }
      return;
    }

    var openOther = active;
    var proceed = function (ok) {
      if (!ok) return;
      if (openOther && openOther !== rec) closeConsole(openOther);
      openConsole(rec);
    };

    if (openOther) {
      confirmSwitch(openOther).then(proceed);
      return;
    }
    openConsole(rec);
  }

  /**
   * 切换终端前的确认。不用 Portal.confirmDialog：它点击确定时会先触发
   * onClose 把 Promise 解析成 false，导致“确定”实际不生效。这里用
   * Portal.openModal 自己管理解析顺序（先 resolve(true) 再 close）。
   */
  function confirmSwitch(openOther) {
    // 弹窗已经开着时忽略后续点击：没有这层保护时，用户在弹窗出现前连点
    // 两次会叠出两个确认框。
    if (confirmPending) return Promise.resolve(false);
    var message = '设备 ' + (openOther.serial || '未知') + ' 的终端还在打开状态。' +
      '关闭它并打开当前设备的终端吗？';
    var promise = new Promise(function (resolve) {
      if (typeof Portal.openModal !== 'function') {
        resolve(window.confirm(message));
        return;
      }
      var html = [
        '<div class="modal narrow"><div class="modal-head"><h3>切换设备终端</h3></div>',
        '<div class="modal-body"><p>' + escapeHtml(message) + '</p></div>',
        '<div class="modal-foot">',
        '<button type="button" class="ghost" data-close>取消</button>',
        '<button type="button" class="primary" data-ok>关闭并切换</button>',
        '</div></div>'
      ].join('');
      Portal.openModal(html, {
        onMount: function (root, close) {
          var ok = root.querySelector('[data-ok]');
          if (ok) {
            ok.addEventListener('click', function () {
              resolve(true);
              close();
            });
          }
        },
        onClose: function () { resolve(false); }
      });
    });
    confirmPending = promise;
    promise.then(function () { confirmPending = null; }, function () { confirmPending = null; });
    return promise;
  }

  function openConsole(rec) {
    if (rec.panel) return;
    if (active && active !== rec) return;

    var baseW = Math.round(rec.cards.getBoundingClientRect().width);
    if (!baseW || baseW < 200) baseW = 1196;
    rec.baseW = baseW;

    var panel = document.createElement('div');
    panel.className = 'device-console';
    panel.setAttribute('data-role', 'shell-console');
    panel.innerHTML = [
      '<div class="shell-resize" data-role="shell-resize" title="拖动调整终端宽度"></div>',
      '<div class="shell-head">',
      '  <div class="shell-title"><span class="shell-dot busy" data-role="shell-dot"></span>',
      '    <span>设备终端</span><code data-role="shell-serial"></code></div>',
      '  <div class="shell-tools">',
      '    <button type="button" data-shell-act="fit" title="按面板尺寸重新适配，并执行一次 stty 同步设备 pty">适配</button>',
      '    <button type="button" data-shell-act="restart" title="重开一个 adb shell 会话（当前会话会结束）">重开</button>',
      '    <button type="button" data-shell-act="clear" title="清空本地屏幕与回滚缓冲">清屏</button>',
      '    <button type="button" data-shell-act="close" title="关闭终端（服务端会话保留一段时间）">关闭</button>',
      '  </div>',
      '</div>',
      '<div class="shell-term" data-role="shell-term"></div>',
      '<div class="shell-status" data-role="shell-status">',
      '  <span class="dot"></span><span class="shell-status-text" data-role="shell-status-text">正在连接…</span>',
      '</div>'
    ].join('');

    var serialEl = panel.querySelector('[data-role="shell-serial"]');
    if (serialEl) serialEl.textContent = rec.serial;

    rec.panel = panel;
    rec.termEl = panel.querySelector('[data-role="shell-term"]');
    rec.statusEl = panel.querySelector('[data-role="shell-status"]');
    rec.statusTextEl = panel.querySelector('[data-role="shell-status-text"]');
    rec.dotEl = panel.querySelector('[data-role="shell-dot"]');
    rec.button.setAttribute('aria-pressed', 'true');
    rec.intentional = false;
    rec.connectedOnce = false;
    rec.exited = false;
    rec.retry = 0;

    rec.body.appendChild(panel);
    rec.body.classList.add('shell-open');
    active = rec;

    applyMode(rec, baseW);
    layoutHeight(rec);
    createTerminal(rec);
    bindSplitter(rec);
    bindPanelActions(rec);
    bindObservers(rec);
    bindWindowResize(rec);

    // 等两帧让 flex/grid 的最终尺寸稳定，再 fit + 连接。否则第一次 fit 算出
    // 的行数会在布局稳定后变化，服务端为了同步 pty 会在终端里回显一行 stty。
    window.requestAnimationFrame(function () {
      if (active !== rec || !rec.fit) return;
      window.setTimeout(function () {
        if (active !== rec || !rec.fit) return;
        try { rec.fit.fit(); } catch (error) { /* ignore */ }
        connect(rec);
      }, 220);
    });
  }

  function closeConsole(rec) {
    if (!rec || !rec.panel) return;
    rec.intentional = true;
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;
    if (rec.ws) {
      try { rec.ws.close(1000, 'panel closed'); } catch (error) { /* ignore */ }
      rec.ws = null;
    }
    if (rec.term) {
      try { rec.term.dispose(); } catch (error) { /* ignore */ }
      rec.term = null;
      rec.fit = null;
    }
    if (rec.ro) { try { rec.ro.disconnect(); } catch (error) { /* ignore */ } rec.ro = null; }
    if (rec.termRo) { try { rec.termRo.disconnect(); } catch (error) { /* ignore */ } rec.termRo = null; }
    clearTimeout(rec.fitTimer);
    rec.fitTimer = null;
    if (rec.panel.parentNode) rec.panel.parentNode.removeChild(rec.panel);
    rec.panel = null;
    rec.termEl = null;
    rec.statusEl = null;
    rec.statusTextEl = null;
    rec.dotEl = null;
    rec.body.classList.remove('shell-open');
    rec.button.setAttribute('aria-pressed', 'false');
    document.body.classList.remove('shell-dock', 'shell-overlay');
    document.body.style.removeProperty('--shell-w');
    document.body.style.removeProperty('--shell-base-w');
    if (rec.onWinResize) {
      window.removeEventListener('resize', rec.onWinResize);
      rec.onWinResize = null;
    }
    if (active === rec) active = null;
  }

  /* ---------------- 尺寸 / 布局 ---------------- */

  function applyMode(rec, baseW) {
    var viewport = window.innerWidth;
    var maxShell = viewport - baseW - 60;
    var want = savedWidth || DEFAULT_WIDTH;

    if (maxShell >= MIN_WIDTH) {
      var width = Math.round(clamp(want, MIN_WIDTH, Math.min(MAX_WIDTH, maxShell)));
      document.body.classList.remove('shell-overlay');
      document.body.classList.add('shell-dock');
      document.body.style.setProperty('--shell-base-w', baseW + 'px');
      document.body.style.setProperty('--shell-w', width + 'px');
      rec.mode = 'dock';
      rec.width = width;
    } else {
      document.body.classList.remove('shell-dock');
      document.body.classList.add('shell-overlay');
      document.body.style.removeProperty('--shell-w');
      document.body.style.removeProperty('--shell-base-w');
      rec.mode = 'overlay';
      rec.width = Math.min(560, viewport - 32);
    }
  }

  function layoutHeight(rec) {
    if (!rec.panel || rec.mode === 'overlay') {
      if (rec.panel) {
        rec.panel.style.removeProperty('height');
        rec.panel.style.setProperty('--shell-sticky-top', stickyTop() + 'px');
      }
      return;
    }
    var cardsHeight = rec.cards.getBoundingClientRect().height;
    var top = stickyTop();
    var maxHeight = Math.max(240, window.innerHeight - top - 18);
    var height = Math.round(Math.min(Math.max(240, cardsHeight || 420), maxHeight));
    rec.panel.style.setProperty('--shell-sticky-top', top + 'px');
    rec.panel.style.height = height + 'px';
  }

  function scheduleFit(rec) {
    if (!rec.fit) return;
    clearTimeout(rec.fitTimer);
    rec.fitTimer = setTimeout(function () {
      rec.fitTimer = null;
      if (!rec.fit || !rec.termEl || !rec.termEl.isConnected) return;
      var rect = rec.termEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      try { rec.fit.fit(); } catch (error) { /* ignore */ }
    }, 120);
  }

  function bindObservers(rec) {
    if (typeof window.ResizeObserver === 'function') {
      rec.ro = new ResizeObserver(function () {
        if (active !== rec) return;
        layoutHeight(rec);
        scheduleFit(rec);
      });
      rec.ro.observe(rec.cards);
    }
    if (typeof window.ResizeObserver === 'function' && rec.termEl) {
      rec.termRo = new ResizeObserver(function () {
        if (active === rec) scheduleFit(rec);
      });
      rec.termRo.observe(rec.termEl);
    }
  }

  function bindWindowResize(rec) {
    rec.onWinResize = function () {
      if (active !== rec) return;
      applyMode(rec, rec.baseW);
      layoutHeight(rec);
      scheduleFit(rec);
    };
    window.addEventListener('resize', rec.onWinResize);
  }

  function bindSplitter(rec) {
    var handle = rec.panel.querySelector('[data-role="shell-resize"]');
    if (!handle) return;
    rec.splitter = handle;

    handle.addEventListener('pointerdown', function (event) {
      if (rec.mode !== 'dock') return;
      event.preventDefault();
      var startX = event.clientX;
      var startWidth = rec.width;
      var maxWidth = Math.max(MIN_WIDTH, window.innerWidth - rec.baseW - 60);
      try { handle.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }

      rec.splitMove = function (moveEvent) {
        var width = Math.round(clamp(startWidth - (moveEvent.clientX - startX), MIN_WIDTH, Math.min(MAX_WIDTH, maxWidth)));
        if (width === rec.width) return;
        rec.width = width;
        document.body.style.setProperty('--shell-w', width + 'px');
      };
      rec.splitUp = function () {
        handle.removeEventListener('pointermove', rec.splitMove);
        handle.removeEventListener('pointerup', rec.splitUp);
        handle.removeEventListener('pointercancel', rec.splitUp);
        savedWidth = rec.width;
        try { window.localStorage.setItem(WIDTH_KEY, String(rec.width)); } catch (error) { /* ignore */ }
        layoutHeight(rec);
        scheduleFit(rec);
        window.dispatchEvent(new Event('resize'));
      };
      handle.addEventListener('pointermove', rec.splitMove);
      handle.addEventListener('pointerup', rec.splitUp);
      handle.addEventListener('pointercancel', rec.splitUp);
    });
  }

  /* ---------------- xterm ---------------- */

  function createTerminal(rec) {
    var term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: '"JetBrains Mono", "Cascadia Code", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 12.5,
      lineHeight: 1.2,
      letterSpacing: 0,
      scrollback: 8000,
      convertEol: false,
      allowTransparency: false,
      theme: {
        background: '#0b1020',
        foreground: '#e2e8f0',
        cursor: '#60a5fa',
        cursorAccent: '#0b1020',
        selectionBackground: '#334155',
        black: '#1e293b',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
        brightBlack: '#64748b',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde68a',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc'
      }
    });
    var fit = new FitAddon();
    term.loadAddon(fit);
    term.open(rec.termEl);
    rec.term = term;
    rec.fit = fit;

    term.onData(function (data) {
      sendBytes(rec, data);
    });
    // 不在 resize 时自动向设备写 stty：adb 没有 resize 协议，只能把
    // `stty cols … rows …` 当成一行命令打进去。自动做会在终端里留下回显、
    // 还可能打断用户正在输入的内容。需要同步时用户点“适配”即可。
    term.focus();
  }

  function sendBytes(rec, data) {
    if (!rec.ws || rec.ws.readyState !== 1) return;
    try { rec.ws.send(encoder.encode(data)); } catch (error) { /* ignore */ }
  }

  function sendJson(rec, payload) {
    if (!rec.ws || rec.ws.readyState !== 1) return;
    try { rec.ws.send(JSON.stringify(payload)); } catch (error) { /* ignore */ }
  }

  /* ---------------- WebSocket ---------------- */

  function connect(rec) {
    if (!rec || rec.panel === null) return;
    if (rec.ws && (rec.ws.readyState === 0 || rec.ws.readyState === 1)) return;
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;
    rec.intentional = false;

    var cols = clamp(Number(rec.term && rec.term.cols) || 100, 40, 240);
    var rows = clamp(Number(rec.term && rec.term.rows) || 30, 10, 100);
    var protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var url = protocol + '//' + window.location.host + basePath('/api/screen/shell') +
      '?serial=' + encodeURIComponent(rec.serial) + '&cols=' + cols + '&rows=' + rows;

    var socket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      setStatus(rec, 'error', '无法创建 WebSocket');
      return;
    }
    socket.binaryType = 'arraybuffer';
    rec.ws = socket;
    setStatus(rec, 'busy', '正在连接…');

    socket.onopen = function () {
      if (rec.ws !== socket) return;
      setStatus(rec, 'busy', '正在启动设备 shell…');
    };

    socket.onmessage = function (event) {
      if (rec.ws !== socket) return;
      if (typeof event.data === 'string') {
        handleControl(rec, event.data);
        return;
      }
      if (!rec.term) { debug.lastError = 'term missing'; return; }
      try {
        if (event.data instanceof Blob) {
          event.data.arrayBuffer().then(function (buffer) {
            if (!rec.term) return;
            var blobBytes = new Uint8Array(buffer);
            debug.bytes += blobBytes.length;
            debug.messages += 1;
            rec.term.write(blobBytes);
          }).catch(function () { /* ignore */ });
          return;
        }
        var bytes = new Uint8Array(event.data);
        debug.bytes += bytes.length;
        debug.messages += 1;
        rec.term.write(bytes);
      } catch (error) {
        debug.lastError = error && error.message ? error.message : String(error);
        console.error('[shell] write failed', error);
      }
    };

    socket.onclose = function () {
      if (rec.ws !== socket) return;
      rec.ws = null;
      if (rec.intentional || !rec.panel) return;
      if (rec.exited) {
        setStatus(rec, 'error', '会话已退出，点击“重开”重新连接');
        return;
      }
      if (rec.retry < RETRY_LIMIT) {
        rec.retry += 1;
        var delay = 1200 * rec.retry;
        setStatus(rec, 'busy', '连接断开，' + (delay / 1000).toFixed(1) + ' 秒后重连（' + rec.retry + '/' + RETRY_LIMIT + '）…');
        rec.retryTimer = setTimeout(function () {
          rec.retryTimer = null;
          if (active === rec) connect(rec);
        }, delay);
      } else {
        setStatus(rec, 'error', '连接已断开，可点击“重开”重试');
      }
    };

    socket.onerror = function () {
      if (rec.ws !== socket) return;
      setStatus(rec, 'busy', 'WebSocket 连接异常');
    };
  }

  function handleControl(rec, raw) {
    var message;
    try { message = JSON.parse(raw); } catch (error) { return; }
    if (!message || !rec.term) return;

    if (message.type === 'meta') {
      if (rec.connectedOnce) {
        // 断线重连或页面重开：服务端会把回滚缓冲整段重放，先清屏避免重复。
        try { rec.term.reset(); } catch (error) { /* ignore */ }
        rec.term.write('\r\n\x1b[33m[已重新连接，恢复会话输出]\x1b[0m\r\n');
      }
      rec.connectedOnce = true;
      rec.retry = 0;
      rec.exited = false;
      rec.pid = message.pid || 0;
      rec.cols = message.cols || 0;
      rec.rows = message.rows || 0;
      rec.metaStatus = connectedText(rec);
      setStatus(rec, 'live', rec.metaStatus);
      return;
    }

    if (message.type === 'state') {
      var phase = String(message.phase || '');
      if (phase === 'starting') setStatus(rec, 'busy', '正在启动设备 shell…');
      else if (phase === 'live') {
        if (message.pid) rec.pid = message.pid;
        if (message.cols) { rec.cols = message.cols; rec.rows = message.rows; }
        rec.metaStatus = connectedText(rec);
        setStatus(rec, 'live', rec.metaStatus);
      }
      else if (phase === 'restarting') {
        rec.exited = false;
        rec.term.write('\r\n\x1b[33m[正在重开会话]\x1b[0m\r\n');
        setStatus(rec, 'busy', '正在重开会话…');
      } else if (phase === 'exited') {
        rec.exited = true;
        setStatus(rec, 'error', '会话已退出，点击“重开”重新连接');
      } else if (phase === 'error') {
        rec.exited = true;
        setStatus(rec, 'error', message.message || '终端异常');
      }
      return;
    }

    if (message.type === 'exit') {
      rec.exited = true;
      setStatus(rec, 'error', '会话已退出' + (message.code !== null && message.code !== undefined ? '（' + message.code + '）' : ''));
      return;
    }

    if (message.type === 'notice') {
      var text = String(message.text || '').replace(/\r?\n/g, '\r\n');
      rec.term.write('\r\n\x1b[31m[adb] ' + text + '\x1b[0m\r\n');
      return;
    }

    if (message.type === 'error') {
      setStatus(rec, 'error', message.message || '终端操作失败');
      if (typeof Portal.toast === 'function') Portal.toast(message.message || '终端操作失败', 'error', '设备终端');
    }
  }

  function bindPanelActions(rec) {
    rec.panel.addEventListener('click', function (event) {
      var button = event.target.closest('[data-shell-act]');
      if (!button) return;
      var action = button.getAttribute('data-shell-act');
      if (action === 'close') { closeConsole(rec); return; }
      if (action === 'clear') {
        if (rec.term) {
          rec.term.reset();
          rec.term.write('\x1b[2J\x1b[H');
        }
        sendBytes(rec, '\u000c');
        return;
      }
      if (action === 'fit') {
        if (rec.fit) { try { rec.fit.fit(); } catch (error) { /* ignore */ } }
        layoutHeight(rec);
        if (rec.term) {
          rec.cols = rec.term.cols;
          rec.rows = rec.term.rows;
          rec.metaStatus = connectedText(rec);
          sendJson(rec, { type: 'resize', cols: rec.term.cols, rows: rec.term.rows, force: true });
          setStatus(rec, 'busy', '正在把窗口大小同步到设备…');
        }
        return;
      }
      if (action === 'restart') {
        rec.retry = 0;
        rec.exited = false;
        if (rec.ws && rec.ws.readyState === 1) {
          sendJson(rec, { type: 'restart' });
          setStatus(rec, 'busy', '正在重开会话…');
        } else {
          connect(rec);
        }
      }
    });
  }

  /* ---------------- 启动 ---------------- */

  function start() {
    watchGrid();
    // screen.js 首屏是异步 fetch 后才插入设备分组，MutationObserver 已覆盖；
    // 这里再兜底轮询两次，防止 observer 建立时机太晚。
    setTimeout(enhanceAll, 50);
    setTimeout(enhanceAll, 800);
    window.addEventListener('pagehide', function () {
      if (active) closeConsole(active);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
