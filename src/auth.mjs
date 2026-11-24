import crypto from 'node:crypto';
import config from './config.mjs';
import { HttpError, parseCookies, sendJson } from './http.mjs';

/* ------------------------------------------------------------------------- *
 * 团队鉴权：一个共享口令 + 签名 Cookie，没有账号体系。
 *
 *   SCRCPY_PASSWORD      非空即启用访问口令（空 = 不鉴权）
 *   SCRCPY_READONLY=1    只读模式：可看，不可点击 / 按键 / 开终端
 *   SCRCPY_SESSION_HOURS Cookie 有效期，默认 12 小时
 *
 * 口令校验用固定时间比较；Cookie 是 HMAC 签名串，密钥只存在进程内存里，
 * 服务重启后需要重新登录。登录失败按 IP 限速（5 分钟 8 次）。
 * ------------------------------------------------------------------------- */

const COOKIE_NAME = 'scrcpy_session';
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const FAIL_LIMIT = 8;

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function redirect(res, location, extraHeaders) {
  res.writeHead(303, Object.assign({
    Location: location,
    'Cache-Control': 'no-store',
    'Content-Length': 0,
  }, extraHeaders || {}));
  res.end();
}

function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return forwarded === 'https';
}

function readForm(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const type = String(req.headers['content-type'] || '');
      if (type && !type.includes('application/x-www-form-urlencoded')) {
        reject(new HttpError(415, '请用表单提交口令'));
        return;
      }
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

function sameSecret(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest();
  const right = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(left, right);
}

function loginPage(title, subtitle, error) {
  const errorText = error === '2'
    ? '尝试次数过多，请 5 分钟后再试。'
    : error === '1' ? '口令不正确，请重试。' : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>登录 · ${title}</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; display: grid; place-items: center;
    font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #e2e8f0;
    background:
      radial-gradient(900px 500px at 15% 0%, rgba(37, 99, 235, .55), transparent 60%),
      radial-gradient(800px 500px at 90% 100%, rgba(124, 58, 237, .5), transparent 60%),
      #0b1220;
  }
  main { width: min(92vw, 360px); padding: 30px 28px 26px; border-radius: 18px;
         background: rgba(15, 23, 42, .86); border: 1px solid rgba(148, 163, 184, .22);
         box-shadow: 0 24px 70px rgba(0, 0, 0, .45); }
  .mark { width: 46px; height: 46px; border-radius: 12px; margin-bottom: 16px;
          background: linear-gradient(135deg, #2563eb, #7c3aed); position: relative; }
  .mark::before { content: ""; position: absolute; inset: 9px 7px 20px; border: 2.2px solid #fff;
                  border-radius: 4px; }
  .mark::after { content: ""; position: absolute; left: 50%; bottom: 7px; width: 14px; height: 14px;
                 margin-left: -7px; border: 2.2px solid #fff; border-radius: 50%; }
  h1 { margin: 0; font-size: 22px; letter-spacing: .5px; }
  .sub { margin: 4px 0 22px; font-size: 12px; color: #94a3b8; letter-spacing: .3px; }
  label { display: block; font-size: 12.5px; color: #cbd5e1; margin-bottom: 7px; }
  input { width: 100%; padding: 11px 13px; border-radius: 10px; font-size: 23px; letter-spacing: 4px;
          color: #f8fafc; background: rgba(2, 6, 23, .7); border: 1px solid rgba(148, 163, 184, .3);
          outline: none; }
  input:focus { border-color: #818cf8; box-shadow: 0 0 0 3px rgba(129, 140, 248, .18); }
  button { width: 100%; margin-top: 16px; padding: 11px; border: 0; border-radius: 10px;
           font-size: 15px; font-weight: 600; color: #fff; cursor: pointer;
           background: linear-gradient(135deg, #2563eb, #7c3aed); }
  button:hover { filter: brightness(1.08); }
  .err { margin: 14px 0 0; padding: 9px 11px; border-radius: 9px; font-size: 12.5px;
         color: #fecaca; background: rgba(239, 68, 68, .14); border: 1px solid rgba(239, 68, 68, .3); }
  .foot { margin: 18px 0 0; font-size: 11.5px; color: #64748b; line-height: 1.6; }
</style>
</head>
<body>
<main>
  <div class="mark" aria-hidden="true"></div>
  <h1>${title}</h1>
  <p class="sub">${subtitle}</p>
  <form method="post" action="${(config.basePath || '')}/api/auth/login">
    <label for="password">访问口令</label>
    <input id="password" name="password" type="password" inputmode="numeric"
           autocomplete="current-password" autofocus required>
    <button type="submit">进入</button>
    ${errorText ? `<p class="err">${errorText}</p>` : ''}
  </form>
  <p class="foot">口令由管理员在启动器「访问口令」里设置。<br>只读模式下可以观看，但不能操作设备。</p>
</main>
</body>
</html>`;
}

export function createAuth() {
  const enabled = Boolean(config.password);
  const readonly = Boolean(config.readonly);
  const maxAge = Math.max(60, Math.round(Number(config.sessionHours || 12) * 3600));
  const prefix = config.basePath || '';
  const secret = crypto.randomBytes(32);
  const sessions = new Map(); // sessionId -> expiresAt
  const failures = new Map();

  // 登录页本身、健康检查与站点图标不需要口令。
  const publicPaths = new Set([
    '/healthz',
    '/login',
    '/api/auth/login',
    '/api/auth/logout',
    '/favicon.ico',
    '/assets/logo.svg',
  ]);

  function cookie(req, value) {
    const parts = [
      COOKIE_NAME + '=' + value,
      'Path=' + (prefix + '/'),
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=' + (value ? maxAge : 0),
    ];
    if (isHttps(req)) parts.push('Secure');
    return parts.join('; ');
  }

  function signSession(id) {
    return id + '.' + crypto.createHmac('sha256', secret).update(id).digest('base64url');
  }

  function createSession() {
    const id = crypto.randomBytes(18).toString('base64url');
    sessions.set(id, Date.now() + maxAge * 1000);
    return signSession(id);
  }

  function readSessionId(req) {
    const raw = parseCookies(req)[COOKIE_NAME];
    if (!raw) return '';
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return '';
    const id = raw.slice(0, dot);
    const mac = raw.slice(dot + 1);
    const expected = crypto.createHmac('sha256', secret).update(id).digest('base64url');
    if (!sameSecret(mac, expected)) return '';
    return id;
  }

  function isAuthed(req) {
    if (!enabled) return true;
    const id = readSessionId(req);
    if (!id) return false;
    const expiresAt = sessions.get(id);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      sessions.delete(id);
      return false;
    }
    return true;
  }

  function revokeSession(req) {
    const id = readSessionId(req);
    if (id) sessions.delete(id);
  }

  function noteFailure(ip) {
    const now = Date.now();
    const record = failures.get(ip);
    if (!record || now >= record.resetAt) {
      failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS });
      return;
    }
    record.count += 1;
  }

  function isBlocked(ip) {
    const record = failures.get(ip);
    return Boolean(record) && Date.now() < record.resetAt && record.count >= FAIL_LIMIT;
  }

  function clearFailures(ip) {
    failures.delete(ip);
  }

  // 定期清理过期会话与登录失败记录，避免 Map 无限增长。
  setInterval(() => {
    const now = Date.now();
    for (const [id, expiresAt] of sessions) {
      if (now >= expiresAt) sessions.delete(id);
    }
    for (const [ip, record] of failures) {
      if (now >= record.resetAt) failures.delete(ip);
    }
  }, 10 * 60 * 1000).unref?.();

  async function handle(req, res, url) {
    const path = url.pathname;

    if (path === '/login' && req.method === 'GET') {
      if (!enabled || isAuthed(req)) {
        redirect(res, (prefix || '') + '/');
        return true;
      }
      sendHtml(res, 200, loginPage(config.title, 'Easy Android cockpit mirroring',
        url.searchParams.get('e') || ''));
      return true;
    }

    if (path === '/api/auth/login' && req.method === 'POST') {
      if (!enabled) {
        redirect(res, (prefix || '') + '/');
        return true;
      }
      // 限速只按 TCP 对端地址统计，避免伪造 X-Forwarded-For 绕过。
      const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
      if (isBlocked(ip)) {
        redirect(res, prefix + '/login?e=2');
        return true;
      }
      let form;
      try {
        form = await readForm(req);
      } catch {
        redirect(res, prefix + '/login?e=1');
        return true;
      }
      // 固定延迟，降低在线暴力猜测的速率；口令比较本身是固定时间。
      await new Promise((resolve) => setTimeout(resolve, 250));
      const supplied = form.get('password') || '';
      if (!sameSecret(supplied, config.password)) {
        noteFailure(ip);
        redirect(res, prefix + '/login?e=1');
        return true;
      }
      clearFailures(ip);
      redirect(res, (prefix || '') + '/', { 'Set-Cookie': cookie(req, createSession()) });
      return true;
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      revokeSession(req);
      redirect(res, prefix + '/login', { 'Set-Cookie': cookie(req, '') });
      return true;
    }

    return false;
  }

  function guard(req, res, url) {
    if (!enabled || isAuthed(req) || publicPaths.has(url.pathname)) return false;
    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 401, { ok: false, error: '需要访问口令' });
      return true;
    }
    redirect(res, prefix + '/login');
    return true;
  }

  return {
    enabled,
    readonly,
    isAuthed,
    isPublic: (pathname) => publicPaths.has(pathname),
    handle,
    guard,
  };
}

export default { createAuth };
