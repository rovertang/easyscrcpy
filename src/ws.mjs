import { WebSocketServer } from 'ws';
import { hostAllowed } from './http.mjs';
import { ensureStream, sendInputOnDisplay } from './screen.mjs';
import { handleShellConnection } from './shell.mjs';

const SHELL_PATH = '/api/screen/shell';

/* ------------------------------------------------------------------------- *
 * /api/screen/ws — H.264 video + input over one WebSocket.
 *
 * Binary server -> browser messages use a 24-byte header followed by the raw
 * Annex-B access unit (kind 0) or the SPS/PPS config packet (kind 1):
 *
 *   0  u32 magic  "SCV1" (0x53435631)
 *   4  u8  kind
 *   5  u8  flags  (bit0 = keyframe)
 *   6  u16 reserved
 *   8  u32 seq
 *  12  u64 pts (microseconds)
 *  20  u32 payload size
 *  24  payload
 *
 * Text JSON messages carry metadata/state/errors in the server->client
 * direction, and input events in the client->server direction.
 *
 * `ws` is the only runtime dependency; it handles fragmentation, ping/pong,
 * close handshakes and bufferedAmount, which is worth not reimplementing.
 * ------------------------------------------------------------------------- */

const WS_OPEN = 1;

function rejectUpgrade(socket, status, message) {
  try {
    socket.write('HTTP/1.1 ' + status + ' ' + message + '\r\nConnection: close\r\n\r\n');
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

export function attachScreenSocket(server, { normalizePath, auth }) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false, // video is already compressed; deflate only burns CPU
    // 视频的输入事件很小；终端的粘贴/按键最大允许 256 KB（服务端还会再限流）。
    maxPayload: 256 * 1024,
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const pathname = normalizePath(url.pathname);
    const isShell = pathname === SHELL_PATH;
    if (pathname !== '/api/screen/ws' && !isShell) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    // 防 DNS rebinding：自定义域名必须在 SCRCPY_ALLOWED_HOSTS 里。
    if (!hostAllowed(req.headers.host)) {
      rejectUpgrade(socket, 403, 'Forbidden host');
      return;
    }

    // 团队鉴权：视频与终端共用同一个 Cookie；只读模式不允许开终端。
    if (auth && !auth.isAuthed(req)) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (isShell && auth && auth.readonly) {
      rejectUpgrade(socket, 403, 'Read-only');
      return;
    }

    // Same-origin only: a page on another origin must not be able to open a
    // control socket to the device. Browsers always send Origin for WS.
    const origin = req.headers.origin;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host !== req.headers.host) {
          rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }
      } catch {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
    }

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        // 终端与视频共用同一个 upgrade 入口/同源校验；终端连接不进入视频的
        // viewer 流程，由 shell.mjs 自己管理会话与心跳。
        if (isShell) {
          // 终端有自己的心跳。ws 库在 handleUpgrade 时已把连接放进
          // wss.clients，如果保留，视频心跳和终端心跳会用同一个 isAlive
          // 标记互相抢跑，30 秒边界可能把正常终端误判成死连接。
          wss.clients.delete(ws);
          handleShellConnection(ws, url);
          return;
        }
        wss.emit('connection', ws, req, url);
      });
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  });

  wss.on('connection', async (ws, req, url) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const serial = url.searchParams.get('serial') || '';
    const display = url.searchParams.get('display') || '0';
    let stream = null;
    let inputErrorAt = 0;

    const sendJson = (payload) => {
      if (ws.readyState !== WS_OPEN) return;
      try { ws.send(JSON.stringify(payload)); } catch { /* gone */ }
    };

    ws.on('close', () => {
      if (stream) stream.removeViewer(ws);
    });
    ws.on('error', () => { /* close handler cleans up */ });

    ws.on('message', async (data, isBinary) => {
      if (isBinary) return;
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!message || message.type !== 'input' || !stream) return;
      if (auth && auth.readonly) {
        const now = Date.now();
        if (now - inputErrorAt > 2000) {
          inputErrorAt = now;
          sendJson({ type: 'error', message: '只读模式已开启，不能操作设备' });
        }
        return;
      }
      try {
        await sendInputOnDisplay(stream.serial, stream.display, message);
      } catch (error) {
        // Do not spam one toast per pointer event when the device rejects input.
        const now = Date.now();
        if (now - inputErrorAt > 2000) {
          inputErrorAt = now;
          sendJson({ type: 'error', message: error.message || '控制指令发送失败' });
        }
      }
    });

    sendJson({ type: 'state', phase: 'starting' });
    try {
      stream = await ensureStream(serial, display);
    } catch (error) {
      sendJson({ type: 'error', message: error.message || '无法获取屏幕' });
      try { ws.close(1011, 'stream unavailable'); } catch { /* ignore */ }
      return;
    }

    if (ws.readyState !== WS_OPEN) {
      stream.removeViewer(ws);
      return;
    }
    stream.addViewer(ws);
    console.log('[ws] viewer attached ' + stream.key + ' total=' + stream.viewers.size);
  });

  // Detect dead clients (sleeping laptop, dropped Wi-Fi) so their viewer slot
  // and the stream do not stay alive forever.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 30000);
  heartbeat.unref?.();

  wss.on('close', () => clearInterval(heartbeat));
  return wss;
}

export default { attachScreenSocket };
