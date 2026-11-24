import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import config from './config.mjs';
import { HttpError } from './http.mjs';
import { ScrcpyVideoClient } from './scrcpy-client.mjs';

/* ------------------------------------------------------------------------- *
 * Android screen mirroring backend (H.264 / WebSocket edition).
 *
 * Device / display discovery is done through adb. Live video comes from one
 * scrcpy-server instance per display and is forwarded to the browser **without
 * any transcoding**: the portal speaks the scrcpy 5.x protocol directly, keeps
 * the raw H.264 access units (Annex-B) and pushes them over a WebSocket. The
 * browser decodes them with WebCodecs (hardware accelerated) and draws the
 * VideoFrame on a canvas.
 *
 * This replaces the old "ffmpeg decodes H.264 -> re-encodes JPEG -> HTTP long
 * poll" pipeline: no ffmpeg process, no per-frame HTTP request, no JPEG
 * encode/decode on the server, and the browser can run at 60 fps.
 *
 * Input events are injected through the scrcpy control socket (32 bytes per
 * touch event, already-open TCP connection), with "adb shell input" only as a
 * fallback for key/text/swipe.
 * ------------------------------------------------------------------------- */

function envNum(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const ADB_BIN = process.env.ADB_BIN || 'adb';
const SCRCPY_SERVER_JAR = process.env.SCRCPY_SERVER_JAR || path.join(config.root, 'vendor', 'scrcpy', 'scrcpy-server');

const DISCOVERY_TTL_MS = envNum('SCRCPY_DISCOVERY_TTL_MS', 15000);
const STREAM_MAX_FPS = envNum('SCRCPY_MAX_FPS', 60);
const STREAM_MAX_SIZE = envNum('SCRCPY_MAX_SIZE', 1280);
const STREAM_BITRATE = envNum('SCRCPY_BITRATE', 16000000);
const STREAM_IFRAME_INTERVAL = envNum('SCRCPY_IFRAME_INTERVAL', 1);
const IDLE_STOP_MS = envNum('SCRCPY_IDLE_STOP_MS', 20000);
const IDLE_SWEEP_MS = 5000;
const INPUT_MIN_GAP_MS = 35;

// New viewers replay the current GOP (from the last IDR) so they do not wait
// for the next encoder keyframe. With i-frame-interval=1 this is ~1 s of video.
const GOP_MAX_MS = envNum('SCRCPY_GOP_MAX_MS', 2500);
const GOP_MAX_BYTES = envNum('SCRCPY_GOP_MAX_BYTES', 8 * 1024 * 1024);
const VIEWER_MAX_BUFFERED = envNum('SCRCPY_VIEWER_MAX_BUFFERED', 8 * 1024 * 1024);

const KEY_CODES = new Set([
  'BACK', 'HOME', 'APP_SWITCH', 'MENU', 'SEARCH',
  'POWER', 'WAKEUP', 'SLEEP', 'ENTER', 'DEL', 'FORWARD_DEL',
  'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE',
  'DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'DPAD_CENTER',
  'MEDIA_PLAY_PAUSE', 'MEDIA_NEXT', 'MEDIA_PREVIOUS',
  'PAGE_UP', 'PAGE_DOWN', 'TAB', 'ESCAPE',
]);

const TEXT_SAFE_RE = /^[A-Za-z0-9 .,!?@_+\-=\/:()]{1,200}$/;
const SERIAL_RE = /^[A-Za-z0-9._:\-]{1,128}$/;

const WS_OPEN = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run a process and collect its output as buffers. */
function run(bin, args, { timeout = 10000, maxBytes = 8 * 1024 * 1024, env = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new HttpError(502, bin + ' 启动失败: ' + err.message));
      return;
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new HttpError(504, path.basename(bin) + ' 执行超时'));
    }, timeout);

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try { child.kill('SIGKILL'); } catch {}
          reject(new HttpError(502, path.basename(bin) + ' 输出过大'));
        }
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err.push(chunk);
      while (err.length > 60) err.shift();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new HttpError(502, path.basename(bin) + ' 无法执行: ' + error.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code === 0) resolve({ stdout, stderr });
      else {
        const detail = stderr.split('\n').filter(Boolean).slice(-2).join(' / ');
        reject(new HttpError(502, path.basename(bin) + ' 退出码 ' + code + (detail ? '：' + detail : '')));
      }
    });
  });
}

function adb(args, options = {}) {
  return run(ADB_BIN, args, options);
}

async function adbText(args, options = {}) {
  const result = await adb(args, options);
  return result.stdout.toString('utf8');
}

function safeSerial(serial) {
  const value = String(serial || '').trim();
  if (!SERIAL_RE.test(value)) throw new HttpError(400, '设备序列号不合法');
  return value;
}

function displayIdOf(value) {
  const id = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(id) || id < 0 || id > 1000) throw new HttpError(400, '屏幕 ID 不合法');
  return id;
}

function toInt(value, fallback = 0) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

/* ------------------------------------------------------------------------- *
 * Device + display discovery
 * ------------------------------------------------------------------------- */

let discovery = { at: 0, value: null, promise: null };

/** List connected adb devices and every active display of each device. */
export async function listDevices({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && discovery.value && now - discovery.at < DISCOVERY_TTL_MS) return discovery.value;
  if (!refresh && discovery.promise) return discovery.promise;

  const promise = discoverDevices({ refresh }).then((value) => {
    discovery = { at: Date.now(), value, promise: null };
    return value;
  }).catch((error) => {
    const value = { adb: { available: false, error: error.message || 'adb 不可用', checkedAt: Date.now() }, devices: [] };
    discovery = { at: Date.now(), value, promise: null };
    return value;
  });
  discovery.promise = promise;
  return promise;
}

async function discoverDevices({ refresh = false } = {}) {
  if (refresh) discovery.at = 0;
  let text;
  try {
    text = await adbText(['devices', '-l'], { timeout: 8000, maxBytes: 1024 * 1024 });
  } catch (error) {
    return {
      adb: { available: false, error: error.message || '无法执行 adb，请确认已安装 adb 并授权 USB 调试', checkedAt: Date.now() },
      devices: [],
    };
  }

  const devices = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue;
    const match = /^(\S+)\s+(\S+)\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, serial, state, rest] = match;
    if (state === 'no' || serial.startsWith('adb')) continue;
    const details = {};
    for (const token of rest.split(/\s+/)) {
      const idx = token.indexOf(':');
      if (idx > 0) details[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      model: details.model || details.product || serial,
      manufacturer: '',
      android: '',
      sdk: 0,
      abi: '',
      transport: details.transport_id || '',
      displays: [],
      error: null,
    });
  }

  await Promise.all(devices.map(async (device) => {
    if (device.state !== 'device') {
      device.error = device.state === 'unauthorized' ? '设备未授权 USB 调试' : '设备当前不可用';
      return;
    }
    try {
      const [props, displays] = await Promise.all([
        readDeviceProps(device.serial),
        readDisplays(device.serial),
      ]);
      if (props.model) device.model = props.model;
      device.manufacturer = props.manufacturer || '';
      device.android = props.release || '';
      device.sdk = props.sdk || 0;
      device.abi = props.abi || '';
      device.displays = displays;
    } catch (error) {
      device.error = error.message || '读取设备信息失败';
    }
  }));

  return {
    adb: { available: true, error: null, checkedAt: Date.now() },
    devices,
  };
}

async function readDeviceProps(serial) {
  const command = "echo model=$(getprop ro.product.model); echo manufacturer=$(getprop ro.product.manufacturer); echo release=$(getprop ro.build.version.release); echo sdk=$(getprop ro.build.version.sdk); echo abi=$(getprop ro.product.cpu.abi)";
  const text = await adbText(['-s', serial, 'shell', command], { timeout: 6000 });
  const props = {};
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { ...props, sdk: toInt(props.sdk, 0) };
}

function parseViewports(raw) {
  const out = [];
  const re = /DisplayViewport\{([^}]*)\}/g;
  let match;
  while ((match = re.exec(raw))) {
    const body = match[1];
    const id = /displayId=(\d+)/.exec(body);
    if (!id) continue;
    const unique = /uniqueId='([^']+)'/.exec(body);
    const type = /type=([A-Z_]+)/.exec(body);
    const active = /isActive=(true|false)/.exec(body);
    const orientation = /orientation=(\d+)/.exec(body);
    const logical = /logicalFrame=Rect\(([^)]*)\)/.exec(body);
    let width = 0;
    let height = 0;
    if (logical) {
      const rect = /(-?\d+),\s*(-?\d+)\s*-\s*(-?\d+),\s*(-?\d+)/.exec(logical[1]);
      if (rect) {
        width = Math.abs(Number(rect[3]) - Number(rect[1]));
        height = Math.abs(Number(rect[4]) - Number(rect[2]));
      }
    }
    out.push({
      id: toInt(id[1], 0),
      uniqueId: unique ? unique[1] : '',
      type: type ? type[1] : 'UNKNOWN',
      active: !active || active[1] === 'true',
      orientation: orientation ? toInt(orientation[1], 0) : 0,
      width,
      height,
    });
  }
  return out;
}

function parseDisplayDevices(raw) {
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.includes('DisplayDeviceInfo{')) continue;
    const nameMatch = /DisplayDeviceInfo\{"([^"]*)"/.exec(line) || /DisplayDeviceInfo\{\s*"([^"]*)"/.exec(line);
    const unique = /uniqueId="([^"]+)"/.exec(line);
    const size = /,\s*(\d+)\s*x\s*(\d+),\s*modeId/.exec(line);
    if (!unique) continue;
    const type = /\btype=([A-Z_]+)/.exec(line);
    const density = /\bdensity\s+(\d+)/.exec(line);
    const state = /\bstate=([A-Z_]+)/.exec(line);
    const rotation = /\brotation\s+(\d+)/.exec(line);
    out.push({
      uniqueId: unique[1],
      name: nameMatch ? nameMatch[1] : '',
      width: size ? toInt(size[1], 0) : 0,
      height: size ? toInt(size[2], 0) : 0,
      type: type ? type[1] : 'UNKNOWN',
      density: density ? toInt(density[1], 0) : 0,
      state: state ? state[1] : 'UNKNOWN',
      rotation: rotation ? toInt(rotation[1], 0) : 0,
    });
  }
  return out;
}

function displayFrom(info, viewport, fallbackIndex) {
  // The physical display token is a 64-bit SurfaceFlinger id (e.g.
  // 4630946898286644769) and "screencap -d" needs it verbatim. Store it as a
  // string: Number() rounds anything above 2^53, which produced an id the
  // device rejects with "Display Id '…5000' is not valid".
  const physical = /local:(\d+)/.exec(info.uniqueId || '');
  const defaultName = viewport.type === 'EXTERNAL' ? '外接屏幕' : viewport.type === 'INTERNAL' ? '内置屏幕' : '屏幕 ' + viewport.id;
  return {
    id: viewport.id,
    physicalId: physical ? physical[1] : '',
    name: info.name || defaultName,
    type: info.type !== 'UNKNOWN' ? info.type : viewport.type,
    // viewport 的 logicalFrame 会随旋转更新（横屏时 2340x1080），而 info.width
    // 是 DisplayDeviceInfo 里的固定物理尺寸（始终 1080x2340）。优先用 viewport，
    // 否则旋转后前端拿到的宽高比例是错的，画布会被拉成竖条。
    width: viewport.width || info.width || 0,
    height: viewport.height || info.height || 0,
    density: info.density || 0,
    state: info.state || 'UNKNOWN',
    rotation: info.rotation || viewport.orientation || 0,
    active: viewport.active,
    isDefault: viewport.id === 0 || fallbackIndex === 0,
  };
}

async function readDisplays(serial) {
  const raw = await adbText(['-s', serial, 'shell', 'dumpsys display'], { timeout: 12000, maxBytes: 12 * 1024 * 1024 });
  const viewports = parseViewports(raw);
  const infos = parseDisplayDevices(raw);
  const byUnique = new Map(infos.map((info) => [info.uniqueId, info]));

  let displays = viewports
    .filter((viewport) => viewport.active)
    .map((viewport, index) => displayFrom(byUnique.get(viewport.uniqueId) || {}, viewport, index));

  if (!displays.length) {
    const sizeText = await adbText(['-s', serial, 'shell', 'wm', 'size'], { timeout: 6000 }).catch(() => '');
    const size = /(\d+)\s*x\s*(\d+)/.exec(sizeText);
    displays = [{
      id: 0,
      physicalId: '',
      name: '主屏幕',
      type: 'INTERNAL',
      width: size ? toInt(size[1], 0) : 0,
      height: size ? toInt(size[2], 0) : 0,
      density: 0,
      state: 'ON',
      rotation: 0,
      active: true,
      isDefault: true,
    }];
  }

  displays.sort((a, b) => (a.isDefault ? -1 : 0) - (b.isDefault ? -1 : 0) || a.id - b.id);
  return displays;
}

/* ------------------------------------------------------------------------- *
 * H.264 helpers
 * ------------------------------------------------------------------------- */

const PACKET_MAGIC = 0x53435631; // "SCV1"

/**
 * Extract the AVC codec string ("avc1.PPCCLL") from an Annex-B SPS/PPS config
 * packet. WebCodecs needs it to configure the decoder; deriving it from the
 * actual SPS avoids hardcoding a profile the encoder may not use.
 */
export function parseAvcCodec(buffer) {
  if (!buffer || buffer.length < 5) return '';
  let i = 0;
  while (i + 3 < buffer.length) {
    let nalStart = -1;
    if (buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 1) {
      nalStart = i + 3;
    } else if (buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 0 && buffer[i + 3] === 1) {
      nalStart = i + 4;
    }
    if (nalStart < 0) { i += 1; continue; }
    if (nalStart + 3 < buffer.length && (buffer[nalStart] & 0x1f) === 7) {
      const hex = (n) => n.toString(16).padStart(2, '0');
      return 'avc1.' + hex(buffer[nalStart + 1]) + hex(buffer[nalStart + 2]) + hex(buffer[nalStart + 3]);
    }
    i = nalStart + 1;
  }
  return '';
}

function packetHeader(kind, flags, seq, ptsUs, size) {
  const header = Buffer.allocUnsafe(24);
  header.writeUInt32BE(PACKET_MAGIC, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt8(flags, 5);
  header.writeUInt16BE(0, 6);
  header.writeUInt32BE(seq >>> 0, 8);
  const pts = Number.isFinite(ptsUs) && ptsUs > 0 ? BigInt(Math.round(ptsUs)) : 0n;
  header.writeBigUInt64BE(pts, 12);
  header.writeUInt32BE(size, 20);
  return header;
}

function packetBuffer(kind, flags, seq, ptsUs, payload) {
  const header = packetHeader(kind, flags, seq, ptsUs, payload.length);
  return Buffer.concat([header, payload], header.length + payload.length);
}

function expectedFrameSize(display) {
  const width = toInt(display.width, 0);
  const height = toInt(display.height, 0);
  if (!width || !height) return { width: 0, height: 0 };
  const scale = Math.min(1, STREAM_MAX_SIZE / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/* ------------------------------------------------------------------------- *
 * Frame streams
 * ------------------------------------------------------------------------- */

class DisplayStream {
  constructor(serial, device, display) {
    this.serial = serial;
    this.device = device;
    this.display = display;
    this.key = serial + '#' + display.id;
    this.stopping = false;
    this.client = null;
    this.config = null;
    this.codec = '';
    this.width = 0;
    this.height = 0;
    this.seq = 0;
    this.gop = [];
    this.gopBytes = 0;
    this.frameTimes = [];
    this.lastFrameAt = 0;
    this.viewers = new Set();
    this.mode = 'idle';
    this.error = null;
    this.failures = 0;
    this.launching = false;
    this.generation = 0;
    this.lastClientAt = Date.now();
    this.lastKeyframeRequestAt = 0;
    this.restartTimer = null;
    this.logLines = [];
  }

  touch() {
    this.lastClientAt = Date.now();
  }

  start() {
    if (this.stopping) return;
    if (this.mode === 'scrcpy') return;
    if (this.launching || this.mode === 'starting') return;
    this.mode = 'starting';
    this.error = null;
    this.launching = true;
    this.launchScrcpy();
  }

  async launchScrcpy() {
    if (this.stopping) return;
    const generation = ++this.generation;
    const stale = () => generation !== this.generation || this.stopping;
    try {
      if (!fs.existsSync(SCRCPY_SERVER_JAR)) {
        throw new Error('缺少 scrcpy-server：' + SCRCPY_SERVER_JAR + '（可用 SCRCPY_SERVER_JAR 指定）');
      }

      const client = new ScrcpyVideoClient({
        serial: this.serial,
        displayId: this.display.id,
        adbBin: ADB_BIN,
        jarPath: SCRCPY_SERVER_JAR,
        maxSize: STREAM_MAX_SIZE,
        maxFps: STREAM_MAX_FPS,
        bitRate: STREAM_BITRATE,
        iFrameInterval: STREAM_IFRAME_INTERVAL,
        onPacket: (buffer, info) => {
          if (stale()) return;
          this.onPacket(buffer, info);
        },
        onSession: (session) => {
          if (!stale()) this.onSession(session);
        },
        onLog: (line) => this.noteError('scrcpy', line),
        onError: (message) => { if (!stale()) this.recover('画面采集失败: ' + message); },
        onExit: (message) => { if (!stale()) this.recover('画面采集断开: ' + message); },
      });
      this.client = client;
      await client.start();
      if (stale()) { await client.stop(); this.client = null; return; }

      this.mode = 'scrcpy';
      this.error = null;
      this.broadcastJson({ type: 'state', phase: 'live' });
      // A display with nothing on it may not produce a frame immediately;
      // viewers stay on the "waiting for keyframe" overlay until one arrives.
    } catch (error) {
      if (!stale()) this.recover(error.message || '采集管线启动失败');
    } finally {
      this.launching = false;
    }
  }

  noteError(kind, chunk) {
    const text = chunk.toString('utf8').trim();
    if (!text) return;
    this.lastLog = (kind + ': ' + text).slice(-900);
    for (const line of text.split('\n')) {
      if (line.trim()) this.logLines.push(kind + ': ' + line.trim());
    }
    while (this.logLines.length > 80) this.logLines.shift();
  }

  onSession(session) {
    const width = toInt(session.width, 0);
    const height = toInt(session.height, 0);
    if (!width || !height) return;
    if (this.width && (this.width !== width || this.height !== height)) {
      // The encoder restarted at a new size; old packets are not decodable.
      this.config = null;
      this.codec = '';
      this.gop = [];
      this.gopBytes = 0;
    }
    this.width = width;
    this.height = height;
    this.broadcastMeta();
  }

  onPacket(buffer, info = {}) {
    if (info.config) {
      this.config = Buffer.from(buffer);
      const codec = parseAvcCodec(this.config);
      if (codec) this.codec = codec;
      this.broadcastConfig(this.config);
      this.broadcastMeta();
      return;
    }

    this.seq += 1;
    const now = Date.now();
    this.lastFrameAt = now;
    this.frameTimes.push(now);
    while (this.frameTimes.length && now - this.frameTimes[0] > 2000) this.frameTimes.shift();

    const keyFrame = Boolean(info.keyFrame);
    // A keyframe access unit is made self-contained (SPS/PPS + IDR) so a
    // viewer can start decoding at any GOP boundary after a reconnect.
    const payload = keyFrame && this.config ? Buffer.concat([this.config, buffer]) : buffer;
    if (keyFrame) {
      this.gop = [];
      this.gopBytes = 0;
    }
    const entry = { seq: this.seq, pts: info.pts || 0, keyFrame, at: now, payload };
    this.gop.push(entry);
    this.gopBytes += payload.length;
    this.trimGop(now);
    this.broadcastPacket(entry);
  }

  trimGop(now) {
    while (this.gop.length > 1 && (now - this.gop[0].at > GOP_MAX_MS || this.gopBytes > GOP_MAX_BYTES)) {
      const dropped = this.gop.shift();
      this.gopBytes -= dropped.payload.length;
      if (dropped.keyFrame) {
        // Without its keyframe the remaining GOP is undecodable for new
        // viewers; keep the live stream running and wait for the next IDR.
        this.gop = [];
        this.gopBytes = 0;
        return;
      }
      // Drop whole GOP from the front only while the new head is not a keyframe;
      // entries after a dropped keyframe would be useless.
      if (this.gop.length && this.gop[0].keyFrame) return;
    }
  }

  sendJson(ws, payload) {
    if (!ws || ws.readyState !== WS_OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* viewer gone */ }
  }

  broadcastJson(payload) {
    const text = JSON.stringify(payload);
    for (const ws of [...this.viewers]) {
      if (ws.readyState !== WS_OPEN) { this.viewers.delete(ws); continue; }
      try { ws.send(text); } catch { this.viewers.delete(ws); }
    }
  }

  metaPayload() {
    return {
      type: 'meta',
      serial: this.serial,
      display: this.display.id,
      width: this.width || expectedFrameSize(this.display).width,
      height: this.height || expectedFrameSize(this.display).height,
      codec: this.codec,
      fps: STREAM_MAX_FPS,
      bitrate: STREAM_BITRATE,
      mode: this.mode,
    };
  }

  broadcastMeta() {
    this.broadcastJson(this.metaPayload());
  }

  sendMeta(ws) {
    this.sendJson(ws, this.metaPayload());
  }

  sendState(ws, phase, message) {
    this.sendJson(ws, { type: 'state', phase, message: message || '' });
  }

  broadcastConfig(config) {
    const frame = packetBuffer(1, 0, 0, 0, config);
    for (const ws of [...this.viewers]) {
      if (ws.readyState !== WS_OPEN) { this.viewers.delete(ws); continue; }
      try { ws.send(frame, { binary: true }); } catch { this.viewers.delete(ws); }
    }
  }

  sendConfig(ws) {
    if (!this.config || ws.readyState !== WS_OPEN) return;
    try { ws.send(packetBuffer(1, 0, 0, 0, this.config), { binary: true }); } catch { /* gone */ }
  }

  broadcastPacket(entry) {
    const frame = packetBuffer(0, entry.keyFrame ? 1 : 0, entry.seq, entry.pts, entry.payload);
    for (const ws of [...this.viewers]) {
      if (ws.readyState !== WS_OPEN) { this.viewers.delete(ws); continue; }
      if (ws.bufferedAmount > VIEWER_MAX_BUFFERED) {
        // A viewer that cannot keep up would only add latency for itself and
        // hold a copy of every frame; drop it and let the page reconnect.
        try { ws.close(1013, 'viewer too slow'); } catch { /* ignore */ }
        this.viewers.delete(ws);
        continue;
      }
      try { ws.send(frame, { binary: true }); } catch { this.viewers.delete(ws); }
    }
  }

  sendEntry(ws, entry) {
    if (!ws || ws.readyState !== WS_OPEN) return;
    if (ws.bufferedAmount > VIEWER_MAX_BUFFERED) return;
    try { ws.send(packetBuffer(0, entry.keyFrame ? 1 : 0, entry.seq, entry.pts, entry.payload), { binary: true }); } catch { /* gone */ }
  }

  addViewer(ws) {
    this.viewers.add(ws);
    this.touch();
    this.sendMeta(ws);
    this.sendState(ws, this.mode === 'scrcpy' ? 'live' : (this.error ? 'error' : 'starting'),
      this.error || '');
    if (this.config) this.sendConfig(ws);
    const gopAge = this.gop.length ? Date.now() - this.gop[0].at : Infinity;
    if (this.gop.length && this.gop[0].keyFrame && gopAge <= GOP_MAX_MS) {
      // The cached GOP is short and starts with an IDR: replay it so the new
      // viewer is live within a few milliseconds.
      for (const entry of this.gop) this.sendEntry(ws, entry);
    } else {
      this.sendState(ws, 'waiting-keyframe', '等待关键帧…');
      this.requestKeyframe();
    }
  }

  /**
   * Ask the device encoder for a fresh IDR. Existing viewers keep their last
   * frame for a few dozen milliseconds; the alternative (replaying a stale
   * multi-second GOP) would stall the new viewer and burst the network.
   */
  requestKeyframe() {
    const now = Date.now();
    if (now - this.lastKeyframeRequestAt < 1200) return;
    if (!this.client || !this.client.controlSocket) return;
    this.lastKeyframeRequestAt = now;
    if (this.client.requestKeyframe()) {
      this.broadcastJson({ type: 'state', phase: 'waiting-keyframe', message: '正在请求关键帧…' });
    }
  }

  removeViewer(ws) {
    this.viewers.delete(ws);
    if (ws) ws._screenKey = null;
  }

  info() {
    const expected = expectedFrameSize(this.display);
    const fps = this.frameTimes.length
      ? Math.round((this.frameTimes.length / Math.max(1, (Date.now() - this.frameTimes[0]) / 1000)) * 10) / 10
      : 0;
    return {
      active: this.mode === 'scrcpy' || this.mode === 'starting',
      ready: Boolean(this.lastFrameAt),
      mode: this.mode,
      width: this.width || expected.width,
      height: this.height || expected.height,
      fps,
      clients: this.viewers.size,
      lastFrameAgeMs: this.lastFrameAt ? Date.now() - this.lastFrameAt : null,
      error: this.error,
      control: Boolean(this.client?.controlSocket),
      codec: this.codec,
    };
  }

  recover(message) {
    if (this.stopping) return;
    this.launching = false;
    this.generation += 1;
    clearTimeout(this.restartTimer);
    this.cleanupProcesses();
    this.config = null;
    this.codec = '';
    this.gop = [];
    this.gopBytes = 0;
    this.failures += 1;
    this.error = message;
    this.mode = 'starting';
    console.error('[screen] ' + this.key + ' 采集失败 #' + this.failures + ': ' + message + (this.lastLog ? ' | ' + this.lastLog : ''));
    this.broadcastJson({ type: 'state', phase: 'restarting', message });
    const delay = Math.min(1500 * this.failures, 6000);
    this.restartTimer = setTimeout(() => this.launchScrcpy(), delay);
    this.restartTimer.unref?.();
  }

  cleanupProcesses() {
    clearTimeout(this.restartTimer);
    if (this.client) {
      const client = this.client;
      this.client = null;
      client.stop().catch(() => {});
    }
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.cleanupProcesses();
    for (const ws of [...this.viewers]) {
      try { ws.close(1001, 'stream stopped'); } catch { /* ignore */ }
    }
    this.viewers.clear();
    streams.delete(this.key);
  }
}

const streams = new Map();

function idleInfo(display) {
  const expected = expectedFrameSize(display);
  return {
    active: false,
    ready: false,
    mode: 'idle',
    width: expected.width,
    height: expected.height,
    fps: 0,
    clients: 0,
    lastFrameAgeMs: null,
    error: null,
    codec: '',
  };
}

export function decorateDevices(payload) {
  return {
    adb: payload.adb,
    devices: (payload.devices || []).map((device) => ({
      ...device,
      displays: (device.displays || []).map((display) => {
        const stream = streams.get(device.serial + '#' + display.id);
        return { ...display, stream: stream ? stream.info() : idleInfo(display) };
      }),
    })),
  };
}

async function resolveDisplay(serial, displayId) {
  const safe = safeSerial(serial);
  const id = displayIdOf(displayId);
  const payload = await listDevices();
  const device = (payload.devices || []).find((item) => item.serial === safe);
  if (!device || device.state !== 'device') throw new HttpError(404, '设备未连接或离线');
  const display = (device.displays || []).find((item) => item.id === id);
  if (!display) throw new HttpError(404, '屏幕不存在');
  return { device, display };
}

const pendingStreams = new Map();

export async function ensureStream(serial, displayId) {
  const key = safeSerial(serial) + '#' + displayIdOf(displayId);
  const existing = streams.get(key);
  if (existing && !existing.stopping) {
    existing.touch();
    return existing;
  }
  if (pendingStreams.has(key)) return pendingStreams.get(key);

  const pending = (async () => {
    const { device, display } = await resolveDisplay(serial, displayId);
    const raced = streams.get(key);
    if (raced && !raced.stopping) return raced;
    const stream = new DisplayStream(device.serial, device, display);
    streams.set(key, stream);
    stream.start();
    return stream;
  })().finally(() => pendingStreams.delete(key));
  pendingStreams.set(key, pending);
  return pending;
}

export function describeStream(serial, displayId) {
  return streams.get(safeSerial(serial) + '#' + displayIdOf(displayId));
}

export async function captureSnapshot(serial, displayId) {
  const { display } = await resolveDisplay(serial, displayId);
  const png = await captureScreencap(serial, display);
  return png;
}

/**
 * The value accepted by "screencap -d" (Android 12+: the 64-bit physical
 * display token from "dumpsys SurfaceFlinger --display-id"). Short ids are
 * not real tokens, so leave the flag out instead of sending an id the device
 * rejects.
 */
function physicalDisplayArg(display) {
  const value = String(display?.physicalId || '').trim();
  return /^\d{10,20}$/.test(value) ? value : '';
}

function pngSize(buffer) {
  if (buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function captureScreencap(serial, display) {
  const args = ['-s', serial, 'exec-out', 'screencap', '-p'];
  const physicalId = physicalDisplayArg(display);
  // Without the physical token, screencap captures the default display; that
  // is only acceptable for the main screen, never for an external panel.
  if (!physicalId && display.id !== 0) {
    throw new HttpError(502, '未获取到屏幕物理 ID，无法截取该屏幕');
  }
  if (physicalId) args.push('-d', physicalId);
  const result = await adb(args, { timeout: 20000, maxBytes: 32 * 1024 * 1024 });
  if (!result.stdout.length) throw new HttpError(502, '设备返回空截图');
  // screencap prints its failure text on stdout with exit code 0, so a body
  // that is not a PNG must be reported as an error.
  if (!pngSize(result.stdout)) {
    const detail = result.stdout.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new HttpError(502, '截图失败' + (detail ? '：' + detail : ''));
  }
  return result.stdout;
}

/* ------------------------------------------------------------------------- *
 * Input injection
 * ------------------------------------------------------------------------- */

const inputQueues = new Map();
const lastInputAt = new Map();

function enqueueInput(serial, task) {
  const previous = inputQueues.get(serial) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const last = lastInputAt.get(serial) || 0;
    const wait = INPUT_MIN_GAP_MS - (Date.now() - last);
    if (wait > 0) await sleep(wait);
    lastInputAt.set(serial, Date.now());
    return task();
  });
  inputQueues.set(serial, next.catch(() => {}));
  return next;
}

function number(value, name, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, name + ' 必须是数字');
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Inject one input event against an already-resolved display. WebSocket input
 * uses this path so a pointer event never triggers device discovery.
 */
export async function sendInputOnDisplay(serial, display, body) {
  const safe = safeSerial(serial);
  const id = displayIdOf(display.id);
  const action = String(body.action || '');
  const width = Math.max(1, toInt(display.width, 1));
  const height = Math.max(1, toInt(display.height, 1));

  const exec = (args) => adb(['-s', safe, 'shell', 'input', '-d', String(id), ...args], { timeout: 8000 });

  if (action === 'tap') {
    const x = number(body.x, 'x', 0, width);
    const y = number(body.y, 'y', 0, height);
    return enqueueInput(safe, () => exec(['tap', String(x), String(y)]));
  }
  if (action === 'swipe') {
    const x1 = number(body.x1, 'x1', 0, width);
    const y1 = number(body.y1, 'y1', 0, height);
    const x2 = number(body.x2, 'x2', 0, width);
    const y2 = number(body.y2, 'y2', 0, height);
    const duration = number(body.durationMs ?? 300, 'durationMs', 1, 3000);
    return enqueueInput(safe, () => exec(['swipe', String(x1), String(y1), String(x2), String(y2), String(duration)]));
  }
  if (action === 'touch') {
    // Raw touch events let the page track a drag in real time (down -> move...
    // -> up) instead of replaying a single swipe after the finger is lifted.
    const phase = String(body.phase || '').toLowerCase();
    if (!['down', 'move', 'up', 'cancel'].includes(phase)) {
      throw new HttpError(400, '不支持的触摸阶段: ' + (body.phase || ''));
    }
    const x = number(body.x, 'x', 0, width);
    const y = number(body.y, 'y', 0, height);
    // Fast path: inject through the scrcpy control socket (already open). This
    // is what makes dragging feel attached to the pointer: one 32-byte message
    // per event instead of a new adb process per event.
    const stream = streams.get(safe + '#' + id);
    const video = stream && stream.width > 0 && stream.height > 0
      ? { width: stream.width, height: stream.height }
      : null;
    if (stream?.client && video) {
      const videoX = Math.min(video.width, Math.max(0, Math.round(x * video.width / width)));
      const videoY = Math.min(video.height, Math.max(0, Math.round(y * video.height / height)));
      if (stream.client.sendTouch(phase, videoX, videoY, video.width, video.height)) {
        return Promise.resolve();
      }
    }
    return enqueueInput(safe, () => exec(['motionevent', phase.toUpperCase(), String(x), String(y)]));
  }
  if (action === 'key') {
    const key = String(body.key || '').toUpperCase().replace(/^KEYCODE_/, '');
    if (!KEY_CODES.has(key)) throw new HttpError(400, '不支持的按键: ' + (body.key || ''));
    return enqueueInput(safe, () => exec(['keyevent', 'KEYCODE_' + key]));
  }
  if (action === 'text') {
    const text = String(body.text ?? '');
    if (!text) throw new HttpError(400, '文本不能为空');
    if (!TEXT_SAFE_RE.test(text)) throw new HttpError(400, '仅支持英文、数字与常见标点（中文请使用设备输入法）');
    const escaped = text.replace(/ /g, '%s');
    return enqueueInput(safe, () => exec(['text', escaped]));
  }
  throw new HttpError(400, '不支持的输入类型: ' + action);
}

/** HTTP entry point (kept for compatibility); resolves the display first. */
export async function sendInput(serial, displayId, body) {
  const { display } = await resolveDisplay(serial, displayId);
  return sendInputOnDisplay(serial, display, body);
}

/* ------------------------------------------------------------------------- *
 * 屏幕方向（横屏 / 竖屏）
 *
 * 实测 MIUI（Android 13）上只设 settings.put system user_rotation 不会真正转动：
 * WindowManager 已经记下 USER_ROTATION_LOCKED + ROTATION_90，但合成器仍停在
 * rotation 0。必须额外 `wm fixed-to-user-rotation enabled`，屏幕才会跟随
 * user rotation。因此这里按以下顺序下发：
 *
 *   横屏：accelerometer_rotation=0（关自动旋转）
 *         -> wm user-rotation lock 1
 *         -> wm fixed-to-user-rotation enabled
 *   竖屏：wm user-rotation lock 0
 *         （此时保持 fixed-to-user-rotation 不变，方向仍受控）
 *   恢复：wm user-rotation free
 *         -> wm fixed-to-user-rotation default
 *         -> accelerometer_rotation 还原成调用方提供的原值
 *
 * 关掉自动旋转是为了让方向稳定，否则设备一动就会被传感器改回去。
 * ------------------------------------------------------------------------- */

async function shellText(serial, command, options = {}) {
  return adbText(['-s', serial, 'shell', command], options);
}

/** 读取设备当前方向与旋转设置。 */
export async function readRotation(serial) {
  const safe = safeSerial(serial);
  const [dump, accel, mode] = await Promise.all([
    shellText(safe, 'dumpsys window displays 2>/dev/null', { timeout: 8000 }).catch(() => ''),
    shellText(safe, 'settings get system accelerometer_rotation', { timeout: 5000 }).catch(() => ''),
    shellText(safe, 'wm user-rotation', { timeout: 5000 }).catch(() => ''),
  ]);

  // 取活动屏幕的实际旋转：优先 mRotation= 单值，兜底 displayInfo 里的 rotation N。
  let rotation = null;
  const m = dump.match(/\bmRotation=(\d)\b/);
  if (m) rotation = Number(m[1]);
  else {
    const r = dump.match(/deviceHeight=[^,]+, rotation (\d)\b/);
    if (r) rotation = Number(r[1]);
  }

  const accelText = String(accel || '').trim();
  const modeText = String(mode || '').trim();
  const locked = /^lock\b/.test(modeText);

  return {
    rotation,
    orientation: rotation === 1 || rotation === 3 ? 'landscape' : 'portrait',
    autoRotate: accelText === '1',
    rotationMode: modeText || null,
    locked,
  };
}

/**
 * 设置屏幕方向。
 * @param {string} serial
 * @param {{orientation?: 'portrait'|'landscape'|'auto', restoreAutoRotate?: boolean}} options
 */
export async function setRotation(serial, options = {}) {
  const safe = safeSerial(serial);
  const orientation = String(options.orientation || '').toLowerCase();
  if (!['portrait', 'landscape', 'auto'].includes(orientation)) {
    throw new HttpError(400, '方向参数不合法: ' + (options.orientation || ''));
  }

  const before = await readRotation(safe);
  const steps = [];

  if (orientation === 'landscape') {
    steps.push(['settings', 'put', 'system', 'accelerometer_rotation', '0']);
    steps.push(['wm', 'user-rotation', 'lock', '1']);
    steps.push(['wm', 'fixed-to-user-rotation', 'enabled']);
  } else if (orientation === 'portrait') {
    steps.push(['wm', 'user-rotation', 'lock', '0']);
    if (options.restoreAutoRotate === true) {
      steps.push(['wm', 'fixed-to-user-rotation', 'default']);
      steps.push(['settings', 'put', 'system', 'accelerometer_rotation', '1']);
      steps.push(['wm', 'user-rotation', 'free']);
    }
  } else {
    steps.push(['wm', 'user-rotation', 'free']);
    steps.push(['wm', 'fixed-to-user-rotation', 'default']);
    steps.push(['settings', 'put', 'system', 'accelerometer_rotation', '1']);
  }

  for (const args of steps) {
    const quoted = args.map((part) => (/[\s]/.test(part) ? "'" + part + "'" : part)).join(' ');
    try {
      await shellText(safe, quoted, { timeout: 8000 });
    } catch (error) {
      throw new HttpError(500, '设置方向失败（' + args.join(' ') + '）：' + (error.message || error));
    }
  }

  // 给 WindowManager 一点时间完成旋转合成，再读回真实状态。
  await sleep(orientation === 'auto' ? 500 : 350);
  const after = await readRotation(safe);
  return { before, after, orientation };
}

/* ------------------------------------------------------------------------- *
 * Housekeeping
 * ------------------------------------------------------------------------- */

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const stream of [...streams.values()]) {
    // A connected viewer (even an idle one) keeps the encoder alive.
    if (stream.viewers.size === 0 && now - stream.lastClientAt > IDLE_STOP_MS) stream.stop();
  }
}, IDLE_SWEEP_MS);
sweeper.unref?.();

export function shutdownScreen() {
  for (const stream of [...streams.values()]) {
    stream.stopping = true;
    stream.cleanupProcesses();
    for (const ws of [...stream.viewers]) {
      try { ws.close(1001, 'server shutdown'); } catch { /* ignore */ }
    }
    stream.viewers.clear();
  }
  streams.clear();
}

process.on('exit', () => {
  for (const stream of [...streams.values()]) {
    stream.stopping = true;
    try { stream.client?.serverProc?.kill('SIGKILL'); } catch {}
  }
});

export default {
  listDevices,
  decorateDevices,
  ensureStream,
  describeStream,
  captureSnapshot,
  sendInput,
  sendInputOnDisplay,
  readRotation,
  setRotation,
};
