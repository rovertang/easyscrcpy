import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import config from './config.mjs';

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code || null;
  }
}

export function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload ?? null), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendError(res, error) {
  const status = error instanceof HttpError ? error.status : 500;
  const message = error instanceof HttpError ? error.message : '服务器内部错误';
  if (!(error instanceof HttpError)) console.error('[error]', error);
  sendJson(res, status, { ok: false, error: message, code: error?.code || undefined });
}

export function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!key) continue;
    try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
  }
  return out;
}

export function setCookie(res, name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || '/'}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${opts.sameSite || 'Lax'}`);
  if (opts.secure ?? config.cookieSecure) parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  const header = parts.join('; ');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, header) : header);
}

export function clearCookie(res, name) {
  setCookie(res, name, '', { maxAge: 0 });
}

export function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress || '';
}

/**
 * Host 白名单：IP 直连、localhost 与 *.local 始终放行；自定义域名必须
 * 出现在 SCRCPY_ALLOWED_HOSTS 或 SCRCPY_PUBLIC_HTTPS_URL 里。
 *
 * 这一层专门防 DNS rebinding：恶意页面可以把 attacker.example 解析到
 * 127.0.0.1，此时 Host 是域名而不是 IP，不在白名单里就直接拒绝。
 */
export function hostAllowed(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return true;
  let host = raw;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) host = host.slice(1, end);
  } else {
    const idx = host.lastIndexOf(':');
    if (idx > 0 && /^\d+$/.test(host.slice(idx + 1))) host = host.slice(0, idx);
  }
  host = host.toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(':')) return true; // IPv6 字面量
  const allowed = new Set(
    String(config.allowedHosts || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean),
  );
  try {
    const publicUrl = new URL(config.publicHttpsUrl || '');
    if (publicUrl.hostname) allowed.add(publicUrl.hostname.toLowerCase());
  } catch { /* 没配置反代入口 */ }
  return allowed.has(host);
}

export async function readJsonBody(req, maxBytes = config.maxJsonBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  if (!size) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, '请求体必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, '请求体不是合法的 JSON');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

export function contentTypeFor(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** Resolve a request path inside a root directory, refusing traversal. */
export function safeJoin(root, requestPath) {
  const decoded = decodeURIComponent(requestPath.split('?')[0]);
  const normalized = path.normalize(decoded).replace(/^([/\\])+/, '');
  const target = path.resolve(root, normalized);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

function weakEtag(stat) {
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

/** Serve a file from disk with ETag, caching and single-range support. */
export async function serveFile(req, res, filePath, {
  download = null, cache = 'no-cache', contentType = null, extraHeaders = null,
} = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new HttpError(404, '资源不存在');
  }
  if (!stat.isFile()) throw new HttpError(404, '资源不存在');

  const etag = weakEtag(stat);
  const headers = {
    'Content-Type': contentType || contentTypeFor(filePath),
    'ETag': etag,
    'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
  };
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) headers[name] = value;
  }
  if (download) {
    const ascii = download.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    headers['Content-Disposition'] =
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(download)}`;
  }

  if (req.headers['if-none-match'] === etag) {
    // A 304 must carry the same headers a 200 would have sent (Content-Type,
    // Content-Disposition and any overrides), otherwise the cached response
    // inherits the global security headers and e.g. inline previews get blocked.
    res.writeHead(304, headers);
    res.end();
    return;
  }

  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [rawStart, rawEnd] = range.replace('bytes=', '').split('-');
    if (rawStart === '') {
      const suffix = Number(rawEnd);
      if (Number.isFinite(suffix) && suffix > 0) start = Math.max(0, stat.size - suffix);
    } else {
      start = Number(rawStart);
      if (rawEnd !== '') end = Math.min(Number(rawEnd), stat.size - 1);
    }
    if (!Number.isFinite(start) || start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Accept-Ranges'] = 'bytes';
  } else {
    headers['Accept-Ranges'] = 'bytes';
  }

  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') { res.end(); return; }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** Tiny router: patterns such as '/api/users/:id'. */
export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler) {
    const keys = [];
    const regexSource = pattern.split('/').map((segment) => {
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('/');
    const regex = new RegExp('^' + regexSource + '/?$');
    this.routes.push({ method, regex, keys, handler, pattern });
    return this;
  }
  get(p, h) { return this.add('GET', p, h); }
  post(p, h) { return this.add('POST', p, h); }
  patch(p, h) { return this.add('PATCH', p, h); }
  delete(p, h) { return this.add('DELETE', p, h); }
  match(method, pathname) {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => { params[key] = decodeURIComponent(m[i + 1]); });
      return { handler: route.handler, params };
    }
    return null;
  }
}

export function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}
