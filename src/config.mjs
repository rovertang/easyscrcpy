import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function num(name, fallback) {
  const value = Number(env(name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

const publicDir = path.join(ROOT, 'public');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/* 精简配置：只保留易镜所需的字段。
   screen.mjs 仅使用 config.root（定位 vendor/scrcpy），其余为本站自身需要。 */
export const config = {
  root: ROOT,
  publicDir,
  vendorScrcpyDir: path.join(ROOT, 'vendor', 'scrcpy'),

  // 默认只监听回环（配合 Caddy 反代 / 本机调试）；需要局域网直连时设置
  // SCRCPY_HOST=0.0.0.0（systemd 部署见 ~/.config/systemd/user/scrcpy.service）。
  host: env('SCRCPY_HOST', '127.0.0.1'),
  port: num('SCRCPY_PORT', 8090),
  // 纯 HTTPS 部署时设为 0：不再监听明文 HTTP，由 Caddy 反代 https://127.0.0.1:8090。
  httpEnabled: env('SCRCPY_HTTP', '1') !== '0',

  // 挂载前缀：默认根路径。Caddy 等反代可在外部保留 /scrcpy 前缀并剥除后
  // 转发；只有在反代不剥前缀时才需要设置 SCRCPY_BASE_PATH。
  basePath: env('SCRCPY_BASE_PATH', '').replace(/\/+$/, ''),

  // 局域网 HTTPS：WebCodecs 只在 secure context 可用，纯 HTTP 的局域网 IP
  // 下浏览器不暴露 VideoDecoder。证书在 data/tls 下自动生成（自签，不设 CA）；
  // 页面会引导访问 https://<ip>:<端口>/，浏览器告警页点「高级 → 继续前往」。
  tlsEnabled: env('SCRCPY_TLS', '1') !== '0',
  // 仅在关闭 HTTP 时单独使用；双协议模式复用 port。
  tlsPort: num('SCRCPY_TLS_PORT', 8443),
  tlsDir: env('SCRCPY_TLS_DIR', path.join(ROOT, 'data', 'tls')),
  tlsHosts: env('SCRCPY_TLS_HOSTS', '').split(',').map((item) => item.trim()).filter(Boolean),

  // 可选：反向代理提供的 HTTPS 入口（例如局域网 Caddy 的子目录）。HTTP 页面
  // 会优先引导用户打开它，避免自签证书安装；留空则用局域网地址。
  publicHttpsUrl: env('SCRCPY_PUBLIC_HTTPS_URL', '').replace(/\/+$/, ''),

  version: env('SCRCPY_VERSION', pkg.version),
  title: env('SCRCPY_TITLE', '易镜'),

  // 团队鉴权：口令为空表示不启用访问口令；只读模式独立于口令，
  // 开启后所有人（含持口令者）都只能看，不能点击、按键或开终端。
  password: env('SCRCPY_PASSWORD', ''),
  readonly: ['1', 'true', 'yes'].includes(env('SCRCPY_READONLY', '').toLowerCase()),
  sessionHours: num('SCRCPY_SESSION_HOURS', 12),

  // 允许的 Host 域名（逗号分隔）。IP 直连、localhost、*.local 始终放行；
  // 用自定义域名/反代访问时写在这里，用于防 DNS rebinding。
  allowedHosts: env('SCRCPY_ALLOWED_HOSTS', ''),

  maxJsonBytes: 64 * 1024,
  // http.mjs 的 cookie 辅助函数会读取；本站不使用 cookie，保留以兼容。
  cookieSecure: env('SCRCPY_COOKIE_SECURE', 'false') === 'true',
};

export default config;
