import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------------- *
 * 局域网 HTTPS：自签服务端证书。
 *
 * WebCodecs（VideoDecoder）只在 secure context 可用；通过局域网 IP 的纯 HTTP
 * 访问时浏览器会直接不暴露该 API。这里生成一张自签证书（SAN 覆盖回环、主机名
 * 与全部局域网 IP），让页面可以走 https://<ip>:8443/。
 *
 * 不生成 CA，也不提供 CA 下载：首次访问时浏览器会提示证书不受信任，
 * 点「高级 → 继续前往」即可。IP 变化或证书临近过期时自动重签。
 *
 * 用 openssl 命令行生成，不引入 Node 依赖；生成失败时调用方回退到 HTTP。
 * ------------------------------------------------------------------------- */

const RENEW_BEFORE_MS = 7 * 24 * 3600 * 1000;

function isIP(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function localHosts() {
  const hosts = new Set(['127.0.0.1', 'localhost']);
  const name = os.hostname().trim();
  if (name && /^[A-Za-z0-9._-]+$/.test(name)) hosts.add(name.toLowerCase());
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) hosts.add(info.address);
    }
  }
  return hosts;
}

function addHost(hosts, raw) {
  const host = String(raw || '').trim().toLowerCase();
  if (!host) return;
  if (/^[a-z0-9.*_-]+$/.test(host) || isIP(host)) hosts.add(host);
}

function certCovers(certPath, hosts) {
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    if (Date.parse(cert.validTo) - Date.now() < RENEW_BEFORE_MS) return false;
    for (const host of hosts) {
      if (isIP(host)) {
        if (!cert.checkIP(host)) return false;
      } else if (!cert.checkHost(host)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function sanOf(hosts) {
  return [...hosts].map((host) => (isIP(host) ? 'IP:' : 'DNS:') + host).join(',');
}

/**
 * 确保证书存在且 SAN 覆盖当前主机；返回 { key, cert, dir }。
 * @param {{ dir: string, extraHosts?: string[], force?: boolean }} options
 */
export function ensureTls({ dir, extraHosts = [], force = false } = {}) {
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');

  const hosts = localHosts();
  for (const host of extraHosts) addHost(hosts, host);

  if (!force && fs.existsSync(keyPath) && certCovers(certPath, hosts)) {
    return {
      dir,
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  }

  fs.mkdirSync(dir, { recursive: true });

  const san = sanOf(hosts);
  const commonName = hosts.has('localhost') ? 'localhost' : [...hosts][0];

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-subj', '/CN=' + commonName,
    '-addext', 'subjectAltName=' + san,
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment',
    '-addext', 'extendedKeyUsage=serverAuth',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  try { fs.chmodSync(keyPath, 0o600); } catch { /* ignore */ }
  try { fs.chmodSync(certPath, 0o644); } catch { /* ignore */ }

  return {
    dir,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}

export default { ensureTls };
