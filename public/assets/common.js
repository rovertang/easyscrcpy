'use strict';

/* 易镜 EasyScrcpy 前端运行时。
   只保留页面所需的 Portal.api / escapeHtml / debounce / toast / openModal /
   has / initPage；权限由服务端 /api/system 下发（只读模式只有 screen.view）。

   所有接口路径都相对当前页面所在目录解析（base), 从而同时适配
   反代前缀与 /scrcpy 子目录两种入口。 */

var Portal = (function () {
  var state = { system: null, permissions: ['screen.view', 'screen.control'] };

  /* 站点根：location.pathname 形如 /scrcpy/ 或 /scrcpy/screen.html → /scrcpy */
  function basePath() {
    var parts = location.pathname.split('/').filter(Boolean);
    var html = parts.length && parts[parts.length - 1].indexOf('.') >= 0;
    if (html) parts.pop();
    return parts.length ? '/' + parts.join('/') : '';
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function tpl(template, values) {
    var data = values || {};
    return String(template).replace(/\{(\w+)\}/g, function (match, key) {
      if (!Object.prototype.hasOwnProperty.call(data, key)) return match;
      return escapeHtml(data[key]);
    });
  }

  /* 绝对路径统一加站点前缀；已是 http(s) 的原样返回。 */
  function withBase(path) {
    if (/^https?:\/\//i.test(path)) return path;
    if (path.charAt(0) !== '/') return path;
    return basePath() + path;
  }

  function api(path, options) {
    var opts = Object.assign({ credentials: 'same-origin' }, options || {});
    opts.headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined && opts.body !== null &&
        !(opts.body instanceof Blob) && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    return fetch(withBase(path), opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (e) { data = { error: text }; } }
        if (!res.ok) {
          var err = new Error((data && data.error) || ('请求失败（' + res.status + '）'));
          err.status = res.status;
          err.data = data;
          if (res.status === 401) {
            try { location.replace(withBase('/login')); } catch (e) { /* ignore */ }
          }
          throw err;
        }
        return data;
      });
    });
  }

  function has(permission) {
    return state.permissions.indexOf(permission) >= 0;
  }

  function initials(name) {
    var value = String(name || '?').trim();
    return (value.slice(0, 2) || '?').toUpperCase();
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var value = n / 1024;
    var i = 0;
    while (value >= 1024 && i < units.length - 1) { value = value / 1024; i += 1; }
    return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[i];
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function formatDate(ts) {
    if (!ts) return '—';
    var d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function timeAgo(ts) {
    if (!ts) return '—';
    var diff = Date.now() - Number(ts);
    if (diff < 60000) return '刚刚';
    var min = Math.floor(diff / 60000);
    if (min < 60) return min + ' 分钟前';
    var hours = Math.floor(min / 60);
    if (hours < 24) return hours + ' 小时前';
    var days = Math.floor(hours / 24);
    if (days < 30) return days + ' 天前';
    return formatDate(ts);
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, wait);
    };
  }

  /* ---------------- toast ---------------- */

  var toastWrap = null;

  function ensureToastWrap() {
    if (toastWrap) return toastWrap;
    toastWrap = document.createElement('div');
    toastWrap.className = 'toast-wrap';
    document.body.appendChild(toastWrap);
    return toastWrap;
  }

  function toast(message, kind, title) {
    var wrap = ensureToastWrap();
    var el = document.createElement('div');
    el.className = 'toast ' + (kind || 'info');
    el.innerHTML =
      '<div class="toast-head">' + escapeHtml(title || (kind === 'error' ? '出错了' : '提示')) +
      '<button type="button" class="icon-btn" data-close>✕</button></div>' +
      '<div class="toast-body">' + escapeHtml(message) + '</div>';
    wrap.appendChild(el);
    var timer = setTimeout(function () { remove(); }, kind === 'error' ? 6000 : 3200);
    function remove() {
      clearTimeout(timer);
      el.classList.add('hide');
      setTimeout(function () { el.remove(); }, 200);
    }
    el.querySelector('[data-close]').addEventListener('click', remove);
    return { close: remove };
  }

  /* ---------------- modal ---------------- */

  function openModal(html, opts) {
    var options = opts || {};
    var overlay = document.createElement('div');
    overlay.className = 'overlay modal-overlay';
    overlay.innerHTML = '<div class="modal-wrap">' + html + '</div>';
    document.body.appendChild(overlay);

    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (typeof options.onClose === 'function') options.onClose();
    }
    function onKey(e) { if (e.key === 'Escape') close(); }

    overlay.addEventListener('click', function (e) {
      if (e.target === overlay || e.target.closest('[data-close]')) close();
    });
    document.addEventListener('keydown', onKey);
    if (typeof options.onMount === 'function') {
      var modal = overlay.querySelector('.modal') || overlay.querySelector('.modal-wrap');
      options.onMount(modal, close);
    }
    return { close: close };
  }

  function confirmDialog(message, opts) {
    var options = opts || {};
    var html = [
      '<div class="modal narrow"><div class="modal-head"><h3>' +
      escapeHtml(options.title || '请确认') + '</h3></div><div class="modal-body"><p>' +
      escapeHtml(message) + '</p></div><div class="modal-foot"><button type="button" class="ghost" data-close>' +
      escapeHtml(options.cancelText || '取消') + '</button><button type="button" class="' +
      (options.danger ? 'danger' : '') + '" data-ok>' + escapeHtml(options.okText || '确定') +
      '</button></div></div>',
    ].join('');
    return new Promise(function (resolve) {
      var modal = openModal(html, {
        onMount: function (root, close) {
          root.querySelector('[data-ok]').addEventListener('click', function () {
            // 先 resolve(true) 再 close：close() 会触发 onClose 去 resolve(false)，
            // 反过来写的话“确定”永远会被解析成取消。
            resolve(true);
            close();
          });
        },
        onClose: function () { resolve(false); },
      });
      modal.close = modal.close || function () {};
    });
  }

  /* ---------------- 顶栏（无导航菜单，单页应用） ---------------- */

  function renderTopbar(active, options) {
    var mount = document.getElementById('topbar');
    if (!mount) return;
    var opts = options || {};
    var sys = state.system || {};
    var title = opts.title || sys.title || '易镜';
    var subtitle = opts.subtitle || sys.subtitle || 'Easy Android cockpit mirroring';

    mount.innerHTML = [
      '<div class="brand">',
      '  <img class="logo" src="' + escapeHtml(withBase('/assets/logo.svg?v=6')) + '" alt="">',
      '  <span class="brand-text">',
      '    <span class="brand-title">' + escapeHtml(title) + '</span>',
      '    <small class="brand-sub">' + escapeHtml(subtitle) + '</small>',
      '  </span>',
      '</div>',
      '<div class="top-actions" id="topActions"></div>',
    ].join('');
  }

  async function loadSystem() {
    try {
      var sys = await api('/api/system');
      if (sys && sys.ok !== false) {
        state.system = sys;
        if (Array.isArray(sys.permissions)) state.permissions = sys.permissions;
      }
    } catch (error) {
      if (error && error.status === 401) throw error;
    }
  }

  async function initPage(options) {
    var opts = options || {};
    await loadSystem();
    renderTopbar(opts.active, { title: opts.topbarTitle, subtitle: opts.topbarSubtitle });
    // 页面专属的操作区（例如投屏页的全宽/刷新/状态）以 template 提供，挂到顶栏右侧。
    var actionsTpl = document.getElementById('topActionsTemplate');
    var actionsSlot = document.getElementById('topActions');
    if (actionsTpl && actionsSlot) actionsSlot.appendChild(actionsTpl.content.cloneNode(true));

    // 启用访问口令后，在顶栏右侧提供退出入口（纯表单 POST，无需内联脚本）。
    if (state.system && state.system.authEnabled && actionsSlot) {
      var logout = document.createElement('form');
      logout.className = 'logout-form';
      logout.method = 'post';
      logout.action = withBase('/api/auth/logout');
      var logoutBtn = document.createElement('button');
      logoutBtn.type = 'submit';
      logoutBtn.className = 'ghost sm';
      logoutBtn.textContent = '退出';
      logoutBtn.title = '退出登录';
      logout.appendChild(logoutBtn);
      actionsSlot.appendChild(logout);
    }
    var page = document.getElementById('page');
    if (page) page.classList.remove('hidden');
    if (typeof opts.onReady === 'function') await opts.onReady(state);
    return state;
  }

  document.addEventListener('DOMContentLoaded', function () {
    var y = document.getElementById('year');
    if (y) y.textContent = String(new Date().getFullYear());
  });

  return {
    state: state,
    api: api,
    basePath: basePath,
    withBase: withBase,
    has: has,
    tpl: tpl,
    escapeHtml: escapeHtml,
    initials: initials,
    formatBytes: formatBytes,
    formatDate: formatDate,
    timeAgo: timeAgo,
    debounce: debounce,
    toast: toast,
    openModal: openModal,
    confirmDialog: confirmDialog,
    renderTopbar: renderTopbar,
    initPage: initPage,
  };
})();
