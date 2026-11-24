# 架构与接口

本文面向维护者：工作原理、scrcpy 协议、配置项、HTTP / WebSocket 接口和安全机制。
使用者请看 [usage.md](usage.md)，部署见 [deploy.md](deploy.md)。

## 1. 工作原理

```text
┌──────────────────────────── 浏览器（Chrome / Edge）────────────────────────────┐
│  screen.js                                                                     │
│    ├─ WebSocket  /api/screen/ws?serial=&display=                               │
│    │     ← 二进制：24 字节头 + H.264 Annex-B（VideoDecoder 硬解 → canvas）      │
│    │     → JSON：{type:"input", action:"touch", phase:"move", x, y}            │
│    └─ xterm.js  /api/screen/shell?serial=&cols=&rows=                          │
│          ←→ 二进制字节流（设备端 PTY 的 stdin/stdout）                          │
└────────────────────────────────────────────────────────────────────────────────┘
                                   │ 同源 HTTP / WebSocket
┌──────────────────────────────────▼─────────────────────────────────────────────┐
│  launcher（绿色包）                                                             │
│    选端口、生成证书、启动 node、打开浏览器、转发日志、退出时清理进程树           │
│                              │                                                 │
│  server.mjs（Node 单进程）    ▼                                                 │
│    screen.mjs          设备/屏幕发现、流会话、GOP 缓存、输入注入、截图、方向      │
│    scrcpy-client.mjs   scrcpy 5.x 协议：反向隧道 + video/control 两条 socket     │
│    shell.mjs           设备终端会话、回滚缓冲、pty 尺寸同步                     │
│    ws.mjs / tls.mjs / http.mjs / config.mjs                                     │
└──────────────────────────────────┬─────────────────────────────────────────────┘
                                   │ adb（子进程）
┌──────────────────────────────────▼─────────────────────────────────────────────┐
│  Android 设备                                                                  │
│    adb reverse  localabstract:scrcpy_<scid>  tcp:<本机随机端口>                 │
│    app_process / com.genymobile.scrcpy.Server 5.0.1                            │
│      scid=<随机> video_codec=h264 audio=false control=true display_id=<id>       │
│        ├─ video socket   → H.264 访问单元（PTS + 关键帧/配置标记）              │
│        └─ control socket → 触摸 / 按键 / RESET_VIDEO                            │
└────────────────────────────────────────────────────────────────────────────────┘
```

要点：

- 服务端**不解码、不转码、不跑 ffmpeg**，只做协议拆包与转发，保留 PTS、关键帧标记
  和 SPS/PPS 配置包；解码在浏览器里完成。
- **不用 scrcpy 桌面客户端**。投屏只需要两样外部东西：`adb` 和 `scrcpy-server`
  （运行在设备上的 Java 服务）。绿色包只从 scrcpy 官方发布包取 `adb`
  （Windows 另带两个 DLL），`scrcpy-server` 用仓库 `vendor/` 里的同版本 APK。
- 不需要 SDL、ffmpeg，也不需要为三个平台编译 scrcpy GUI。

启动一块屏幕的实际步骤（`scrcpy-client.mjs`）：

1. 校验设备上 `/data/local/tmp/scrcpy-server-5.0.1.jar` 是否存在，缺失则 `adb push`
   （`cleanup=false`，jar 可能被上次运行删除，所以每次都验证）。
2. `pkill` 掉该屏幕残留的旧 `Server` 进程，避免编码器被占用。
3. `adb reverse localabstract:scrcpy_<scid> tcp:<本机随机端口>`，并轮询
   `/proc/net/unix` 确认抽象 socket 已出现。
4. 在设备上启动 `app_process ... com.genymobile.scrcpy.Server`。
5. 本机监听两条连接：视频流（64 字节设备名 + 4 字节 codec id + 12 字节 session 包 +
   12 字节帧头 + H.264）和 control socket。

流会话策略：

- 每块屏幕一个 scrcpy-server 实例（`scid` 随机），经 `adb reverse` 连回本机临时端口。
- 浏览器优先请求硬件解码；`isConfigSupported` 不接受时回退纯软件解码。
- 默认参数：最长边 `1280`、`60 fps`、`16 Mbps`、关键帧间隔 `1 s`。
- 新观众接入时先回放最近一个 GOP（默认 ≤ 2.5 s / 8 MB）；缓存过期则通过 control
  通道发送 `RESET_VIDEO`（消息类型 17）请求新的 IDR，通常一两百毫秒内出画面。
- 采集按需启动，无观众 20 秒后自动停止；异常时指数退避重试（最多 6 秒一次）。

## 2. 配置

### 2.1 启动器配置与命令行

绿色包把用户配置保存在 `data/launcher.json`：

```json
{
  "lan": false,
  "openBrowser": true,
  "port": 8090
}
```

菜单里的改动会立即保存；命令行 `--lan` / `--port` / `--no-browser` 只影响本次运行。

```text
launcher --start                     前台启动（Ctrl+C 停止）
launcher --start --lan               本次允许局域网访问
launcher --start --no-browser        本次不打开浏览器
launcher --start --lan --no-browser  团队 / 服务器用法
launcher --status                    查看状态
launcher --stop                      停止服务
launcher --open                      打开浏览器
launcher --doctor                    检查 adb 与手机连接
launcher --version
```

### 2.2 服务环境变量

启动器会设置好端口、路径、TLS 等；源码运行时直接使用环境变量。

服务与网络：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SCRCPY_HOST` | `127.0.0.1` | 监听地址；`0.0.0.0` 表示允许局域网 |
| `SCRCPY_PORT` | `8090` | 公共端口；双协议时 HTTP 和 HTTPS 共用 |
| `SCRCPY_BASE_PATH` | 空（根路径） | 反代不剥前缀时才需要设置 |
| `SCRCPY_HTTP` | `1` | 设为 `0` 关闭明文 HTTP |
| `SCRCPY_TLS` | `1` | 设为 `0` 关闭 HTTPS |
| `SCRCPY_TLS_PORT` | `8443` | **仅当 `SCRCPY_HTTP=0`** 时使用的 HTTPS 端口 |
| `SCRCPY_TLS_DIR` | `data/tls` | 证书目录 |
| `SCRCPY_TLS_HOSTS` | 空 | 追加到证书 SAN 的域名 / IP，逗号分隔 |
| `SCRCPY_PUBLIC_HTTPS_URL` | 空 | 反向代理的 HTTPS 入口；留空则用局域网地址 |
| `SCRCPY_VERSION` | `1.0.0` | banner 与页面显示的版本 |
| `SCRCPY_TITLE` | `易镜` | 页面标题 |
| `SCRCPY_PASSWORD` | 空 | 非空即启用访问口令；空 = 不鉴权 |
| `SCRCPY_READONLY` | `0` | `1` = 只读模式（可看，不可操作） |
| `SCRCPY_SESSION_HOURS` | `12` | 登录 Cookie 有效期（小时） |
| `SCRCPY_ALLOWED_HOSTS` | 空 | 允许的域名（逗号分隔）；IP 直连、localhost、`*.local` 始终放行 |

端口行为：

| 场景 | 配置 | 监听地址 |
| --- | --- | --- |
| 默认（HTTP + HTTPS） | 默认 | `8090` 同端口双协议（首字节分流），内部回环随机端口 |
| 纯 HTTP | `SCRCPY_TLS=0` | `8090` 直接 HTTP |
| 纯 HTTPS | `SCRCPY_HTTP=0` | `8443` 直接 HTTPS |
| TLS 生成失败 | 证书不可用 | 打印警告并回退 HTTP |

画面与流：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SCRCPY_MAX_SIZE` | `1280` | 视频最长边像素上限 |
| `SCRCPY_MAX_FPS` | `60` | 编码帧率上限 |
| `SCRCPY_BITRATE` | `16000000` | H.264 码率（bit/s） |
| `SCRCPY_IFRAME_INTERVAL` | `1` | 关键帧间隔（秒）；`0` 表示不指定 |
| `SCRCPY_IDLE_STOP_MS` | `20000` | 无观众多久后停止采集 |
| `SCRCPY_DISCOVERY_TTL_MS` | `15000` | 设备/屏幕发现缓存 |
| `SCRCPY_GOP_MAX_MS` | `2500` | 新观众可回放的 GOP 最大时长 |
| `SCRCPY_GOP_MAX_BYTES` | `8388608` | GOP 缓存上限（8 MB） |
| `SCRCPY_VIEWER_MAX_BUFFERED` | `8388608` | 单观众积压上限（8 MB） |

adb 与日志：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADB_BIN` | `adb` | adb 路径（启动器设为包内 `tools/adb`） |
| `SCRCPY_SERVER_JAR` | `vendor/scrcpy/scrcpy-server` | scrcpy-server APK 路径 |
| `SCRCPY_LOG` | `1` | 设为 `0` 关闭请求日志 |

设备终端：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SCRCPY_SHELL` | `1` | 设为 `0` 关闭终端 |
| `SCRCPY_SHELL_IDLE_MS` | `600000` | 最后一位观众离开后保留多久 |
| `SCRCPY_SHELL_MAX_SESSIONS` | `6` | 终端会话上限 |
| `SCRCPY_SHELL_BACKLOG_KB` | `512` | 回滚缓冲（KB，`0` 关闭） |
| `SCRCPY_SHELL_MAX_RATE_KB` | `4096` | 输出速率软上限（KB/s） |
| `SCRCPY_SHELL_MAX_INPUT_KB` | `256` | 单条输入上限 |
| `SCRCPY_SHELL_VIEWER_BUFFERED` | `4194304` | 单观众积压上限（4 MB） |

示例：

```bash
# 本机自用，关闭 HTTPS（127.0.0.1 已是 secure context）
SCRCPY_TLS=0 npm start

# 对局域网开放
SCRCPY_HOST=0.0.0.0 SCRCPY_TLS=1 npm start
```

### 2.3 启动器与服务模式

启动器启动 `app/server.mjs` 时会注入这些环境变量（覆盖用户环境里的同名值）：

| 变量 | 值 |
| --- | --- |
| `SCRCPY_HOST` | `127.0.0.1`（本机）或 `0.0.0.0`（局域网） |
| `SCRCPY_PORT` | 配置端口；被占用时自动向后找 |
| `SCRCPY_BASE_PATH` | `/` |
| `SCRCPY_TLS` | `1`，证书在 `data/tls/`（自签，不生成 CA） |
| `ADB_BIN` / `SCRCPY_SERVER_JAR` | 包内 `tools/adb`、`app/vendor/scrcpy/scrcpy-server` |
| `SCRCPY_LOG` | `1` |
| `SCRCPY_PASSWORD` / `SCRCPY_READONLY` | 来自 `data/launcher.json` |

开机服务就是让系统在登录/开机时执行 `launcher --start --no-browser`：
Linux 写入 systemd 用户单元、macOS 写入 LaunchAgent、Windows 创建计划任务；
服务本身不改变协议，也不额外启动进程。服务读取 `data/launcher.json`，
修改端口/局域网/口令后需要重启服务。

## 3. 接口

以下路径是服务端内部路径（`SCRCPY_BASE_PATH` 之后）。

### 3.1 HTTP

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | `{ ok, name, version, base, secure, uptime }`；启动器用它判断是否就绪 |
| GET | `/api/screen/devices` | 设备、屏幕、每块屏幕的流状态；`?refresh=1` 跳过缓存 |
| GET | `/api/screen/snapshot` | `?serial=<serial>&display=<id>`，返回 PNG 附件 |
| POST | `/api/screen/input` | HTTP 输入入口（WebSocket 是主路径） |
| GET | `/api/screen/rotation` | `?serial=<serial>`，当前方向与自动旋转状态 |
| POST | `/api/screen/rotation` | `{ serial, orientation: "portrait" / "landscape" / "auto", restoreAutoRotate?: boolean }` |
| GET | `/api/screen/ws` | 普通 GET 返回 `426`（必须 WebSocket） |
| GET | `/api/screen/frame` | 已移除的 JPEG 长轮询，固定 `410` |

输入动作：

| action | 字段 | 说明 |
| --- | --- | --- |
| `tap` | `x`、`y` | 单击 |
| `swipe` | `x1`、`y1`、`x2`、`y2`、`durationMs` | 滑动（默认 300 ms） |
| `touch` | `phase`（`down`/`move`/`up`/`cancel`）、`x`、`y` | 原始触摸事件 |
| `key` | `key` | 白名单按键名，如 `BACK`、`HOME`、`DPAD_UP` |
| `text` | `text` | 仅 ASCII 安全字符 |

### 3.2 WebSocket：画面

```text
ws://<host>/api/screen/ws?serial=<serial>&display=<id>
```

二进制帧：24 字节头 + 载荷。

| 偏移 | 大小 | 字段 |
| --- | --- | --- |
| 0 | 4 | magic `SCV1`（`0x53435631`） |
| 4 | 1 | kind：`0` 视频帧，`1` SPS/PPS |
| 5 | 1 | flags：bit0 = 关键帧 |
| 6 | 2 | 保留 |
| 8 | 4 | seq |
| 12 | 8 | PTS（微秒） |
| 20 | 4 | 载荷长度 |
| 24 | … | H.264 Annex-B |

JSON：`meta`（宽高、codec、fps、mode）、`state`（`starting`/`live`/
`waiting-keyframe`/`restarting`/`error`）、`error`。
浏览器发送 `{ "type": "input", ... }` 控制设备。

### 3.3 WebSocket：设备终端

```text
ws://<host>/api/screen/shell?serial=<serial>&cols=<40-240>&rows=<10-100>
```

- 浏览器 → 服务端：二进制帧写入 PTY；JSON `resize` / `restart` / `ping`。
- 服务端 → 浏览器：二进制帧为 PTY 输出；JSON `state` / `meta` / `exit` /
  `notice` / `error` / `pong`。

## 4. HTTPS 与证书

WebCodecs 需要 secure context，而 `http://<局域网IP>` 不是，所以团队访问必须用 HTTPS。

- 启动器和源码模式都只生成**一张自签服务端证书**（`data/tls/server.crt` + `server.key`，
  10 年有效期，SAN 覆盖回环、主机名与全部局域网 IP），**不生成 CA，也不提供 CA 下载**。
- 首次局域网访问会提示证书不受信任，点「高级 → 继续前往」即可正常投屏；每个新浏览器
  或证书重签后会再提示一次。
- 本机 IP 变化时检测到 SAN 不匹配会自动重签，无需手工删目录。
- 源码运行且没有 openssl 时 HTTPS 不可用；绿色包不需要 openssl（Go 内置生成）。

反向代理示例：后端只监听回环并关闭自带 TLS
（`SCRCPY_HOST=127.0.0.1 SCRCPY_TLS=0`），由反代提供可信 HTTPS。
外部可保留 `/scrcpy` 前缀，剥掉后转发到后端根路径；只有反代不剥前缀时才设置
`SCRCPY_BASE_PATH`。绿色包与源码模式默认都是根路径 `/`。

## 5. 安全机制

- 默认无登录，只监听 `127.0.0.1`。
- 设置 `SCRCPY_PASSWORD` 后，页面、API、视频 WebSocket、终端 WebSocket 全部要求口令；
  口令是团队共享的单一密码，没有账号、角色和审计。
- 只读模式（`SCRCPY_READONLY=1`）在服务端拦截输入、方向切换和终端，前端同步禁用。
- 登录失败按 IP 限速；会话 Cookie 为 HttpOnly + HMAC 签名；Host 白名单挡 DNS
  rebinding；WebSocket 升级校验 `Origin` 与 `Host` 同源。
- 只在本机或局域网使用；不要把端口映射到公网。需要远程时走公司 VPN。
- 全站 CSP、`X-Content-Type-Options`、`Referrer-Policy`、`Permissions-Policy`；
  设备序列号、屏幕 ID、坐标、按键名、文本字符都有白名单 / 范围校验。
- 请求体上限 64 KB；触摸走已建立的 control socket，adb 输入串行且限速；
  慢观众 / 慢终端直接断开，避免拖垮服务。
- 设备终端只执行 `adb shell`，不提供任何本机命令入口。
- 自签证书私钥在 `data/tls/server.key`（0600），只用于本服务；不提供 CA 与系统信任库修改。

## 6. 运行时目录

源码 / 发布目录运行时生成：

| 路径 | 内容 |
| --- | --- |
| `data/tls/` | 自签证书与私钥（源码模式由 `tls.mjs` 用 openssl 生成，无 CA） |
| `data/logs/` | 请求 / 启动日志（绿色包启动器写入） |
| `data/launcher.json` | 绿色包启动器配置（0600，可能含口令） |
| `data/deployed.json` | 发布目录的版本 / commit / 同步时间 |

这些目录都在 `.gitignore` 里，升级时保留即可。
