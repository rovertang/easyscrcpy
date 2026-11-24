import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import config from './src/config.mjs';
import { ensureTls } from './src/tls.mjs';
import { createAuth } from './src/auth.mjs';
import { attachScreenSocket } from './src/ws.mjs';
import {
  HttpError, sendJson, sendError, safeJoin, serveFile, clientIp, hostAllowed, readJsonBody,
} from './src/http.mjs';
import {
  listDevices, decorateDevices, ensureStream, captureSnapshot, sendInput,
  readRotation, setRotation, shutdownScreen,
} from './src/screen.mjs';

/* ------------------------------------------------------------------------- *
 * 易镜 EasyScrcpy 独立服务 —— H.264 / WebSocket 版。
 *
 * 画面链路：scrcpy-server -> adb reverse -> 本服务透传 H.264 -> WebSocket ->
 * 浏览器 WebCodecs 硬解 -> canvas。服务端不再运行 ffmpeg，也不再做 JPEG 转码。
 *
 * 挂载路径：
 *   默认根路径（/api/screen/*、/assets/*、/screen.html）。Caddy 在外部保留
 *   /scrcpy 前缀、剥除后转发到本服务时，这里仍然按根路径处理。
 *   如果反代不剥前缀，可用 SCRCPY_BASE_PATH 指定前缀，normalizePath()
 *   会把该前缀剥掉，兼容直连 http://host:8090/scrcpy/ 的旧地址。
 *
 * 安全上下文：
 *   WebCodecs（VideoDecoder）只在 secure context 可用。除了 Caddy 的 HTTPS
 *   入口，本服务还在 :8443 直接提供自签证书 HTTPS（不生成 CA、不提供下载），
 *   页面检测到非安全上下文时会引导改用 https://<ip>:8443/，首次访问点
 *   「高级 → 继续前往」即可。
 * ------------------------------------------------------------------------- */

const BASE = config.basePath || '';
const startedAt = Date.now();
const auth = createAuth();

const ASSET_CACHE = 'public, max-age=300';

let tls = null;
let httpServer = null;
let httpsServer = null;
let gatewayServer = null;
let httpInternalPort = 0;
let httpsInternalPort = 0;
let publicHttpsPort = config.tlsPort;
let tlsError = '';
let bannerPrinted = false;

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  // 画面走 WebSocket + WebCodecs，不再使用 blob:/data: 图片。
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self' ws: wss:; font-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  );
}

/**
 * 兼容两种入口：
 *   - Caddy 已剥前缀  -> /api/screen/devices
 *   - 直连本服务       -> /scrcpy/api/screen/devices
 * 返回去掉前缀后的规范化路径。
 */
function normalizePath(pathname) {
  if (!BASE) return pathname;
  if (pathname === BASE) return '/';
  if (pathname.startsWith(BASE + '/')) return pathname.slice(BASE.length) || '/';
  return pathname;
}

/* ---------------- 投屏接口（原 routes/screen.mjs，去除权限校验）--------------- */

async function handleScreenApi(req, res, url) {
  const route = url.pathname;

  // 前端启动时读取品牌、权限与只读状态。
  if (route === '/api/system' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      title: config.title,
      version: config.version,
      authEnabled: auth.enabled,
      readonly: auth.readonly,
      permissions: auth.readonly ? ['screen.view'] : ['screen.view', 'screen.control'],
      base: BASE,
    });
  }

  if (route === '/api/screen/devices' && req.method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    const raw = await listDevices({ refresh });
    const data = decorateDevices(raw);
    return sendJson(res, 200, {
      ok: true,
      ...data,
      publicHttpsUrl: config.publicHttpsUrl || '',
      httpsPort: httpsServer ? publicHttpsPort : 0,
      generatedAt: Date.now(),
    });
  }

  // 旧 JPEG 长轮询已彻底移除。保留一个明确的 410，避免缓存里的旧页面
  // 无声无息地黑屏。
  if (route === '/api/screen/frame') {
    throw new HttpError(410, 'JPEG 长轮询已移除，请刷新页面使用 WebSocket 视频（/api/screen/ws）');
  }

  // WebSocket 端点必须走 Upgrade；普通 GET 给一个可读提示。
  if (route === '/api/screen/ws') {
    res.writeHead(426, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Upgrade': 'websocket',
      'Connection': 'Upgrade',
      'Cache-Control': 'no-store',
    });
    res.end('需要 WebSocket 升级');
    return;
  }

  if (route === '/api/screen/snapshot' && req.method === 'GET') {
    const serial = url.searchParams.get('serial') || '';
    const display = url.searchParams.get('display') || '0';
    const png = await captureSnapshot(serial, display);
    if (res.writableEnded) return;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = 'screen-' + String(serial).replace(/[^A-Za-z0-9._-]/g, '_') +
      '-' + display + '-' + timestamp + '.png';
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="' + filename + '"',
    });
    res.end(png);
    return;
  }

  if (route === '/api/screen/input' && req.method === 'POST') {
    if (auth.readonly) throw new HttpError(403, '只读模式已开启，不能操作设备');
    const body = await readJsonBody(req, config.maxJsonBytes);
    const serial = body.serial;
    const display = body.display ?? 0;
    if (!serial) throw new HttpError(400, '缺少设备序列号');
    await sendInput(serial, display, body);
    return sendJson(res, 200, { ok: true, at: Date.now() });
  }

  // 屏幕方向：GET 查询当前方向，POST 切换横屏/竖屏/自动。
  if (route === '/api/screen/rotation') {
    if (req.method === 'GET') {
      const serial = url.searchParams.get('serial') || '';
      if (!serial) throw new HttpError(400, '缺少设备序列号');
      const state = await readRotation(serial);
      return sendJson(res, 200, { ok: true, ...state });
    }
    if (req.method === 'POST') {
      if (auth.readonly) throw new HttpError(403, '只读模式已开启，不能切换屏幕方向');
      const body = await readJsonBody(req, config.maxJsonBytes);
      if (!body.serial) throw new HttpError(400, '缺少设备序列号');
      const result = await setRotation(body.serial, {
        orientation: body.orientation,
        restoreAutoRotate: body.restoreAutoRotate === true,
      });
      return sendJson(res, 200, { ok: true, ...result, at: Date.now() });
    }
    throw new HttpError(405, '方法不允许');
  }

  throw new HttpError(404, '接口不存在');
}

/* ---------------- 静态页面 ---------------- */

async function handleStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '方法不允许');

  let pathname = url.pathname;
  if (pathname === '/') pathname = '/screen.html';

  const target = safeJoin(config.publicDir, pathname);
  if (!target) throw new HttpError(400, '非法路径');

  const cache = pathname.startsWith('/assets/') ? ASSET_CACHE : 'no-cache';
  await serveFile(req, res, target, { cache });
}

/* ---------------- 主服务 ---------------- */

const handler = async (req, res) => {
  const started = Date.now();
  securityHeaders(res);

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { ok: false, error: '非法请求' });
  }

  // 直连子路径但少了结尾斜杠（如 http://host:8090/scrcpy）时先 308 补斜杠。
  // 否则浏览器把该 URL 当成“文件”，页面里的相对路径（assets/…）会解析到站点根，
  // 样式/脚本全部 404；补斜杠后相对路径变成 /scrcpy/assets/…，再由 normalizePath 剥前缀。
  // 经 Caddy 剥前缀的请求 pathname 已是 "/"，不会命中这里；反向代理侧也应做同样重定向。
  if (BASE && url.pathname === BASE) {
    res.writeHead(308, { Location: BASE + '/' + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  url.pathname = normalizePath(url.pathname);

  try {
    if (!hostAllowed(req.headers.host)) {
      return sendJson(res, 403, {
        ok: false,
        error: 'Host 不被允许；如需用局域网域名访问，请设置 SCRCPY_ALLOWED_HOSTS',
      });
    }
    if (await auth.handle(req, res, url)) return;
    if (auth.guard(req, res, url)) return;

    if (url.pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        name: 'scrcpy',
        version: config.version,
        base: BASE,
        secure: Boolean(tls),
        uptime: Math.floor((Date.now() - startedAt) / 1000),
      });
    }
    if (url.pathname.startsWith('/api/')) {
      await handleScreenApi(req, res, url);
    } else {
      await handleStatic(req, res, url);
    }
  } catch (err) {
    sendError(res, err);
  } finally {
    // 静态资源/接口正常请求记录一行；投屏视频走 WebSocket，不在这里。
    if (process.env.SCRCPY_LOG !== '0') {
      console.log(
        `${new Date().toISOString()} ${req.method} ${url.originalUrl || url.pathname} ${res.statusCode} ` +
        `${Date.now() - started}ms ip=${clientIp(req)}`,
      );
    }
  }
};

function lanAddresses() {
  const nets = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) nets.push(info.address);
    }
  }
  return nets;
}

function banner() {
  if (bannerPrinted) return;
  bannerPrinted = true;
  const lan = lanAddresses();
  const primary = lan[0] || config.host;
  const lines = [
    '',
    '  易镜 EasyScrcpy v' + config.version,
    '  ─────────────────────────────────────────────',
  ];
  if (auth.enabled || auth.readonly) {
    lines.push(`  访问控制: ${auth.enabled ? '需要口令' : '免口令'}${auth.readonly ? ' · 只读模式' : ''}`);
  }
  if (httpServer) lines.push(`  HTTP:     http://${primary}:${config.port}${BASE}/`);
  if (httpsServer) lines.push(`  HTTPS:    https://${primary}:${publicHttpsPort}${BASE}/（H.264 / WebCodecs）`);
  lines.push(`  挂载路径: ${BASE}/`);
  for (const address of lan) {
    if (httpServer) lines.push(`  局域网:   http://${address}:${config.port}${BASE}/`);
    if (httpsServer) lines.push(`            https://${address}:${publicHttpsPort}${BASE}/`);
  }
  if (tlsError) lines.push(`  ⚠ HTTPS 未启用：${tlsError}`);
  lines.push('');
  console.log(lines.join('\n'));
}

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭服务...`);
  try { shutdownScreen(); } catch (err) { console.error('[screen] 关闭采集进程失败', err.message); }
  let closing = 0;
  const closeAll = () => process.exit(0);
  const done = () => { if (--closing <= 0) closeAll(); };
  if (gatewayServer) {
    closing += 1;
    try { gatewayServer.close(done); } catch { done(); }
  }
  if (httpServer) {
    closing += 1;
    try { httpServer.close(done); } catch { done(); }
    try { httpServer.closeIdleConnections?.(); } catch {}
  }
  if (httpsServer) {
    closing += 1;
    try { httpsServer.close(done); } catch { done(); }
    try { httpsServer.closeIdleConnections?.(); } catch {}
  }
  if (!closing) closeAll();
  setTimeout(() => process.exit(0), 2000).unref();
}

if (config.httpEnabled) {
  httpServer = http.createServer(handler);
  attachScreenSocket(httpServer, { normalizePath, auth });
}

if (config.tlsEnabled) {
  try {
    tls = ensureTls({ dir: config.tlsDir, extraHosts: config.tlsHosts });
    httpsServer = https.createServer({ key: tls.key, cert: tls.cert }, handler);
    attachScreenSocket(httpsServer, { normalizePath, auth });
  } catch (error) {
    tlsError = error.message || String(error);
    console.error('[tls] 无法生成/加载证书：' + tlsError);
    tls = null;
    httpsServer = null;
  }
}

if (!httpServer && !httpsServer) {
  console.error('启动失败：HTTP 已禁用且 HTTPS 不可用（检查 SCRCPY_HTTP / SCRCPY_TLS 与证书）');
  process.exit(1);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

let httpReady = !httpServer;
let httpsReady = !httpsServer;

function startGateway() {
  gatewayServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    const onFirst = (chunk) => {
      if (!chunk || chunk.length === 0) {
        socket.destroy();
        return;
      }
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(chunk);
      // TLS ClientHello starts with 0x16; HTTP methods are ASCII. Caddy may
      // connect with either http://127.0.0.1:8090 or https://127.0.0.1:8090,
      // and direct browsers may use either scheme, so one public port can
      // serve both without a second "weird" HTTPS port.
      const target = chunk[0] === 0x16 ? httpsInternalPort : httpInternalPort;
      const upstream = net.connect(target, '127.0.0.1');
      upstream.setNoDelay(true);
      upstream.on('connect', () => {
        socket.pipe(upstream);
        upstream.pipe(socket);
        socket.resume();
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
    };
    socket.once('data', onFirst);
    socket.setTimeout(10000, () => socket.destroy());
  });
  gatewayServer.on('error', (err) => {
    console.error('8090 监听失败: ' + err.message);
    process.exit(1);
  });
  gatewayServer.listen(config.port, config.host, () => {
    console.log(`  HTTP/HTTPS 已启动: http(s)://${(lanAddresses()[0] || config.host)}:${config.port}${BASE}/`);
    banner();
  });
}

function maybeStartPublic() {
  if (!httpReady || !httpsReady) return;
  if (gatewayServer) return;
  startGateway();
}

if (httpServer) {
  httpServer.on('error', (err) => {
    console.error('HTTP 启动失败:', err.message);
    process.exit(1);
  });
}
if (httpsServer) {
  httpsServer.once('error', (err) => {
    console.error('[tls] HTTPS 监听失败: ' + err.message);
    httpsServer = null;
    banner();
  });
}

if (httpServer && httpsServer) {
  publicHttpsPort = config.port;
  // Both schemes share the public port; each protocol runs on a loopback
  // internal port and the gateway forwards by peeking at the first byte.
  httpServer.listen(0, '127.0.0.1', () => {
    httpInternalPort = httpServer.address().port;
    httpReady = true;
    console.log(`  HTTP 内部端口: 127.0.0.1:${httpInternalPort}`);
    maybeStartPublic();
  });
  httpsServer.listen(0, '127.0.0.1', () => {
    httpsInternalPort = httpsServer.address().port;
    httpsReady = true;
    console.log(`  HTTPS 内部端口: 127.0.0.1:${httpsInternalPort}`);
    maybeStartPublic();
  });
} else if (httpServer) {
  httpServer.listen(config.port, config.host, () => {
    console.log(`  HTTP 已启动: http://${(lanAddresses()[0] || config.host)}:${config.port}${BASE}/`);
    banner();
  });
} else if (httpsServer) {
  httpsServer.listen(config.tlsPort, config.host, () => {
    console.log(`  HTTPS 已启动: https://${(lanAddresses()[0] || config.host)}:${config.tlsPort}${BASE}/`);
    banner();
  });
}
