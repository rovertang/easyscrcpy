'use strict';

/* 易镜 EasyScrcpy 前端：依赖为零，符合 CSP（无内联脚本 / 无内联 style 属性）。
   画面通过同源 WebSocket 接收 H.264 Annex-B，用 WebCodecs VideoDecoder
   硬解后绘制到 canvas；输入也从同一条 WebSocket 直发，不再逐条 POST。
   每块屏幕一个卡片，按设备分组、单列排列，设备 title 作为设备之间的分割，
   卡片上显示屏幕名称，按 serial + display 增量更新。 */

(function () {
  var esc = Portal.escapeHtml;

  var DEVICES_POLL_MS = 5000;
  var FRAME_FAIL_LIMIT = 3;
  var WHEEL_DEBOUNCE_MS = 240;
  var RECONNECT_DELAYS = [1000, 2000, 5000];
  var FRAME_MAGIC = 0x53435631;
  var FRAME_HEADER_BYTES = 24;

  /* WebCodecs 只在 secure context 下可用：局域网 http://IP 访问时
     window.VideoDecoder 为 undefined，此时不建立 WebSocket，只显示提示。 */
  var secure = window.isSecureContext === true && typeof window.VideoDecoder === 'function';

  var CONTROL = false;
  var pageVisible = !document.hidden;
  var cards = Object.create(null);
  var groups = Object.create(null);
  var gridEl = null;
  var emptyEl = null;
  var adbNoticeEl = null;
  var adbBadgeEl = null;
  var readonlyNoticeEl = null;
  var summaryEl = null;
  var wideBtn = null;
  var devicesPollTimer = null;
  var tickTimer = null;
  var devicesInFlight = false;
  var lastDeviceErrorAt = 0;
  var hasDevices = false;
  var secureNoticeEl = null;
  var PUBLIC_HTTPS_URL = '';
  var HTTPS_PORT = 8443;
  /* 服务端自己的挂载前缀（/api/system 的 base）。反代剥前缀时为空，
     只有原生挂到子路径（SCRCPY_BASE_PATH）时才有值；不能用 location
     推断，否则经反代 /scrcpy/ 打开时会把前缀带进 8090 直连地址。 */
  var SERVER_BASE = '';

  var WIDE_KEY = 'screen.page.wide';

  /* 调试/自动化钩子：CDP 读取这个对象即可判断画面是否在持续解码。
     cards 用 getter 实时生成快照，避免测试读到 1 秒前的旧计数。 */
  var debugState = { secure: secure, inputSent: 0 };
  Object.defineProperty(debugState, 'cards', {
    enumerable: true,
    get: function () { return debugCardsSnapshot(); }
  });
  window.__screenDebug = debugState;

  /* ---------- 文案 / 格式化 ---------- */

  function setText(el, text) {
    if (!el) return;
    var value = String(text === undefined || text === null ? '' : text);
    if (el.textContent !== value) el.textContent = value;
  }

  function displayTypeLabel(type) {
    var t = String(type || '').toLowerCase();
    if (!t) return '屏幕';
    if (t.indexOf('hdmi') >= 0) return 'HDMI';
    if (t.indexOf('internal') >= 0 || t.indexOf('builtin') >= 0 || t.indexOf('built-in') >= 0 || t.indexOf('primary') >= 0) return '内置';
    if (t.indexOf('external') >= 0 || t.indexOf('virtual') >= 0 || t.indexOf('overlay') >= 0 || t.indexOf('wifi') >= 0) return '外接';
    if (t.indexOf('display') >= 0) return '外接';
    return String(type);
  }

  function fmtRes(display) {
    if (!display || !display.width || !display.height) return '分辨率未知';
    return display.width + ' × ' + display.height;
  }

  function deviceStateInfo(state) {
    var value = String(state || '').toLowerCase();
    if (value === 'device' || value === 'online' || value === 'ready') return { label: '在线', cls: 'green' };
    if (value === 'offline') return { label: '离线', cls: 'red' };
    if (value.indexOf('unauthorized') === 0) return { label: '未授权', cls: 'amber' };
    if (value === 'authorizing') return { label: '授权中', cls: 'amber' };
    if (value.indexOf('no permissions') === 0 || value === 'no-perms') return { label: '无权限', cls: 'amber' };
    if (!value) return { label: '未知', cls: 'amber' };
    return { label: String(state), cls: 'amber' };
  }

  function modeLabel(mode) {
    var value = String(mode || '').toLowerCase();
    if (!value) return '';
    if (value.indexOf('real') >= 0 || value.indexOf('scrcpy') >= 0 || value.indexOf('ffmpeg') >= 0 ||
        value.indexOf('mjpeg') >= 0 || value.indexOf('live') >= 0) return '实时';
    if (value.indexOf('snap') >= 0 || value.indexOf('fallback') >= 0 || value.indexOf('still') >= 0 ||
        value.indexOf('screencap') >= 0 || value.indexOf('screenshot') >= 0) return '快照回退';
    if (value.indexOf('still') >= 0) return '静态刷新';
    if (value.indexOf('start') >= 0 || value.indexOf('connect') >= 0) return '连接中';
    if (value.indexOf('error') >= 0 || value.indexOf('fail') >= 0) return '异常';
    if (value.indexOf('idle') >= 0 || value.indexOf('stop') >= 0) return '空闲';
    return String(mode);
  }

  function displayKey(serial, id) {
    return String(serial) + '::' + String(id);
  }

  function sanitizeFileName(value) {
    return String(value === undefined || value === null ? '' : value).replace(/[^A-Za-z0-9._-]+/g, '_');
  }

  /* ---------- 画面比例 / 布局 ---------- */

  function isWideMode() {
    return document.body.classList.contains('screen-wide');
  }

  function effectiveRatio(card) {
    if (card.frameRatio) return card.frameRatio;
    if (card.nativeW && card.nativeH) return card.nativeW / card.nativeH;
    return 9 / 16;
  }

  function fitCanvas(card) {
    if (!card || !card.refs || !card.refs.canvas || !card.refs.stage) return;
    var canvas = card.refs.canvas;
    var stage = card.refs.stage;
    var rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    var style = window.getComputedStyle(stage);
    var padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    var padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    var availW = Math.max(80, rect.width - padX);
    var isFull = document.fullscreenElement === card.el;
    var ratio = effectiveRatio(card);
    var width;
    if (isFull) {
      var fullH = Math.max(120, rect.height - padY);
      width = Math.min(availW, fullH * ratio);
    } else if (isWideMode()) {
      /* 全宽：不限制高度，宽度取满整页，高度按原比例换算。 */
      width = availW;
    } else {
      var availH = Math.max(120, Math.min(window.innerHeight * 0.66, 760) - padY);
      width = Math.min(availW, availH * ratio);
    }
    var height = width / ratio;
    canvas.style.width = Math.round(width) + 'px';
    canvas.style.height = Math.round(height) + 'px';
    canvas.style.aspectRatio = (card.nativeW && card.nativeH)
      ? (card.nativeW + ' / ' + card.nativeH)
      : String(ratio);
  }

  function fitAll() {
    Object.keys(cards).forEach(function (key) { fitCanvas(cards[key]); });
  }

  /* 全宽模式：内容区不再受 max-width 限制，画布按新宽度等比重排。 */
  function applyWideMode(on, persist) {
    document.body.classList.toggle('screen-wide', !!on);
    if (wideBtn) {
      wideBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      setText(wideBtn, on ? '⇔ 退出全宽' : '⇔ 全宽');
      wideBtn.title = on ? '恢复页面常规宽度' : '使用浏览器整页宽度显示（等比放大）';
    }
    if (persist) {
      try { window.localStorage.setItem(WIDE_KEY, on ? '1' : '0'); } catch (err) { /* ignore */ }
    }
    requestAnimationFrame(fitAll);
  }

  /* ---------- 卡片 DOM ---------- */

  function cardTemplate() {
    return [
      '<div class="screen-card-head">',
      '  <div class="screen-card-title">',
      '    <div class="screen-model"><span data-role="model"></span></div>',
      '    <div class="screen-sub" data-role="sub"></div>',
      '  </div>',
      '  <div class="screen-stream" data-role="stream">—</div>',
      '</div>',
      '<div class="screen-stage" data-role="stage">',
      '  <canvas class="screen-canvas" data-role="canvas" aria-label="设备屏幕画面"></canvas>',
      '  <div class="screen-overlay" data-role="overlay">正在连接画面…</div>',
      '</div>',
      '<div class="screen-controls" data-role="controls" role="toolbar" aria-label="设备控制">',
      '  <button type="button" class="sm ghost" data-key="BACK" title="返回（Esc）">◀ 返回</button>',
      '  <button type="button" class="sm ghost" data-key="HOME" title="主页（Home）">⌂ 主页</button>',
      '  <button type="button" class="sm ghost" data-key="APP_SWITCH" title="多任务">▢ 多任务</button>',
      '  <button type="button" class="sm ghost" data-key="POWER" title="电源键">⏻ 电源</button>',
      '  <button type="button" class="sm ghost" data-key="WAKEUP" title="唤醒屏幕">☀ 唤醒</button>',
      '  <button type="button" class="sm ghost" data-key="VOLUME_UP" title="音量 +">🔊＋</button>',
      '  <button type="button" class="sm ghost" data-key="VOLUME_DOWN" title="音量 −">🔊－</button>',
      '  <button type="button" class="sm ghost" data-action="keyboard" title="发送键盘文本">⌨ 键盘</button>',
      '  <button type="button" class="sm ghost" data-action="snapshot" title="下载全分辨率截图">📷 截图</button>',
      '  <button type="button" class="sm ghost" data-action="rotate" title="切换横屏 / 竖屏">⟳ 横屏</button>',
      '  <button type="button" class="sm ghost" data-action="fullscreen" title="全屏显示">⛶ 全屏</button>',
      '</div>',
      '<div class="screen-hint" data-role="hint">单击=点击 · 按住拖动=实时拖动 · 长按=长按 · 滚轮=上下滑 · 右键=返回 · 中键=主页</div>'
    ].join('');
  }

  function createCard(key, device, display) {
    var el = document.createElement('div');
    el.className = 'screen-card';
    el.tabIndex = 0;
    el.innerHTML = cardTemplate();
    var refs = {};
    ['model', 'sub', 'stream', 'stage', 'canvas', 'overlay', 'controls', 'hint'].forEach(function (role) {
      refs[role] = el.querySelector('[data-role="' + role + '"]');
    });
    var card = {
      key: key,
      serial: String(device.serial || ''),
      displayId: display.id,
      el: el,
      refs: refs,
      canvas: refs.canvas,
      ctx: null,
      device: device,
      display: display,
      stream: display.stream || {},
      online: false,
      nativeW: Number(display.width) || 0,
      nativeH: Number(display.height) || 0,
      frameRatio: 0,
      seq: 0,
      decodeTs: 0,
      running: false,
      gen: 0,
      ws: null,
      wsState: 'closed',
      retryTimer: null,
      reconnectAttempt: 0,
      reconnects: 0,
      gotFrameSinceOpen: false,
      decoder: null,
      decoderCodec: '',
      decoderW: 0,
      decoderH: 0,
      decoderHardware: '',
      forceSoftware: false,
      configuring: false,
      configToken: 0,
      metaKey: '',
      pendingChunks: [],
      pendingBytes: 0,
      codec: '',
      phase: '',
      notice: '',
      frames: 0,
      droppedFrames: 0,
      pendingFrame: null,
      pendingRaf: 0,
      canvasW: 0,
      canvasH: 0,
      failures: 0,
      lastError: '',
      stopReason: '',
      restartAt: 0,
      orientation: '',
      autoRotateBefore: null,
      lastFrameAt: 0,
      fps: 0,
      fpsFrames: 0,
      fpsAt: 0,
      mode: '',
      overlayText: '正在连接画面…',
      pointer: null,
      wheelTimer: null,
      wheelDelta: 0,
      wheelPoint: null
    };
    bindPointer(card);
    bindControls(card);
    bindKeyboard(card);
    updateControlState(card);
    return card;
  }

  /* ---------- 设备数据 ---------- */

  function applyBadge(el, label, cls) {
    if (!el) return;
    el.className = 'badge ' + cls;
    el.innerHTML = '<span class="dot"></span>' + esc(label);
  }

  /* 一台设备一个分组：主标题是 adb 设备 ID，副标题是型号/系统/ABI，
     作为设备之间的分割；同一设备的所有屏幕在分组内自上而下排列。 */
  function createDeviceGroup(serial) {
    var el = document.createElement('section');
    el.className = 'device-group';
    el.setAttribute('data-serial', serial);
    el.innerHTML = [
      '<div class="device-head">',
      '  <div class="device-title">',
      '    <h2 class="device-name"><span data-role="name"></span></h2>',
      '    <div class="device-sub" data-role="sub"></div>',
      '  </div>',
      '  <span class="badge" data-role="state"></span>',
      '  <span class="device-meta" data-role="meta"></span>',
      '</div>',
      '<div class="device-cards" data-role="cards"></div>'
    ].join('');
    return {
      key: serial,
      el: el,
      stateKey: '',
      refs: {
        name: el.querySelector('[data-role="name"]'),
        sub: el.querySelector('[data-role="sub"]'),
        state: el.querySelector('[data-role="state"]'),
        meta: el.querySelector('[data-role="meta"]'),
        cards: el.querySelector('[data-role="cards"]')
      }
    };
  }

  function updateDeviceGroup(group, device, screenCount) {
    // 主标题用 adb devices 里的设备 ID（连接/调试时用的就是这个），
    // 型号、安卓版本与 ABI 放到下方小字副标题；分辨率属于屏幕，留在屏幕卡片里。
    var deviceName = device.serial || device.model || '安卓设备';
    setText(group.refs.name, deviceName);
    var subParts = [];
    if (device.model && device.model !== deviceName) subParts.push(device.model);
    if (device.android) {
      subParts.push('Android ' + device.android + (device.sdk ? ' / API ' + device.sdk : ''));
    } else if (device.sdk) {
      subParts.push('API ' + device.sdk);
    }
    if (device.abi) subParts.push(device.abi);
    setText(group.refs.sub, subParts.join(' · '));
    group.refs.sub.classList.toggle('hidden', !subParts.length);
    var state = deviceStateInfo(device.state);
    var stateKey = state.cls + '|' + state.label;
    if (group.stateKey !== stateKey) {
      group.stateKey = stateKey;
      applyBadge(group.refs.state, state.label, state.cls);
    }
    setText(group.refs.meta, screenCount + ' 块屏幕');
    group.el.setAttribute('aria-label',
      deviceName + (subParts.length ? '（' + subParts.join('，') + '）' : '') + '，' + screenCount + ' 块屏幕');
  }

  function applyData(card, device, display) {
    card.device = device;
    card.display = display;
    card.stream = display.stream || {};
    card.online = String(device.state || '').toLowerCase() === 'device';
    // 用设备上报的宽高推断当前方向（横屏时宽 > 高）。卡片首次建立或强制刷新时
    // 才同步，避免 5 秒一轮的常规轮询把用户刚点出来的方向改回去。
    if (display && display.width && display.height && !card.orientation) {
      card.orientation = Number(display.width) > Number(display.height) ? 'landscape' : 'portrait';
    }
    if (display.width) card.nativeW = Number(display.width) || card.nativeW;
    if (display.height) card.nativeH = Number(display.height) || card.nativeH;

    var deviceName = device.model || device.serial || '安卓设备';
    var screenName = display.name || ('屏幕 ' + display.id);
    setText(card.refs.model, screenName);

    var subParts = [displayTypeLabel(display.type), fmtRes(display)];
    if (display.density) subParts.push(display.density + ' dpi');
    if (display.isDefault) subParts.push('主屏');
    setText(card.refs.sub, subParts.join(' · '));
    card.el.setAttribute('title', deviceName + ' · ' + screenName);
    card.refs.canvas.setAttribute('aria-label', deviceName + ' ' + screenName + ' 屏幕画面');

    updateControlState(card);
    updateStreamInfo(card);

    if (card.online) {
      if (Date.now() >= (card.restartAt || 0)) {
        startFrameLoop(card);
      }
    } else {
      stopFrameLoop(card);
    }
    updateOverlay(card);
  }

  function updateSummary(devices, screenCount, adb) {
    if (!summaryEl) return;
    var text;
    var cls = 'badge ';
    if (adb && adb.available === false) {
      text = '设备数量未知';
      cls += 'amber';
    } else if (!devices.length) {
      text = '未检测到设备';
      cls += 'amber';
    } else {
      text = devices.length + ' 台设备 · ' + screenCount + ' 块屏幕';
      cls += 'green';
    }
    summaryEl.className = cls;
    summaryEl.title = text;
    setText(summaryEl, text);
  }

  function updateAdbBadge(adb) {
    if (!adbBadgeEl) return;
    var down = adb && adb.available === false;
    var label = down ? 'adb 不可用' : 'adb 就绪';
    var hint = down ? (adb.error || '服务器上的 adb 不可用') : 'adb 与设备连接正常';
    var key = label + '|' + hint;
    if (adbBadgeEl.getAttribute('data-key') === key) return;
    adbBadgeEl.setAttribute('data-key', key);
    applyBadge(adbBadgeEl, label, down ? 'red' : 'green');
    adbBadgeEl.title = hint;
  }

  function renderDevices(data) {
    var adb = data.adb || {};
    updateAdbBadge(adb);
    if (adbNoticeEl) {
      if (adb.available === false) {
        adbNoticeEl.classList.remove('hidden');
        adbNoticeEl.innerHTML = 'ADB 不可用：' + esc(adb.error || '服务器上未找到 adb 命令') +
          '。请确认服务器已安装 Android Platform Tools 且 adb 在 PATH 中。';
      } else {
        adbNoticeEl.classList.add('hidden');
      }
    }

    var devices = Array.isArray(data.devices) ? data.devices : [];
    var seen = Object.create(null);
    var seenGroups = Object.create(null);
    var groupIndex = 0;
    var screenCount = 0;

    devices.forEach(function (device) {
      var serial = String(device.serial || '');
      var displays = Array.isArray(device.displays) ? device.displays : [];
      if (!displays.length) return;

      var group = groups[serial];
      if (!group) {
        group = createDeviceGroup(serial);
        groups[serial] = group;
      }
      seenGroups[serial] = true;
      updateDeviceGroup(group, device, displays.length);
      var currentGroup = gridEl.children[groupIndex];
      if (currentGroup !== group.el) gridEl.insertBefore(group.el, currentGroup || null);
      groupIndex += 1;

      displays.forEach(function (display, displayIndex) {
        var key = displayKey(serial, display.id);
        seen[key] = true;
        var card = cards[key];
        if (!card) {
          card = createCard(key, device, display);
          cards[key] = card;
        }
        applyData(card, device, display);
        var currentCard = group.refs.cards.children[displayIndex];
        if (currentCard !== card.el) group.refs.cards.insertBefore(card.el, currentCard || null);
        screenCount += 1;
      });
    });

    Object.keys(cards).forEach(function (key) {
      if (!seen[key]) destroyCard(key);
    });

    Object.keys(groups).forEach(function (serial) {
      if (seenGroups[serial]) return;
      var group = groups[serial];
      if (group.el.parentNode) group.el.parentNode.removeChild(group.el);
      delete groups[serial];
    });

    hasDevices = devices.length > 0;
    if (emptyEl) emptyEl.classList.toggle('hidden', screenCount > 0);
    if (gridEl) gridEl.classList.toggle('hidden', screenCount === 0);
    updateSummary(devices, screenCount, adb);
    requestAnimationFrame(fitAll);
  }

  function destroyCard(key) {
    var card = cards[key];
    if (!card) return;
    stopFrameLoop(card);
    if (card.wheelTimer) { clearTimeout(card.wheelTimer); card.wheelTimer = null; }
    card.pointer = null;
    if (card.el && card.el.parentNode) card.el.parentNode.removeChild(card.el);
    delete cards[key];
  }

  function loadDevices(force) {
    if (devicesInFlight) return Promise.resolve(true);
    devicesInFlight = true;
    var url = '/api/screen/devices' + (force ? '?refresh=1' : '');
    return Portal.api(url).then(function (data) {
      if (!data || data.ok === false) throw new Error((data && data.error) || '设备列表返回异常');
      if (typeof data.publicHttpsUrl === 'string') PUBLIC_HTTPS_URL = data.publicHttpsUrl;
      if (Number(data.httpsPort) > 0) HTTPS_PORT = Number(data.httpsPort);
      renderDevices(data);
      /* 首次请求 /devices 后才知道反向代理的 HTTPS 入口（例如 /scrcpy2），
         重建一次提示横幅，让 HTTP 用户优先走不需要装证书的地址。 */
      installSecureNotice();
      return true;
    }).catch(function (err) {
      if (err && err.status === 401) {
        Portal.toast('未授权访问投屏服务', 'error', '投屏');
        return false;
      }
      var now = Date.now();
      if (now - lastDeviceErrorAt > 8000) {
        lastDeviceErrorAt = now;
        Portal.toast(err.message || '设备列表获取失败', 'error', '投屏');
      }
      if (summaryEl) {
        summaryEl.className = 'badge red';
        setText(summaryEl, '设备扫描失败');
      }
      if (!hasDevices) {
        if (gridEl) gridEl.classList.add('hidden');
        if (emptyEl) emptyEl.classList.remove('hidden');
      }
      return false;
    }).then(function (ok) {
      devicesInFlight = false;
      return ok;
    });
  }

  /* ---------- 实时画面：WebSocket + WebCodecs ---------- */

  function buildWsUrl(card) {
    var path = Portal.withBase('/api/screen/ws?serial=' + encodeURIComponent(card.serial) +
      '&display=' + encodeURIComponent(String(card.displayId)));
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + path;
  }

  function startFrameLoop(card) {
    if (!secure) {
      /* WebCodecs 不可用时不建立连接，只刷新提示，避免无意义的黑屏重试。 */
      updateOverlay(card);
      return;
    }
    if (!card.online || card.running || !pageVisible) return;
    card.running = true;
    card.stopReason = '';
    card.notice = '';
    card.lastError = '';
    card.reconnectAttempt = 0;
    card.gotFrameSinceOpen = false;
    card.gen = (card.gen || 0) + 1;
    card.mode = card.frames ? 'scrcpy' : 'starting';
    updateStreamInfo(card);
    updateOverlay(card);
    connectStream(card, card.gen);
  }

  function stopFrameLoop(card) {
    card.running = false;
    card.gen = (card.gen || 0) + 1;
    card.reconnectAttempt = 0;
    card.gotFrameSinceOpen = false;
    if (card.retryTimer) {
      clearTimeout(card.retryTimer);
      card.retryTimer = null;
    }
    card.configToken = (card.configToken || 0) + 1;
    card.configuring = false;
    card.metaKey = '';
    clearPendingChunks(card);
    closeSocket(card);
    closeDecoder(card);
    card.notice = '';
    card.mode = '';
    card.fps = 0;
    card.fpsFrames = 0;
    card.fpsAt = 0;
    updateStreamInfo(card);
    updateOverlay(card);
  }

  function connectStream(card, gen) {
    if (!secure || !card.running || card.gen !== gen || !card.online || !pageVisible) return;
    closeSocket(card);

    var ws;
    try {
      ws = new WebSocket(buildWsUrl(card));
    } catch (err) {
      card.lastError = '无法建立画面连接：' + (err && err.message ? err.message : err);
      card.wsState = 'closed';
      card.notice = '画面重连中…';
      updateOverlay(card);
      scheduleReconnect(card, gen);
      return;
    }

    ws.binaryType = 'arraybuffer';
    card.ws = ws;
    card.wsState = 'connecting';
    card.gotFrameSinceOpen = false;
    updateOverlay(card);

    ws.onopen = function () {
      if (card.gen !== gen || card.ws !== ws) return;
      card.wsState = 'open';
      updateOverlay(card);
    };
    ws.onmessage = function (event) {
      if (card.gen !== gen || card.ws !== ws) return;
      handleSocketMessage(card, event.data);
    };
    ws.onerror = function () {
      if (card.gen !== gen || card.ws !== ws) return;
      card.lastError = '画面连接异常';
    };
    ws.onclose = function () {
      if (card.gen !== gen || card.ws !== ws) return;
      card.ws = null;
      card.wsState = 'closed';
      card.configToken = (card.configToken || 0) + 1;
      card.configuring = false;
      card.metaKey = '';
      clearPendingChunks(card);
      closeDecoder(card);
      if (!card.running) return;
      card.failures += 1;
      card.notice = '画面重连中…';
      updateOverlay(card);
      scheduleReconnect(card, gen);
    };
  }

  function scheduleReconnect(card, gen) {
    if (!secure || !card.running || card.gen !== gen || !card.online || !pageVisible) return;
    if (card.retryTimer) return;
    var index = Math.min(card.reconnectAttempt, RECONNECT_DELAYS.length - 1);
    var delay = RECONNECT_DELAYS[index];
    card.reconnectAttempt += 1;
    card.reconnects += 1;
    card.retryTimer = setTimeout(function () {
      card.retryTimer = null;
      connectStream(card, gen);
    }, delay);
  }

  function closeSocket(card) {
    var ws = card.ws;
    card.ws = null;
    card.wsState = 'closed';
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try { ws.close(); } catch (err) { /* ignore */ }
  }

  /* ---------- 解码器配置 ----------
     prefer-hardware 在无 GPU / 无硬解的环境里 isConfigSupported() 会返回 false，
     所以先异步探测再 configure；探测窗口内到达的帧先入队，configure 完成后
     从第一个关键帧开始补喂，避免 "meta 到了但首帧被丢" 一直黑到下一个 IDR。 */

  function buildCodecConfig(codec, width, height, hardware) {
    var config = {
      codec: codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
      avc: { format: 'annexb' }
    };
    if (hardware) config.hardwareAcceleration = hardware;
    return config;
  }

  function checkConfigSupport(config) {
    if (typeof window.VideoDecoder.isConfigSupported !== 'function') {
      return Promise.resolve(config);
    }
    return window.VideoDecoder.isConfigSupported(config).then(function (result) {
      return result && result.supported ? config : null;
    }).catch(function () { return null; });
  }

  function beginConfigure(card, codec, width, height) {
    closeDecoder(card);
    clearPendingChunks(card);
    card.metaKey = codec + ':' + width + 'x' + height;
    card.configuring = true;
    card.configToken = (card.configToken || 0) + 1;
    var token = card.configToken;
    var gen = card.gen;
    function alive() {
      return card.gen === gen && card.configToken === token && card.running;
    }
    var primary = card.forceSoftware ? 'no-preference' : 'prefer-hardware';
    checkConfigSupport(buildCodecConfig(codec, width, height, primary)).then(function (config) {
      if (config) return config;
      if (primary === 'no-preference') return null;
      return checkConfigSupport(buildCodecConfig(codec, width, height, 'no-preference'));
    }).then(function (config) {
      if (!alive()) return;
      card.configuring = false;
      if (!config) {
        reportDecoderFailure(card, new Error('浏览器不支持该编码配置（' + codec + '，' + width + '×' + height + '）'));
        clearPendingChunks(card);
        return;
      }
      installDecoder(card, config);
    }).catch(function (err) {
      if (!alive()) return;
      card.configuring = false;
      reportDecoderFailure(card, err);
      clearPendingChunks(card);
    });
  }

  function installDecoder(card, config) {
    var decoder = null;
    try {
      decoder = spawnDecoder(card, config);
    } catch (err) {
      if (config.hardwareAcceleration !== 'no-preference') {
        var retry = buildCodecConfig(config.codec, config.codedWidth, config.codedHeight, 'no-preference');
        try {
          decoder = spawnDecoder(card, retry);
          config = retry;
        } catch (err2) {
          reportDecoderFailure(card, err2);
          clearPendingChunks(card);
          return;
        }
      } else {
        reportDecoderFailure(card, err);
        clearPendingChunks(card);
        return;
      }
    }
    card.decoder = decoder;
    card.decoderCodec = config.codec;
    card.decoderW = config.codedWidth;
    card.decoderH = config.codedHeight;
    card.decoderHardware = config.hardwareAcceleration || '';
    card.lastError = '';
    card.mode = 'scrcpy';
    card.notice = '';
    updateStreamInfo(card);
    updateOverlay(card);
    flushPendingChunks(card);
  }

  function spawnDecoder(card, config) {
    var holder = { decoder: null };
    var decoder = new window.VideoDecoder({
      output: function (frame) { onDecodedFrame(card, holder.decoder, frame); },
      error: function (err) { onDecoderError(card, holder.decoder, err); }
    });
    holder.decoder = decoder;
    try {
      decoder.configure(config);
    } catch (err) {
      try { decoder.close(); } catch (closeErr) { /* ignore */ }
      throw err;
    }
    return decoder;
  }

  function reportDecoderFailure(card, err) {
    card.decoderCodec = '';
    card.decoderW = 0;
    card.decoderH = 0;
    /* 清掉 metaKey：后续帧不再往队列里堆（配置已失败，等下一次带 codec 的 meta）。 */
    card.metaKey = '';
    card.lastError = '视频解码初始化失败：' + (err && err.message ? err.message : err);
    card.notice = card.lastError;
    card.mode = 'error';
    updateStreamInfo(card);
    updateOverlay(card);
  }

  function closeDecoder(card) {
    if (card.pendingRaf) {
      try { cancelAnimationFrame(card.pendingRaf); } catch (err) { /* ignore */ }
      card.pendingRaf = 0;
    }
    if (card.pendingFrame) {
      try { card.pendingFrame.close(); } catch (err) { /* ignore */ }
      card.pendingFrame = null;
    }
    var decoder = card.decoder;
    card.decoder = null;
    card.decoderCodec = '';
    card.decoderW = 0;
    card.decoderH = 0;
    card.decoderHardware = '';
    if (decoder) {
      try { decoder.close(); } catch (err) { /* ignore */ }
    }
  }

  function clearPendingChunks(card) {
    card.pendingChunks = [];
    card.pendingBytes = 0;
  }

  function enqueueChunk(card, type, timestamp, payload) {
    var maxBytes = 8 * 1024 * 1024;
    var maxFrames = 180;
    while (card.pendingChunks.length &&
           (card.pendingChunks.length >= maxFrames || card.pendingBytes + payload.length > maxBytes)) {
      var dropped = card.pendingChunks.shift();
      card.pendingBytes -= dropped.data.length;
      card.droppedFrames += 1;
    }
    card.pendingChunks.push({ type: type, timestamp: timestamp, data: payload.slice() });
    card.pendingBytes += payload.length;
  }

  function flushPendingChunks(card) {
    var chunks = card.pendingChunks;
    card.pendingChunks = [];
    card.pendingBytes = 0;
    if (!chunks.length) return;
    var start = -1;
    for (var i = 0; i < chunks.length; i += 1) {
      if (chunks[i].type === 'key') { start = i; break; }
    }
    if (start < 0) {
      card.droppedFrames += chunks.length;
      return;
    }
    for (i = start; i < chunks.length; i += 1) {
      decodeChunk(card, chunks[i].type, chunks[i].timestamp, chunks[i].data);
    }
  }

  function decodeChunk(card, type, timestamp, data) {
    var decoder = card.decoder;
    if (!decoder || decoder.state !== 'configured') {
      card.droppedFrames += 1;
      return;
    }
    if (typeof window.EncodedVideoChunk !== 'function') return;
    /* RESET_VIDEO / 重连后 pts 可能回退或重复，VideoDecoder 对非单调时间戳
       会报错；这里保证同一个 card 内时间戳严格递增。 */
    var ts = Number(timestamp);
    if (!Number.isFinite(ts)) ts = 0;
    ts = Math.max(Math.round(ts), (card.decodeTs || 0) + 1);
    card.decodeTs = ts;
    try {
      decoder.decode(new window.EncodedVideoChunk({
        type: type,
        timestamp: ts,
        data: data
      }));
    } catch (err) {
      card.lastError = '画面解码失败：' + (err && err.message ? err.message : err);
      card.failures += 1;
      updateOverlay(card);
      forceReconnect(card);
    }
  }

  function forceReconnect(card) {
    if (!card.running) return;
    card.configToken = (card.configToken || 0) + 1;
    card.configuring = false;
    card.metaKey = '';
    clearPendingChunks(card);
    closeSocket(card);
    closeDecoder(card);
    card.notice = '画面重连中…';
    updateOverlay(card);
    scheduleReconnect(card, card.gen);
  }

  /* ---------- WebSocket 消息 ---------- */

  function handleSocketMessage(card, data) {
    if (typeof data === 'string') {
      handleTextMessage(card, data);
      return;
    }
    if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
      handleBinaryFrame(card, data);
    }
  }

  function handleTextMessage(card, text) {
    var message;
    try { message = JSON.parse(text); } catch (err) { return; }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'meta') handleMeta(card, message);
    else if (message.type === 'state') handleState(card, message);
    else if (message.type === 'error') handleServerError(card, message);
  }

  function handleMeta(card, meta) {
    var codec = String(meta.codec || '');
    /* 服务端刚连接时可能先发一条不带 codec 的 meta；静默等带 codec 的下一条，
       不要在这里报错或把 "正在连接" 变成错误遮罩。 */
    if (!codec) return;
    var width = Math.max(0, Number(meta.width) || 0);
    var height = Math.max(0, Number(meta.height) || 0);

    card.codec = codec;
    card.serverFps = Number(meta.fps) || 0;
    card.bitrate = Number(meta.bitrate) || 0;
    card.phase = 'live';
    card.notice = '';
    card.mode = 'scrcpy';

    if (width && height) {
      card.canvasW = width;
      card.canvasH = height;
      var canvas = card.refs.canvas;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      var ratio = width / height;
      if (!card.frameRatio || Math.abs(card.frameRatio - ratio) > 0.004) {
        card.frameRatio = ratio;
        fitCanvas(card);
      }
    }
    updateStreamInfo(card);
    updateOverlay(card);

    if (!width || !height) {
      card.lastError = '服务端下发的编码参数不完整';
      card.notice = '画面参数异常：' + card.lastError;
      updateOverlay(card);
      return;
    }
    /* 刚连上时服务端可能先发一条“宽高已知、codec 还没解析出来”的 meta，
       随后 config 到达会再发一条带 codec 的 meta；这里静默等待，不要闪错误。 */
    if (!codec) return;
    var metaKey = codec + ':' + width + 'x' + height;
    if (card.metaKey === metaKey &&
        (card.configuring || (card.decoder && card.decoder.state === 'configured'))) {
      return;
    }
    beginConfigure(card, codec, width, height);
  }

  function handleState(card, message) {
    var phase = String(message.phase || '');
    card.phase = phase;
    if (phase === 'live') {
      card.notice = '';
      if (card.frames) card.mode = 'scrcpy';
    } else if (phase === 'restarting') {
      card.notice = message.message ? String(message.message) : '画面重连中…';
      card.mode = 'starting';
    } else if (phase === 'starting') {
      if (card.frames) {
        card.mode = 'scrcpy';
      } else {
        card.mode = 'starting';
        card.notice = message.message ? String(message.message) : '正在连接画面…';
      }
    }
    updateStreamInfo(card);
    updateOverlay(card);
  }

  function handleServerError(card, message) {
    var detail = String(message.message || '采集异常');
    card.lastError = detail;
    card.notice = '采集异常：' + detail;
    updateOverlay(card);
  }

  function handleBinaryFrame(card, buffer) {
    if (buffer.byteLength < FRAME_HEADER_BYTES) return;
    var view = new DataView(buffer);
    if (view.getUint32(0) !== FRAME_MAGIC) return;

    var kind = view.getUint8(4);
    var flags = view.getUint8(5);
    var seq = view.getUint32(8);
    var pts = view.getUint32(12) * 4294967296 + view.getUint32(16);
    var size = view.getUint32(20);
    if (size > buffer.byteLength - FRAME_HEADER_BYTES) return;

    card.seq = seq;
    card.lastPts = pts;

    if (kind === 1) {
      /* SPS/PPS：正式解码用 meta.codec + annexb，这里只做记录。 */
      card.configPackets = (card.configPackets || 0) + 1;
      card.lastConfigAt = Date.now();
      return;
    }
    if (kind !== 0) return;
    if (typeof window.EncodedVideoChunk !== 'function') return;

    var payload = new Uint8Array(buffer, FRAME_HEADER_BYTES, size);
    var type = (flags & 1) ? 'key' : 'delta';
    var decoder = card.decoder;
    if (!decoder || decoder.state !== 'configured') {
      if (card.configuring || card.metaKey) {
        /* meta 已到、isConfigSupported/configure 还没完成：先入队，完成后
           从第一个关键帧补喂，避免丢掉新观众接入时的首个 IDR 而长时间黑屏。 */
        enqueueChunk(card, type, pts, payload);
      } else {
        card.droppedFrames += 1;
      }
      return;
    }
    decodeChunk(card, type, pts, payload);
  }

  /* ---------- 解码输出与绘制 ---------- */

  function onDecodedFrame(card, decoder, frame) {
    if (card.decoder !== decoder || !card.running) {
      try { frame.close(); } catch (err) { /* ignore */ }
      return;
    }
    card.frames += 1;
    if (!card.gotFrameSinceOpen) {
      card.gotFrameSinceOpen = true;
      /* 只有真正解出画面才重置退避，避免 "连上就断" 的 1 秒抖动循环。 */
      card.reconnectAttempt = 0;
    }
    card.lastFrameAt = Date.now();
    card.failures = 0;
    card.stopReason = '';
    card.mode = 'scrcpy';
    card.notice = '';
    if (card.pendingFrame) {
      try { card.pendingFrame.close(); } catch (err) { /* ignore */ }
    }
    card.pendingFrame = frame;
    if (!card.pendingRaf) {
      card.pendingRaf = requestAnimationFrame(function () {
        card.pendingRaf = 0;
        drawPendingFrame(card);
      });
    }
    updateOverlay(card);
  }

  function drawPendingFrame(card) {
    var frame = card.pendingFrame;
    card.pendingFrame = null;
    if (!frame) return;

    var canvas = card.refs.canvas;
    var width = frame.displayWidth || frame.codedWidth || 0;
    var height = frame.displayHeight || frame.codedHeight || 0;
    if (width && height && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
    if (!card.ctx) card.ctx = canvas.getContext('2d');
    if (card.ctx && width && height) {
      try {
        card.ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
      } catch (err) {
        card.lastError = '画面绘制失败：' + (err && err.message ? err.message : err);
      }
    }
    try { frame.close(); } catch (err) { /* ignore */ }

    var now = Date.now();
    if (!card.fpsAt) { card.fpsAt = now; card.fpsFrames = 0; }
    card.fpsFrames += 1;
    if (now - card.fpsAt >= 1000) {
      card.fps = card.fpsFrames * 1000 / (now - card.fpsAt);
      card.fpsFrames = 0;
      card.fpsAt = now;
    }
    var ratio = canvas.width && canvas.height ? canvas.width / canvas.height : 0;
    if (ratio && (!card.frameRatio || Math.abs(card.frameRatio - ratio) > 0.004)) {
      card.frameRatio = ratio;
      fitCanvas(card);
    }
    card.canvasW = canvas.width;
    card.canvasH = canvas.height;
    updateStreamInfo(card);
  }

  function onDecoderError(card, decoder, err) {
    if (card.decoder !== decoder) return;
    if (card.decoderHardware === 'prefer-hardware') {
      /* 某些平台 configure() 接受 prefer-hardware 后才异步报不支持；
         记住这次失败，下一条连接直接走 no-preference，避免反复重建。 */
      card.forceSoftware = true;
    }
    card.lastError = '视频解码错误：' + (err && err.message ? err.message : err);
    card.failures += 1;
    card.notice = '画面解码失败，正在重连…';
    updateOverlay(card);
    forceReconnect(card);
  }

  function debugCardsSnapshot() {
    var out = {};
    Object.keys(cards).forEach(function (key) {
      var card = cards[key];
      var queue = 0;
      try { queue = card.decoder ? card.decoder.decodeQueueSize : 0; } catch (err) { queue = 0; }
      out[key] = {
        wsState: card.wsState || 'closed',
        codec: card.codec || '',
        width: card.canvasW || (card.refs.canvas ? card.refs.canvas.width : 0),
        height: card.canvasH || (card.refs.canvas ? card.refs.canvas.height : 0),
        frames: card.frames || 0,
        fps: Math.round((card.fps || 0) * 10) / 10,
        decodeQueue: queue,
        reconnects: card.reconnects || 0,
        lastError: card.lastError || '',
        mode: card.mode || ''
      };
    });
    return out;
  }

  function setOverlay(card, text) {
    var value = text ? String(text) : '';
    if (card.overlayText === value) return;
    card.overlayText = value;
    if (!card.refs.overlay) return;
    if (value) {
      card.refs.overlay.textContent = value;
      card.refs.overlay.classList.remove('hidden');
    } else {
      card.refs.overlay.classList.add('hidden');
    }
  }

  function secureOverlayText() {
    return location.protocol === 'https:'
      ? '浏览器不支持 WebCodecs（请升级 Chrome/Edge）'
      : '需要 HTTPS 安全上下文';
  }

  function updateOverlay(card) {
    var hasFrame = Boolean(card.lastFrameAt);
    var text = '';
    if (!secure) {
      /* 没有 WebCodecs 就没有画面；先给出可操作的提示，而不是一直转圈。 */
      text = secureOverlayText();
    } else if (!card.online) {
      var state = String((card.device && card.device.state) || '').toLowerCase();
      if (state === 'unauthorized') text = '设备未授权：请在手机屏幕上允许 USB 调试';
      else if (state === 'offline') text = '设备离线';
      else if (state) text = '设备状态：' + card.device.state;
      else text = '设备不可用';
    } else if (card.notice) {
      /* 重连/启动/服务端错误：最后一帧仍留在 canvas 上，只盖一层文字提示。 */
      text = card.notice;
    } else if (hasFrame) {
      // Once a picture is visible, never cover it with an overlay again.
      // Stale stills stay on screen while the pipeline reconnects.
      text = '';
    } else if (card.display && card.display.stream && card.display.stream.error) {
      text = '采集异常：' + card.display.stream.error;
    } else if (card.stopReason) {
      text = card.stopReason;
    } else if (card.failures >= FRAME_FAIL_LIMIT) {
      text = '画面中断，正在重试…';
    } else if (card.display && card.display.stream &&
               card.display.stream.active === false && card.display.stream.ready === false) {
      text = '画面未启动';
    } else {
      text = '正在连接画面…';
    }
    setOverlay(card, text);
  }

  function updateStreamInfo(card) {
    if (!card.refs.stream) return;
    if (!card.online) {
      setText(card.refs.stream, '离线');
      return;
    }
    var parts = [];
    var mode = modeLabel(card.mode || (card.stream && card.stream.mode));
    if (mode) parts.push(mode);
    var fps = card.fps;
    if (!fps && card.stream && Number(card.stream.fps) > 0) fps = Number(card.stream.fps);
    if (fps > 0) parts.push((Math.round(fps * 10) / 10) + ' fps');
    else parts.push('— fps');
    setText(card.refs.stream, parts.join(' · '));
  }

  /* ---------- 输入控制 ---------- */

  function controlAllowed(card) {
    return CONTROL && card.online;
  }

  function sendInput(card, payload) {
    if (!CONTROL) return;
    var ws = card.ws;
    /* 连接尚未就绪时静默忽略：拖动/连点不该因为重连窗口而刷错误提示。 */
    if (!ws || ws.readyState !== 1) return;
    var message = { type: 'input', action: payload.action };
    var fields = ['phase', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'durationMs', 'key', 'text'];
    for (var i = 0; i < fields.length; i += 1) {
      var name = fields[i];
      if (payload[name] !== undefined && payload[name] !== null) message[name] = payload[name];
    }
    try {
      ws.send(JSON.stringify(message));
      debugState.inputSent += 1;
    } catch (err) {
      card.lastError = '控制指令发送失败：' + (err && err.message ? err.message : err);
    }
  }

  function sendTouch(card, phase, point) {
    if (!controlAllowed(card)) return;
    sendInput(card, { action: 'touch', phase: phase, x: point.x, y: point.y });
  }

  function sendKey(card, key) {
    if (!controlAllowed(card)) return;
    sendInput(card, { action: 'key', key: key });
  }

  function pointFor(card, clientX, clientY) {
    var canvas = card.refs.canvas;
    var rect = canvas.getBoundingClientRect();
    var rx = rect.width ? (clientX - rect.left) / rect.width : 0;
    var ry = rect.height ? (clientY - rect.top) / rect.height : 0;
    rx = Math.min(1, Math.max(0, rx));
    ry = Math.min(1, Math.max(0, ry));
    var dw = card.nativeW || canvas.width || 0;
    var dh = card.nativeH || canvas.height || 0;
    return { x: Math.round(rx * dw), y: Math.round(ry * dh) };
  }

  function bindPointer(card) {
    var canvas = card.refs.canvas;
    canvas.addEventListener('pointerdown', function (e) { onPointerDown(card, e); });
    canvas.addEventListener('pointermove', function (e) { onPointerMove(card, e); });
    canvas.addEventListener('pointerup', function (e) { onPointerUp(card, e); });
    canvas.addEventListener('pointercancel', function (e) { onPointerCancel(card, e); });
    canvas.addEventListener('mousedown', function (e) {
      if (e.button === 1) e.preventDefault();
    });
    canvas.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      sendKey(card, 'BACK');
    });
    canvas.addEventListener('auxclick', function (e) {
      if (e.button !== 1) return;
      e.preventDefault();
      sendKey(card, 'HOME');
    });
    canvas.addEventListener('wheel', function (e) { onWheel(card, e); }, { passive: false });
  }

  function onPointerDown(card, e) {
    if (!controlAllowed(card)) return;
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    card.el.focus({ preventScroll: true });
    try { card.refs.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    var point = pointFor(card, e.clientX, e.clientY);
    card.pointer = {
      id: e.pointerId,
      lastPoint: point
    };
    sendTouch(card, 'down', point);
  }

  function onPointerMove(card, e) {
    var pointer = card.pointer;
    if (!pointer || pointer.id !== e.pointerId) return;
    e.preventDefault();
    pointer.lastPoint = pointFor(card, e.clientX, e.clientY);
    /* 不再节流：WS 一条消息约 40 字节，pointermove 原速直发，
       服务端按 120Hz 上限合并即可，拖动才能真正跟手。 */
    sendTouch(card, 'move', pointer.lastPoint);
  }

  function onPointerUp(card, e) {
    var pointer = card.pointer;
    if (!pointer || pointer.id !== e.pointerId) return;
    card.pointer = null;
    try { card.refs.canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    sendTouch(card, 'up', pointFor(card, e.clientX, e.clientY));
  }

  function onPointerCancel(card, e) {
    var pointer = card.pointer;
    if (!pointer || pointer.id !== e.pointerId) return;
    card.pointer = null;
    sendTouch(card, 'cancel', pointer.lastPoint);
  }

  function onWheel(card, e) {
    if (!controlAllowed(card)) return;
    e.preventDefault();
    card.wheelDelta = (card.wheelDelta || 0) + e.deltaY;
    card.wheelPoint = pointFor(card, e.clientX, e.clientY);
    if (card.wheelTimer) clearTimeout(card.wheelTimer);
    card.wheelTimer = setTimeout(function () {
      card.wheelTimer = null;
      var delta = card.wheelDelta;
      card.wheelDelta = 0;
      if (!delta || !controlAllowed(card)) return;
      var dw = card.nativeW || card.refs.canvas.width;
      var dh = card.nativeH || card.refs.canvas.height;
      if (!dw || !dh) return;
      var x = card.wheelPoint ? card.wheelPoint.x : Math.round(dw / 2);
      var yBottom = Math.round(dh * 0.72);
      var yTop = Math.round(dh * 0.28);
      var y1 = yBottom;
      var y2 = yTop;
      if (delta < 0) { y1 = yTop; y2 = yBottom; }
      sendInput(card, {
        action: 'swipe',
        x1: x, y1: y1, x2: x, y2: y2,
        durationMs: 220
      });
    }, WHEEL_DEBOUNCE_MS);
  }

  function bindControls(card) {
    card.refs.controls.addEventListener('click', function (e) {
      var button = e.target.closest ? e.target.closest('button') : null;
      if (!button || button.disabled) return;
      var key = button.getAttribute('data-key');
      if (key) { sendKey(card, key); return; }
      var action = button.getAttribute('data-action');
      if (action === 'keyboard') openKeyboardModal(card);
      else if (action === 'snapshot') downloadSnapshot(card);
      else if (action === 'fullscreen') toggleFullscreen(card);
      else if (action === 'rotate') toggleRotation(card);
    });
  }

  function bindKeyboard(card) {
    card.el.addEventListener('keydown', function (e) {
      if (!controlAllowed(card)) return;
      if (document.querySelector('.modal-overlay')) return;
      var target = e.target;
      if (target && target.closest && target.closest('button, input, textarea, select, a')) return;
      var key = keyForEvent(e);
      if (!key) return;
      e.preventDefault();
      sendKey(card, key);
    });
  }

  function keyForEvent(e) {
    var map = {
      'Escape': 'BACK',
      'Home': 'HOME',
      'Enter': 'DPAD_CENTER',
      'Backspace': 'DEL',
      'Delete': 'DEL',
      'ArrowUp': 'DPAD_UP',
      'ArrowDown': 'DPAD_DOWN',
      'ArrowLeft': 'DPAD_LEFT',
      'ArrowRight': 'DPAD_RIGHT',
      '+': 'VOLUME_UP',
      '=': 'VOLUME_UP',
      '-': 'VOLUME_DOWN',
      '_': 'VOLUME_DOWN'
    };
    return map[e.key] || null;
  }

  function updateControlState(card) {
    var disableControl = !CONTROL || !card.online;
    Array.prototype.forEach.call(
      card.refs.controls.querySelectorAll('button[data-key], button[data-action="keyboard"]'),
      function (button) { button.disabled = disableControl; }
    );
    var snapshotBtn = card.refs.controls.querySelector('button[data-action="snapshot"]');
    if (snapshotBtn) snapshotBtn.disabled = !card.online;
    var rotateBtn = card.refs.controls.querySelector('button[data-action="rotate"]');
    if (rotateBtn) {
      rotateBtn.disabled = !card.online || !CONTROL;
      setText(rotateBtn, card.orientation === 'landscape' ? '⟲ 竖屏' : '⟳ 横屏');
      rotateBtn.title = card.orientation === 'landscape'
        ? '切换回竖屏' : '切换为横屏（会临时关闭手机自动旋转）';
    }
    card.el.classList.toggle('readonly', !CONTROL);
    setText(card.refs.hint, CONTROL
      ? '单击=点击 · 按住拖动=实时拖动 · 长按=长按 · 滚轮=上下滑 · 右键=返回 · 中键=主页'
      : '只读模式：当前账号没有 screen.control 权限，无法发送点击与按键。');
  }

  /* ---------- 弹窗 / 截图 / 全屏 ---------- */

  function openKeyboardModal(card) {
    if (!controlAllowed(card)) {
      Portal.toast('当前账号没有控制权限', 'warn');
      return;
    }
    var html = [
      '<div class="modal narrow"><form id="screenTextForm">',
      '<div class="modal-head"><h3>发送键盘文本</h3><button type="button" class="icon-btn" data-close>✕</button></div>',
      '<div class="modal-body">',
      '<label class="field"><span>文本内容</span>',
      '<textarea name="text" rows="4" autocomplete="off" placeholder="输入要发送到设备的文本…"></textarea>',
      '<div class="hint">仅支持 ASCII 字符（字母、数字、英文标点）；中文请在设备端切换输入法。换行会作为回车键发送。</div></label>',
      '</div>',
      '<div class="modal-foot"><button type="button" class="ghost" data-close>取消</button>',
      '<button type="submit">发送文本</button></div>',
      '</form></div>'
    ].join('');
    Portal.openModal(html, {
      onMount: function (overlay, close) {
        var form = overlay.querySelector('#screenTextForm');
        var textarea = form.querySelector('textarea');
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var text = String(textarea.value || '');
          if (!text) {
            Portal.toast('请输入要发送的文本', 'warn');
            return;
          }
          var lines = text.split(/\r?\n/);
          lines.forEach(function (line, index) {
            if (index > 0) sendKey(card, 'ENTER');
            if (line) sendInput(card, { action: 'text', text: line });
          });
          close();
          Portal.toast('文本已发送', 'success');
        });
      }
    });
  }

  function downloadSnapshot(card) {
    if (!card.online) {
      Portal.toast('设备离线，无法截图', 'warn');
      return;
    }
    var url = Portal.withBase('/api/screen/snapshot?serial=' + encodeURIComponent(card.serial) +
      '&display=' + encodeURIComponent(String(card.displayId)));
    var stamp = new Date().toISOString().replace(/[:.]/g, '-');
    var link = document.createElement('a');
    link.href = url;
    link.download = 'screen-' + sanitizeFileName(card.serial) + '-' +
      sanitizeFileName(card.displayId) + '-' + stamp + '.png';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    Portal.toast('已开始下载全分辨率截图', 'success');
  }

  /* 横竖屏切换。
     进入横屏时记下手机原本的自动旋转状态，切换回竖屏时还原，
     避免改变用户手机的习惯设置。 */
  async function toggleRotation(card) {
    if (!card.online) { Portal.toast('设备离线，无法切换方向', 'warn'); return; }
    var button = card.refs.controls.querySelector('button[data-action="rotate"]');
    if (button && button.disabled) return;
    var target = card.orientation === 'landscape' ? 'portrait' : 'landscape';
    if (button) { button.disabled = true; setText(button, target === 'landscape' ? '⟳ 切换中…' : '⟲ 切换中…'); }
    try {
      var payload = { serial: card.serial, orientation: target };
      if (target === 'portrait' && card.autoRotateBefore != null) {
        payload.restoreAutoRotate = card.autoRotateBefore === true;
      }
      var data = await Portal.api('/api/screen/rotation', { method: 'POST', body: payload });
      var after = (data && data.after) || {};
      card.orientation = after.orientation || target;
      if (target === 'landscape') {
        // 记住进入横屏前的自动旋转设置，供切回时还原。
        if (card.autoRotateBefore == null && data && data.before) {
          card.autoRotateBefore = data.before.autoRotate === true;
        }
      } else {
        card.autoRotateBefore = null;
      }
      if (after.orientation !== target) {
        Portal.toast('方向已下发，但设备未切换，可能被当前应用锁定', 'warn', '横竖屏');
      } else {
        Portal.toast(target === 'landscape' ? '已切换为横屏' : '已切换为竖屏', 'success', '横竖屏');
      }
      // 画面尺寸会变化，重新适配画布并刷新一次设备信息以同步尺寸。
      card.frameRatio = 0;
      updateControlState(card);
      fitAll();
      loadDevices(true);
    } catch (err) {
      Portal.toast(err.message || '切换方向失败', 'error', '横竖屏');
      if (button) button.disabled = false;
      updateControlState(card);
    }
  }

  function toggleFullscreen(card) {
    if (document.fullscreenElement === card.el) {
      if (document.exitFullscreen) document.exitFullscreen();
      return;
    }
    if (card.el.requestFullscreen) {
      card.el.requestFullscreen().then(function () {
        fitCanvas(card);
      }).catch(function (err) {
        Portal.toast('无法进入全屏：' + (err.message || '浏览器限制'), 'error');
      });
    } else {
      Portal.toast('当前浏览器不支持全屏', 'warn');
    }
  }

  function onFullscreenChange() {
    Object.keys(cards).forEach(function (key) {
      var card = cards[key];
      var button = card.refs.controls.querySelector('button[data-action="fullscreen"]');
      if (button) setText(button, document.fullscreenElement === card.el ? '✕ 退出全屏' : '⛶ 全屏');
      fitCanvas(card);
    });
    setTimeout(fitAll, 60);
  }

  /* ---------- 定时刷新 ---------- */

  function tick() {
    Object.keys(cards).forEach(function (key) {
      var card = cards[key];
      if (card.fps && card.lastFrameAt && Date.now() - card.lastFrameAt > 3000) card.fps = 0;
      updateStreamInfo(card);
      if (!card.online || !pageVisible) {
        if (card.running) stopFrameLoop(card);
      } else if (!card.running && Date.now() >= (card.restartAt || 0)) {
        startFrameLoop(card);
      }
      updateOverlay(card);
    });
  }

  function onVisibilityChange() {
    pageVisible = !document.hidden;
    if (!pageVisible) {
      Object.keys(cards).forEach(function (key) { stopFrameLoop(cards[key]); });
      return;
    }
    Object.keys(cards).forEach(function (key) {
      var card = cards[key];
      if (card.online) {
        card.restartAt = 0;
        startFrameLoop(card);
      }
    });
    loadDevices(false);
  }

  /* ---------- 初始化 ---------- */

  /* WebCodecs 只在 secure context 可用；HTTP 局域网入口给出可操作的 HTTPS 提示。
     横幅只创建一次，落在 #page 内、#screenGrid 之前。 */
  function secureDirectUrl() {
    var base = typeof SERVER_BASE === 'string' ? SERVER_BASE.replace(/\/+$/, '') : '';
    if (base && base.charAt(0) !== '/') base = '/' + base;
    return 'https://' + location.hostname + ':' + HTTPS_PORT + base + '/';
  }

  function securePublicUrl() {
    if (!PUBLIC_HTTPS_URL) return '';
    return PUBLIC_HTTPS_URL.replace(/\/+$/, '') + '/';
  }

  /* WebCodecs 只在 secure context 可用；HTTP 局域网入口给出可操作的 HTTPS 提示。
     横幅只创建一次；如果随后从 /devices 拿到了 publicHttpsUrl（例如 Caddy 的
     /scrcpy2 可信入口），会重建一次以优先展示它。 */
  function installSecureNotice() {
    if (secure) return;
    var page = document.getElementById('page');
    if (!page) return;

    var publicUrl = securePublicUrl();
    var directUrl = secureDirectUrl();
    var signature = (publicUrl || '') + '|' + HTTPS_PORT + '|' + SERVER_BASE;
    if (secureNoticeEl && secureNoticeEl.parentNode) {
      if (secureNoticeEl.getAttribute('data-public') === signature) return;
      secureNoticeEl.parentNode.removeChild(secureNoticeEl);
      secureNoticeEl = null;
    }

    var existing = document.getElementById('screenSecureNotice');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    var notice = document.createElement('div');
    notice.id = 'screenSecureNotice';
    notice.className = 'notice warn';
    notice.setAttribute('role', 'alert');
    notice.setAttribute('data-public', signature);

    if (location.protocol === 'https:') {
      notice.appendChild(document.createTextNode(
        '当前浏览器不支持 WebCodecs（H.264 硬解），无法建立低延迟投屏。请升级 Chrome / Edge（94 及以上）后重试。'
      ));
    } else {
      var target = publicUrl || directUrl;
      notice.appendChild(document.createTextNode(
        '当前通过 HTTP 访问，浏览器禁用了 WebCodecs（H.264 硬解），无法建立低延迟投屏。'
      ));
      notice.appendChild(document.createElement('br'));
      notice.appendChild(document.createTextNode('请打开 '));
      var httpsLink = document.createElement('a');
      httpsLink.id = 'screenSecureLink';
      httpsLink.href = target;
      httpsLink.target = '_blank';
      httpsLink.rel = 'noopener noreferrer';
      httpsLink.textContent = target;
      notice.appendChild(httpsLink);
      notice.appendChild(document.createTextNode(publicUrl
        ? ' 使用安全投屏。'
        : ' 使用安全投屏（自签证书，首次访问点「高级 → 继续前往」）。'));

      if (publicUrl) {
        var line = document.createElement('div');
        line.className = 'muted';
        line.appendChild(document.createTextNode('局域网直连：'));
        var direct = document.createElement('a');
        direct.href = directUrl;
        direct.target = '_blank';
        direct.rel = 'noopener noreferrer';
        direct.textContent = directUrl;
        line.appendChild(direct);
        line.appendChild(document.createTextNode('（自签证书，点「高级 → 继续前往」）'));
        notice.appendChild(line);
      }
    }

    var grid = document.getElementById('screenGrid');
    if (grid && grid.parentNode === page) page.insertBefore(notice, grid);
    else page.insertBefore(notice, page.firstChild);
    secureNoticeEl = notice;
  }

  function onRefreshClick() {
    var button = document.getElementById('refreshBtn');
    if (button) button.disabled = true;
    loadDevices(true).then(function (ok) {
      if (button) button.disabled = false;
      if (ok) Portal.toast('设备列表已刷新', 'success');
    });
  }

  Portal.initPage({
    active: 'screen',
    topbarTitle: '易镜',
    topbarSubtitle: 'Easy Android cockpit mirroring',
    require: ['screen.view'],
    onReady: function (state) {
      SERVER_BASE = (state.system && typeof state.system.base === 'string') ? state.system.base : '';
      CONTROL = Portal.has('screen.control');
      gridEl = document.getElementById('screenGrid');
      emptyEl = document.getElementById('screenEmpty');
      adbNoticeEl = document.getElementById('adbNotice');
      adbBadgeEl = document.getElementById('adbBadge');
      readonlyNoticeEl = document.getElementById('readonlyNotice');
      summaryEl = document.getElementById('deviceSummary');
      wideBtn = document.getElementById('wideBtn');

      if (readonlyNoticeEl && !CONTROL) readonlyNoticeEl.classList.remove('hidden');
      installSecureNotice();
      var versionEl = document.getElementById('version');
      if (versionEl) versionEl.textContent = (state.system && state.system.version) || '1.0.1';
      /* 版本号以服务端 /healthz 为准（启动器会把包版本注入 SCRCPY_VERSION）。 */
      Portal.api('/healthz').then(function (info) {
        if (info && info.version && versionEl) versionEl.textContent = info.version;
      }).catch(function () { /* 忽略 */ });

      var refreshBtn = document.getElementById('refreshBtn');
      if (refreshBtn) refreshBtn.addEventListener('click', onRefreshClick);
      if (wideBtn) {
        wideBtn.addEventListener('click', function () {
          applyWideMode(!isWideMode(), true);
        });
      }
      var savedWide = false;
      try { savedWide = window.localStorage.getItem(WIDE_KEY) === '1'; } catch (err) { /* ignore */ }
      applyWideMode(savedWide, false);

      document.addEventListener('visibilitychange', onVisibilityChange);
      document.addEventListener('fullscreenchange', onFullscreenChange);
      window.addEventListener('resize', Portal.debounce(fitAll, 120));

      loadDevices(true);
      devicesPollTimer = setInterval(function () {
        if (!document.hidden) loadDevices(false);
      }, DEVICES_POLL_MS);
      tickTimer = setInterval(tick, 1000);
    }
  });
})();
