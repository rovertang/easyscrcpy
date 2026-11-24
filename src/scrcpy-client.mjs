import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

/**
 * Minimal scrcpy 5.x video client.
 *
 * Instead of driving the scrcpy CLI (which muxes the stream into an MKV file
 * and only flushes it in ~64 KB chunks, causing bursty frames), this class
 * speaks the scrcpy server protocol directly:
 *
 *   host TCP listener  <- adb reverse <- device server
 *   device -> 64 byte device name, u32 codec id, 12 byte session packets,
 *             then 12 byte frame headers + raw H.264 access units.
 *
 * Each video packet is forwarded to the caller immediately, including its
 * presentation timestamp and keyframe/config flags, so the HTTP layer can push
 * raw H.264 access units to a WebSocket without touching (or buffering) them.
 *
 * Control is exposed as a second socket: sendTouch() writes the scrcpy touch
 * message directly, which keeps a drag in sync with the pointer.
 */

const SERVER_VERSION = '5.0.1';
const SERVER_JAR_DEVICE_PATH = '/data/local/tmp/scrcpy-server-5.0.1.jar';

const CODEC_H264 = 0x68323634;
const PACKET_FLAG_CONFIG = 1n << 62n;
const PACKET_FLAG_KEY_FRAME = 1n << 61n;
const MAX_PACKET_SIZE = 16 * 1024 * 1024;

const pushedJars = new Map();
const deviceLocks = new Map();

/** Serialize the adb push / reverse / server-start sequence per device. */
function withDeviceLock(serial, task) {
  const previous = deviceLocks.get(serial) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  deviceLocks.set(serial, next.catch(() => {}));
  return next;
}

function runAdb(adbBin, args, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(adbBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    let out = Buffer.alloc(0);
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('adb timeout: ' + args.slice(-2).join(' ')));
    }, timeout);
    child.stdout.on('data', (chunk) => { out = Buffer.concat([out, chunk]); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('error', (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error('adb exit ' + code + ': ' + err.trim().split('\n').slice(-2).join(' / ')));
    });
  });
}

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

export class ScrcpyVideoClient {
  constructor({
    serial, displayId, adbBin = 'adb', jarPath,
    maxSize = 1280, maxFps = 60, bitRate = 16000000, iFrameInterval = 1, logLevel = 'error',
    onPacket, onSession, onError, onExit, onLog,
  }) {
    this.serial = serial;
    this.displayId = displayId;
    this.adbBin = adbBin;
    this.jarPath = jarPath;
    this.maxSize = maxSize;
    this.maxFps = maxFps;
    this.bitRate = bitRate;
    this.iFrameInterval = iFrameInterval;
    this.logLevel = logLevel;
    this.onPacket = onPacket || (() => {});
    this.onSession = onSession || (() => {});
    this.onError = onError || (() => {});
    this.onExit = onExit || (() => {});
    this.onLog = onLog || (() => {});

    this.scid = crypto.randomInt(1, 0x1000000).toString(10);
    this.listener = null;
    this.socket = null;
    this.controlSocket = null;
    this.serverProc = null;
    this.stopped = false;
    this.exited = false;
    this.stage = 'meta';
    this.buffer = Buffer.alloc(0);
    this.configBytes = null;
    this.logTail = [];
  }

  log(line) {
    this.logTail.push(line);
    while (this.logTail.length > 10) this.logTail.shift();
    this.onLog(line);
  }

  async start() {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      this.retrying = true;
      try {
        await this.startOnce();
        this.retrying = false;
        return;
      } catch (error) {
        lastError = error;
        await this.cleanupAttempt();
        // The reverse tunnel can take a moment to become connectable on some
        // devices; give it progressively more time before the next attempt.
        if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 250 + attempt * 200));
      }
    }
    this.retrying = false;
    throw lastError || new Error('启动采集失败');
  }

  async startOnce() {
    if (!this.jarPath) throw new Error('缺少 scrcpy-server jar 路径');
    this.scid = crypto.randomInt(1, 0x1000000).toString(10);
    this.stage = 'meta';
    this.buffer = Buffer.alloc(0);
    this.configBytes = null;
    this.socket = null;
    this.controlSocket = null;
    this.exited = false;

    this.listener = await listen(0);
    const port = this.listener.address().port;
    // The server opens two sockets (video, then control), so keep listening.
    this.listener.on('connection', (socket) => this.onConnection(socket));
    this.listener.once('error', (error) => this.onTransportError('监听端口失败: ' + error.message));

    await withDeviceLock(this.serial, async () => {
      if (this.stopped) throw new Error('已停止');
      // The server may remove its jar on exit (scrcpy "cleanup" feature), so
      // never trust a cached push: verify the file on the device and re-push
      // when it is missing.
      const jarPresent = await runAdb(this.adbBin, ['-s', this.serial, 'shell', 'test', '-f', SERVER_JAR_DEVICE_PATH], { timeout: 5000 })
        .then(() => true).catch(() => false);
      if (!jarPresent) {
        pushedJars.delete(this.serial);
        await runAdb(this.adbBin, ['-s', this.serial, 'push', this.jarPath, SERVER_JAR_DEVICE_PATH], { timeout: 30000 });
      }

      // Remove orphan servers left behind by a previous portal generation for
      // this display. A stale server keeps the encoder busy and makes the next
      // connection fail with "Connection refused" / abort.
      await runAdb(this.adbBin, ['-s', this.serial, 'shell', 'pkill', '-f',
        'com.genymobile.scrcpy.Server.*display_id=' + this.displayId], { timeout: 5000 }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 150));

      await runAdb(this.adbBin, ['-s', this.serial, 'reverse',
        'localabstract:scrcpy_' + this.scid, 'tcp:' + port]);

      // adb reverse returns before the device-side abstract socket is always
      // visible; if the server connects too early it gets ECONNREFUSED. Wait
      // until the socket exists (normally immediately, so this costs ~0 ms).
      const socketName = 'scrcpy_' + this.scid;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const sockets = await runAdb(this.adbBin, ['-s', this.serial, 'shell', 'cat', '/proc/net/unix'], { timeout: 5000 })
          .then((out) => out.toString('utf8')).catch(() => '');
        if (sockets.includes(socketName)) break;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      // "adb reverse" returns before the device-side abstract socket is always
      // connectable; starting the server too early produces
      // "Connection refused" inside DesktopConnection.connect().
      await new Promise((resolve) => setTimeout(resolve, 120));

      const args = [
        '-s', this.serial, 'shell',
        'CLASSPATH=' + SERVER_JAR_DEVICE_PATH + ' app_process / com.genymobile.scrcpy.Server ' + SERVER_VERSION +
        ' scid=' + this.scid +
        ' log_level=' + this.logLevel +
        ' audio=false' +
        ' control=true' +
        ' cleanup=false' +
        ' video_codec=h264' +
        ' video_bit_rate=' + this.bitRate +
        ' max_size=' + this.maxSize +
        ' max_fps=' + this.maxFps +
        // Short GOPs make late viewers instant (the server replays the current
        // GOP) and speed up recovery after a decoder reset. scrcpy's default
        // is 10 s, which would mean replaying ~15 MB to a new viewer.
        (this.iFrameInterval > 0 ? ' video_codec_options=i-frame-interval:int=' + this.iFrameInterval : '') +
        ' display_id=' + this.displayId,
      ];
      this.serverProc = spawn(this.adbBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.serverProc.stdout.on('data', (chunk) => this.log(chunk.toString('utf8').trim()));
      this.serverProc.stderr.on('data', (chunk) => this.log(chunk.toString('utf8').trim()));
      this.serverProc.on('error', (error) => this.onTransportError('启动 scrcpy-server 失败: ' + error.message));
      this.serverProc.on('exit', (code) => {
        // If the server dies before the video socket is connected (e.g. the
        // reverse tunnel raced), fail the attempt immediately instead of
        // waiting for the full connection timeout.
        if (!this.socket && this.rejectConnection) {
          const reject = this.rejectConnection;
          this.rejectConnection = null;
          reject(new Error('scrcpy-server 提前退出（' + (code ?? '?') + '）' +
            (this.logTail.length ? '：' + this.logTail.slice(-2).join(' / ') : '')));
          return;
        }
        if (!this.stopped) this.onTransportExit('scrcpy-server 退出（' + (code ?? '?') + '）');
      });
    });

    await new Promise((resolve, reject) => {
      this.connectionTimer = setTimeout(() => {
        reject(new Error('等待 scrcpy-server 连接超时' + (this.logTail.length ? '：' + this.logTail.slice(-2).join(' / ') : '')));
      }, 8000);
      this.resolveConnection = resolve;
      this.rejectConnection = reject;
    });
  }

  async cleanupAttempt() {
    clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
    if (this.socket) {
      try { this.socket.removeAllListeners(); } catch {}
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    if (this.controlSocket) {
      try { this.controlSocket.removeAllListeners(); } catch {}
      try { this.controlSocket.destroy(); } catch {}
      this.controlSocket = null;
    }
    if (this.listener) {
      try { this.listener.close(); } catch {}
      this.listener = null;
    }
    if (this.serverProc) {
      const child = this.serverProc;
      this.serverProc = null;
      try { child.removeAllListeners('exit'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }
    await runAdb(this.adbBin, ['-s', this.serial, 'reverse', '--remove',
      'localabstract:scrcpy_' + this.scid], { timeout: 5000 }).catch(() => {});
    await runAdb(this.adbBin, ['-s', this.serial, 'shell', 'pkill', '-f',
      'com.genymobile.scrcpy.Server.*scid=' + this.scid], { timeout: 5000 }).catch(() => {});
  }

  onConnection(socket) {
    socket.setNoDelay(true);
    if (!this.socket) {
      // First connection: video stream (device metadata + codec id + packets).
      this.socket = socket;
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (error) => this.onTransportExit('画面连接异常: ' + error.message));
      socket.on('close', () => this.onTransportExit('画面连接已关闭'));
      if (this.connectionTimer) clearTimeout(this.connectionTimer);
      if (this.resolveConnection) this.resolveConnection();
      return;
    }
    if (!this.controlSocket) {
      // Second connection: control channel (input events). The server sends
      // device messages (e.g. clipboard) back on it; discard them.
      this.controlSocket = socket;
      socket.on('data', () => {});
      socket.on('error', () => {});
      socket.on('close', () => { this.controlSocket = null; });
      return;
    }
    try { socket.destroy(); } catch {}
  }

  /**
   * Ask scrcpy-server to restart the video encoder, which produces a fresh
   * codec config + IDR immediately. A viewer that joins too late for the
   * cached GOP uses this instead of replaying several seconds of H.264.
   * Control message type 17 (SC_CONTROL_MSG_TYPE_RESET_VIDEO) has no payload.
   */
  requestKeyframe() {
    if (!this.controlSocket) return false;
    try {
      this.controlSocket.write(Buffer.from([17]));
      return true;
    } catch {
      this.controlSocket = null;
      return false;
    }
  }

  /**
   * Inject one finger touch event over the scrcpy control channel. Unlike
   * "adb shell input", this is a single ordered stream sent over an existing
   * socket (~1 ms), so a drag can be replayed in real time.
   *
   * x/y are expressed in the encoded video coordinate space (width/height).
   */
  sendTouch(phase, x, y, width, height) {
    if (!this.controlSocket) return false;
    const action = { down: 0, up: 1, move: 2, cancel: 3 }[phase];
    if (action === undefined) return false;
    const buf = Buffer.alloc(32);
    buf[0] = 2; // SC_CONTROL_MSG_TYPE_INJECT_TOUCH_EVENT
    buf[1] = action;
    buf.writeBigUInt64BE(0xfffffffffffffffen, 2); // POINTER_ID_GENERIC_FINGER
    buf.writeInt32BE(Math.round(x), 10);
    buf.writeInt32BE(Math.round(y), 14);
    buf.writeUInt16BE(Math.min(65535, Math.max(1, Math.round(width))), 18);
    buf.writeUInt16BE(Math.min(65535, Math.max(1, Math.round(height))), 20);
    buf.writeUInt16BE(0xffff, 22); // pressure = 1.0
    buf.writeUInt32BE(0, 24); // action button
    buf.writeUInt32BE(0, 28); // buttons (must be 0 for finger touch)
    try {
      this.controlSocket.write(buf);
      return true;
    } catch {
      this.controlSocket = null;
      return false;
    }
  }

  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (true) {
      if (this.stage === 'meta') {
        if (this.buffer.length < 64) return;
        const name = this.buffer.subarray(0, 64).toString('utf8').replace(/\0.*$/, '');
        this.log('设备: ' + name);
        this.buffer = this.buffer.subarray(64);
        this.stage = 'codec';
        continue;
      }
      if (this.stage === 'codec') {
        if (this.buffer.length < 4) return;
        const codecId = this.buffer.readUInt32BE(0);
        this.buffer = this.buffer.subarray(4);
        if (codecId !== CODEC_H264) {
          this.onTransportError('不支持的编码格式 0x' + codecId.toString(16));
          return;
        }
        this.stage = 'packets';
        continue;
      }

      // Session packets start with flag bit 0x80000000 in their first u32.
      if (this.buffer.length >= 4 && (this.buffer.readUInt32BE(0) & 0x80000000)) {
        if (this.buffer.length < 12) return;
        const width = this.buffer.readUInt32BE(4);
        const height = this.buffer.readUInt32BE(8);
        const isClientResize = Boolean(this.buffer.readUInt32BE(0) & 1);
        this.buffer = this.buffer.subarray(12);
        this.onSession({ width, height, isClientResize });
        continue;
      }

      if (this.buffer.length < 12) return;
      const ptsAndFlags = this.buffer.readBigUInt64BE(0);
      const size = this.buffer.readUInt32BE(8);
      if (size > MAX_PACKET_SIZE) {
        this.onTransportError('数据包异常（' + size + ' 字节）');
        return;
      }
      if (this.buffer.length < 12 + size) return;
      // 必须复制：底层 buffer 来自 socket chunk，且 this.buffer 可能直接引用它；
      // 异步 write() 落地前原 buffer 已被回收，会写出垃圾数据导致解码失败。
      const payload = Buffer.from(this.buffer.subarray(12, 12 + size));
      this.buffer = this.buffer.subarray(12 + size);

      const pts = Number(ptsAndFlags & 0x1FFFFFFFFFFFFFFFn); // low 61 bits
      if (ptsAndFlags & PACKET_FLAG_CONFIG) {
        // Codec configuration (SPS/PPS). Forward it immediately: the server
        // derives the WebCodecs codec string from the SPS and sends it to the
        // browser before the next keyframe.
        this.configBytes = Buffer.from(payload);
        this.onPacket(this.configBytes, { keyFrame: false, config: true, pts: 0 });
        continue;
      }
      const keyFrame = Boolean(ptsAndFlags & PACKET_FLAG_KEY_FRAME);
      this.onPacket(payload, { keyFrame, config: false, pts });
    }
  }

  pause() {
    try { this.socket?.pause(); } catch {}
  }

  resume() {
    try { this.socket?.resume(); } catch {}
  }

  onTransportError(message) {
    if (this.stopped || this.retrying) return;
    this.onError(message + (this.logTail.length ? '：' + this.logTail.slice(-2).join(' / ') : ''));
  }

  onTransportExit(message) {
    if (this.stopped || this.exited || this.retrying) return;
    this.exited = true;
    this.onExit(message + (this.logTail.length ? '：' + this.logTail.slice(-2).join(' / ') : ''));
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.connectionTimer);
    if (this.socket) {
      try { this.socket.removeAllListeners(); } catch {}
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    if (this.controlSocket) {
      try { this.controlSocket.removeAllListeners(); } catch {}
      try { this.controlSocket.destroy(); } catch {}
      this.controlSocket = null;
    }
    if (this.listener) {
      try { this.listener.close(); } catch {}
      this.listener = null;
    }
    if (this.serverProc) {
      const child = this.serverProc;
      this.serverProc = null;
      try { child.removeAllListeners('exit'); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000).unref?.();
      if (this.rejectConnection) this.rejectConnection(new Error('已停止'));
    }
    try {
      await runAdb(this.adbBin, ['-s', this.serial, 'reverse', '--remove',
        'localabstract:scrcpy_' + this.scid], { timeout: 5000 });
    } catch { /* best effort */ }
    try {
      await runAdb(this.adbBin, ['-s', this.serial, 'shell', 'pkill', '-f',
        'com.genymobile.scrcpy.Server.*scid=' + this.scid], { timeout: 5000 });
    } catch { /* best effort */ }
  }
}

export default ScrcpyVideoClient;
